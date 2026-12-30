import { describe, expect, test } from "bun:test";
import type { Manifest } from "../manifest/manifest.ts";
import { INTERRUPTED, MAX_EVENT_REDELIVERIES, type Runner, Scheduler } from "./scheduler.ts";
import { Store } from "./store.ts";
import type { Task } from "./types.ts";

/** Fake clock plus a scripted runner; ticks are driven by hand. */
function harness(opts: { runner?: Runner; maxConcurrency?: number } = {}) {
  let t = Date.parse("2026-09-04T00:00:00Z");
  const calls: string[] = [];
  const runner: Runner = opts.runner ?? (async (task) => {
    calls.push(task.name);
    return { status: "ok", output: "fine" };
  });
  const store = new Store(":memory:");
  const s = new Scheduler({ store, now: () => t, runner, maxConcurrency: opts.maxConcurrency, log: () => {} });
  return {
    s,
    store,
    calls,
    at: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    manifest: (tasks: Manifest["tasks"], app = "demo"): Manifest => ({ app, dir: "/apps/" + app, spec: 1, status: "active", agents: [], widgets: [], tasks }),
  };
}

const every = (ms: number) => ({ kind: "every", everyMs: ms }) as const;
const cmd = (command: string) => ({ kind: "command", command }) as const;
const mt = (name: string, over: Partial<Manifest["tasks"][number]> = {}): Manifest["tasks"][number] => ({
  name,
  schedule: every(60_000),
  target: cmd("true"),
  timeoutMs: 1000,
  enabled: true,
  ...over,
});

describe("manifest sync", () => {
  test("a run gets the app's service port, and loses it when the service goes", async () => {
    const ports: (number | undefined)[] = [];
    const h = harness({ runner: async (_task, ctx) => { ports.push(ctx.port); return { status: "ok" }; } });
    h.s.syncManifest({ ...h.manifest([mt("t")]), service: { command: "bun start", port: 8080 } });
    h.s.runNow(h.store.findTask("demo", "t")!.id);
    await h.s.idle();
    h.s.syncManifest(h.manifest([mt("t")]));
    h.s.runNow(h.store.findTask("demo", "t")!.id);
    await h.s.idle();
    expect(ports).toEqual([8080, undefined]);
  });

  test("creates, updates, orphans and revives tasks idempotently", () => {
    const h = harness();
    let r = h.s.syncManifest(h.manifest([mt("a"), mt("b")]));
    expect(r.created).toEqual(["a", "b"]);
    r = h.s.syncManifest(h.manifest([mt("a"), mt("b")]));
    expect(r).toEqual({ app: "demo", created: [], updated: [], orphaned: [] });

    r = h.s.syncManifest(h.manifest([mt("a", { description: "changed" })]));
    expect(r.updated).toEqual(["a"]);
    expect(r.orphaned).toEqual(["b"]);
    const b = h.store.findTask("demo", "b")!;
    expect(b.orphaned).toBe(true);
    expect(b.state.nextRunAt).toBeUndefined();

    r = h.s.syncManifest(h.manifest([mt("a", { description: "changed" }), mt("b")]));
    expect(r.updated).toEqual(["b"]);
    expect(h.store.findTask("demo", "b")!.orphaned).toBe(false);
  });

  test("an interval task that has run before waits for its next slot when re-enabled", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("a")]));
    const a = h.store.findTask("demo", "a")!;
    h.s.runNow(a.id);
    await h.s.idle();
    h.s.patchTask(a.id, { enabled: false });
    h.advance(1_000);
    h.s.patchTask(a.id, { enabled: null });
    const task = h.store.getTask(a.id)!;
    expect(task.state.lastRunAt).toBeDefined();
    expect(task.state.nextRunAt).toBeGreaterThan(h.at());
  });

  test("operator overrides survive re-sync; schedule change resets nextRunAt", () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("a")]));
    const a = h.store.findTask("demo", "a")!;
    h.s.patchTask(a.id, { enabled: false });
    h.s.syncManifest(h.manifest([mt("a", { timeoutMs: 5000 })]));
    const after = h.store.getTask(a.id)!;
    expect(after.timeoutMs).toBe(5000);
    expect(after.overrides.enabled).toBe(false);
    expect(after.enabled).toBe(true);
    expect(after.state.nextRunAt).toBeUndefined();

    h.s.patchTask(a.id, { enabled: null });
    expect(h.store.getTask(a.id)!.state.nextRunAt).toBe(h.at());

    h.advance(10_000);
    h.s.syncManifest(h.manifest([mt("a", { schedule: every(5_000), timeoutMs: 5000 })]));
    const rescheduled = h.store.getTask(a.id)!;
    expect(rescheduled.schedule).toEqual({ kind: "every", everyMs: 5_000, anchorMs: h.at() });
    expect(rescheduled.state.nextRunAt).toBe(h.at());
  });
});

