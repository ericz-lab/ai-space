import { expect, test } from "bun:test";
import { Store } from "../scheduler/store.ts";
import { type Rng, checkSequences } from "../testing-gen.ts";
import { type AppBusSpec, Bus, type Fetch } from "./bus.ts";
import { BusStore } from "./store.ts";
import { ACK_TIMEOUT_MS, type ConsumerSubscription, type EventConsumption, MAX_ATTEMPTS, RETRY_DELAYS_MS } from "./types.ts";

/**
 * The bus against a reference model (docs/events.md): random sequences of manifest syncs, external
 * consumers, events, prunes, stream connects and acks, retries, http answers, clock steps and worker
 * ticks run on both, and after every step the deliveries table, what listeners, the app's service
 * and the dead hook saw, the open streams and the next due time must agree. One app ("a") has a
 * service port, so the http order is deterministic. `SPACE_TEST_SEEDS=200` explores more seeds.
 */

const CAP = 3;
const T0 = Date.parse("2026-09-22T00:00:00Z");
const SPECS: Record<string, EventConsumption[]> = {
  a: [
    { event: "x/*", kind: "http", method: "POST", path: "/a" },
    { event: "x/one", kind: "http", method: "POST", path: "/a" }, // same target: collapsed
    { event: "x/one", kind: "stream", filter: { n: "1" } },
    { event: "x/two", kind: "http", method: "PUT", path: "/a2" },
  ],
  b: [{ event: "x/*", kind: "stream" }, { event: "x/two", kind: "task", task: "t" }],
  c: [{ event: "x/two", kind: "http", method: "POST", path: "/c" }], // no service port
};
const CONSUMERS: Record<string, ConsumerSubscription[]> = { k: [{ event: "x/two" }], m: [{ event: "x/*", filter: { n: "0" } }] };
const KEYS = ["a", "b", "consumer:k", "consumer:m"];
type Answer = 200 | 204 | 400 | 404 | 408 | 425 | 429 | 500 | 503 | "throw";

type Op =
  | { op: "sync" | "forget"; app: string }
  | { op: "consumer" | "unconsumer"; name: string }
  | { op: "publish"; app: string; name: string; n: string }
  | { op: "prune"; nth: number }
  | { op: "subscribe"; key: string; close: boolean }
  | { op: "detach"; listener: number }
  | { op: "disconnect"; key: string }
  /** `id` is a delivery id; with `own`, the own-th delivery of `key` instead (so acks hit, twice too). */
  | { op: "ack"; key: string; id: number; own?: number }
  | { op: "retry"; id: number }
  | { op: "answer"; value: Answer }
  | { op: "advance"; ms: number }
  | { op: "tick" }
  /** `times` rounds of advance and tick: reaches the last attempts of a retry chain. */
  | { op: "wait"; ms: number; times: number };

const gen = (r: Rng): Op =>
  r.pick<() => Op>([
    () => ({ op: "sync", app: r.pick(["a", "b", "c"]) }),
    () => ({ op: "sync", app: r.pick(["a", "b"]) }),
    () => ({ op: "forget", app: r.pick(["a", "b", "c"]) }),
    () => ({ op: "forget", app: "a" }),
    () => ({ op: "consumer", name: r.pick(["k", "m"]) }),
    () => ({ op: "unconsumer", name: r.pick(["k", "m"]) }),
    () => ({ op: "publish", app: r.pick(["x", "x", "x", "y"]), name: r.pick(["one", "two"]), n: r.pick(["0", "1"]) }),
    () => ({ op: "publish", app: "x", name: r.pick(["one", "two"]), n: r.pick(["0", "1"]) }),
    () => ({ op: "prune", nth: r.int(0, 3) }),
    () => ({ op: "subscribe", key: r.pick(KEYS), close: r.bool() }),
    () => ({ op: "detach", listener: r.int(1, 4) }),
    () => ({ op: "disconnect", key: r.pick(KEYS) }),
    () => ({ op: "ack", key: r.pick(KEYS), id: r.int(1, 12) }),
    () => ({ op: "ack", key: r.pick(KEYS), id: 0, own: r.int(0, 3) }),
    () => ({ op: "retry", id: r.int(1, 12) }),
    () => ({ op: "answer", value: r.pick<Answer>([200, 204, 400, 404, 408, 425, 429, 500, 503, "throw"]) }),
    () => ({ op: "advance", ms: r.pick([1_000, 3_000, 60_000, ACK_TIMEOUT_MS + 1, 600_000]) }),
    () => ({ op: "tick" }),
    () => ({ op: "tick" }),
    () => ({ op: "wait", ms: r.pick([ACK_TIMEOUT_MS + 1, 600_000]), times: r.pick([2, 4, 8]) }),
  ])();

