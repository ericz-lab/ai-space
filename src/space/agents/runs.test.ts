import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import { fakeChatBin } from "./testing-chat.ts";
import type { ChatCallbacks, RuntimeAdapter } from "../runtimes/types.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgentRoutes } from "./api.ts";
import { type RunEvent, type RunInfo, RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";

/** An in-process runtime: the test drives each turn's events; a kill finishes the turn as "aborted". */
function scriptedRuntime(opts: { ignoreKill?: boolean } = {}) {
  const turns: { cb: ChatCallbacks; killed: boolean; message: string }[] = [];
  const runtime = {
    name: "fake",
    kind: "claude-code",
    capabilities: { chat: true },
    chat(turn: { message: string }, cb: ChatCallbacks) {
      const t = { cb, killed: false, message: turn.message };
      turns.push(t);
      return {
        kill: () => {
          t.killed = true;
          if (!opts.ignoreKill) queueMicrotask(() => cb.onFinish("aborted"));
        },
      };
    },
  } as unknown as RuntimeAdapter;
  return { runtime, turns };
}

const collect = (runs: RunRegistry, id: string, after = 0) => {
  const seen: RunEvent[] = [];
  let ended: RunInfo | null = null;
  const unsubscribe = runs.subscribe(id, after, { onEvent: (e) => seen.push(e), onEnd: (r) => (ended = r) })!;
  return { seen, ended: () => ended as RunInfo | null, unsubscribe };
};

const text = (t: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const delta = (t: string) => JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: t } } });

