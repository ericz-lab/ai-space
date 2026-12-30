import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createClaudeCode } from "./claude-code.ts";
import { answersOf } from "../feedback/prompt.ts";
import { ClaudeLive, jobKind, reportedCommands } from "./claude-live.ts";
import { backgroundMs, liveFingerprint, LivePool, type LiveProcess } from "./live.ts";
import { fakeLiveBin } from "./testing-live.ts";
import type { BackgroundJob, ChatCallbacks, ChatHandle, ChatTurn } from "./types.ts";

/**
 * Background work in Claude Code live chat (docs/runtimes.md#background-work): the turns the CLI
 * starts by itself after a background job reports, and the job list. The recording in
 * `fixtures/claude-background.jsonl` is Claude Code 2.1.312's stdout for a turn that started a
 * Monitor (three ticks, 5 s apart) and a `run_in_background` Bash (`sleep 20`).
 */

const FIXTURE = join(import.meta.dir, "fixtures", "claude-background.jsonl");

type Ev = Record<string, unknown>;
type Seen = { events: Ev[]; error?: string | null; done: Promise<void> };

function watcher(): { cb: () => ChatCallbacks; seen: Seen } {
  let finish!: () => void;
  const seen: Seen = { events: [], done: new Promise((r) => (finish = r)) };
  return {
    seen,
    cb: () => ({
      onEvent: (line) => seen.events.push(JSON.parse(line)),
      onFinish: (error) => {
        seen.error = error;
        finish();
      },
    }),
  };
}

/** A conversation: its first turn, every turn the process starts by itself, and the job lists it reports. */
function conversation() {
  const wakes: Seen[] = [];
  const handles: ChatHandle[] = [];
  const jobs: BackgroundJob[][] = [];
  let woke = () => {};
  const hooks: Pick<ChatCallbacks, "onWake" | "onJobs"> = {
    onWake: (handle) => {
      const w = watcher();
      wakes.push(w.seen);
      handles.push(handle);
      woke();
      return w.cb();
    },
    onJobs: (list) => jobs.push(list),
  };
  /** Resolves once `n` turns of the process's own have ended. */
  const settled = async (n: number) => {
    const deadline = Date.now() + 5_000;
    while (wakes.length < n || wakes.slice(0, n).some((w) => w.error === undefined)) {
      if (Date.now() > deadline) throw new Error(`only ${wakes.length} wakes`);
      await new Promise<void>((r) => {
        woke = r;
        setTimeout(r, 20);
      });
    }
  };
  return { wakes, handles, jobs, hooks, settled };
}

const texts = (events: Ev[]) => events.flatMap((e) => (e.type === "assistant" ? ((e.message as { content: { type: string; text?: string }[] }).content.filter((c) => c.type === "text").map((c) => c.text)) : []));
const base: ChatTurn = { message: "hi", cwd: process.cwd(), env: process.env, interactive: true };

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup) c();
  cleanup = [];
});

