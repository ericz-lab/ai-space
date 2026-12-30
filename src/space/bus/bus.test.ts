import { describe, expect, test } from "bun:test";
import { Store } from "../scheduler/store.ts";
import { Bus, CallError, type Fetch } from "./bus.ts";
import { BusStore } from "./store.ts";
import { ACK_TIMEOUT_MS, type DeliveryPayload, RETRY_DELAYS_MS } from "./types.ts";

test("dynamic package providers need no fixed port and release delivery response bodies", async () => {
  const events = new Store(":memory:"), store = new BusStore(":memory:");
  const calls: { path: string; headers: Headers }[] = [];
  let cancelled = false;
  const bus = new Bus({ store, events, servicePort: () => undefined, log: () => {}, appFetch: () => async (path, init) => {
    calls.push({ path, headers: new Headers(init.headers) });
    return path === "/events" ? new Response(new ReadableStream({ cancel() { cancelled = true; } })) : Response.json({ answer: 42 });
  } });
  try {
    bus.syncApp("app", { events: { publishes: [], consumes: [{ event: "source/updated", kind: "http", method: "POST", path: "/events" }] }, provides: [{ name: "answer", method: "GET", path: "/answer", timeoutMs: 1000 }] });
    bus.onEvent(events.addEvent({ app: "source", name: "updated", data: {} }, Date.now()));
    await bus.tick();
    expect(cancelled).toBe(true);
    const result = await bus.call("caller", "app", "answer");
    expect(JSON.parse(new TextDecoder().decode(result.body))).toEqual({ answer: 42 });
    expect(calls.map((c) => c.path)).toEqual(["/events", "/answer"]);
    expect(calls[0]!.headers.get("x-space-event")).toBe("source/updated");
    expect(calls[1]!.headers.get("x-space-caller")).toBe("caller");
  } finally { store.close(); events.close(); }
});

/** Fake clock, scripted fetch (one answer per call, in order), no timers: ticks are driven by hand. */
function harness(answers: (number | Error | ((url: string, init: RequestInit) => Response))[] = [], opts: { maxStreamBacklog?: number } = {}) {
  let t = Date.parse("2026-09-22T00:00:00Z");
  // Bodies are asserted inline, so they stay untyped.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const calls: { url: string; init: RequestInit; body?: any }[] = [];
  const dead: string[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, init, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    const a = answers.shift() ?? 200;
    if (a instanceof Error) throw a;
    if (typeof a === "function") return a(url, init);
    return new Response(a >= 400 ? "nope" : "ok", { status: a });
  };
  const events = new Store(":memory:");
  const store = new BusStore(":memory:");
  const ports = new Map<string, number>([["cal", 8820], ["whymove", 8830], ["insight", 8985]]);
  const bus = new Bus({ store, events, servicePort: (app) => ports.get(app), fetch, now: () => t, log: () => {}, onDead: (d) => dead.push(`${d.app}#${d.id}`), ...opts });
  return {
    bus,
    store,
    events,
    calls,
    dead,
    ports,
    advance: (ms: number) => {
      t += ms;
    },
    publish: (app: string, name: string, data: Record<string, unknown> = {}) => {
      const e = events.addEvent({ app, name, data }, t);
      return { event: e, deliveries: bus.onEvent(e) };
    },
  };
}