describe("run registry", () => {
  test("onChange tells a run's session, and when it begins and ceases to wait for the person or has one of several answers; the watch does not", () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"));
    const told: string[] = [], news: string[] = [];
    runs.watch((n) => news.push(n.type));
    const off = runs.onChange((change, run) => told.push(`${change} ${run.sid} ${runs.waiting().length}`));
    runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" } });
    const { cb } = turns[0]!;
    cb.onSession?.("sid-1");
    for (const id of ["a", "b"]) cb.onEvent(JSON.stringify({ type: "approval_request", id, tool: "Bash" }));
    for (const id of ["a", "b"]) cb.onEvent(JSON.stringify({ type: "approval_resolved", id }));
    expect(told).toEqual(["session sid-1 0", "asking sid-1 1", "answered sid-1 1", "asking sid-1 0"]);
    expect(news).toEqual(["run"]);
    off();
    cb.onSession?.("sid-2");
    expect(told).toHaveLength(4);
  });

  test("a side question is followed and stopped by its id, and is in no list, no row and no news; what it asks is refused", async () => {
    const db = new Database(":memory:");
    const { runtime, turns } = scriptedRuntime();
    const hooks: string[] = [], news: string[] = [], sids: string[] = [], refused: string[] = [];
    const runs = new RunRegistry(db, { onRunStart: () => hooks.push("start"), onRunEnd: () => hooks.push("end") });
    runs.watch((n) => news.push(n.type));
    const chat = runtime.chat!.bind(runtime);
    runtime.chat = (t, cb) => ({ ...chat(t, cb), respond: (id, decision) => (refused.push(`${id} ${decision}`), true) });
    const run = runs.start({ agent: "space/assistant", runtime, aside: true, message: "why?", turn: { message: "note\n\nwhy?", cwd: "/", sessionId: "s1", fork: true, aside: true }, onSession: (s) => sids.push(s) });
    const { cb } = turns[0]!;
    cb.onSession?.("copy-1");
    cb.onEvent(text("because"));
    cb.onEvent(JSON.stringify({ type: "approval_request", id: "p1", tool: "Bash" }));
    await Bun.sleep(1);
    expect(refused).toEqual(["p1 deny"]);
    expect([runs.running(), runs.waiting(), runs.list()]).toEqual([[], [], []]);
    expect(runs.get(run.id)).toMatchObject({ message: "why?", status: "running" });
    expect(collect(runs, run.id).seen.map((e) => e.line)).toEqual([text("because")]);
    expect(runs.stop(run.id)).toBe(true);
    await Bun.sleep(1);
    expect(runs.get(run.id)).toMatchObject({ status: "stopped" });
    expect([hooks, news, sids]).toEqual([[], [], []]);
    expect(db.query("SELECT COUNT(*) AS n FROM agent_runs").get()).toEqual({ n: 0 });
  });

  test("the newest answered turn and the failures of each runtime are read back for the status table", () => {
    const { runtime, turns } = scriptedRuntime();
    let now = 1000;
    const runs = new RunRegistry(new Database(":memory:"), { now: () => now });
    for (const [at, error] of [[2000, null], [3000, null], [4000, "Not logged in"]] as const) {
      runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" } });
      now = at;
      turns.at(-1)!.cb.onFinish(error);
    }
    expect([...runs.lastOk()]).toEqual([["|fake", 3000]]);
    expect(runs.failures()).toEqual([{ machine: "", runtime: "fake", at: 4000, error: "Not logged in" }]);
  });

  test("a subscriber leaving does not end the run; a new one replays and follows it", () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"));
    const run = runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" } });
    const first = collect(runs, run.id);
    turns[0]!.cb.onSession?.("sid-1");
    turns[0]!.cb.onEvent(text("one"));
    first.unsubscribe();
    turns[0]!.cb.onEvent(text("two"));
    expect(turns[0]!.killed).toBe(false);
    expect(first.seen.map((e) => e.seq)).toEqual([1]);
    expect(runs.get(run.id)).toMatchObject({ status: "running", sid: "sid-1", lastSeq: 2 });

    // Reconnect after the last event seen: the missed one, then live.
    const second = collect(runs, run.id, 1);
    expect(second.seen.map((e) => e.line)).toEqual([text("two")]);
    turns[0]!.cb.onEvent(text("three"));
    turns[0]!.cb.onFinish(null);
    expect(second.seen.map((e) => e.seq)).toEqual([2, 3]);
    expect(second.ended()).toMatchObject({ status: "done", error: null });
  });

  test("a finished run is read back from its row with its events", () => {
    const db = new Database(":memory:");
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(db, { keepFinished: 0 });
    const run = runs.start({ agent: "notes/librarian", runtime, turn: { message: "hi", cwd: "/" } });
    turns[0]!.cb.onEvent(delta("o"));
    turns[0]!.cb.onEvent(delta("ne"));
    turns[0]!.cb.onEvent(text("one"));
    turns[0]!.cb.onFinish("boom");
    // Evicted from memory at once (keepFinished 0): the row answers.
    const again = collect(runs, run.id);
    // The deltas the assistant message repeats are not kept.
    expect(again.seen).toEqual([{ seq: 3, line: text("one") }]);
    expect(again.ended()).toMatchObject({ status: "error", error: "boom" });
    expect(runs.list({ agent: "notes/librarian" })).toMatchObject([{ id: run.id, status: "error", lastSeq: 3 }]);
    expect(runs.list({ agent: "other" })).toEqual([]);
    // A row left running by a previous process is interrupted at boot.
    db.query("UPDATE agent_runs SET status = 'running', finished_at = NULL").run();
    const reopened = new RunRegistry(db);
    expect(reopened.get(run.id)).toMatchObject({ status: "interrupted" });
  });

  test("stop kills the runtime and records the run as stopped", async () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"));
    const run = runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" } });
    const sub = collect(runs, run.id);
    expect(runs.stop(run.id)).toBe(true);
    expect(turns[0]!.killed).toBe(true);
    await Bun.sleep(5);
    expect(sub.ended()).toMatchObject({ status: "stopped", error: "stopped" });
    expect(runs.stop(run.id)).toBe(false);
  });

  test("a runtime that ignores the kill is closed after the grace", async () => {
    const { runtime } = scriptedRuntime({ ignoreKill: true });
    const runs = new RunRegistry(new Database(":memory:"), { killGraceMs: 20 });
    const run = runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" } });
    runs.stop(run.id);
    expect(runs.get(run.id)!.status).toBe("running");
    await Bun.sleep(40);
    expect(runs.get(run.id)).toMatchObject({ status: "stopped" });
  });

  test("the timeout stops a turn that runs too long", async () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"), { timeoutMs: 30 });
    const run = runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" } });
    await Bun.sleep(60);
    expect(turns[0]!.killed).toBe(true);
    expect(runs.get(run.id)).toMatchObject({ status: "timeout" });
  });

  test("the timeout counts from the turn's last event, and stands still while it waits for the person", async () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"), { timeoutMs: 100 });
    const run = runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" } });
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(50);
      turns[0]!.cb.onEvent(text(`step ${i}`));
    }
    expect(runs.get(run.id)).toMatchObject({ status: "running" });
    turns[0]!.cb.onEvent('{"type":"approval_request","id":"a","tool":"Bash","title":"Run it"}');
    await Bun.sleep(200);
    expect(runs.get(run.id)).toMatchObject({ status: "running" });
    // Answered: silence counts again.
    turns[0]!.cb.onEvent('{"type":"approval_resolved","id":"a","decision":"allow"}');
    await Bun.sleep(200);
    expect(runs.get(run.id)).toMatchObject({ status: "timeout", error: "timed out after 0 min without activity" });
  });

  test("a turn nobody talks with does not wait for an answer for ever", async () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"), { timeoutMs: 20, unattendedWaitMs: 150 });
    const run = runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" }, unattended: true });
    turns[0]!.cb.onEvent('{"type":"approval_request","id":"a","tool":"Bash","title":"Run it"}');
    await Bun.sleep(60);
    expect(runs.get(run.id)).toMatchObject({ status: "running" });
    await Bun.sleep(200);
    expect(runs.get(run.id)).toMatchObject({ status: "timeout", error: "timed out after 0 min without an answer" });
  });

  test("a turn nobody talks with ends after its working time, waiting not counted; one with a person goes on", async () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"), { timeoutMs: 100, unattendedWorkTimes: 3, unattendedWaitMs: 60_000 });
    const alone = runs.start({ agent: "a/loop", runtime, turn: { message: "hi", cwd: "/" }, unattended: true });
    const talked = runs.start({ agent: "a/talk", runtime, turn: { message: "hi", cwd: "/" } });
    const work = async (ms: number) => {
      for (let i = 0; i < ms / 25; i++) {
        await Bun.sleep(25);
        for (const t of turns) t.cb.onEvent(text(`step ${i}`));
      }
    };
    await work(150);
    turns[0]!.cb.onEvent('{"type":"approval_request","id":"a","tool":"Bash","title":"Run it"}');
    await work(400);
    expect(runs.get(alone.id)).toMatchObject({ status: "running" });
    turns[0]!.cb.onEvent('{"type":"approval_resolved","id":"a","decision":"allow"}');
    await work(400);
    expect(runs.get(alone.id)).toMatchObject({ status: "timeout", error: "timed out after 0 min of work with nobody in the conversation" });
    expect(runs.get(talked.id)).toMatchObject({ status: "running" });
  });

  test("shutdown waits for the grace, then interrupts what is left and refuses new runs", async () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"));
    const quick = runs.start({ agent: "a/x", runtime, turn: { message: "quick", cwd: "/" } });
    const slow = runs.start({ agent: "a/y", runtime, turn: { message: "slow", cwd: "/" } });
    setTimeout(() => turns[0]!.cb.onFinish(null), 10);
    const result = await runs.shutdown(50);
    expect(result).toEqual({ finished: 1, interrupted: 1 });
    expect(runs.get(quick.id)!.status).toBe("done");
    expect(turns[1]!.killed).toBe(true);
    expect(runs.get(slow.id)).toMatchObject({ status: "interrupted" });
    expect(() => runs.start({ agent: "a/x", runtime, turn: { message: "late", cwd: "/" } })).toThrow(/shutting down/);
  });

  test("one turn at a time per conversation; the event buffer stays bounded", () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"), { maxEventBytes: 400 });
    const run = runs.start({ agent: "a/x", runtime, turn: { message: "hi", cwd: "/", sessionId: "s1" } });
    expect(() => runs.start({ agent: "a/x", runtime, turn: { message: "again", cwd: "/", sessionId: "s1" } })).toThrow(/already has a turn/);
    for (let i = 0; i < 50; i++) turns[0]!.cb.onEvent(text(`line ${i}`));
    const sub = collect(runs, run.id);
    expect(sub.seen.length).toBeLessThan(50);
    expect(sub.seen.at(-1)!.seq).toBe(50);
    expect(sub.seen.reduce((n, e) => n + e.line.length, 0)).toBeLessThanOrEqual(400);
  });

  test("a tail replays the newest events that fit, with what a page needs of the older ones; the rest is read up to where it ends", () => {
    const { runtime, turns } = scriptedRuntime();
    const db = new Database(":memory:");
    const runs = new RunRegistry(db);
    const run = runs.start({ agent: "a/x", runtime, turn: { message: "hi", cwd: "/" } });
    const { cb } = turns[0]!;
    cb.onEvent('{"type":"system","subtype":"init","session_id":"s"}');
    cb.onEvent('{"type":"commands","commands":[]}');
    cb.onEvent('{"type":"approval_request","id":"open","tool":"Bash"}');
    cb.onEvent('{"type":"approval_request","id":"shut","tool":"Bash"}');
    cb.onEvent('{"type":"approval_resolved","id":"shut"}');
    for (let i = 6; i <= 40; i++) cb.onEvent(text(`line ${i}`));
    cb.onEvent(delta("being "));
    cb.onEvent(delta("written"));
    const tailOf = (tail: number, after = 0) => {
      const seqs: (number | string)[] = [];
      runs.subscribe(run.id, after, { onEarlier: (to) => seqs.push(`to ${to}`), onEvent: (ev) => seqs.push(ev.seq), onEnd() {} }, tail)!();
      return seqs;
    };
    // A bound too small for one event still sends the newest, and never cuts words that are being written.
    expect(tailOf(1)).toEqual(["to 40", 1, 2, 3, 41, 42]);
    const some = tailOf(500);
    expect(some.slice(0, 4)).toEqual([`to ${(some[4] as number) - 1}`, 1, 2, 3]);
    expect(some.slice(4)).toEqual(Array.from({ length: some.length - 4 }, (_, i) => 43 - (some.length - 4) + i));
    expect(some.length).toBeGreaterThan(6);
    // All of it fits: nothing is said to be left out.
    expect(tailOf(1_000_000)).toHaveLength(42);
    expect(tailOf(1_000_000, 40)).toEqual([41, 42]);
    expect(runs.upTo(run.id, 4)!.map((ev) => ev.seq)).toEqual([1, 2, 3, 4]);
    expect(runs.upTo("nope", 4)).toBeNull();
    // The same from the row of a run that ended.
    cb.onEvent(text("being written"));
    cb.onFinish(null);
    const later = new RunRegistry(db);
    const seqs: (number | string)[] = [];
    later.subscribe(run.id, 0, { onEarlier: (to) => seqs.push(`to ${to}`), onEvent: (ev) => seqs.push(ev.seq), onEnd: (r) => seqs.push(r.status) }, 1);
    expect(seqs).toEqual(["to 40", 1, 2, 43, "done"]);
    expect(later.upTo(run.id, 3)!.map((ev) => ev.seq)).toEqual([1, 2, 3]);
  });

  test("a turn the runtime starts by itself is a background run of the same conversation; watch tells about it and the jobs", () => {
    const { runtime, turns } = scriptedRuntime();
    const db = new Database(":memory:");
    let clock = 1_000;
    const runs = new RunRegistry(db, { now: () => clock++ });
    const news: unknown[] = [];
    const unwatch = runs.watch((n) => news.push(n.type === "run" ? { type: "run", trigger: n.run.trigger, status: n.run.status } : { type: "jobs", sessionId: n.sessionId, n: n.jobs.length }));
    const sessions: string[] = [];
    const run = runs.start({ agent: "a/x", runtime, turn: { message: "watch it", cwd: "/" }, onSession: (sid) => sessions.push(sid) });
    turns[0]!.cb.onSession?.("s1");
    turns[0]!.cb.onJobs?.([{ id: "job-1", kind: "monitor", description: "ticks", status: "running", startedAt: 1, endedAt: null }]);
    turns[0]!.cb.onFinish(null);
    expect(runs.jobs("a/x", "s1")).toMatchObject([{ id: "job-1", status: "running" }]);

    let killed = false;
    const wake = turns[0]!.cb.onWake!({ kill: () => (killed = true) })!;
    const [bg] = runs.list({ agent: "a/x", limit: 1 });
    expect(bg).toMatchObject({ trigger: "background", sessionId: "s1", message: "", status: "running" });
    // The conversation is busy while the agent answers: the person's next message is refused, not lost.
    expect(() => runs.start({ agent: "a/x", runtime, turn: { message: "again", cwd: "/", sessionId: "s1" } })).toThrow(/already has a turn/);
    wake.onSession?.("s1");
    wake.onEvent(text("tick 2 seen"));
    wake.onFinish(null);
    expect(runs.get(bg!.id)).toMatchObject({ status: "done", trigger: "background", lastSeq: 1 });
    expect(sessions).toEqual(["s1", "s1"]);
    // Stopping one goes to the turn's own handle.
    const second = turns[0]!.cb.onWake!({ kill: () => (killed = true) })!;
    const [bg2] = runs.list({ agent: "a/x", limit: 1 });
    runs.stop(bg2!.id);
    expect(killed).toBe(true);
    second.onFinish("stopped");

    expect(news).toEqual([
      { type: "run", trigger: "user", status: "running" },
      { type: "jobs", sessionId: "s1", n: 1 },
      { type: "run", trigger: "user", status: "done" },
      { type: "run", trigger: "background", status: "running" },
      { type: "run", trigger: "background", status: "done" },
      { type: "run", trigger: "background", status: "running" },
      { type: "run", trigger: "background", status: "stopped" },
    ]);
    unwatch();
    // The trigger survives a restart.
    expect(new RunRegistry(db).get(bg!.id)).toMatchObject({ trigger: "background" });
    expect(new RunRegistry(db).get(run.id)).toMatchObject({ trigger: "user" });
  });

  test("a registry shutting down takes no turn the runtime starts by itself", async () => {
    const { runtime, turns } = scriptedRuntime();
    const runs = new RunRegistry(new Database(":memory:"));
    runs.start({ agent: "a/x", runtime, turn: { message: "hi", cwd: "/" } });
    turns[0]!.cb.onFinish(null);
    await runs.shutdown();
    expect(turns[0]!.cb.onWake!({ kill() {} })).toBeNull();
  });
});

