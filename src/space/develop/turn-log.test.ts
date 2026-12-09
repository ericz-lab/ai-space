import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTurns, type DevTurn } from "../../web/develop-turns.ts";
import { removeTemp } from "../testing.ts";
import { RewindService, RewindStore } from "./rewind-service.ts";
import { prepare, record } from "./snapshots.ts";
import { DevelopStore } from "./store.ts";
import { pageLines } from "./transcript.ts";
import { TURNS_KEPT, TurnLog } from "./turn-log.ts";

/**
 * The transcript's past turns (docs/develop.md#transcript): each turn's run and figures kept when
 * it ends and placed back on the message that started it; a message added while a turn ran read
 * back as part of that turn, in every shape Claude Code is known (or assumed) to record it.
 */

setDefaultTimeout(60_000);

const FIXTURES = join(import.meta.dir, "fixtures");
const fixture = async (name: string) => pageLines(await Bun.file(join(FIXTURES, name)).text());
const kinds = (t: DevTurn) => t.steps.map((s) => (s.kind === "steer" ? `steer:${s.text}` : s.kind));

let root = "";
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-turns-")));
});
afterAll(() => removeTemp(root));

async function git(cwd: string, ...args: string[]): Promise<void> {
  const p = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } });
  if ((await p.exited) !== 0) throw new Error(`git ${args.join(" ")}: ${await new Response(p.stderr).text()}`);
}

describe("the turn log", () => {
  test("a session's turns oldest first, with their figures; they go with the session and beyond the cap", () => {
    const db = new Database(":memory:");
    const store = new DevelopStore(db);
    const log = new TurnLog(db);
    const p = store.addProject(root, "p");
    const s = store.addSession({ projectId: p.id, cwd: root, worktreeId: null, title: "", model: null, permission: "ask", effort: null });
    log.add({ runId: "r2", sessionId: s.id, startedAt: 2_000, endedAt: 2_500, status: "done", runtimeTurn: "turn-2" });
    log.add({ runId: "r1", sessionId: s.id, startedAt: 1_000, endedAt: 1_800, status: "error", model: "m", usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }, costUsd: 0.5 });
    expect(log.of(s.id)).toEqual([
      { runId: "r1", sessionId: s.id, startedAt: 1_000, endedAt: 1_800, durationMs: 800, status: "error", model: "m", usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }, costUsd: 0.5 },
      { runId: "r2", sessionId: s.id, startedAt: 2_000, endedAt: 2_500, durationMs: 500, status: "done", runtimeTurn: "turn-2" },
    ]);
    for (let i = 0; i < TURNS_KEPT; i++) log.add({ runId: `x${i}`, sessionId: s.id, startedAt: 10_000 + i, endedAt: 10_001 + i, status: "done" });
    expect(log.of(s.id)).toHaveLength(TURNS_KEPT);
    expect(log.of(s.id)[0]!.runId).toBe("x0");
    store.removeSession(s.id);
    expect(log.of(s.id)).toEqual([]);
    db.close();
  });
});

