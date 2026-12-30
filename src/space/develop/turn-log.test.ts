import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildTurns, messagesToEvents, type DevTurn, type HistoryMessageLike } from "../../web/develop/develop-turns.ts";
import { createAgentRoutes } from "../agents/api.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import { findRollouts } from "../runtimes/codex-rollouts.ts";
import { readCodexTranscript, readCodexTurns } from "../runtimes/transcripts.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createDevelopRoutes } from "./api.ts";
import { createDevelopRewindRoutes } from "./rewind-api.ts";
import { RewindService, RewindStore } from "./rewind-service.ts";
import { DevelopService, type SessionView } from "./service.ts";
import { type Prepared, prepare, record } from "./snapshots.ts";
import { DevelopStatus } from "./status.ts";
import { DevelopStatusStore, DevelopStore } from "./store.ts";
import { pageLines } from "./transcript.ts";
import { TURNS_KEPT, TurnLog } from "./turn-log.ts";

/**
 * The transcript's past turns (docs/develop.md#transcript): each turn's run and figures kept when
 * it ends and placed back on the message that started it; a message added while a turn ran read
 * back as part of that turn, in every shape Claude Code is known (or assumed) to record it; and
 * Codex's turn ids, which carry those marks and a conversation rewind (`thread/fork` through the
 * turn before), with the stand-in Codex app-server through the chat route.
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

describe("Codex's turn ids", () => {
  test("a rollout's messages name their turn; a second message of a turn is one added while it ran", async () => {
    const home = join(root, "codex-read");
    const cwd = join(root, "codex-dir");
    await mkdir(join(home, "sessions", "2026", "12", "09"), { recursive: true });
    const sid = "019b0000-0000-7000-8000-00000000c0de";
    // The shape of a 0.167 rollout (keys as written by the installed CLI; the words are the test's).
    const lines = [
      { type: "session_meta", payload: { id: sid, cwd, cli_version: "0.167.0" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "019b0001-aaaa-7000-8000-000000000001", model_context_window: 258000 } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n</environment_context>" }] } },
      { type: "turn_context", payload: { turn_id: "019b0001-aaaa-7000-8000-000000000001", cwd } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the cart" }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "and its test" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixed both." }] } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "019b0001-aaaa-7000-8000-000000000001" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "019b0002-bbbb-7000-8000-000000000002" } },
      { type: "turn_context", payload: { turn_id: "019b0002-bbbb-7000-8000-000000000002", cwd } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Ship it" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Shipped." }] } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "019b0002-bbbb-7000-8000-000000000002" } },
    ];
    await writeFile(join(home, "sessions", "2026", "12", "09", `rollout-2026-12-09T10-00-00-${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
    const messages = (await readCodexTranscript(cwd, sid, home))!;
    expect(messages.filter((m) => m.role === "user")).toEqual([
      { role: "user", text: "Fix the cart", turnId: "019b0001-aaaa-7000-8000-000000000001" },
      { role: "user", text: "and its test", turnId: "019b0001-aaaa-7000-8000-000000000001" },
      { role: "user", text: "Ship it", turnId: "019b0002-bbbb-7000-8000-000000000002" },
    ]);
    expect(await readCodexTurns(cwd, sid, home)).toEqual([{ id: "019b0001-aaaa-7000-8000-000000000001", text: "Fix the cart" }, { id: "019b0002-bbbb-7000-8000-000000000002", text: "Ship it" }]);
    const marks = { "019b0002-bbbb-7000-8000-000000000002": { snapshot: 2, turn: { durationMs: 4_000, status: "done", usage: { inputTokens: 400, outputTokens: 50, cacheReadTokens: 600, cacheWriteTokens: 0 } } } };
    const turns = buildTurns(messagesToEvents(messages as HistoryMessageLike[], marks));
    expect(turns.map((t) => [t.person, t.uuid, t.snapshot])).toEqual([["Fix the cart", "019b0001-aaaa-7000-8000-000000000001", undefined], ["Ship it", "019b0002-bbbb-7000-8000-000000000002", 2]]);
    expect(kinds(turns[0]!)).toEqual(["steer:and its test", "text"]);
    expect(turns[1]).toMatchObject({ durationMs: 4_000, usage: { input: 400, output: 50, cacheRead: 600 } });
    expect(turns[0]!.usage).toBeUndefined();
    // A pending conversation rewind shows the conversation through its turn only.
    expect(buildTurns(messagesToEvents(messages as HistoryMessageLike[], marks, "019b0001-aaaa-7000-8000-000000000001")).map((t) => t.person)).toEqual(["Fix the cart"]);
  });

  describe("through the chat route, with the stand-in app-server", () => {
    let base = "";
    let server: ReturnType<typeof Bun.serve>;
    let runtimes: RuntimeRegistry;
    let project = "";
    let codexHome = "";
    const db = new Database(":memory:");
    const runs = new RunRegistry(db);
    const store = new DevelopStore(db);
    const log = new TurnLog(db);
    let develop: DevelopService;
    let status: DevelopStatus;
    let recording: Promise<unknown>[] = [];
    const saved = { CODEX_HOME: process.env.CODEX_HOME, FAKE_LIVE_RECORD: process.env.FAKE_LIVE_RECORD };

    beforeAll(async () => {
      project = join(root, "codex-project");
      codexHome = join(root, "codex-home");
      await mkdir(project, { recursive: true });
      await git(project, "init", "-q");
      await writeFile(join(project, "a.txt"), "a\n");
      await git(project, "add", "-A");
      await git(project, "commit", "-q", "-m", "one");
      // The stand-in keeps a rollout where the Server reads Codex's (CODEX_HOME), as Codex does.
      process.env.CODEX_HOME = codexHome;
      process.env.FAKE_LIVE_RECORD = "1";
      const ws = workspacePaths(join(root, "codex-space"));
      runtimes = new RuntimeRegistry({ default: "codex", runtimes: [{ name: "codex", kind: "codex-cli", bin: fakeLiveBin("codex") }] });
      const rewind = new RewindService({ store, rewinds: new RewindStore(db), runs, runtimeKind: (n) => runtimes.get(n)?.kind, turns: log, codexHome });
      status = new DevelopStatus({ store, status: new DevelopStatusStore(db), runs, turns: log });
      const pending = new Map<number, Promise<Prepared | null>>();
      recording = [];
      develop = new DevelopService({
        store,
        runs,
        hooks: status,
        rewind,
        turns: {
          before: async (s) => void pending.set(s.id, prepare(s.cwd)),
          started: (id, runId) => void recording.push((pending.get(id) ?? Promise.resolve(null)).then((p) => (p ? record(p, id, runId) : null)).catch(() => null)),
        },
        worktrees: { add: async () => { throw new Error("no worktrees here"); }, get: () => undefined },
      });
      const routes = { ...createAgentRoutes({ ws, registry: new AppRegistry(), layout: new LayoutStore(db), sessions: new SessionStore(db), runtimes, runs, defaultModel: "codex/intermediate", home: join(root, "codex-space"), develop }), ...createDevelopRoutes({ service: develop, rewind, status }), ...createDevelopRewindRoutes({ rewind }) };
      server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
      base = `http://127.0.0.1:${server.port}`;
    });
    afterAll(async () => {
      await Promise.all(recording);
      server.stop(true);
      status.close();
      develop.close();
      await runs.shutdown(0);
      // The app-server stays for the next turn, in the project's directory: it goes before the folder (Windows).
      await runtimes.closeLive();
      db.close();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
      const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: (await r.json()) as T };
    };
    const turn = async (id: number, message: string) => {
      const r = await fetch(`${base}/api/agents/space/developer/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ develop: id, message, interactive: true }) });
      expect(r.status).toBe(200);
      const text = await r.text();
      for (let i = 0; i < 200; i++) {
        const s = (await call<{ session: SessionView }>("GET", `/api/develop/sessions/${id}`)).body.session;
        if (s.state !== "working" && s.state !== "needs-you" && log.of(id).length && log.of(id).at(-1)!.runId === s.runId) {
          await Promise.all(recording);
          return text;
        }
        await Bun.sleep(20);
      }
      throw new Error("the turn did not end");
    };
    const history = async (id: number) => {
      const own = (await call<{ events: unknown[] | null; marks?: Record<string, unknown>; cutAfter?: string }>("GET", `/api/develop/sessions/${id}/transcript`)).body;
      const s = (await call<{ session: SessionView }>("GET", `/api/develop/sessions/${id}`)).body.session;
      const messages = (await call<{ messages: HistoryMessageLike[] }>("GET", `/api/agents/space/developer/sessions/${encodeURIComponent((s.sid ?? s.forkOf)!)}`)).body.messages;
      return { own, turns: buildTurns(messagesToEvents(messages, own.marks, own.cutAfter)) };
    };

    test("each turn keeps Codex's id; the history carries it, the turn's snapshot and its figures; rewinding the conversation forks through the turn before", async () => {
      const projectId = (await call<{ project: { id: number } }>("POST", "/api/develop/projects", { path: project })).body.project.id;
      const s = (await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: projectId, mode: "checkout" })).body.session;
      await turn(s.id, "usage");
      await turn(s.id, "second");
      await turn(s.id, "third");
      const logged = log.of(s.id);
      expect(logged.every((t) => typeof t.runtimeTurn === "string")).toBe(true);
      expect(new Set(logged.map((t) => t.runtimeTurn)).size).toBe(3);
      expect(logged[0]).toMatchObject({ usage: { inputTokens: 400, outputTokens: 50, cacheReadTokens: 600 } });

      const before = await history(s.id);
      expect(before.own.events).toBeNull();
      expect(before.turns.map((t) => t.person)).toEqual(["usage", "second", "third"]);
      expect(before.turns.map((t) => t.uuid)).toEqual(logged.map((t) => t.runtimeTurn));
      expect(before.turns.map((t) => t.snapshot)).toEqual([1, 2, 3]);
      expect(before.turns[0]).toMatchObject({ usage: { input: 400, output: 50, cacheRead: 600 }, durationMs: logged[0]!.durationMs });
      // The run's start is the turn's time (a rewind's marker is placed by it).
      expect(before.turns.map((t) => t.startedAt)).toEqual(logged.map((t) => t.startedAt));

      // Rewind the conversation to before the third turn: offered, a fork through the second.
      const third = before.turns[2]!.uuid!;
      const preview = (await call<{ preview: { conversation: { ok: boolean; how?: string }; files: { ok: boolean }; turn: { text: string; snapshot: number } } }>("POST", `/api/develop/sessions/${s.id}/rewind/preview`, { turn: third })).body.preview;
      expect(preview.conversation).toEqual({ ok: true, how: "fork" });
      expect(preview.files.ok).toBe(true);
      expect(preview.turn).toMatchObject({ text: "third", snapshot: 3 });
      // Archived in Codex, which would refuse to fork it: said now, not by the next message.
      const kept = (await findRollouts((await call<{ session: SessionView }>("GET", `/api/develop/sessions/${s.id}`)).body.session.sid!, codexHome))[0]!.path;
      const away = join(codexHome, "archived_sessions", basename(kept));
      await mkdir(dirname(away), { recursive: true });
      await rename(kept, away);
      expect((await call("POST", `/api/develop/sessions/${s.id}/rewind/preview`, { turn: third })).body).toMatchObject({ preview: { conversation: { ok: false, reason: "archived" }, files: { ok: true } } });
      await rename(away, kept);
      expect((await call("POST", `/api/develop/sessions/${s.id}/rewind`, { turn: third, what: "conversation" })).status).toBe(200);
      const cut = await history(s.id);
      expect(cut.own.cutAfter).toBe(before.turns[1]!.uuid);
      expect(cut.turns.map((t) => t.person)).toEqual(["usage", "second"]);
      // The next turn continues a copy of the thread through the second turn; the original is kept.
      const reply = await turn(s.id, "fourth");
      expect(reply).toContain(`[through ${before.turns[1]!.uuid}]`);
      const after = (await call<{ session: SessionView }>("GET", `/api/develop/sessions/${s.id}`)).body.session;
      expect(after.sid).not.toBe(s.sid);
      expect((await history(s.id)).turns.map((t) => t.person)).toEqual(["usage", "second", "fourth"]);

      // Before the first turn: a new conversation.
      const first = (await history(s.id)).turns[0]!.uuid!;
      expect((await call<{ preview: { conversation: { ok: boolean; how?: string } } }>("POST", `/api/develop/sessions/${s.id}/rewind/preview`, { turn: first })).body.preview.conversation).toEqual({ ok: true, how: "new" });
    });
  });
});