describe("tick and run", () => {
  test("interval task runs immediately on first sync, then on its interval", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("a")]));
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual(["a"]);
    const t1 = h.store.findTask("demo", "a")!;
    expect(t1.state.lastStatus).toBe("ok");
    expect(t1.state.nextRunAt).toBe(h.at() + 60_000);
    expect(h.store.listRuns(t1.id)).toHaveLength(1);

    h.advance(30_000);
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual(["a"]);

    h.advance(30_000);
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual(["a", "a"]);
  });

  test("cron task waits for its natural moment", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("c", { schedule: { kind: "cron", expr: "30 0 * * *" } })]));
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual([]);
    h.advance(30 * 60_000);
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual(["c"]);
    expect(h.store.findTask("demo", "c")!.state.nextRunAt).toBe(h.at() + 24 * 3_600_000);
  });

  test("errors back off and reset on success", async () => {
    let fail = true;
    const h = harness({
      runner: async () => (fail ? { status: "error", error: "boom" } : { status: "ok" }),
    });
    h.s.syncManifest(h.manifest([mt("e", { schedule: every(1000) })]));
    await h.s.tick();
    await h.s.idle();
    let e = h.store.findTask("demo", "e")!;
    expect(e.state.consecutiveErrors).toBe(1);
    expect(e.state.lastError).toBe("boom");
    expect(e.state.nextRunAt).toBe(h.at() + 30_000);

    h.advance(30_000);
    await h.s.tick();
    await h.s.idle();
    e = h.store.findTask("demo", "e")!;
    expect(e.state.consecutiveErrors).toBe(2);
    expect(e.state.nextRunAt).toBe(h.at() + 60_000);

    fail = false;
    h.advance(60_000);
    await h.s.tick();
    await h.s.idle();
    e = h.store.findTask("demo", "e")!;
    expect(e.state.consecutiveErrors).toBe(0);
    expect(e.state.lastStatus).toBe("ok");
    expect(e.state.nextRunAt).toBe(h.at() + 1000);
    expect(h.store.listRuns(e.id).map((r) => r.status)).toEqual(["ok", "error", "error"]);
  });

  test("a running task is never launched twice and the concurrency limit holds", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const started: string[] = [];
    const h = harness({
      maxConcurrency: 1,
      runner: async (task) => {
        started.push(task.name);
        await gate;
        return { status: "ok" };
      },
    });
    h.s.syncManifest(h.manifest([mt("x", { schedule: every(1000) }), mt("y", { schedule: every(1000) })]));
    await h.s.tick();
    expect(started).toEqual(["x"]);
    await h.s.tick();
    await h.s.tick();
    expect(started).toEqual(["x"]);
    expect(h.s.runNow(h.store.findTask("demo", "x")!.id)).toBe(false);

    release();
    await h.s.idle();
    // finishing x re-ticks and picks up y with the freed slot
    expect(started).toEqual(["x", "y"]);
  });

  test("timeout aborts the run and records an error", async () => {
    const h = harness({
      runner: (_task, ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve({ status: "error", error: "timed out" }));
        }),
    });
    h.s.syncManifest(h.manifest([mt("slow", { timeoutMs: 20 })]));
    await h.s.tick();
    await h.s.idle();
    const slow = h.store.findTask("demo", "slow")!;
    expect(slow.state.lastStatus).toBe("error");
    expect(slow.state.lastError).toBe("timed out");
  });

  test("runNow forces a disabled task and start clears stale markers", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("d", { enabled: false })]));
    const d = h.store.findTask("demo", "d")!;
    expect(d.state.nextRunAt).toBeUndefined();
    expect(h.s.runNow(d.id)).toBe(true);
    await h.s.idle();
    expect(h.calls).toEqual(["d"]);

    // simulate a crash mid-run
    const crashed = h.store.getTask(d.id)!;
    crashed.state.runningAt = h.at();
    h.store.saveState(crashed.id, crashed.state, h.at());
    const s2 = new Scheduler({ store: h.store, now: h.at, runner: async () => ({ status: "ok" }), log: () => {} });
    await s2.start();
    expect(h.store.getTask(d.id)!.state.runningAt).toBeUndefined();
    s2.stop();
  });

  test("one-shot task runs once and then has no next run", async () => {
    const h = harness();
    const at = new Date(h.at() + 5000).toISOString();
    const task = h.s.addTask({ app: "demo", name: "once", schedule: { kind: "at", at }, target: cmd("true") });
    expect(task.source).toBe("api");
    expect(task.state.nextRunAt).toBe(h.at() + 5000);
    h.advance(5000);
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual(["once"]);
    expect(h.store.getTask(task.id)!.state.nextRunAt).toBeUndefined();
    expect(h.s.removeTask(task.id)).toBe(true);
  });

  test("a failed one-shot is tried again after the backoff, five times in all; a success or a run by hand ends it", async () => {
    let fail = true;
    const h = harness({ runner: async () => (fail ? { status: "error", error: "refused" } : { status: "ok" }) });
    const add = (name: string) => h.s.addTask({ app: "demo", name, schedule: { kind: "at", at: new Date(h.at() + 1000).toISOString() }, target: cmd("true") }).id;
    const state = (id: string) => h.store.getTask(id)!.state;
    const step = async (ms: number) => { h.advance(ms); await h.s.tick(); await h.s.idle(); };

    const lost = add("lost");
    await step(1000);
    for (const wait of [30_000, 60_000, 5 * 60_000, 15 * 60_000]) {
      expect(state(lost).nextRunAt).toBe(h.at() + wait);
      await step(wait);
    }
    expect(state(lost)).toMatchObject({ consecutiveErrors: 5, lastStatus: "error" });
    expect(state(lost).nextRunAt).toBeUndefined();
    // Given up: a run by hand is one run.
    h.s.runNow(lost);
    await h.s.idle();
    expect(state(lost).nextRunAt).toBeUndefined();

    const late = add("late");
    const byHand = add("by-hand");
    await step(1000);
    fail = false;
    h.s.runNow(byHand);
    await h.s.idle();
    expect(state(byHand).nextRunAt).toBeUndefined();
    await step(30_000);
    expect(state(late)).toMatchObject({ consecutiveErrors: 0, lastStatus: "ok" });
    expect(state(late).nextRunAt).toBeUndefined();
    expect(h.store.listRuns(byHand)).toHaveLength(2);
  });

  test("a one-shot whose time is past is refused, but for a manifest's", () => {
    const h = harness();
    const past = { kind: "at", at: new Date(h.at() - 1000).toISOString() } as const;
    expect(() => h.s.addTask({ app: "demo", name: "past", schedule: past, target: cmd("true") })).toThrow(/time is past/);
    expect(h.s.syncManifest(h.manifest([mt("old", { schedule: past })])).created).toEqual(["old"]);
    const soon = h.s.addTask({ app: "demo", name: "soon", schedule: { kind: "at", at: new Date(h.at() + 1000).toISOString() }, target: cmd("true") });
    expect(() => h.s.patchTask(soon.id, { schedule: past })).toThrow(/time is past/);
    // The same time sent along with another change is not a new one.
    h.advance(2000);
    expect(h.s.patchTask(soon.id, { schedule: soon.schedule, enabled: false }).enabled).toBe(false);
  });

  test("a slot that comes due during a run started by hand or by an event still runs, once", async () => {
    let end: () => void = () => {};
    const triggers: string[] = [];
    const h = harness({ runner: (task, ctx) => { triggers.push(`${task.name} ${ctx.trigger}`); return new Promise((resolve) => { end = () => resolve({ status: "ok" }); }); } });
    const nine = h.at() + 9 * 3_600_000;
    const daily = h.s.addTask({ app: "demo", name: "daily", schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, target: cmd("true"), triggers: [{ event: "feed/item" }] });
    const once = h.s.addTask({ app: "demo", name: "once", schedule: { kind: "at", at: new Date(nine).toISOString() }, target: cmd("true") });
    const spans = async (start: () => void, id: string) => {
      start();
      await Bun.sleep(0);
      h.advance(6 * 60_000);
      end();
      await Bun.sleep(0);
      expect(h.store.getTask(id)!.state.runningTrigger).toBe("schedule");
      end();
      await h.s.idle();
    };
    h.advance(9 * 3_600_000 - 5 * 60_000);
    h.s.patchTask(once.id, { enabled: false });
    await spans(() => h.s.runNow(daily.id), daily.id);
    expect(h.store.getTask(daily.id)!.state.nextRunAt).toBe(nine + 86_400_000);

    h.advance(86_400_000 - 6 * 60_000);
    await spans(() => h.s.publish({ app: "feed", name: "item" }), daily.id);
    expect(h.store.getTask(daily.id)!.state.nextRunAt).toBe(nine + 2 * 86_400_000);

    h.s.patchTask(once.id, { enabled: true, schedule: { kind: "at", at: new Date(h.at() + 5 * 60_000).toISOString() } });
    await spans(() => h.s.runNow(once.id), once.id);
    expect(h.store.getTask(once.id)!.state.nextRunAt).toBeUndefined();
    expect(triggers).toEqual(["daily manual", "daily schedule", "daily event", "daily schedule", "once manual", "once schedule"]);
  });

  test("manifest tasks cannot be removed through the API unless orphaned", () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("m")]));
    const m = h.store.findTask("demo", "m")!;
    expect(() => h.s.removeTask(m.id)).toThrow(/space.yaml/);
    h.s.syncManifest(h.manifest([]));
    expect(h.s.removeTask(m.id)).toBe(true);
  });

  test("deleting a task stops its run and frees the slot", async () => {
    let stopped = 0;
    const h = harness({ maxConcurrency: 1, runner: (_task, ctx) => new Promise((resolve) => ctx.signal.addEventListener("abort", () => { stopped++; resolve({ status: "error", error: "timed out" }); })) });
    const task = h.s.addTask({ app: "demo", name: "long", schedule: every(60_000), target: cmd("true") });
    h.s.runNow(task.id);
    await Bun.sleep(0);
    expect(h.s.removeTask(task.id)).toBe(true);
    await h.s.idle();
    expect(stopped).toBe(1);
    expect(h.s.running()).toEqual([]);
    expect(h.store.listRuns(task.id)).toEqual([]);
  });

  test("runner exceptions become error runs", async () => {
    const h = harness({
      runner: async () => {
        throw new Error("kaboom");
      },
    });
    h.s.syncManifest(h.manifest([mt("k")]));
    await h.s.tick();
    await h.s.idle();
    const k: Task = h.store.findTask("demo", "k")!;
    expect(k.state.lastStatus).toBe("error");
    expect(k.state.lastError).toBe("kaboom");
  });
});