describe("a message added while a turn runs, read back", () => {
  test("established: Claude Code records it as a queued_command attachment after the call's results (2.1.340, stream-json)", async () => {
    const lines = await fixture("steer-queued-command.jsonl");
    // The queue's own bookkeeping lines are not drawn.
    expect(lines.some((l) => l.type === "queue-operation")).toBe(false);
    const turns = buildTurns(lines);
    expect(turns.map((t) => t.person)).toEqual(["Run the tests and fix what fails", "Thanks, now update the README"]);
    expect(kinds(turns[0]!)).toEqual(["tool", "steer:Also check the lint", "tool", "text"]);
  });

  test("established shape while an approval waits: after the edit's result; a picture with it; a background report is a notice", async () => {
    const turns = buildTurns(await fixture("steer-queued-approval.jsonl"));
    expect(turns).toHaveLength(1);
    expect(kinds(turns[0]!)).toEqual(["tool", "steer:keep --raw as an alias", "text", "notice", "text"]);
    expect(turns[0]!.steps.find((s) => s.kind === "notice")).toMatchObject({ text: expect.stringContaining("bun run build") });
  });

  test("assumed: a plain user line after the call's results", async () => {
    const turns = buildTurns(await fixture("steer-user-after-results.jsonl"));
    expect(turns).toHaveLength(1);
    expect(kinds(turns[0]!)).toEqual(["tool", "steer:and the lint", "tool", "text"]);
  });

  test("assumed: a plain user line written while the call is still open (an approval waiting), before its result", async () => {
    const turns = buildTurns(await fixture("steer-user-open-call.jsonl"));
    expect(turns.map((t) => t.person)).toEqual(["Delete the build folder", "Next: tag the release"]);
    expect(kinds(turns[0]!)).toEqual(["tool", "steer:only if it is ignored by git", "text"]);
    expect(turns[0]!.steps[0]).toMatchObject({ kind: "tool", state: "completed" });
  });

  test("a message that came as the turn ended (the CLI's next turn, the same run): joined by the run's marks, not by the record", async () => {
    const lines = await fixture("steer-end-of-turn.jsonl");
    // The record alone cannot tell: three turns.
    expect(buildTurns(lines).map((t) => t.person)).toEqual(["Summarise the diff", "in one line please", "Now commit it"]);
    const db = new Database(":memory:");
    const store = new DevelopStore(db);
    const log = new TurnLog(db);
    const rewind = new RewindService({ store, rewinds: new RewindStore(db), runs: { get: () => null }, runtimeKind: () => "claude-code", turns: log });
    const dir = join(root, "plain");
    await mkdir(dir, { recursive: true });
    const s = store.addSession({ projectId: store.addProject(dir, "plain").id, cwd: dir, worktreeId: null, title: "", model: null, permission: "ask", effort: null });
    const at = (t: string) => Date.parse(`2026-12-09T10:00:${t}Z`);
    // The first run took the first message and the one added at its end; the second, the last.
    log.add({ runId: "run-a", sessionId: s.id, startedAt: at("01.000"), endedAt: at("09.000"), status: "done", model: "claude-sonnet-5-5", usage: { inputTokens: 10, outputTokens: 200, cacheReadTokens: 30_000, cacheWriteTokens: 1_000 }, costUsd: 0.0421 });
    log.add({ runId: "run-b", sessionId: s.id, startedAt: at("09.500"), endedAt: at("13.000"), status: "done" });
    const marked = (await rewind.annotate(store.session(s.id)!, lines))!;
    expect(marked.map((l) => (l.turn ? "turn" : l.steer ? "steer" : ""))).toEqual(["turn", "", "steer", "", "turn", ""]);
    const turns = buildTurns(marked);
    expect(turns.map((t) => t.person)).toEqual(["Summarise the diff", "Now commit it"]);
    expect(kinds(turns[0]!)).toEqual(["text", "steer:in one line please", "text"]);
    // The footer's figures: the run's, never estimated; a run that reported none has its duration only.
    expect(turns[0]).toMatchObject({ durationMs: 8_000, usage: { input: 10, output: 200, cacheRead: 30_000, cacheWrite: 1_000 }, costUsd: 0.0421, model: "claude-sonnet-5-5" });
    expect(turns[1]).toMatchObject({ durationMs: 3_500 });
    expect(turns[1]!.usage).toBeUndefined();
    expect(turns[1]!.costUsd).toBeUndefined();
    db.close();
  });
});

describe("past turns' figures on a git repository", () => {
  test("by the snapshot's run; a turn run elsewhere (the CLI, before this) has none", async () => {
    const dir = join(root, "repo");
    await mkdir(dir, { recursive: true });
    await git(dir, "init", "-q");
    await writeFile(join(dir, "a.txt"), "a\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", "one");
    const db = new Database(":memory:");
    const store = new DevelopStore(db);
    const log = new TurnLog(db);
    const rewind = new RewindService({ store, rewinds: new RewindStore(db), runs: { get: () => null }, runtimeKind: () => "claude-code", turns: log });
    const s = store.addSession({ projectId: store.addProject(dir, "repo").id, cwd: dir, worktreeId: null, title: "", model: null, permission: "ask", effort: null });
    const t0 = Date.now() - 60_000;
    const snap = (await prepare(dir, () => t0 + 10_000))!;
    await record(snap, s.id, "run-2");
    // The run's own clock is a little off its snapshot's: the snapshot's run decides.
    log.add({ runId: "run-2", sessionId: s.id, startedAt: t0 + 10_050, endedAt: t0 + 14_000, status: "done", usage: { inputTokens: 5, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.01 });
    const iso = (ms: number) => new Date(ms).toISOString();
    const lines = [
      { type: "user", uuid: "u1", timestamp: iso(t0), message: { content: "typed in the CLI" } },
      { type: "assistant", uuid: "a1", timestamp: iso(t0 + 2_000), message: { content: [{ type: "text", text: "ok" }] } },
      { type: "user", uuid: "u2", timestamp: iso(t0 + 10_100), message: { content: "from the page" } },
      { type: "assistant", uuid: "a2", timestamp: iso(t0 + 13_000), message: { content: [{ type: "text", text: "done" }] } },
    ];
    const marked = (await rewind.annotate(store.session(s.id)!, lines))!;
    expect(marked[2]).toMatchObject({ snapshot: 1, turn: { durationMs: 3_950, costUsd: 0.01 } });
    expect(marked[0]).not.toHaveProperty("turn");
    const turns = buildTurns(marked);
    expect(turns[0]!.usage).toBeUndefined();
    expect(turns[0]!.durationMs).toBeUndefined();
    expect(turns[1]).toMatchObject({ snapshot: 1, durationMs: 3_950, costUsd: 0.01, usage: { input: 5, output: 6 } });
    db.close();
  });
});