describe("Claude Code background work", () => {
  test("the recorded Monitor and background Bash: each report the agent answers by itself is a turn of its own", async () => {
    const rt = createClaudeCode({ name: "claude", kind: "claude-code", bin: fakeLiveBin("claude"), chatArgs: [] });
    cleanup.push(() => rt.closeLive?.());
    const c = conversation();
    const first = watcher();
    rt.chat({ ...base, message: `fixture:${FIXTURE}` }, { ...first.cb(), ...c.hooks });
    await first.seen.done;
    expect(first.seen.error).toBeNull();
    expect(texts(first.seen.events)).toEqual(["started"]);
    // The Monitor's first tick came in while the turn ran: a report, not the person's message.
    expect(first.seen.events.some((e) => e.type === "steer")).toBe(false);
    expect(first.seen.events.find((e) => e.type === "user" && e.isReplay && (e.origin as Ev | undefined)?.kind === "task-notification")).toMatchObject({ message: { content: expect.stringContaining("<event>tick 1</event>") } });

    // Ticks 2 and 3, then the end of both jobs; the CLI's empty turn in between makes no run.
    await c.settled(3);
    await Bun.sleep(50);
    expect(c.wakes.map((w) => texts(w.events).join(" "))).toEqual(["Monitor 通知：tick 2。", "Monitor 通知：tick 3。", expect.stringContaining("两条通知")]);
    expect(c.wakes.every((w) => w.error === null)).toBe(true);
    expect(c.wakes[1]!.events.filter((e) => e.subtype === "task_notification")).toMatchObject([{ status: "completed", summary: expect.stringContaining("后台等待20秒后输出") }]);

    // Both jobs started running and ended completed; the Monitor is told from the Bash by its tool call.
    const running = c.jobs.find((list) => list.length === 2 && list.every((j) => j.status === "running"));
    expect(running?.map((j) => [j.kind, j.description])).toEqual([["monitor", "三次 tick 测试"], ["bash", "后台等待20秒后输出"]]);
    expect(c.jobs.at(-1)!.map((j) => [j.kind, j.status])).toEqual([["monitor", "completed"], ["bash", "completed"]]);
    // The CLI lists a job before it says what started it, and tells one end up to three ways: each list goes out once, right.
    expect(c.jobs[0]!.map((j) => j.kind)).toEqual(["monitor"]);
    expect([...new Set(c.jobs.map((l) => l.map((j) => j.status).join()))]).toEqual(["running", "running,running", "completed,running", "completed,completed"]);
    expect(c.jobs.every((l, i) => i === 0 || JSON.stringify(l) !== JSON.stringify(c.jobs[i - 1]))).toBe(true);
  });

  test("past the limit of turns in a row the agent's answers run unseen until the person writes", async () => {
    const live = new ClaudeLive(fakeLiveBin("claude"), base, [], 1);
    cleanup.push(() => live.close());
    const c = conversation();
    const first = watcher();
    live.turn({ ...base, message: "bg:3" }, { ...first.cb(), ...c.hooks });
    await first.seen.done;
    expect(live.background).toBe(true);
    await c.settled(2);
    await Bun.sleep(150);
    // One shown turn, then one run saying the rest is not shown; the third turn makes none.
    expect(c.wakes).toHaveLength(2);
    expect(texts(c.wakes[0]!.events)).toEqual(["woke 1"]);
    expect(c.wakes[1]!.events).toEqual([{ type: "notice", kind: "limit", text: expect.stringContaining("1 background reports") }]);
    expect(live.background).toBe(false);
    expect(live.busy).toBe(false);

    // The person writes: shown again.
    const next = watcher();
    live.turn({ ...base, message: "bg:1" }, { ...next.cb(), ...c.hooks });
    await next.seen.done;
    await c.settled(3);
    expect(texts(c.wakes[2]!.events)).toEqual(["woke 1"]);
  });

  test("a message read after the turn's answer: that answer is said apart, and the turn goes on to the next", async () => {
    const live = new ClaudeLive(fakeLiveBin("claude"), base, []);
    cleanup.push(() => live.close());
    const w = watcher();
    const h = live.turn({ ...base, message: "late" }, w.cb());
    await h.steer!({ message: "also this" });
    await w.seen.done;
    expect(texts(w.seen.events)).toEqual(["the first answer", "heard: also this"]);
    expect(w.seen.events.flatMap((e) => (["answered", "steer", "result"].includes(String(e.type)) ? [e.type] : []))).toEqual(["answered", "steer", "result"]);
    expect(answersOf(w.seen.events.map((e) => JSON.stringify(e)))).toEqual(["the first answer", "heard: also this"]);
  });

  test("a turn of the process's own can be stopped and steered like the person's", async () => {
    const live = new ClaudeLive(fakeLiveBin("claude"), base, []);
    cleanup.push(() => live.close());
    const c = conversation();
    const first = watcher();
    live.turn({ ...base, message: "bg:1" }, { ...first.cb(), ...c.hooks });
    await first.seen.done;
    await c.settled(1);
    expect(c.handles[0]!.steer).toBeFunction();
    expect(c.handles[0]!.respond!("nothing", "allow")).toBe(false);
  });

  test("a process nobody took a wake for still answers its reports, unseen", async () => {
    const live = new ClaudeLive(fakeLiveBin("claude"), base, []);
    cleanup.push(() => live.close());
    const jobs: BackgroundJob[][] = [];
    const first = watcher();
    live.turn({ ...base, message: "bg:2" }, { ...first.cb(), onWake: () => null, onJobs: (l) => jobs.push(l) });
    await first.seen.done;
    const deadline = Date.now() + 3000;
    // The end of the job comes in two lines, the status and then the summary, and the answer's result after them.
    while ((jobs.at(-1)?.[0]?.summary === undefined || live.busy) && Date.now() < deadline) await Bun.sleep(20);
    expect(jobs.at(-1)).toMatchObject([{ id: "job-1", kind: "bash", status: "completed", toolUseId: "bg-tool", summary: expect.stringContaining("completed") }]);
    expect(live.busy).toBe(false);
  });
});