describe("bus deliveries", () => {
  test("one http delivery per matching subscription, filters applied, duplicates by target collapsed", async () => {
    const h = harness([200, 200]);
    h.bus.syncApp("cal", { events: { publishes: [], consumes: [{ event: "video-digest/digest.added", filter: { channel: "Weekly" }, kind: "http", method: "POST", path: "/api/import" }] } });
    h.bus.syncApp("whymove", {
      events: {
        publishes: [],
        consumes: [
          { event: "video-digest/*", kind: "http", method: "POST", path: "/api/videos" },
          { event: "video-digest/digest.added", kind: "http", method: "POST", path: "/api/videos" },
          { event: "video-digest/digest.added", kind: "task", task: "curate" },
        ],
      },
    });
    const { event, deliveries } = h.publish("video-digest", "digest.added", { id: "v1", channel: "Other" });
    expect(deliveries.map((d) => `${d.app}:${d.kind}`)).toEqual(["whymove:http"]);
    await h.bus.tick();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.url).toBe("http://127.0.0.1:8830/api/videos");
    expect(h.calls[0]?.body).toMatchObject({ delivery: { id: deliveries[0]?.id, attempt: 1 }, event: { id: event.id, name: "video-digest/digest.added", data: { id: "v1" } } });
    expect(new Headers(h.calls[0]?.init.headers).get("x-space-delivery-attempt")).toBe("1");
    expect(h.store.getDelivery(deliveries[0]!.id)).toMatchObject({ status: "ok", attempts: 1, lastStatus: 200 });

    const second = h.publish("video-digest", "digest.added", { id: "v2", channel: "Weekly" });
    expect(second.deliveries.map((d) => d.app).sort()).toEqual(["cal", "whymove"]);
  });

  test("skips when the app left, has no port, or the event was pruned", async () => {
    const h = harness();
    h.bus.syncApp("cal", { events: { publishes: [], consumes: [{ event: "a/b", kind: "http", method: "POST", path: "/x" }] } });
    h.bus.syncApp("ghost", { events: { publishes: [], consumes: [{ event: "a/b", kind: "http", method: "POST", path: "/x" }] } });
    const { deliveries } = h.publish("a", "b");
    const cal = deliveries.find((d) => d.app === "cal")!;
    const ghost = deliveries.find((d) => d.app === "ghost")!;
    h.bus.forget("cal");
    await h.bus.tick();
    expect(h.store.getDelivery(cal.id)).toMatchObject({ status: "skipped", lastError: "app left the space" });
    expect(h.store.getDelivery(ghost.id)).toMatchObject({ status: "skipped", lastError: "app has no service port" });
    expect(h.calls).toHaveLength(0);
  });

  test("a stream delivery waiting for an app that leaves is skipped", () => {
    const h = harness();
    h.bus.syncApp("insight", { events: { publishes: [], consumes: [{ event: "pulse/*", kind: "stream" }] } });
    const [d] = h.publish("pulse", "tick").deliveries;
    h.bus.forget("insight");
    expect(h.store.getDelivery(d!.id)).toMatchObject({ status: "skipped", lastError: "app left the space" });
  });

  test("deliveries to one app go in order, different apps in parallel", async () => {
    const order: string[] = [];
    const h = harness(
      Array.from({ length: 4 }, () => (url: string) => {
        order.push(url);
        return new Response("ok");
      }),
    );
    h.bus.syncApp("cal", { events: { publishes: [], consumes: [{ event: "a/*", kind: "http", method: "POST", path: "/cal" }] } });
    h.bus.syncApp("whymove", { events: { publishes: [], consumes: [{ event: "a/*", kind: "http", method: "POST", path: "/wm" }] } });
    h.publish("a", "one");
    h.publish("a", "two");
    await h.bus.tick();
    expect(order.filter((u) => u.endsWith("/cal"))).toHaveLength(2);
    expect(h.calls.map((c) => c.body?.event.name)).toEqual(expect.arrayContaining(["a/one", "a/two"]));
    const calBodies = h.calls.filter((c) => c.url.endsWith("/cal")).map((c) => c.body?.event.name);
    expect(calBodies).toEqual(["a/one", "a/two"]);
  });

  test("a delivery waiting for its retry holds back the app's later ones, not other apps'", async () => {
    // cal: first fails, then everything succeeds; whymove never fails.
    const h = harness([503]);
    h.bus.syncApp("cal", { events: { publishes: [], consumes: [{ event: "a/*", kind: "http", method: "POST", path: "/cal" }] } });
    h.publish("a", "first");
    h.publish("a", "second");
    await h.bus.tick();
    expect(h.calls.map((c) => c.body?.event.name)).toEqual(["a/first"]);
    // The timer waits for the retry, not for the held-back delivery that is already due.
    expect(h.store.nextDueAt()).toBe(Date.parse("2026-09-22T00:00:00Z") + RETRY_DELAYS_MS[0]!);
    // An event arriving during the backoff waits too; another app is not held.
    h.bus.syncApp("whymove", { events: { publishes: [], consumes: [{ event: "a/*", kind: "http", method: "POST", path: "/wm" }] } });
    h.publish("a", "third");
    await h.bus.tick();
    expect(h.calls.map((c) => `${c.url.endsWith("/cal") ? "cal" : "wm"}:${c.body?.event.name}`)).toEqual(["cal:a/first", "wm:a/third"]);
    h.advance(RETRY_DELAYS_MS[0]!);
    await h.bus.tick();
    expect(h.calls.filter((c) => c.url.endsWith("/cal")).map((c) => c.body?.event.name)).toEqual(["a/first", "a/first", "a/second", "a/third"]);
    expect(h.store.nextDueAt()).toBeUndefined();
  });

  test("a slow app holds back only itself, and stopping waits for what is in flight", async () => {
    const events = new Store(":memory:"), store = new BusStore(":memory:");
    const sent: string[] = [];
    const answer: (() => void)[] = [];
    const next = () => Bun.sleep(5);
    const bus = new Bus({
      store,
      events,
      servicePort: (app) => (app === "slow" ? 1 : 2),
      log: () => {},
      fetch: async (url, init) => {
        sent.push(`${url.endsWith("/slow") ? "slow" : "quick"}:${JSON.parse(String(init.body)).event.data.n}`);
        if (url.endsWith("/slow")) await new Promise<void>((r) => answer.push(r));
        return new Response("ok");
      },
    });
    for (const app of ["slow", "quick"]) bus.syncApp(app, { events: { publishes: [], consumes: [{ event: `a/${app}`, kind: "http", method: "POST", path: `/${app}` }] } });
    const publish = (name: string, n: number) => bus.onEvent(events.addEvent({ app: "a", name, data: { n } }, Date.now()));
    bus.start();
    publish("slow", 1);
    publish("slow", 2);
    await next();
    // Published while the slow app has not answered: it goes at once, and the slow app's later one waits its turn.
    publish("quick", 3);
    publish("slow", 4);
    await next();
    expect(sent).toEqual(["slow:1", "quick:3"]);
    answer.shift()!();
    await next();
    expect(sent).toEqual(["slow:1", "quick:3", "slow:2"]);

    bus.stop();
    let idle = false;
    const stopped = bus.idle().then(() => { idle = true; });
    await next();
    expect(idle).toBe(false);
    answer.shift()!();
    await stopped;
    // What had not begun stays pending for the next start.
    expect(store.listDeliveries({ app: "slow" }).map((d) => d.status)).toEqual(["pending", "ok", "ok"]);
    expect(sent).toHaveLength(3);
    bus.start();
    await next();
    expect(sent.at(-1)).toBe("slow:4");
    answer.shift()!();
    await bus.idle();
    bus.stop();
    store.close();
    events.close();
  });
});