describe("events", () => {
  const manual = { kind: "manual" } as const;
  const trig = (event: string, over: Partial<{ debounceMs: number; maxWaitMs: number; filter: Record<string, string | string[]> }> = {}) => ({ event, ...over });

  test("a trigger-only task has no clock and runs when a matching event is published", async () => {
    const seen: { name: string; trigger?: string; events?: string[] }[] = [];
    const h = harness({
      runner: async (task, ctx) => {
        seen.push({ name: task.name, trigger: ctx.trigger, events: ctx.events?.map((e) => e.name) });
        return { status: "ok" };
      },
    });
    h.s.syncManifest(h.manifest([mt("curate", { schedule: manual, triggers: [trig("feed/item.added", { filter: { channel: ["a", "b"] } })] })]));
    const task = h.store.findTask("demo", "curate")!;
    expect(task.state.nextRunAt).toBeUndefined();
    expect(task.triggers).toEqual([{ event: "feed/item.added", filter: { channel: ["a", "b"] } }]);

    expect(h.s.publish({ app: "feed", name: "item.added", data: { channel: "z" } }).matched).toEqual([]);
    expect(h.s.publish({ app: "other", name: "item.added", data: { channel: "a" } }).matched).toEqual([]);
    const { event, matched } = h.s.publish({ app: "feed", name: "item.added", data: { channel: "a" } });
    expect(matched.map((t) => t.name)).toEqual(["curate"]);
    await h.s.idle();
    expect(seen).toEqual([{ name: "curate", trigger: "event", events: ["feed/item.added"] }]);
    const run = h.store.listRuns(task.id)[0]!;
    expect(run.trigger).toBe("event");
    expect(run.eventIds).toEqual([event.id]);
    expect(h.store.getTask(task.id)!.state.pending).toBeUndefined();
    expect(h.store.getTask(task.id)!.state.nextRunAt).toBeUndefined();
  });

  test("debounce coalesces a burst into one run after the quiet period", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("t", { schedule: manual, triggers: [trig("feed/*", { debounceMs: 5000 })] })]));
    h.s.publish({ app: "feed", name: "a" });
    h.advance(3000);
    h.s.publish({ app: "feed", name: "b" });
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual([]);
    const pending = h.store.findTask("demo", "t")!.state.pending!;
    expect(pending.eventIds).toHaveLength(2);
    expect(pending.dueAt).toBe(h.at() + 5000);
    h.advance(5000);
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual(["t"]);
    expect(h.store.listRuns(h.store.findTask("demo", "t")!.id)[0]!.eventIds).toHaveLength(2);
  });

  test("a steady stream cannot postpone the run past the max wait (default: twice the debounce)", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("t", { schedule: manual, triggers: [trig("feed/*", { debounceMs: 5000 })] })]));
    const first = h.at();
    // An event every 2 s keeps the 5 s quiet period from ever passing.
    for (let i = 0; i < 4; i++) {
      h.s.publish({ app: "feed", name: `e${i}` });
      h.advance(2000);
      await h.s.tick();
      await h.s.idle();
    }
    expect(h.calls).toEqual([]);
    expect(h.store.findTask("demo", "t")!.state.pending).toMatchObject({ dueAt: first + 10_000, deadlineAt: first + 10_000 });
    h.advance(1000); // 9 s after the first event: not yet
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual([]);
    h.advance(1000); // 10 s after the first event; the last event's quiet period alone would say 11 s
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual(["t"]);
    expect(h.store.listRuns(h.store.findTask("demo", "t")!.id)[0]!.eventIds).toHaveLength(4);
    // The next burst starts a new deadline.
    h.s.publish({ app: "feed", name: "later" });
    expect(h.store.findTask("demo", "t")!.state.pending).toMatchObject({ dueAt: h.at() + 5000, deadlineAt: h.at() + 10_000 });
  });

  test("an explicit max wait replaces the default", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("t", { schedule: manual, triggers: [trig("feed/*", { debounceMs: 5000, maxWaitMs: 7000 })] })]));
    const first = h.at();
    h.s.publish({ app: "feed", name: "a" });
    h.advance(4000);
    h.s.publish({ app: "feed", name: "b" });
    expect(h.store.findTask("demo", "t")!.state.pending).toMatchObject({ dueAt: first + 7000, deadlineAt: first + 7000 });
    h.advance(3000);
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual(["t"]);
  });

  test("events during a run queue one more run, and a clock run takes pending events along", async () => {
    let release: () => void = () => {};
    let gate = new Promise<void>((r) => (release = r));
    const runs: { trigger?: string; n: number }[] = [];
    const h = harness({
      runner: async (_task, ctx) => {
        runs.push({ trigger: ctx.trigger, n: ctx.events?.length ?? 0 });
        await gate;
        return { status: "ok" };
      },
    });
    // A long debounce: events alone would not start a run before the clock does.
    h.s.syncManifest(h.manifest([mt("t", { schedule: every(60_000), triggers: [trig("feed/*", { debounceMs: 120_000 })] })]));
    await h.s.tick(); // first interval run, right away
    expect(runs).toEqual([{ trigger: "schedule", n: 0 }]);
    h.s.publish({ app: "feed", name: "a" });
    h.s.publish({ app: "feed", name: "b" });
    await h.s.tick();
    expect(runs).toHaveLength(1); // still running: not launched again
    release();
    await h.s.idle();
    expect(runs).toHaveLength(1); // the events wait for their quiet period
    h.advance(120_000);
    gate = new Promise<void>((r) => (release = r));
    await h.s.tick();
    expect(runs).toHaveLength(2); // the interval is due too; the run is the clock's and carries both events
    expect(runs[1]).toEqual({ trigger: "schedule", n: 2 });
    release();
    await h.s.idle();
    expect(h.store.listRuns(h.store.findTask("demo", "t")!.id)[0]).toMatchObject({ trigger: "schedule", eventIds: [expect.any(Number), expect.any(Number)] });

    // Neither due: an event inside its quiet period, the interval half way. Nothing starts.
    h.s.publish({ app: "feed", name: "c" });
    h.advance(30_000);
    await h.s.tick();
    await h.s.idle();
    expect(runs).toHaveLength(2);
    expect(h.store.findTask("demo", "t")!.state.pending?.eventIds).toHaveLength(1);
  });

  test("disabled and orphaned tasks are not queued; disabling drops pending events", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("t", { schedule: manual, triggers: [trig("feed/*", { debounceMs: 1000 })] })]));
    const id = h.store.findTask("demo", "t")!.id;
    h.s.publish({ app: "feed", name: "a" });
    expect(h.store.getTask(id)!.state.pending?.eventIds).toHaveLength(1);
    h.s.patchTask(id, { enabled: false });
    expect(h.store.getTask(id)!.state.pending).toBeUndefined();
    expect(h.s.publish({ app: "feed", name: "b" }).matched).toEqual([]);
    h.s.patchTask(id, { enabled: null });
    h.s.syncManifest(h.manifest([]));
    expect(h.s.publish({ app: "feed", name: "c" }).matched).toEqual([]);
    h.advance(2000);
    await h.s.tick();
    await h.s.idle();
    expect(h.calls).toEqual([]);
  });

  test("manifest sync updates triggers and rejects a task with neither clock nor triggers", () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("t", { schedule: manual, triggers: [trig("feed/a")] })]));
    const r = h.s.syncManifest(h.manifest([mt("t", { schedule: manual, triggers: [trig("feed/b")] })]));
    expect(r.updated).toEqual(["t"]);
    expect(h.store.findTask("demo", "t")!.triggers).toEqual([{ event: "feed/b" }]);
    expect(() => h.s.syncManifest(h.manifest([mt("u", { schedule: manual })]))).toThrow(/neither a schedule nor triggers/);
    expect(() => h.s.addTask({ app: "demo", name: "v", schedule: manual, target: cmd("true"), triggers: [{ event: "bad" }] })).toThrow(/expected <app>\/<event>/);
  });
});