describe("a tool request no one can answer", () => {
  test("is denied with why: the person stopped the turn, or nobody follows it", () => {
    const live = new ClaudeLive(fakeLiveBin("claude"), base, []);
    cleanup.push(() => live.close());
    const sent: Ev[] = [];
    const inner = live as unknown as { write: (m: Ev) => void; current: { stopping: boolean } | null; controlRequest: (ev: Ev) => void };
    inner.write = (m) => sent.push(m);
    const ask = () => inner.controlRequest({ request_id: "perm-9", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } });
    const denial = () => ((sent.at(-1)!.response as Ev).response as Ev).message;
    ask();
    expect(sent.at(-1)).toMatchObject({ type: "control_response", response: { subtype: "success", request_id: "perm-9", response: { behavior: "deny" } } });
    expect(denial()).toBe("Nobody is following this turn, so this action cannot be approved now. Go on without it, and say in your reply what waits for the person's approval.");
    inner.current = { stopping: true };
    ask();
    expect(denial()).toBe("The person stopped this turn.");
    inner.current = null;
  });
});

describe("live pool and background work", () => {
  const fake = (over: Partial<LiveProcess> = {}) => {
    const p = { sid: "s1", fingerprint: "", alive: true, busy: false, background: false, lastActive: 0, closed: false, ...over } as LiveProcess & { closed: boolean; background: boolean; busy: boolean };
    (p as { turn: LiveProcess["turn"] }).turn = (_t, cb) => {
      queueMicrotask(() => cb.onFinish(null));
      return { kill() {} };
    };
    (p as { close: LiveProcess["close"] }).close = () => {
      p.closed = true;
      (p as { alive: boolean }).alive = false;
    };
    return p;
  };
  const run = async (pool: LivePool, p: LiveProcess) => {
    await new Promise<void>((r) => pool.run(base, { onEvent() {}, onFinish: () => r() }, () => p));
  };

  test("an idle process with background jobs stays open; once they end it closes after the idle time", async () => {
    const pool = new LivePool({ idleMs: 30, backgroundMs: 10_000 });
    const p = fake({ background: true });
    await run(pool, p);
    await Bun.sleep(120);
    expect(p.closed).toBe(false);
    p.background = false;
    await Bun.sleep(120);
    expect(p.closed).toBe(true);
  });

  test("background jobs keep a process only up to the limit", async () => {
    const pool = new LivePool({ idleMs: 20, backgroundMs: 60 });
    const p = fake({ background: true });
    await run(pool, p);
    await Bun.sleep(200);
    expect(p.closed).toBe(true);
  });

  test("a changed system prompt keeps the process while its jobs run, and starts it again once they ended; another identity never keeps it", async () => {
    const pool = new LivePool({ idleMs: 10_000 });
    const opened: ReturnType<typeof fake>[] = [];
    const say = (turn: Partial<ChatTurn>) =>
      new Promise<void>((r) => pool.run({ ...base, sessionId: "s1", ...turn }, { onEvent() {}, onFinish: () => r() }, () => {
        opened.push(fake({ background: true, fingerprint: liveFingerprint({ ...base, ...turn }) }));
        return opened.at(-1)!;
      }));
    await say({ systemPrompt: "memory: a" });
    await say({ systemPrompt: "memory: a, b" });
    expect(opened.map((p) => p.closed)).toEqual([false]);
    opened[0]!.background = false;
    await say({ systemPrompt: "memory: a, b" });
    expect(opened.map((p) => p.closed)).toEqual([true, false]);
    await say({ systemPrompt: "memory: a, b", allowedTools: ["Read"] });
    expect(opened.map((p) => p.closed)).toEqual([true, true, false]);
    await pool.closeAll();
  });

  test("closeAll settles once every process opened has exited, a dropped one too", async () => {
    const pool = new LivePool({ idleMs: 10_000, maxIdle: 0 });
    let exitA = () => {};
    let exitB = () => {};
    const a = fake({ sid: "a", whenExited: new Promise<void>((r) => (exitA = r)) });
    const b = fake({ sid: "b", whenExited: new Promise<void>((r) => (exitB = r)) });
    await run(pool, a); // maxIdle 0: closed and dropped as soon as its turn ends
    await run(pool, b);
    expect(a.closed).toBe(true);
    let settled = false;
    const closing = pool.closeAll().then(() => (settled = true));
    expect(b.closed).toBe(true);
    exitB();
    await Bun.sleep(10);
    expect(settled).toBe(false); // a has not exited yet
    exitA();
    await closing;
    expect(settled).toBe(true);
  });

  test("the limit comes from SPACE_CHAT_BACKGROUND_MINUTES", () => {
    expect(backgroundMs(undefined)).toBe(120 * 60_000);
    expect(backgroundMs("30")).toBe(30 * 60_000);
    expect(backgroundMs("0")).toBe(0);
    expect(backgroundMs("soon")).toBe(120 * 60_000);
  });

  test("a job's kind: the tool that started it, else the CLI's task type", () => {
    expect(jobKind("Monitor", "local_bash")).toBe("monitor");
    expect(jobKind("Bash", "local_bash")).toBe("bash");
    expect(jobKind(undefined, "local_bash")).toBe("bash");
    expect(jobKind("Task", "local_agent")).toBe("agent");
    expect(jobKind(undefined, "remote")).toBe("other");
  });
});