describe("bus streams", () => {
  test("pending stream deliveries are pushed on connect, acked, and re-pushed when not acked in time", async () => {
    const h = harness();
    h.bus.syncApp("insight", { events: { publishes: [], consumes: [{ event: "pulse/*", kind: "stream" }] } });
    const first = h.publish("pulse", "clue.found", { id: "c1" }).deliveries[0]!;
    expect(h.store.getDelivery(first.id)?.status).toBe("pending");

    const got: DeliveryPayload[] = [];
    const detach = h.bus.subscribe("insight", (p) => got.push(p));
    expect(got.map((p) => p.delivery.id)).toEqual([first.id]);
    expect(h.store.getDelivery(first.id)).toMatchObject({ status: "sent", attempts: 1 });

    // Live push while connected.
    const second = h.publish("pulse", "clue.found", { id: "c2" }).deliveries[0]!;
    expect(got.map((p) => p.delivery.id)).toEqual([first.id, second.id]);

    // Ack the first; the wrong app or a pending one is refused.
    expect(h.bus.ack("insight", first.id)?.status).toBe("ok");
    expect(h.bus.ack("cal", second.id)).toBeUndefined();
    expect(h.bus.ack("insight", 999)).toBeUndefined();

    // The second is never acked: after the timeout it goes back to pending and is pushed again.
    h.advance(ACK_TIMEOUT_MS + 1);
    await h.bus.tick();
    expect(got.map((p) => p.delivery.id)).toEqual([first.id, second.id, second.id]);
    expect(got[2]?.delivery.attempt).toBe(2);
    expect(h.store.getDelivery(second.id)).toMatchObject({ status: "sent", attempts: 2 });

    // Disconnected: the next round waits as pending instead of being pushed.
    detach();
    h.advance(ACK_TIMEOUT_MS + 1);
    await h.bus.tick();
    expect(h.store.getDelivery(second.id)).toMatchObject({ status: "pending", attempts: 2, lastError: "not acked in time" });
    expect(h.store.pendingStream("insight").map((d) => d.id)).toEqual([second.id]);
  });

  test("a backlog over one page is pushed whole on connect, in order, before live ones", () => {
    const h = harness();
    h.bus.syncApp("insight", { events: { publishes: [], consumes: [{ event: "pulse/*", kind: "stream" }] } });
    const queued = Array.from({ length: 1_203 }, (_, i) => h.publish("pulse", "tick", { i }).deliveries[0]!.id);
    const got: number[] = [];
    h.bus.subscribe("insight", (p) => got.push(p.delivery.id));
    const live = h.publish("pulse", "tick", { i: "live" }).deliveries[0]!.id;
    expect(got).toEqual([...queued, live]);
    expect(h.store.pendingStream("insight")).toEqual([]);
  });

  test("an app that declares a stream and never connects keeps a capped backlog", () => {
    // A small cap: the trimming is the same at MAX_STREAM_BACKLOG, which only costs thousands of inserts.
    const cap = 40;
    const h = harness([], { maxStreamBacklog: cap });
    h.bus.syncApp("insight", {
      events: { publishes: [], consumes: [{ event: "pulse/*", kind: "stream" }, { event: "pulse/*", kind: "http", method: "POST", path: "/hook" }] },
    });
    h.ports.delete("insight"); // http rows stay pending without a tick; they must not be trimmed
    for (let i = 0; i < cap + 3; i++) h.publish("pulse", "tick", { i });
    const count = (kind: string, status: string) =>
      h.store.db.query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM bus_deliveries WHERE app = 'insight' AND kind = ? AND status = ?").get(kind, status)!.n;
    expect(count("stream", "pending")).toBe(cap);
    expect(count("stream", "skipped")).toBe(3);
    expect(h.store.listDeliveries({ app: "insight", status: "skipped" })[0]?.lastError).toBe(`backlog over ${cap} deliveries`);
    expect(count("http", "pending")).toBe(cap + 3);
  });

  test("a stream delivery whose event was pruned is skipped on push", () => {
    const h = harness();
    h.bus.syncApp("insight", { events: { publishes: [], consumes: [{ event: "pulse/*", kind: "stream" }] } });
    const d = h.publish("pulse", "x").deliveries[0]!;
    h.events.db.exec("DELETE FROM events");
    h.bus.subscribe("insight", () => {});
    expect(h.store.getDelivery(d.id)).toMatchObject({ status: "skipped", lastError: "event pruned before delivery" });
  });
});