describe("built-in apps", () => {
  test("forget leaves a built-in app's tasks alone", () => {
    const h = harness();
    h.s.syncBuiltin(h.manifest([{ name: "backup", schedule: every(60_000), target: cmd("true"), timeoutMs: 1000, enabled: true }], "space"));
    h.s.syncManifest(h.manifest([{ name: "job", schedule: every(60_000), target: cmd("true"), timeoutMs: 1000, enabled: true }]));
    expect(h.s.forget("space")).toBeUndefined();
    expect(h.s.forget("demo")?.orphaned).toEqual(["job"]);
    expect(h.store.findTask("space", "backup")?.orphaned).toBe(false);
    expect(h.s.apps()).toEqual(["space"]);
    expect(h.s.isBuiltin("space")).toBe(true);
  });

  test("a leftover (tasks in the store, no sync since the restart) is listed and can be forgotten", () => {
    const h = harness();
    h.s.syncBuiltin(h.manifest([{ name: "backup", schedule: every(60_000), target: cmd("true"), timeoutMs: 1000, enabled: true }], "space"));
    h.s.syncManifest(h.manifest([{ name: "job", schedule: every(60_000), target: cmd("true"), timeoutMs: 1000, enabled: true }], "ghost"));
    h.s.syncManifest(h.manifest([{ name: "job", schedule: every(60_000), target: cmd("true"), timeoutMs: 1000, enabled: true }], "kept"));
    // ai-space restarts; the directories of ghost are gone, so boot syncs only kept (and the built-in).
    const again = new Scheduler({ store: h.store, now: h.at, runner: async () => ({ status: "ok" }), log: () => {} });
    again.syncBuiltin(h.manifest([{ name: "backup", schedule: every(60_000), target: cmd("true"), timeoutMs: 1000, enabled: true }], "space"));
    again.syncManifest(h.manifest([{ name: "job", schedule: every(60_000), target: cmd("true"), timeoutMs: 1000, enabled: true }], "kept"));
    expect(again.apps()).toEqual(["kept", "space"]);
    expect(again.leftovers()).toEqual(["ghost"]);
    expect(again.forget("ghost")?.orphaned).toEqual(["job"]);
    expect(h.store.findTask("ghost", "job")?.orphaned).toBe(true);
    expect(again.leftovers()).toEqual([]);
    expect(again.forget("ghost")).toBeUndefined();
    expect(again.forget("never-seen")).toBeUndefined();
    expect(h.store.findTask("kept", "job")?.orphaned).toBe(false);
  });
});