// The HTTP surface with a real child process: a stand-in claude CLI (testing-chat.ts, `parts`).

let server: ReturnType<typeof Bun.serve>;
let base = "";
let home = "";
const runs = new RunRegistry(new Database(":memory:"));

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "space-runs-")));
  await mkdir(workspacePaths(home).apps, { recursive: true });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    routes: createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(new Database(":memory:")), sessions: new SessionStore(new Database(":memory:")), runtimes: claudeOnly(fakeChatBin("parts")), runs }),
  });
  base = `http://127.0.0.1:${server.port}/api/agents`;
});

afterAll(() => server.stop(true));

const startChat = (message: string, signal?: AbortSignal) => fetch(`${base}/space/assistant/chat`, { method: "POST", body: JSON.stringify({ message }), signal });
/** Read SSE frames until `stop` says enough or the stream ends: [seq, parsed data]. */
async function readFrames(r: Response, stop: (frames: [number | null, Record<string, unknown>][]) => boolean = () => false) {
  const frames: [number | null, Record<string, unknown>][] = [];
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const chunks = buf.split("\n\n");
    buf = chunks.pop() ?? "";
    for (const c of chunks) {
      const lines = c.split("\n");
      const data = lines.find((l) => l.startsWith("data: "));
      if (!data) continue;
      const id = lines.find((l) => l.startsWith("id: "));
      frames.push([id ? Number(id.slice(4)) : null, JSON.parse(data.slice(6))]);
    }
    if (stop(frames)) {
      await reader.cancel();
      break;
    }
  }
  return frames;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await Bun.sleep(20);
  }
  throw new Error("condition not met in time");
}

