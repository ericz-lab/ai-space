import { describe, expect, test } from "bun:test";
import { ActionQueue, type Job, type Outcome } from "./queue.ts";
import { Cancelled, type Tool } from "./types.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));
const tool = (name: string, lane: "serial" | "background" = "serial"): Tool => ({ decl: { name, description: "", parameters: {} }, lane, scheduling: "silent", effect: "screen", run: async () => null });

function make() {
  const started: string[] = [];
  const finishers = new Map<string, (v: unknown) => void>();
  const done: [string, Outcome][] = [];
  let idle = 0;
  const q = new ActionQueue({
    run: (job, signal) =>
      new Promise((resolve, reject) => {
        started.push(job.call.id);
        finishers.set(job.call.id, resolve);
        signal.addEventListener("abort", () => reject(new Cancelled()));
      }),
    done: (job, o) => done.push([job.call.id, o]),
    serialIdle: () => idle++,
  });
  const job = (id: string, lane: "serial" | "background" = "serial"): Job => ({ call: { id, name: "t", args: {} }, tool: tool("t", lane) });
  return { q, started, finishers, done, job, idle: () => idle };
}

describe("ActionQueue", () => {
  test("serial in order, background beside it, one idle per batch", async () => {
    const m = make();
    m.q.enqueue(m.job("a"));
    m.q.enqueue(m.job("b"));
    m.q.enqueue(m.job("x", "background"));
    await tick();
    expect(m.started).toEqual(["a", "x"]);
    m.finishers.get("a")!(1);
    await tick();
    expect(m.started).toEqual(["a", "x", "b"]);
    expect(m.idle()).toBe(0);
    m.finishers.get("b")!(2);
    await tick();
    expect(m.idle()).toBe(1);
    expect(m.q.serialBusy).toBe(false);
    expect(m.q.backgroundBusy).toBe(true);
    expect(m.done.map(([id, o]) => [id, o.kind])).toEqual([["a", "ok"], ["b", "ok"]]);
  });

  test("clearSerial settles at once, even when the tool ignores its signal", async () => {
    const done: string[] = [];
    const q = new ActionQueue({ run: () => new Promise(() => {}), done: (j, o) => done.push(`${j.call.id}:${o.kind}`) });
    q.enqueue({ call: { id: "a", name: "t", args: {} }, tool: tool("t") });
    q.enqueue({ call: { id: "b", name: "t", args: {} }, tool: tool("t") });
    await tick();
    q.clearSerial();
    expect(done).toEqual(["a:cancelled", "b:cancelled"]);
    expect(q.serialBusy).toBe(false);
  });

  test("cancel withdraws waiting and running; pause holds the next", async () => {
    const m = make();
    m.q.enqueue(m.job("a"));
    m.q.enqueue(m.job("b"));
    m.q.enqueue(m.job("c"));
    await tick();
    m.q.cancel(["b"]);
    m.q.pause();
    m.finishers.get("a")!(1);
    await tick();
    expect(m.started).toEqual(["a"]);
    m.q.resume();
    await tick();
    expect(m.started).toEqual(["a", "c"]);
    m.q.cancel(["c"]);
    expect(m.done.map(([id, o]) => `${id}:${o.kind === "cancelled" ? o.reason : o.kind}`)).toEqual(["b:withdrawn", "a:ok", "c:withdrawn"]);
  });

  test("stop cancels everything and refuses more", async () => {
    const m = make();
    m.q.enqueue(m.job("a"));
    m.q.enqueue(m.job("x", "background"));
    await tick();
    m.q.stop();
    m.q.enqueue(m.job("late"));
    await tick();
    expect(m.done.map(([id, o]) => `${id}:${o.kind === "cancelled" ? o.reason : o.kind}`)).toEqual(["a:stopped", "x:stopped", "late:stopped"]);
    expect(m.started).toEqual(["a", "x"]);
  });
});
