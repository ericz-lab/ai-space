import { expect, test } from "bun:test";
import { LivePool, type LiveProcess } from "./live.ts";
import type { ChatCallbacks, ChatTurn } from "./types.ts";

/** A process a turn may find started (docs/runtimes.md#a-process-before-the-turn): which one a turn takes, and when it goes. */
class Fake implements LiveProcess {
  alive = true;
  busy = false;
  sid: string | null;
  readonly fingerprint: string;
  private exit!: () => void;
  readonly whenExited = new Promise<void>((r) => (this.exit = r));
  constructor(readonly turnOf: ChatTurn, readonly n: number) {
    this.sid = turnOf.sessionId ?? `new-${n}`;
    this.fingerprint = turnOf.cwd;
  }
  turn(_: ChatTurn, cb: ChatCallbacks) {
    this.busy = true;
    queueMicrotask(() => ((this.busy = false), cb.onFinish(null)));
    return { kill() {} };
  }
  close() {
    this.alive = false;
    this.exit();
  }
}

function setup(opts: { warmMs?: number; maxIdle?: number } = {}) {
  const opened: Fake[] = [], unused: string[] = [];
  const pool = new LivePool({ fingerprint: (t) => t.cwd, unused: (sid) => unused.push(sid), ...opts });
  const open = (t: ChatTurn) => () => (opened.push(new Fake(t, opened.length + 1)), opened.at(-1)!);
  const t = (over: Partial<ChatTurn> = {}): ChatTurn => ({ message: "", cwd: "/a", model: "m", ...over });
  const run = (over: Partial<ChatTurn> = {}) => new Promise<void>((done) => pool.run(t(over), { onEvent() {}, onFinish: () => done() }, open(t(over))));
  return { pool, opened, unused, warm: (over: Partial<ChatTurn> = {}) => pool.warm(t(over), open(t(over))), run };
}

test("a new conversation's first turn takes the process opened for it, once", async () => {
  const { opened, unused, warm, run, pool } = setup();
  warm();
  warm();
  expect(opened).toHaveLength(1);
  await run();
  expect(opened).toHaveLength(1);
  // It is that conversation's now: another new one gets its own, and its session is nobody's to delete.
  await run();
  expect(opened).toHaveLength(2);
  await pool.closeAll();
  expect(unused).toEqual([]);
});

test("a turn of another identity or model never takes it, and only one is kept for a new conversation", async () => {
  const { opened, unused, warm, run } = setup();
  warm();
  await run({ cwd: "/b" });
  await run({ model: "other" });
  expect(opened).toHaveLength(3);
  expect(opened[0]!.alive).toBe(true);
  warm({ model: "other" });
  expect(opened[0]!.alive).toBe(false);
  await Bun.sleep(0);
  expect(unused).toEqual(["new-1"]);
  expect(opened).toHaveLength(4);
});

test("nobody wrote: it is closed when its time is up, and its empty session told", async () => {
  const { opened, unused, warm } = setup({ warmMs: 15 });
  warm();
  await Bun.sleep(40);
  expect(opened[0]!.alive).toBe(false);
  expect(unused).toEqual(["new-1"]);
});

test("a conversation without a process is resumed ahead; one that has its process keeps it; the cap holds", async () => {
  const { opened, unused, warm, run, pool } = setup({ maxIdle: 2 });
  warm({ sessionId: "s1" });
  warm({ sessionId: "s1" });
  await run({ sessionId: "s1" });
  warm({ sessionId: "s1" });
  expect(opened).toHaveLength(1);
  await Bun.sleep(2);
  warm({ sessionId: "s2" });
  await Bun.sleep(2);
  warm({ sessionId: "s3" });
  expect(opened.map((p) => p.alive)).toEqual([false, true, true]);
  // A copy starts from the conversation it copies.
  warm({ sessionId: "s4", fork: true });
  expect(opened).toHaveLength(3);
  await pool.closeAll();
  // A conversation of the person's is never told as unused.
  expect(unused).toEqual([]);
});