describe("background runs over HTTP", () => {
  test("closing the page does not kill the turn; reattaching replays and follows it", async () => {
    const marker = join(home, "ticks-finished");
    const ctrl = new AbortController();
    const r = await startChat(`ticks ${marker} 5`, ctrl.signal);
    const id = r.headers.get("x-run-id")!;
    expect(id).toBeTruthy();
    // Read the first runtime event, then go away as a closing tab does.
    const seen = await readFrames(r, (f) => f.some(([, d]) => d.type === "assistant"));
    ctrl.abort();
    const lastSeq = seen.at(-1)![0]!;
    expect(runs.get(id)!.status).toBe("running");

    // The page comes back: the run is listed, and its events after the last one seen follow.
    const listed = (await (await fetch(`${base}/runs?recent=60`)).json()) as { runs: RunInfo[] };
    expect(listed.runs.find((x) => x.id === id)).toMatchObject({ agent: "space/assistant", message: `ticks ${marker} 5`, status: "running" });
    const rest = await readFrames(await fetch(`${base}/space/assistant/runs/${id}/events?after=${lastSeq}`));
    expect(rest[0]![0]).toBe(lastSeq + 1);
    const texts = [...seen, ...rest].filter(([, d]) => d.type === "assistant").map(([, d]) => (d.message as { content: { text: string }[] }).content[0]!.text);
    expect(texts).toEqual(["part 1", "part 2", "part 3", "part 4", "part 5"]);
    expect(rest.at(-1)![1]).toEqual({ type: "done" });
    expect(await readFile(marker, "utf8")).toBe("finished");
    expect((await (await fetch(`${base}/space/assistant/runs/${id}`)).json()).run).toMatchObject({ status: "done", sid: "cafe0003-0000-4000-8000-000000000000" });

    // A finished run replays whole from the start.
    const replay = await readFrames(await fetch(`${base}/space/assistant/runs/${id}/events`));
    expect(replay.filter(([, d]) => d.type === "assistant")).toHaveLength(5);
  });

  test("the run id arrives before a silent runtime speaks, so stop can kill it", async () => {
    const pidFile = join(home, "hang.pid");
    const r = await startChat(`hang ${pidFile}`);
    const id = r.headers.get("x-run-id")!;
    const frames = readFrames(r);
    await until(async () => (await Bun.file(pidFile).exists()) && (await Bun.file(pidFile).text()).length > 0);
    const pid = Number(await Bun.file(pidFile).text());
    expect(alive(pid)).toBe(true);
    // Another agent's path does not reach the run.
    expect((await fetch(`${base}/notes/librarian/runs/${id}/stop`, { method: "POST" })).status).toBe(404);
    const stop = await fetch(`${base}/space/assistant/runs/${id}/stop`, { method: "POST" });
    expect(await stop.json()).toMatchObject({ ok: true, stopped: true });
    const ev = await frames;
    expect(ev.map(([seq]) => seq)).toEqual([null, null]);
    expect(ev.at(-2)![1]).toMatchObject({ type: "error", status: "stopped" });
    expect(ev.at(-1)![1]).toEqual({ type: "done" });
    await until(() => !alive(pid));
    expect(runs.get(id)!.status).toBe("stopped");
  });

  test("a run that says nothing answers a page that follows it at once, not with its first heartbeat", async () => {
    const pidFile = join(home, "quiet.pid");
    const r = await startChat(`hang ${pidFile}`);
    const id = r.headers.get("x-run-id")!;
    const follow = await fetch(`${base}/space/assistant/runs/${id}/events?after=0`, { signal: AbortSignal.timeout(3_000) });
    expect(follow.status).toBe(200);
    expect(new TextDecoder().decode((await follow.body!.getReader().read()).value)).toBe(": keepalive\n\n");
    runs.stop(id);
    await until(() => runs.get(id)!.status === "stopped");
  });

  test("unknown runs are 404", async () => {
    expect((await fetch(`${base}/space/assistant/runs/nope/events`)).status).toBe(404);
    expect((await fetch(`${base}/space/assistant/runs/nope/stop`, { method: "POST" })).status).toBe(404);
  });
});