describe("the API tasks of an app that leaves", () => {
  const api = (h: ReturnType<typeof harness>, app: string, name = "extra", over: Partial<Parameters<Scheduler["addTask"]>[0]> = {}) => h.s.addTask({ app, name, schedule: every(60_000), target: cmd("true"), ...over });

  test("they stop with the app's own tasks, keep their history, and leave other apps' alone", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("job")]));
    h.s.syncManifest(h.manifest([], "kept"));
    const extra = api(h, "demo", "extra", { triggers: [{ event: "kept/news" }] });
    const other = api(h, "kept", "other"), loose = api(h, "reminders", "loose");
    await h.s.tick();
    await h.s.idle();
    expect(h.store.listRuns(extra.id, 10)).toHaveLength(1);

    expect(h.s.forget("demo")?.orphaned).toEqual(["job", "extra"]);
    h.calls.length = 0;
    h.advance(3_600_000);
    expect(h.s.publish({ app: "kept", name: "kept/news" }).matched).toEqual([]);
    await h.s.tick();
    await h.s.idle();
    expect([...new Set(h.calls)].sort()).toEqual(["loose", "other"]);
    expect(h.store.getTask(extra.id)).toMatchObject({ orphaned: true, source: "api" });
    expect(h.store.getTask(extra.id)?.state.nextRunAt).toBeUndefined();
    expect(h.store.listRuns(extra.id, 10)).toHaveLength(1);
    expect([other, loose].map((t) => h.store.getTask(t.id)?.orphaned)).toEqual([false, false]);
    // Nor by hand: without its app's directory a command would run in the Server's own.
    h.calls.length = 0;
    expect(() => h.s.runNow(extra.id)).toThrow("demo/extra is orphaned: its app was uninstalled");
    expect(() => h.s.runNow(h.store.findTask("demo", "job")!.id)).toThrow("demo/job is orphaned");
    await h.s.idle();
    expect(h.calls).toEqual([]);
    expect(h.s.removeTask(extra.id)).toBe(true);
  });

  test("they run again when the app is back, as they were; not while it is paused", () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("job")]));
    const on = api(h, "demo", "on"), off = api(h, "demo", "off", { enabled: false });
    const once = api(h, "demo", "once", { schedule: { kind: "at", at: new Date(h.at() + 60_000).toISOString() } });
    h.s.forget("demo");
    h.advance(3_600_000);
    h.s.syncManifest(Scheduler.schedulable({ ...h.manifest([mt("job")]), status: "paused" }));
    expect(h.store.getTask(on.id)?.orphaned).toBe(true);

    expect(h.s.syncManifest(h.manifest([mt("job")])).updated).toEqual(["job", "off", "on", "once"]);
    expect(h.store.getTask(on.id)?.state.nextRunAt).toBeDefined();
    expect(h.store.getTask(off.id)).toMatchObject({ orphaned: false, enabled: false });
    // A one-shot whose moment passed meanwhile is not made up for.
    expect(h.store.getTask(once.id)?.state.nextRunAt).toBeUndefined();
    expect(h.s.syncManifest(h.manifest([mt("job")])).updated).toEqual([]);
  });

  test("after a restart: an app that left is told from a name that was never an app", () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("job")], "ghost"));
    const extra = api(h, "ghost"), loose = api(h, "reminders", "loose");
    // As an uninstall left it before API tasks stopped too: only the manifest task is orphaned.
    h.s.syncManifest(h.manifest([], "ghost"));
    const again = new Scheduler({ store: h.store, now: h.at, runner: async () => ({ status: "ok" }), log: () => {} });
    expect(again.leftovers()).toEqual(["ghost"]);
    expect(again.forget("ghost")?.orphaned).toEqual(["extra"]);
    expect(h.store.getTask(extra.id)?.orphaned).toBe(true);
    expect(h.store.getTask(loose.id)?.orphaned).toBe(false);
    expect(again.leftovers()).toEqual([]);
  });
});