describe("the CLI's slash commands (Develop composer)", () => {
  test("the initialize answer's commands, checked and cut short; nothing else of it", () => {
    expect(reportedCommands({ commands: [{ name: "compact", description: "Clear\n history", argumentHint: "<x>" }, { name: "bad name" }, { name: "__internal" }, { name: "figma:use", description: 3 }], account: { email: "a@b" } })).toEqual([
      { name: "compact", description: "Clear history", argumentHint: "<x>" },
      { name: "figma:use", description: "", argumentHint: "" },
    ]);
    expect(reportedCommands({})).toBeNull();
    expect(reportedCommands(null)).toBeNull();
    expect(reportedCommands({ commands: Array.from({ length: 400 }, (_, i) => ({ name: `c${i}` })) })!.length).toBe(300);
  });

  test("each turn carries them: the first once the CLI answered, a later one at its start", async () => {
    const live = new ClaudeLive(fakeLiveBin("claude"), base, []);
    cleanup.push(() => live.close());
    const commandsOf = (events: Ev[]) => events.filter((e) => e.type === "commands").map((e) => (e.commands as { name: string }[]).map((c) => c.name));
    const first = watcher();
    live.turn(base, first.cb());
    await first.seen.done;
    expect(commandsOf(first.seen.events)).toEqual([["compact", "review"]]);
    expect(JSON.stringify(first.seen.events)).not.toContain("someone@example.com");
    const second = watcher();
    live.turn({ ...base, message: "again" }, second.cb());
    await second.seen.done;
    expect(commandsOf(second.seen.events)).toEqual([["compact", "review"]]);
  });
});