const describe = (o: Op) => Object.entries(o).map(([k, v]) => (k === "op" ? v : `${k}=${v}`)).join(" ");

// ---------------------------------------------------------------- the model

type D = { id: number; eventId: number; app: string; kind: "http" | "stream"; path?: string; status: string; attempts: number; nextAt: number | null; lastError: string | null; lastStatus: number | null };
const row = (d: D) => `d${d.id} e${d.eventId} ${d.app} ${d.kind}${d.path ? ` ${d.path}` : ""} ${d.status} try${d.attempts} next=${d.nextAt ?? "-"} err=${d.lastError ?? "-"} st=${d.lastStatus ?? "-"}`;
const matches = (s: { event: string; filter?: Record<string, string | string[]> }, e: { name: string; n: string }) =>
  (s.event === e.name || (s.event.endsWith("/*") && e.name.startsWith(s.event.slice(0, -1)))) && (!s.filter || s.filter.n === e.n);

class Model {
  now = T0;
  answer: Answer = 200;
  trace: string[] = [];
  specs = new Map<string, EventConsumption[]>();
  consumers = new Map<string, ConsumerSubscription[]>();
  events = new Map<number, { name: string; n: string }>();
  nextEvent = 1;
  ds: D[] = [];
  listeners = new Map<string, number[]>();
  closers = new Map<string, number[]>();
  nextListener = 1;

  private get(id: number) {
    return this.ds.find((d) => d.id === id);
  }
  private end(d: D, status: string, lastError: string | null) {
    Object.assign(d, { status, lastError, nextAt: null });
  }
  private push(d: D): boolean {
    const ls = this.listeners.get(d.app);
    if (!ls?.length) return false;
    if (!this.events.has(d.eventId)) return this.end(d, "skipped", "event pruned before delivery"), false;
    Object.assign(d, { status: "sent", attempts: d.attempts + 1, nextAt: this.now + ACK_TIMEOUT_MS, lastError: null });
    for (const l of ls) this.trace.push(`L${l} <- d${d.id} try${d.attempts} e${d.eventId}`);
    return true;
  }
  private add(eventId: number, app: string, kind: "http" | "stream", path?: string): D {
    const d: D = { id: this.ds.length + 1, eventId, app, kind, ...(path ? { path } : {}), status: "pending", attempts: 0, nextAt: this.now, lastError: null, lastStatus: null };
    this.ds.push(d);
    if (kind === "stream" && !this.push(d)) {
      const pending = this.ds.filter((x) => x.app === app && x.kind === "stream" && x.status === "pending");
      for (const x of pending.slice(0, Math.max(0, pending.length - CAP))) this.end(x, "skipped", `backlog over ${CAP} deliveries`);
    }
    return d;
  }
  private dead(d: D) {
    this.trace.push(`dead d${d.id}`);
  }
  private disconnect(key: string) {
    const cs = this.closers.get(key) ?? [];
    this.closers.delete(key);
    this.listeners.delete(key);
    for (const l of cs) this.trace.push(`L${l} closed`);
  }