describe("bus calls", () => {
  test("forwards to the capability with the caller's name and records the call", async () => {
    const h = harness([
      (url, init) => {
        expect(url).toBe("http://127.0.0.1:8985/api/research");
        expect(init.method).toBe("POST");
        const headers = new Headers(init.headers);
        expect(headers.get("x-space-caller")).toBe("portfolio");
        expect(headers.get("x-space-capability")).toBe("research");
        expect(headers.get("content-type")).toBe("application/json");
        return new Response(JSON.stringify({ verdict: "hold" }), { headers: { "content-type": "application/json" } });
      },
    ]);
    h.bus.syncApp("insight", { provides: [{ name: "research", method: "POST", path: "/api/research", timeoutMs: 5000, callers: ["portfolio"] }] });
    const r = await h.bus.call("portfolio", "insight", "research", { body: JSON.stringify({ symbol: "BTC" }), contentType: "application/json" });
    expect(r.status).toBe(200);
    expect(r.contentType).toBe("application/json");
    expect(JSON.parse(new TextDecoder().decode(r.body))).toEqual({ verdict: "hold" });
    expect(h.store.listCalls()).toEqual([expect.objectContaining({ caller: "portfolio", app: "insight", capability: "research", status: 200, ok: true })]);
    expect(h.store.callStats("insight")).toEqual([{ capability: "research", calls: 1, failures: 0, meanMs: 0 }]);
  });

  test("refuses unknown, disallowed and serviceless targets; passes the provider's errors through; records unreachable", async () => {
    const h = harness([new Error("connect ECONNREFUSED"), 500]);
    h.bus.syncApp("insight", { provides: [{ name: "research", method: "POST", path: "/api/research", timeoutMs: 5000, callers: ["portfolio"] }] });
    h.bus.syncApp("silent", { provides: [{ name: "x", method: "GET", path: "/x", timeoutMs: 5000 }] });
    await expect(h.bus.call("portfolio", "nobody", "x")).rejects.toMatchObject({ status: 404 });
    await expect(h.bus.call("portfolio", "insight", "nope")).rejects.toMatchObject({ status: 404 });
    await expect(h.bus.call("thesis", "insight", "research")).rejects.toMatchObject({ status: 403 });
    await expect(h.bus.call("portfolio", "silent", "x")).rejects.toMatchObject({ status: 503 });
    const err = await h.bus.call("portfolio", "insight", "research").catch((e) => e as CallError);
    expect(err).toBeInstanceOf(CallError);
    expect(err).toMatchObject({ status: 502 });
    const r = await h.bus.call("portfolio", "insight", "research");
    expect(r.status).toBe(500);
    expect(h.store.listCalls().map((c) => [c.status, c.ok])).toEqual([
      [500, false],
      [0, false],
    ]);
  });

  test("a body that breaks off after the headers is a failed call, still recorded", async () => {
    const broken = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("{\"partial"));
        c.error(new Error("socket closed"));
      },
    });
    const h = harness([() => new Response(broken, { status: 200 })]);
    h.bus.syncApp("insight", { provides: [{ name: "research", method: "POST", path: "/api/research", timeoutMs: 5000 }] });
    const err = await h.bus.call("portfolio", "insight", "research").catch((e) => e as CallError);
    expect(err).toBeInstanceOf(CallError);
    expect(err).toMatchObject({ status: 502, message: "answer cut off: socket closed" });
    expect(h.store.listCalls()).toEqual([expect.objectContaining({ capability: "research", status: 200, ok: false, error: "answer cut off: socket closed" })]);
  });

  test("a caller that hangs up is not a provider that timed out", async () => {
    const waiting = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const events = new Store(":memory:"), store = new BusStore(":memory:");
    const bus = new Bus({ store, events, servicePort: () => 8985, fetch: (_url, init) => waiting(init.signal!), log: () => {} });
    const provides = (name: string, timeoutMs: number) => ({ name, method: "POST" as const, path: "/x", timeoutMs });
    bus.syncApp("insight", { provides: [provides("research", 5000), provides("slow", 5)] });
    bus.syncBuiltin("space", { provides: [provides("ask", 5000), provides("slow", 5)] }, { ask: (req) => waiting(req.signal), slow: (req) => waiting(req.signal) });
    for (const [app, name] of [["insight", "research"], ["space", "ask"]] as const) {
      const caller = new AbortController();
      const answer = bus.call("portfolio", app, name, { signal: caller.signal }).catch((e) => e as CallError);
      caller.abort();
      expect(await answer).toMatchObject({ status: 499 });
      expect(store.listCalls({ app })[0]).toMatchObject({ status: 0, ok: false, error: "the caller went away" });
      expect(await bus.call("portfolio", app, "slow", { signal: new AbortController().signal }).catch((e) => e as CallError)).toMatchObject({ status: 504 });
    }
    store.close();
    events.close();
  });

  test("the catalogue lists what every app provides, publishes and consumes", () => {
    const h = harness();
    h.bus.syncApp("b", { events: { publishes: [{ name: "x" }], consumes: [{ event: "a/y", kind: "stream" }] } });
    h.bus.syncApp("a", { provides: [{ name: "y", method: "POST", path: "/y", timeoutMs: 1000 }] });
    expect(h.bus.capabilities()).toEqual([
      { app: "a", provides: [{ name: "y", method: "POST", path: "/y", timeoutMs: 1000 }], publishes: [], consumes: [] },
      { app: "b", provides: [], publishes: [{ name: "x" }], consumes: [{ event: "a/y", kind: "stream" }] },
    ]);
  });
});