describe("event redelivery", () => {
  test("a failed run's events are queued again after the backoff, ahead of newer ones, then dropped after too many failures", async () => {
    let fail = true;
    const seen: number[][] = [];
    const h = harness({
      runner: async (_task, ctx) => {
        seen.push((ctx.events ?? []).map((e) => e.id));
        return fail ? { status: "error", error: "boom" } : { status: "ok" };
      },
    });
    h.s.syncManifest(h.manifest([mt("consume", { schedule: { kind: "manual" }, triggers: [{ event: "feed/x" }] })]));
    const a = h.s.publish({ app: "feed", name: "x" }).event;
    await h.s.tick();
    await h.s.idle();
    expect(seen).toEqual([[a.id]]);
    let task = h.store.findTask("demo", "consume")!;
    expect(task.state.pending).toEqual({ eventIds: [a.id], dueAt: h.at() + 30_000, deadlineAt: h.at() + 30_000, attempt: 1 });

    // A newer event joins behind the redelivered one; nothing runs before the backoff has passed.
    const b = h.s.publish({ app: "feed", name: "x" }).event;
    await h.s.tick();
    await h.s.idle();
    expect(seen).toHaveLength(1);
    h.advance(30_000);
    await h.s.tick();
    await h.s.idle();
    expect(seen[1]).toEqual([a.id, b.id]);
    task = h.store.findTask("demo", "consume")!;
    expect(task.state.pending?.attempt).toBe(2);

    // Success ends it: nothing pending, and the run carried both events.
    fail = false;
    h.advance(60_000);
    await h.s.tick();
    await h.s.idle();
    expect(seen[2]).toEqual([a.id, b.id]);
    expect(h.store.findTask("demo", "consume")!.state.pending).toBeUndefined();
    expect(h.store.listRuns(task.id)[0]).toMatchObject({ status: "ok", eventIds: [a.id, b.id] });
  });

  test("events are dropped once they rode through MAX_EVENT_REDELIVERIES failed runs", async () => {
    const h = harness({ runner: async () => ({ status: "error", error: "boom" }) });
    h.s.syncManifest(h.manifest([mt("consume", { schedule: { kind: "manual" }, triggers: [{ event: "feed/x" }] })]));
    h.s.publish({ app: "feed", name: "x" });
    for (let i = 0; i < MAX_EVENT_REDELIVERIES; i++) {
      await h.s.tick();
      await h.s.idle();
      h.advance(3_600_000);
    }
    const task = h.store.findTask("demo", "consume")!;
    expect(task.state.pending).toBeUndefined();
    expect(h.store.listRuns(task.id)).toHaveLength(MAX_EVENT_REDELIVERIES);
  });

  test("onPublish sees every stored event", () => {
    const got: string[] = [];
    const store = new Store(":memory:");
    const s = new Scheduler({ store, log: () => {}, onPublish: (e) => got.push(e.name) });
    s.publish({ app: "feed", name: "x" });
    expect(got).toEqual(["feed/x"]);
  });
});