  apply(o: Op) {
    switch (o.op) {
      case "sync": return void this.specs.set(o.app, SPECS[o.app]!);
      case "forget":
        this.specs.delete(o.app);
        for (const d of this.ds) if (d.app === o.app && (d.status === "pending" || d.status === "sent")) this.end(d, "skipped", "app left the space");
        return;
      case "consumer": return void this.consumers.set(`consumer:${o.name}`, CONSUMERS[o.name]!);
      case "unconsumer": {
        const key = `consumer:${o.name}`;
        this.consumers.delete(key);
        this.disconnect(key);
        for (const d of this.ds) if (d.app === key && (d.status === "pending" || d.status === "sent")) this.end(d, "skipped", "consumer removed");
        return;
      }
      case "publish": {
        const id = this.nextEvent++;
        const e = { name: `${o.app}/${o.name}`, n: o.n };
        this.events.set(id, e);
        const created: D[] = [];
        for (const [app, subs] of this.specs) {
          const targets = new Set<string>();
          for (const c of subs) {
            if (c.kind === "task" || !matches(c, e)) continue;
            const key = c.kind === "http" ? `http ${c.method} ${c.path}` : "stream";
            if (targets.has(key)) continue;
            targets.add(key);
            created.push(this.add(id, app, c.kind, c.kind === "http" ? c.path : undefined));
          }
        }
        for (const [key, subs] of this.consumers) if (subs.some((s) => matches(s, e))) created.push(this.add(id, key, "stream"));
        return void this.trace.push(`created ${created.map((d) => `d${d.id} ${d.app} ${d.kind}`).join(", ")}`);
      }
      case "prune": {
        const live = [...this.events.keys()];
        if (live.length) this.events.delete(live[o.nth % live.length]!);
        return;
      }
      case "subscribe": {
        const l = this.nextListener++;
        this.listeners.set(o.key, [...(this.listeners.get(o.key) ?? []), l]);
        if (o.close) this.closers.set(o.key, [...(this.closers.get(o.key) ?? []), l]);
        for (const d of this.ds.filter((x) => x.app === o.key && x.kind === "stream" && x.status === "pending")) this.push(d);
        return;
      }
      case "detach":
        for (const m of [this.listeners, this.closers]) {
          for (const [key, ls] of m) {
            const rest = ls.filter((l) => l !== o.listener);
            if (rest.length) m.set(key, rest);
            else m.delete(key);
          }
        }
        return;
      case "disconnect": return this.disconnect(o.key);
      case "ack": {
        const own = this.ds.filter((x) => x.app === o.key);
        const id = o.own === undefined ? o.id : (own[o.own % own.length]?.id ?? 0);
        const d = this.get(id);
        let r: string | undefined;
        if (d && d.app === o.key && d.kind === "stream" && (d.status === "ok" || d.status === "sent")) {
          if (d.status === "sent") Object.assign(d, { status: "ok", nextAt: null });
          r = d.status;
        }
        return void this.trace.push(`ack d${id} -> ${r ?? "none"}`);
      }
      case "retry": {
        const d = this.get(o.id);
        if (d && (d.status === "dead" || d.status === "skipped") && !(d.app.startsWith("consumer:") && !this.consumers.has(d.app))) {
          Object.assign(d, { status: "pending", attempts: 0, nextAt: this.now, lastError: null, lastStatus: null });
          if (d.kind === "stream") this.push(d);
        }
        return void this.trace.push(`retry d${o.id} -> ${d ? `${d.status} try${d.attempts}` : "none"}`);
      }
      case "answer": return void (this.answer = o.value);
      case "advance": return void (this.now += o.ms);
      case "tick": return this.tick();
      case "wait":
        for (let i = 0; i < o.times; i++) this.now += o.ms, this.tick();
        return;
    }
  }

  private tick() {
    for (const d of this.ds.filter((x) => x.status === "sent" && x.nextAt! <= this.now)) {
      if (d.attempts >= MAX_ATTEMPTS) this.end(d, "dead", "not acked"), this.dead(d);
      else Object.assign(d, { status: "pending", nextAt: this.now, lastError: "not acked in time" }), this.push(d);
    }
    const http = this.ds.filter((d) => d.kind === "http" && d.status === "pending");
    const due = http.filter((d) => d.nextAt! <= this.now && !http.some((p) => p.app === d.app && p.id < d.id && p.nextAt! > this.now)).slice(0, 100);
    for (const app of new Set(due.map((d) => d.app))) for (const d of due.filter((x) => x.app === app)) if (!this.deliver(d)) break;
  }

  private deliver(d: D): boolean {
    if (!this.events.has(d.eventId)) return this.end(d, "skipped", "event pruned before delivery"), true;
    if (!this.specs.has(d.app)) return this.end(d, "skipped", "app left the space"), true;
    if (d.app !== "a") return this.end(d, "skipped", "app has no service port"), true;
    const attempts = d.attempts + 1;
    this.trace.push(`fetch ${d.path} d${d.id} try${attempts}`);
    const a = this.answer;
    if (a !== "throw" && a < 300) return Object.assign(d, { status: "ok", attempts, lastStatus: a, lastError: null, nextAt: null }), true;
    const status = a === "throw" ? null : a;
    const error = a === "throw" ? "connect ECONNREFUSED" : a === 500 ? "500" : `${a} nope`;
    const final = a !== "throw" && a < 500 && a !== 408 && a !== 425 && a !== 429;
    if (final || attempts >= MAX_ATTEMPTS) return Object.assign(d, { status: "dead", attempts, lastStatus: status, lastError: error, nextAt: null }), this.dead(d), true;
    Object.assign(d, { status: "pending", attempts, lastStatus: status, lastError: error, nextAt: this.now + RETRY_DELAYS_MS[attempts - 1]! });
    return false;
  }

  nextDueAt(): number | undefined {
    const http = this.ds.filter((d) => d.kind === "http" && d.status === "pending");
    const due = [...this.ds.filter((d) => d.status === "sent"), ...http.filter((d) => !http.some((p) => p.app === d.app && p.id < d.id))].map((d) => d.nextAt!);
    return due.length ? Math.min(...due) : undefined;
  }
}

// ---------------------------------------------------------------- the real bus