describe("live turns over HTTP", () => {
  let live: ReturnType<typeof Bun.serve>;
  let liveBase = "";
  const liveRuns = new RunRegistry(new Database(":memory:"));
  const runtimes = claudeOnly(fakeLiveBin("claude"));
  beforeAll(() => {
    live = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(new Database(":memory:")), sessions: new SessionStore(new Database(":memory:")), runtimes, runs: liveRuns }),
    });
    liveBase = `http://127.0.0.1:${live.port}/api/agents/space/assistant`;
  });
  afterAll(async () => {
    live.stop(true);
    await runtimes.closeLive();
  });
  const post = (path: string, body: unknown) => fetch(`${liveBase}${path}`, { method: "POST", body: JSON.stringify(body) });

  test("an approval request is answered once over HTTP and the turn goes on", async () => {
    const r = await post("/chat", { message: "approve:rm a.txt", interactive: true });
    const id = r.headers.get("x-run-id")!;
    let answers: Promise<number[]> | undefined;
    const frames = await readFrames(r, (fs) => {
      const request = fs.find(([, d]) => d.type === "approval_request");
      if (request && !answers) {
        const rid = encodeURIComponent(String(request[1].id));
        answers = (async () => [
          (await post(`/runs/${id}/approvals/${rid}`, { decision: "maybe" })).status,
          (await post(`/runs/${id}/approvals/${rid}`, { decision: "allow" })).status,
          // The same again (its receipt was lost) is no refusal; another answer is.
          (await post(`/runs/${id}/approvals/${rid}`, { decision: "allow" })).status,
          (await post(`/runs/${id}/approvals/${rid}`, { decision: "deny" })).status,
        ])();
      }
      return false;
    });
    expect(await answers).toEqual([400, 200, 200, 409]);
    expect(frames.filter(([, d]) => d.type === "approval_resolved")).toHaveLength(1);
    expect(frames.map(([, d]) => d.type)).toEqual(expect.arrayContaining(["approval_request", "approval_resolved", "result", "done"]));
    expect(frames.find(([, d]) => d.type === "approval_resolved")![1]).toMatchObject({ decision: "allow" });
    expect(liveRuns.get(id)!.status).toBe("done");
  });

  test("a question is answered over HTTP with the chosen options", async () => {
    const r = await post("/chat", { message: "ask:Which one?", interactive: true });
    const id = r.headers.get("x-run-id")!;
    let answers: Promise<number[]> | undefined;
    const frames = await readFrames(r, (fs) => {
      const request = fs.find(([, d]) => d.type === "approval_request");
      if (request && !answers) {
        const rid = encodeURIComponent(String(request[1].id));
        const qid = (request[1].questions as { id: string }[])[0]!.id;
        answers = (async () => [
          (await post(`/runs/${id}/approvals/${rid}`, { decision: "allow", answers: { [qid]: "B" } })).status,
          (await post(`/runs/${id}/approvals/${rid}`, { decision: "allow", answers: { [qid]: ["B"] } })).status,
        ])();
      }
      return false;
    });
    expect(await answers).toEqual([400, 200]);
    expect(frames.find(([, d]) => d.type === "approval_resolved")![1]).toMatchObject({ decision: "allow", answers: { q0: ["B"] } });
    expect(liveRuns.get(id)!.status).toBe("done");
  });

  test("a message steered into a running turn is read by it; a finished turn refuses one", async () => {
    const r = await post("/chat", { message: "wait", interactive: true });
    const id = r.headers.get("x-run-id")!;
    let steered: Promise<number> | undefined;
    const frames = await readFrames(r, (fs) => {
      if (!steered && fs.some(([, d]) => d.type === "assistant")) steered = post(`/runs/${id}/steer`, { message: "also this" }).then((s) => s.status);
      return false;
    });
    expect(await steered).toBe(200);
    expect(frames.find(([, d]) => d.type === "steer")![1]).toEqual({ type: "steer", text: "also this" });
    const said = frames.filter(([, d]) => d.type === "assistant").flatMap(([, d]) => (d.message as { content: { text?: string }[] }).content.map((c) => c.text));
    expect(said).toContain("heard: also this");
    expect((await post(`/runs/${id}/steer`, { message: "late" })).status).toBe(409);
    expect((await post(`/runs/${id}/steer`, {})).status).toBe(400);
  });

  test("the agent's answers to its background jobs arrive as background runs an open panel learns of", async () => {
    const watch = await fetch(`${liveBase}/watch`);
    expect(watch.headers.get("content-type")).toContain("text/event-stream");
    const r = await post("/chat", { message: "bg:2", interactive: true });
    const id = r.headers.get("x-run-id")!;
    const turn = await readFrames(r);
    expect(turn.filter(([, d]) => d.type === "steer")).toEqual([]);
    const news = await readFrames(watch, (fs) => fs.filter(([, d]) => d.type === "run" && (d.run as RunInfo).trigger === "background" && (d.run as RunInfo).status === "done").length >= 2);
    const background = news.flatMap(([, d]) => (d.type === "run" && (d.run as RunInfo).trigger === "background" && (d.run as RunInfo).status === "done" ? [d.run as RunInfo] : []));
    expect(background.map((b) => b.sessionId)).toEqual([liveRuns.get(id)!.sid, liveRuns.get(id)!.sid]);
    const jobs = news.filter(([, d]) => d.type === "jobs").map(([, d]) => (d.jobs as { status: string }[]).map((j) => j.status));
    expect(jobs[0]).toEqual(["running"]);
    expect(jobs.at(-1)).toEqual(["completed"]);
    // A background run replays like any other.
    const replay = await readFrames(await fetch(`${liveBase}/runs/${background[0]!.id}/events`));
    const said = replay.filter(([, d]) => d.type === "assistant").flatMap(([, d]) => (d.message as { content: { text?: string }[] }).content.map((c) => c.text));
    expect(said).toEqual(["woke 1"]);
    // A panel opened later learns the jobs from the first frames.
    const late = await readFrames(await fetch(`${liveBase}/watch`), (fs) => fs.some(([, d]) => d.type === "jobs"));
    expect(late.find(([, d]) => d.type === "jobs")![1]).toMatchObject({ type: "jobs", agent: "space/assistant", sessionId: liveRuns.get(id)!.sid, jobs: [{ id: "job-1", kind: "bash", status: "completed" }] });
    // The panel's one stream for every agent of the space says the same.
    const all = await readFrames(await fetch(`http://127.0.0.1:${live.port}/api/agents/watch`), (fs) => fs.some(([, d]) => d.type === "jobs"));
    expect(all.find(([, d]) => d.type === "jobs")![1]).toMatchObject({ agent: "space/assistant", jobs: [{ id: "job-1" }] });
  });

  test("a one-shot turn cannot be steered: the client sends the message next instead", async () => {
    const r = await startChat("ticks /dev/null 3");
    const id = r.headers.get("x-run-id")!;
    expect((await fetch(`${base}/space/assistant/runs/${id}/steer`, { method: "POST", body: JSON.stringify({ message: "x" }) })).status).toBe(409);
    expect((await fetch(`${base}/space/assistant/runs/${id}/approvals/r1`, { method: "POST", body: JSON.stringify({ decision: "allow" }) })).status).toBe(409);
    await readFrames(r);
  });
});