describe("shutdown", () => {
  test("drain waits for the run in flight and records it", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({ runner: async () => (await gate, { status: "ok", output: "done" }) });
    h.s.syncManifest(h.manifest([mt("a")]));
    await h.s.start();
    const task = h.store.findTask("demo", "a")!;
    expect(task.state.runningAt).toBeDefined();

    const drained = h.s.drain(2000);
    release();
    expect(await drained).toEqual({ finished: 1, aborted: 0 });
    expect(h.store.listRuns(task.id)[0]!.status).toBe("ok");
  });

  test("a run still going when the grace is over is aborted, not lost", async () => {
    const h = harness({
      runner: (_task, ctx) =>
        new Promise((resolve) => {
          // What runTarget reports for any abort.
          ctx.signal.addEventListener("abort", () => resolve({ status: "error", error: "timed out" }));
        }),
    });
    h.s.syncManifest(h.manifest([mt("a")]));
    await h.s.start();
    const task = h.store.findTask("demo", "a")!;

    expect(await h.s.drain(10)).toEqual({ finished: 0, aborted: 1 });
    const run = h.store.listRuns(task.id)[0]!;
    expect(run.status).toBe("error");
    expect(run.error).toBe(INTERRUPTED);
    const after = h.store.getTask(task.id)!;
    expect(after.state.runningAt).toBeUndefined();
    expect(after.state.consecutiveErrors).toBe(0);
  });

  test("a run the drain aborts keeps its slot, so the task is due again at boot; a plain error still backs off", async () => {
    const h = harness({
      runner: (_task, ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve({ status: "error", error: "timed out" }));
        }),
    });
    h.s.syncManifest(h.manifest([mt("daily", { schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" } })]));
    const task = h.store.findTask("demo", "daily")!;
    const slot = Date.parse("2026-09-04T03:00:00Z");
    task.state.nextRunAt = slot;
    h.store.saveState(task.id, task.state, h.at());
    h.advance(slot + 7 * 60_000 - h.at()); // 03:07
    await h.s.start();
    expect(h.s.running()).toHaveLength(1);
    await h.s.drain(10);
    expect(h.store.getTask(task.id)!.state.nextRunAt).toBe(slot);

    const failing = harness({ runner: async () => ({ status: "error", error: "boom" }) });
    failing.s.syncManifest(failing.manifest([mt("often", { schedule: every(10_000) })]));
    const t2 = failing.store.findTask("demo", "often")!;
    failing.s.runNow(t2.id);
    await failing.s.idle();
    expect(failing.store.getTask(t2.id)!.state.nextRunAt).toBe(failing.at() + 30_000);
    expect(failing.store.getTask(t2.id)!.state.consecutiveErrors).toBe(1);
  });

  test("a run ending during the drain does not start the tasks that came due meanwhile", async () => {
    const h = harness({
      maxConcurrency: 1,
      runner: (task, ctx) =>
        new Promise((resolve) => {
          h.calls.push(task.name);
          ctx.signal.addEventListener("abort", () => resolve({ status: "error", error: "timed out" }));
        }),
    });
    h.s.syncManifest(h.manifest([mt("a"), mt("b")]));
    await h.s.start();
    expect(h.calls).toEqual(["a"]);

    expect(await h.s.drain(10)).toEqual({ finished: 0, aborted: 1 });
    await h.s.tick();
    expect(h.calls).toEqual(["a"]);
    expect(h.s.running()).toEqual([]);
    expect(h.store.findTask("demo", "b")!.state.runningAt).toBeUndefined();
  });

  test("a run the process never finished is recorded as interrupted on the next start", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("a", { enabled: false })]));
    const task = h.store.findTask("demo", "a")!;
    task.state.runningAt = h.at() - 5_000;
    task.state.runningTrigger = "manual";
    h.store.saveState(task.id, task.state, h.at());

    await h.s.start();
    const after = h.store.getTask(task.id)!;
    expect(after.state.runningAt).toBeUndefined();
    expect(after.state.lastStatus).toBe("error");
    expect(after.state.lastDurationMs).toBe(5_000);
    const run = h.store.listRuns(task.id)[0]!;
    expect(run.trigger).toBe("manual");
    expect(run.error).toContain("interrupted");
    // The run failed, but the task did not: no backoff on top of the next schedule.
    expect(after.state.consecutiveErrors).toBe(0);
  });

  test("a run cut off by restart after restart counts as failed at the third time: it backs off and is told of", async () => {
    for (const how of ["killed", "drained"] as const) {
      const h = harness();
      const four = { schedule: { kind: "cron", expr: "0 4 * * *", tz: "UTC" } } as const;
      h.s.syncManifest(h.manifest([mt("a", four)]));
      const slot = Date.parse("2026-09-04T04:00:00Z");
      h.advance(4 * 3_600_000);
      let runs = 0;
      const errors: number[] = [];
      let hang = true;
      const process = async () => {
        const s = new Scheduler({
          store: h.store, now: h.at, log: () => {}, onFinish: ({ task }) => void errors.push(task.state.consecutiveErrors),
          runner: (_t, ctx) => (runs++, hang ? new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve({ status: "error", error: "aborted" }))) : Promise.resolve({ status: "ok" })),
        });
        s.syncManifest(h.manifest([mt("a", four)]));
        await s.start();
        await Bun.sleep(0);
        return s;
      };
      const state = () => h.store.findTask("demo", "a")!.state;
      const restart = async () => {
        const s = await process();
        h.advance(1_000);
        if (how === "drained") await s.drain(0);
        else s.stop();
      };
      // Once or twice: at once again, as after any deploy.
      await restart();
      await restart();
      await restart();
      expect([runs, state().nextRunAt]).toEqual(how === "drained" ? [3, Date.parse("2026-09-05T04:00:00Z")] : [3, slot]);
      // The third time it is a failure like others: the next start leaves it until its next slot, the streak is 3 and is told of.
      const last = await process();
      expect([runs, state().nextRunAt, state().consecutiveErrors]).toEqual([3, Date.parse("2026-09-05T04:00:00Z"), 3]);
      expect(errors).toEqual([0, 0, 3]);
      last.stop();
      // The next slot starts a new count, and a run that went well clears the streak.
      h.advance(24 * 3_600_000);
      await restart();
      hang = false;
      const well = await process();
      await well.idle();
      expect([runs, state().consecutiveErrors, state().interrupted]).toEqual([5, 0, undefined]);
      well.stop();
    }
  });

  test("a one-shot cut off again and again is tried after the backoff; a run by hand is not counted", async () => {
    const h = harness();
    h.s.syncManifest(h.manifest([mt("once", { schedule: { kind: "at", at: "2026-09-04T01:00:00Z" } }), mt("day", { schedule: { kind: "cron", expr: "0 4 * * *", tz: "UTC" } })]));
    h.advance(3_600_000);
    const day = () => h.store.findTask("demo", "day")!;
    const start = async () => {
      const s = new Scheduler({ store: h.store, now: h.at, log: () => {}, runner: () => new Promise(() => {}) });
      await s.start();
      return s;
    };
    for (let i = 0; i < 3; i++) {
      const s = await start();
      s.runNow(day().id);
      s.stop();
    }
    (await start()).stop();
    const once = h.store.findTask("demo", "once")!.state;
    expect([once.consecutiveErrors, once.nextRunAt, once.runningAt]).toEqual([3, h.at() + 5 * 60_000, undefined]);
    expect([day().state.consecutiveErrors, day().state.nextRunAt]).toEqual([0, Date.parse("2026-09-04T04:00:00Z")]);
  });

  test("events a killed run carried are delivered again by the next process, ahead of newer ones", async () => {
    // The first process starts the run and dies without finishing it.
    const h = harness({ runner: () => new Promise(() => {}) });
    h.s.syncManifest(h.manifest([mt("consume", { schedule: { kind: "manual" }, triggers: [{ event: "feed/x" }] })]));
    const a = h.s.publish({ app: "feed", name: "x" }).event;
    await h.s.tick();
    expect(h.s.running()).toHaveLength(1);
    const b = h.s.publish({ app: "feed", name: "x" }).event; // queued behind the run in flight
    h.s.stop();

    const seen: number[][] = [];
    const next = new Scheduler({ store: h.store, now: h.at, log: () => {}, runner: async (_t, ctx) => (seen.push((ctx.events ?? []).map((e) => e.id)), { status: "ok" }) });
    next.syncManifest(h.manifest([mt("consume", { schedule: { kind: "manual" }, triggers: [{ event: "feed/x" }] })]));
    await next.start();
    await next.idle();
    expect(seen).toEqual([[a.id, b.id]]);
    const runs = h.store.listRuns(h.store.findTask("demo", "consume")!.id);
    expect(runs.map((r) => [r.error ?? "ok", r.eventIds])).toEqual([["ok", [a.id, b.id]], [INTERRUPTED, [a.id]]]);
    expect(h.store.findTask("demo", "consume")!.state.runningEvents).toBeUndefined();
    next.stop();
  });
});