function real() {
  let now = T0;
  let answer: Answer = 200;
  const trace: string[] = [];
  const fetch: Fetch = async (url, init) => {
    const h = new Headers(init.headers);
    trace.push(`fetch ${new URL(url).pathname} d${h.get("x-space-delivery-id")} try${h.get("x-space-delivery-attempt")}`);
    if (answer === "throw") throw new Error("connect ECONNREFUSED");
    return new Response(answer === 500 || answer === 204 ? null : answer >= 400 ? "nope" : "ok", { status: answer });
  };
  const events = new Store(":memory:");
  const store = new BusStore(":memory:");
  const bus = new Bus({ store, events, servicePort: (app) => (app === "a" ? 8001 : undefined), fetch, now: () => now, log: () => {}, onDead: (d) => trace.push(`dead d${d.id}`), maxStreamBacklog: CAP });
  const detachers = new Map<number, () => void>();
  let nextListener = 1;
  const spec = (app: string): AppBusSpec => ({ events: { publishes: [], consumes: SPECS[app]! } });

  const apply = async (o: Op) => {
    switch (o.op) {
      case "sync": return bus.syncApp(o.app, spec(o.app));
      case "forget": return bus.forget(o.app);
      case "consumer": return bus.setConsumer(o.name, CONSUMERS[o.name]!);
      case "unconsumer": return bus.removeConsumer(o.name);
      case "publish": {
        const created = bus.onEvent(events.addEvent({ app: o.app, name: o.name, data: { n: o.n } }, now));
        return void trace.push(`created ${created.map((d) => `d${d.id} ${d.app} ${d.kind}`).join(", ")}`);
      }
      case "prune": {
        const live = events.db.query<{ id: number }, []>("SELECT id FROM events ORDER BY id").all();
        if (live.length) events.db.query("DELETE FROM events WHERE id = ?").run(live[o.nth % live.length]!.id);
        return;
      }
      case "subscribe": {
        const l = nextListener++;
        detachers.set(l, bus.subscribe(o.key, (p) => trace.push(`L${l} <- d${p.delivery.id} try${p.delivery.attempt} e${p.event.id}`), o.close ? () => trace.push(`L${l} closed`) : undefined));
        return;
      }
      case "detach": return detachers.get(o.listener)?.();
      case "disconnect": return bus.disconnect(o.key);
      case "ack": {
        const own = store.db.query<{ id: number }, [string]>("SELECT id FROM bus_deliveries WHERE app = ? ORDER BY id").all(o.key);
        const id = o.own === undefined ? o.id : (own[o.own % own.length]?.id ?? 0);
        return void trace.push(`ack d${id} -> ${bus.ack(o.key, id)?.status ?? "none"}`);
      }
      case "retry": {
        const d = bus.retry(o.id);
        return void trace.push(`retry d${o.id} -> ${d ? `${d.status} try${d.attempts}` : "none"}`);
      }
      case "answer": return void (answer = o.value);
      case "advance": return void (now += o.ms);
      case "tick": return bus.tick();
      case "wait":
        for (let i = 0; i < o.times; i++) now += o.ms, await bus.tick();
        return;
    }
  };
  const rows = () => store.db.query<{ id: number }, []>("SELECT id FROM bus_deliveries ORDER BY id").all().map(({ id }) => {
    const d = store.getDelivery(id)!;
    return row({ id: d.id, eventId: d.eventId, app: d.app, kind: d.kind as "http" | "stream", ...(d.path ? { path: d.path } : {}), status: d.status, attempts: d.attempts, nextAt: d.nextAt ?? null, lastError: d.lastError ?? null, lastStatus: d.lastStatus ?? null });
  });
  return { bus, store, events, trace, apply, rows };
}

async function run(ops: Op[]): Promise<string | undefined> {
  const m = new Model();
  const r = real();
  try {
    for (const [i, o] of ops.entries()) {
      await r.apply(o);
      m.apply(o);
      const view = (x: { rows: string[]; trace: string[]; streams: number[]; next: number | undefined }) => JSON.stringify(x, null, 1);
      const want = { rows: m.ds.map(row), trace: m.trace, streams: KEYS.map((k) => m.listeners.get(k)?.length ?? 0), next: m.nextDueAt() };
      const got = { rows: r.rows(), trace: r.trace, streams: KEYS.map((k) => r.bus.streams(k)), next: r.store.nextDueAt() };
      if (view(want) !== view(got)) return `after step ${i + 1} (${describe(o)}):\nmodel: ${view(want)}\nbus:   ${view(got)}`;
    }
    return undefined;
  } finally {
    r.store.close();
    r.events.close();
  }
}

test("the bus behaves as its model over random sequences of operations", async () => {
  expect(await checkSequences({ gen, run, describe, seeds: [1, 2, 3, 4], runs: 25, length: [5, 40] })).toBeUndefined();
}, process.env.SPACE_TEST_SEEDS ? 30 * 60_000 : undefined);