describe("task model overrides", () => {
  test("survive sync, restore defaults and apply to scheduled and manual runs", async () => {
    const seen: (string | undefined)[] = [];
    const h = harness({ runner: async (task) => { seen.push(task.target.model); return { status: "ok" }; } });
    const manifest = h.manifest([mt("ai", { target: { kind: "command", command: "true", model: "codex/junior" } })]);
    h.s.syncManifest(manifest);
    const task = h.store.findTask("demo", "ai")!;
    h.s.patchTask(task.id, { model: "codex/intermediate" });
    h.s.syncManifest(manifest);
    expect(h.store.getTask(task.id)!.overrides.model).toBe("codex/intermediate");
    await h.s.tick(); await h.s.idle();
    expect(seen).toEqual(["codex/intermediate"]);
    h.s.patchTask(task.id, { model: null });
    expect(h.s.runNow(task.id)).toBe(true); await h.s.idle();
    expect(seen).toEqual(["codex/intermediate", "codex/junior"]);
    expect(h.store.getTask(task.id)!.target.model).toBe("codex/junior");
    h.s.stop(); h.store.close();
  });
  test("an in-flight run retains its selection; unsupported tasks reject overrides", async () => {
    let finish!: () => void;
    let running: Task | undefined;
    const h = harness({ runner: async (task) => { running = task; await new Promise<void>((r) => { finish = r; }); return { status: "ok" }; } });
    const task = h.s.addTask({ app: "demo", name: "ai", schedule: every(60_000), target: { kind: "agent", runtime: "claude", prompt: "p.md", model: "sonnet" } });
    h.s.patchTask(task.id, { model: "claude/intermediate" });
    h.s.runNow(task.id); await Bun.sleep(0);
    h.s.patchTask(task.id, { model: "claude/advanced" });
    expect(running!.target).toMatchObject({ runtime: "claude", model: "intermediate" });
    finish(); await h.s.idle();
    const plain = h.s.addTask({ app: "demo", name: "plain", schedule: every(60_000), target: cmd("true") });
    expect(() => h.s.patchTask(plain.id, { model: "codex/basic" })).toThrow(/not opted/);
    expect(() => h.s.patchTask(task.id, { model: "oops\nvalue" })).toThrow(/runtime/);
    h.s.stop(); h.store.close();
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTarget } from "./targets.ts";
import { claudeOnly } from "../runtimes/registry.ts";

test("business verification failure redelivers the event and recovery ends retries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "space-verified-task-"));
  const seen: number[][] = [];
  const h = harness({ runner: (task, ctx) => {
    seen.push((ctx.events ?? []).map((e) => e.id));
    return runTarget(task.target, { ...ctx, appDir: dir, runtimes: claudeOnly(["sh", "-c", "cat"]) });
  } });
  try {
    await Bun.write(join(dir, "prompt.md"), '{"status":"ok"}');
    h.s.syncManifest(h.manifest([mt("curate", {
      schedule: { kind: "manual" }, triggers: [{ event: "feed/video" }],
      target: { kind: "agent", runtime: "claude", prompt: "prompt.md", verify: 'test -f published || { echo "draft remains" >&2; exit 1; }' },
    })]));
    const event = h.s.publish({ app: "feed", name: "video" }).event;
    await h.s.tick(); await h.s.idle();
    let task = h.store.findTask("demo", "curate")!;
    expect(task.state.lastStatus).toBe("error");
    expect(task.state.pending?.eventIds).toEqual([event.id]);
    expect(h.store.listRuns(task.id)[0]?.error).toContain("draft remains");
    await Bun.write(join(dir, "published"), "verified publication");
    h.advance(30_000); await h.s.tick(); await h.s.idle();
    task = h.store.getTask(task.id)!;
    expect(task.state.lastStatus).toBe("ok"); expect(task.state.pending).toBeUndefined();
    expect(seen).toEqual([[event.id], [event.id]]);
  } finally { h.store.close(); await rm(dir, { recursive: true, force: true }); }
});
