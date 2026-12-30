import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRoutes } from "../agents/api.ts";
import { type RunListener, RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import type { Usage } from "../runtimes/types.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import { createTeamRoutes } from "../team/api.ts";
import { OpenConversations } from "../conversations/open.ts";
import { DEVELOPER_AGENT } from "../agents/builtin.ts";
import { TeamStore, delegable, memberable } from "../team/store.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { WorktreeService } from "../worktrees/service.ts";
import { WorktreeStore } from "../worktrees/store.ts";
import { createDevelopRoutes } from "./api.ts";
import { developReplyPort } from "./inbox.ts";
import { DevelopService, type SessionView } from "./service.ts";
import { DEVELOP_TURN_TAG, DevelopStatus, type DevelopNotification, type TurnRow, addTurn, cleanTitle, turnCost } from "./status.ts";
import { DevelopStatusStore, DevelopStore } from "./store.ts";
import { TurnLog } from "./turn-log.ts";
import { limitOf, turnReport, turnShare } from "./usage.ts";

/**
 * Usage and status of the Develop page (docs/develop.md#usage-and-status): what the runtimes'
 * recorded lines say, the ledger row and the session's totals of a turn, the Space's budget before a
 * turn, the states a session goes through and the notifications they send, the model title, the
 * worktree made again, search, and the lists the Developer is kept out of.
 */

setDefaultTimeout(30_000);

const FIXTURE = join(import.meta.dir, "..", "runtimes", "fixtures", "claude-background.jsonl");

describe("what the runtimes report", () => {
  test("a recorded Claude Code turn: the four token kinds, the model, the context and its window", async () => {
    const lines = (await Bun.file(FIXTURE).text()).split("\n").filter(Boolean);
    const firstTurn = lines.slice(0, lines.findIndex((l) => l.includes('"type":"result"')) + 1);
    const r = turnReport(firstTurn);
    expect(r.usage).toEqual({ inputTokens: 6, outputTokens: 358, cacheReadTokens: 110435, cacheWriteTokens: 21225 });
    expect(r.model).toBe("claude-sonnet-5-5");
    expect(r.contextWindow).toBe(1_000_000);
    expect(r.contextTokens).toBeGreaterThan(40_000);
    expect(r.results).toHaveLength(1);
    expect(r.limits).toEqual([]);
  });

  test("a turn whose cost the runtime could not take out: from the conversation's totals before it, or none when that cannot be told", async () => {
    const results = (await Bun.file(FIXTURE).text()).split("\n").filter((l) => l.includes('"type":"result"') && l.includes("total_cost_usd"));
    const [one, two] = results.map((l) => turnReport([l]));
    const first = turnShare(one!, undefined);
    expect(first.costUsd).toBeCloseTo(0.0995355, 7);
    const second = turnShare(two!, first.after);
    expect(second.costUsd).toBeCloseTo(0.1053469 - 0.0995355, 7);
    expect(second.usage).toEqual({ inputTokens: 4, outputTokens: 15, cacheReadTokens: 46854, cacheWriteTokens: 242 });
    // The same line without the earlier totals: its total is not its own, so no figure, and the next turn has one to compare with.
    expect(turnShare(two!, undefined)).toEqual({ usage: second.usage!, after: second.after! });
    // Then the list price, when the model has one; else nothing.
    const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(turnCost({ usage }, "m", { input: 3, output: 15 })).toBe(3);
    expect(turnCost({ usage }, "m", undefined)).toBeUndefined();
    expect(turnCost({ usage, costUsd: 0.5 }, "m", { input: 3, output: 15 })).toBe(0.5);
  });

  test("a long-context price is one request's: each request by itself, what is known only as a sum at the base rate", () => {
    const price = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, tiers: [{ over: 272_000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }] };
    const times = (n: number, u: Usage): Usage => ({ inputTokens: u.inputTokens * n, outputTokens: u.outputTokens * n, cacheReadTokens: u.cacheReadTokens * n, cacheWriteTokens: u.cacheWriteTokens * n });
    const small = { inputTokens: 5000, cacheReadTokens: 55_000, cacheWriteTokens: 0, outputTokens: 800 };
    const long = { inputTokens: 100_000, cacheReadTokens: 200_000, cacheWriteTokens: 0, outputTokens: 1000 };
    const each = (5000 * 2 + 55_000 * 0.2 + 800 * 10) / 1e6;
    const over = (100_000 * 4 + 200_000 * 0.4 + 1000 * 15) / 1e6;
    // Twenty requests of 60,000 tokens: $0.58, not the $1.08 of one request of 1.2 million.
    const twenty = { usage: times(20, small), requests: Array.from({ length: 20 }, () => small) };
    expect(turnCost(twenty, "m", price)).toBeCloseTo(0.58, 9);
    expect(turnCost({ usage: twenty.usage }, "m", price)).toBeCloseTo(0.58, 9);
    // One that was over the threshold is at the long rate, alone; tokens no request covers are at the base rate.
    const mixed = { ...long, inputTokens: 105_000, cacheReadTokens: 255_000, outputTokens: 1800 };
    expect(turnCost({ usage: mixed, requests: [long, small] }, "m", price)).toBeCloseTo(over + each, 9);
    expect(turnCost({ usage: mixed, requests: [long] }, "m", price)).toBeCloseTo(over + each, 9);
    // Requests that do not fit the sum are not believed.
    expect(turnCost({ usage: small, requests: [long] }, "m", price)).toBeCloseTo(each, 9);
    // As Codex's result line carries them.
    const line = turnReport([JSON.stringify({ type: "result", usage: { input_tokens: 105_000, cache_read_input_tokens: 255_000, output_tokens: 1800 }, requests: [[100_000, 200_000, 0, 1000], [5000, 55_000, 0, 800], ["x"], null] })]);
    expect(line.requests).toEqual([long, small]);
    expect(turnCost(line, "m", price)).toBeCloseTo(over + each, 9);
  });

  /** A result line: the main conversation's own tokens, and the totals with the cost. */
  const resultLine = (own: number, total: number, cost: number, more: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "result", usage: { input_tokens: own, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, total_cost_usd: cost, modelUsage: { "claude-opus-5-6": { inputTokens: total, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cost } }, ...more });
  const before = { costUsd: 7, inputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const child = JSON.stringify({ type: "assistant", parent_tool_use_id: "toolu_1", message: { model: "claude-haiku-5-5", usage: { input_tokens: 9, output_tokens: 1 } } });

  test("a resumed turn that ran subagents: the growth since the totals known, its tokens too; more than its own without them is not guessed", () => {
    expect(turnShare(turnReport([child, resultLine(20, 900, 8.5)]), before)).toMatchObject({ costUsd: 1.5, usage: { inputTokens: 400, outputTokens: 10 }, after: { costUsd: 8.5, inputTokens: 900 } });
    expect(turnShare(turnReport([resultLine(20, 900, 8.5, { subagent_stats: { spawned: 2 } })]), before).costUsd).toBe(1.5);
    const without = turnShare(turnReport([resultLine(20, 900, 8.5)]), before);
    expect(without.costUsd).toBeUndefined();
    expect(without.usage).toMatchObject({ inputTokens: 20 });
    // Nothing known of the totals before, or totals lower than those: the old spending is in there, or it is another count.
    expect(turnShare(turnReport([child, resultLine(20, 900, 8.5)]), undefined).costUsd).toBeUndefined();
    expect(turnShare(turnReport([child, resultLine(20, 400, 2)]), before).costUsd).toBeUndefined();
    // Totals that started at zero with this turn are its own, whatever was known before.
    expect(turnShare(turnReport([resultLine(20, 20, 0.1)]), before).costUsd).toBe(0.1);
  });

  test("a turn whose own share the runtime says: summed, subagents included, the totals kept for the next", () => {
    const line = (cost?: number) => JSON.stringify({ type: "result", usage: { input_tokens: 4, output_tokens: 2 }, modelUsage: { "a/b": { inputTokens: 400, outputTokens: 200 } }, ...(cost !== undefined ? { turn_cost_usd: cost } : {}) });
    const usage = { inputTokens: 8, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 };
    // Through the model gateway: no totals.
    expect(turnShare(turnReport([line(0.25), line(0.5)]), before)).toEqual({ costUsd: 0.75, usage });
    expect(turnShare(turnReport([line(0.25), line()]), before)).toEqual({ usage });
    const said = turnReport([resultLine(20, 900, 8.5, { turn_cost_usd: 1.5, turn_usage: { input_tokens: 400, output_tokens: 10 } })]);
    expect(said.usage).toMatchObject({ inputTokens: 400 });
    expect(turnShare(said, undefined)).toMatchObject({ costUsd: 1.5, usage: { inputTokens: 400 }, after: { costUsd: 8.5 } });
  });

  test("the turn's model and context are the conversation's own, though a subagent's model spent more", () => {
    const main = JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 70, output_tokens: 1 } } });
    const r = turnReport([main, child, JSON.stringify({ type: "result", modelUsage: { "claude-haiku-5-5": { costUSD: 3, contextWindow: 200_000 }, "claude-sonnet-5-5[1m]": { costUSD: 1, contextWindow: 1_000_000 } } })]);
    expect(r).toMatchObject({ model: "claude-sonnet-5-5[1m]", contextWindow: 1_000_000, contextTokens: 70, subagents: true });
  });

  test("a rate limit line: the window, how it stands, its reset in milliseconds", () => {
    expect(limitOf({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1_765_000_000, rateLimitType: "five_hour", utilization: 0.91 } })).toEqual({ window: "five_hour", status: "warning", utilization: 0.91, resetsAt: 1_765_000_000_000 });
    expect(limitOf({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } })).toEqual({ window: "seven_day", status: "rejected", utilization: null, resetsAt: null });
    expect(limitOf({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } })).toBeUndefined();
  });

  test("Codex's result line: usage and context as codex-live writes them; a runtime that reports nothing gives nothing", () => {
    const codex = turnReport(['{"type":"result","session_id":"t","is_error":false,"usage":{"input_tokens":400,"cache_read_input_tokens":600,"cache_creation_input_tokens":0,"output_tokens":50},"context":{"tokens":1050,"window":258000}}']);
    expect(codex).toMatchObject({ usage: { inputTokens: 400, cacheReadTokens: 600, outputTokens: 50 }, contextTokens: 1050, contextWindow: 258000 });
    // Codex's turn id, as codex-live writes it once `turn/start` answered: kept with the turn.
    expect(turnReport(['{"type":"system","subtype":"runtime_turn","turn_id":"019b2f4e-0c1d-7a00-8e3b-5a9c2d1f0e77"}']).runtimeTurn).toBe("019b2f4e-0c1d-7a00-8e3b-5a9c2d1f0e77");
    expect(turnReport(['{"type":"system","subtype":"runtime_turn","turn_id":"bad id with spaces"}']).runtimeTurn).toBeUndefined();
    expect(turnShare(codex, undefined).costUsd).toBeUndefined();
    const bare = turnReport(['{"type":"result","session_id":"s","is_error":false,"result":""}']);
    expect(bare.usage).toBeUndefined();
    expect(bare.contextTokens).toBeUndefined();
  });

  test("a session's totals add up turn by turn; a turn without a cost leaves the cost and counts as unpriced", () => {
    const one = addTurn(null, { usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0 }, costUsd: 0.25, model: "a", contextTokens: 110, contextWindow: 200_000, durationMs: 1000 });
    const two = addTurn(one, { durationMs: 500 });
    expect(two).toMatchObject({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, costUsd: 0.25, unpriced: 1, turns: 2, contextTokens: 110, contextWindow: 200_000, model: "a", lastTurn: { tokens: 0, costUsd: null, durationMs: 500 } });
  });

  test("a model's title is one clean line", () => {
    expect(cleanTitle('"Fix the cart total."\nsecond line')).toBe("Fix the cart total");
    expect(cleanTitle("Title: 修复购物车")).toBe("修复购物车");
    expect(cleanTitle("   ")).toBe("");
  });
});

describe("a session that waits, in front of the person or not", () => {
  const WAIT = 25;
  const later = () => Bun.sleep(WAIT * 3);
  const ID = 1;
  const PAGE = `develop:${ID}`;

  /** One running session over the real status, whose run asks and is answered by hand. */
  function waiting(setting = "needs-you") {
    const session = { id: ID, title: "Fix login", runId: "r1", state: "idle", unread: false };
    const run = { id: "r1", status: "running", runtime: "claude" };
    const open = new OpenConversations();
    const sent: DevelopNotification[] = [];
    /** The keys the inbox still has to handle. */
    const toHandle = new Set<string>();
    const now = { setting, state: "idle", asks: [] as string[] };
    let listener: RunListener | undefined;
    const status = new DevelopStatus({
      store: { session: () => session, sessions: () => [] },
      status: { setStatus: (_: number, v: string) => v !== now.state && ((now.state = v), true), setting: () => now.setting, setNotice: () => {}, counts: () => ({}) },
      runs: { get: () => run, waiting: () => (now.asks.length ? [run] : []), openRequests: () => now.asks, subscribe: (_: string, __: number, l: RunListener) => ((listener = l), () => {}) },
      shown: () => open.has(PAGE),
      onLeave: (fn: () => void) => open.onLeave(fn),
      unansweredMs: WAIT,
      notify: async (n: DevelopNotification) => void (sent.push(n), toHandle.add(n.key)),
      settled: (key: string) => void toHandle.delete(key),
    } as unknown as ConstructorParameters<typeof DevelopStatus>[0]);
    status.started(ID, run);
    const said = (asks: string[], type: string) => {
      now.asks = asks;
      listener!.onEvent({ line: JSON.stringify({ type, id: "a" }) } as Parameters<RunListener["onEvent"]>[0]);
    };
    return {
      status, sent, now, toHandle,
      ask: (title = "rm -rf build") => said([JSON.stringify({ type: "approval_request", id: "a", tool: "Bash", title })], "approval_request"),
      answer: () => said([], "approval_resolved"),
      /** The requests open now, by title, after one came or was answered. */
      open: (titles: string[], type: "approval_request" | "approval_resolved") => said(titles.map((title) => JSON.stringify({ type: "approval_request", id: title, tool: "Bash", title })), type),
      /** A device shows it, as a conversation, until the returned function is called. */
      look: () => open.look([PAGE]),
    };
  }

  test("left without an answer: told of a little later, once", async () => {
    const s = waiting();
    const leave = s.look();
    s.ask();
    await later();
    expect(s.sent).toEqual([]);
    leave();
    expect(s.sent).toEqual([]);
    await later();
    expect(s.sent).toEqual([expect.objectContaining({ title: "Waiting for you: Fix login", text: "Bash: rm -rf build", key: `develop:${ID}:needs`, session: ID })]);
    // Looked at and left again: it was said already. A later wait is another one.
    s.look()();
    await later();
    expect(s.sent).toHaveLength(1);
    // Looked at is not answered: the inbox has it until then.
    expect([...s.toHandle]).toEqual([`develop:${ID}:needs`]);
    s.answer();
    expect([...s.toHandle]).toEqual([]);
    s.ask("ls");
    expect(s.sent.map((n) => n.text)).toEqual(["Bash: rm -rf build", "Bash: ls"]);
    s.status.close();
  });

  test("a request that came while another waited is told of once that one is answered, unless it is answered soon too", async () => {
    const s = waiting();
    s.open(["ls"], "approval_request");
    s.open(["ls", "rm x"], "approval_request");
    await later();
    expect(s.sent.map((n) => n.text)).toEqual(["Bash: ls"]);
    s.open(["rm x"], "approval_resolved");
    expect(s.sent).toHaveLength(1);
    await later();
    expect(s.sent.map((n) => n.text)).toEqual(["Bash: ls", "Bash: rm x"]);
    s.open(["rm x", "pwd"], "approval_request");
    s.open(["pwd"], "approval_resolved");
    s.open([], "approval_resolved");
    await later();
    expect(s.sent).toHaveLength(2);
    // Answered in front of the session, which is then left with the other open.
    s.open(["a"], "approval_request");
    s.open(["a", "b"], "approval_request");
    const leave = s.look();
    s.open(["b"], "approval_resolved");
    await later();
    expect(s.sent).toHaveLength(3);
    leave();
    await later();
    expect(s.sent.at(-1)!.text).toBe("Bash: b");
    s.status.close();
  });

  test("the old page's own stream counts the same", async () => {
    const s = waiting();
    const leave = s.status.watch(() => {}, ID);
    s.ask();
    leave();
    await later();
    expect(s.sent).toHaveLength(1);
    s.status.close();
  });

  test("told of while nobody looked: not again when a page that showed it since is left", async () => {
    const s = waiting();
    s.ask();
    expect(s.sent).toHaveLength(1);
    s.look()();
    await later();
    expect(s.sent).toHaveLength(1);
    s.status.close();
  });

  test("answered meanwhile, back on the page in time, notifications off, or stopped: nothing", async () => {
    const answered = waiting();
    let leave = answered.look();
    answered.ask();
    leave();
    answered.answer();
    const back = waiting();
    leave = back.look();
    back.ask();
    leave();
    back.look();
    const off = waiting("off");
    leave = off.look();
    off.ask();
    leave();
    const closed = waiting();
    leave = closed.look();
    closed.ask();
    leave();
    closed.status.close();
    await later();
    expect([answered, back, off, closed].map((s) => s.sent.length)).toEqual([0, 0, 0, 0]);
    for (const s of [answered, back, off]) s.status.close();
  });

  test("two devices show it: told of once the last one is left", async () => {
    const s = waiting();
    const phone = s.look();
    const computer = s.look();
    s.ask();
    phone();
    await later();
    expect(s.sent).toEqual([]);
    computer();
    await later();
    expect(s.sent).toHaveLength(1);
    s.status.close();
  });
});

describe("a Developer turn's usage and status", () => {
  let root = "";
  let project = "";
  let fixtures = "";
  let base = "";
  let server: ReturnType<typeof Bun.serve>;
  let runtimes: RuntimeRegistry;
  const db = new Database(":memory:");
  const sessions = new SessionStore(db);
  const runs = new RunRegistry(db);
  const rows: TurnRow[] = [];
  const sent: DevelopNotification[] = [];
  const titled: string[] = [];
  let refusal: { message: string; resetsAt: number } | undefined;
  let inShell = 0;
  let listPrice: { input: number; output: number } | undefined;
  let titleAnswer: string | undefined = "Look at the cart";
  let develop: DevelopService;
  let status: DevelopStatus;
  let turnLog: TurnLog;
  let worktrees: WorktreeService;
  let chatRoute: (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;
  const team = new TeamStore(db);

  const git = async (cwd: string, ...args: string[]) => {
    const p = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
    if ((await p.exited) !== 0) throw new Error(`git ${args.join(" ")}: ${await new Response(p.stderr).text()}`);
  };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-status-")));
    const ws = workspacePaths(join(root, "home"));
    project = join(root, "code", "shop");
    fixtures = join(root, "fixtures");
    await mkdir(project, { recursive: true });
    await mkdir(fixtures);
    await git(project, "init", "-q");
    await writeFile(join(project, "README.md"), "shop\n");
    await git(project, "add", "README.md");
    await git(project, "commit", "-q", "-m", "one");
    runtimes = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: fakeLiveBin("claude"), chatArgs: [] }] });
    worktrees = new WorktreeService({ store: new WorktreeStore(db), home: ws.home });
    const store = new DevelopStore(db);
    turnLog = new TurnLog(db);
    status = new DevelopStatus({
      store,
      turns: turnLog,
      status: new DevelopStatusStore(db),
      runs,
      ledger: (row) => rows.push(row),
      budget: () => refusal,
      shown: (id) => id === inShell,
      price: () => listPrice,
      notify: async (n) => void sent.push(n),
      title: async (message) => {
        titled.push(message);
        return titleAnswer;
      },
    });
    develop = new DevelopService({
      store,
      runs,
      hooks: status,
      worktrees: {
        add: async (repo, name) => {
          const { worktree } = await worktrees.add({ repo, ...(name ? { name } : {}) }, { topicId: null, delegationId: null, agent: null });
          return { id: worktree.id, path: worktree.path, branch: worktree.branch };
        },
        get: (id) => worktrees.get(id),
        restore: (id) => worktrees.restore(id),
      },
    });
    const agentRoutes = createAgentRoutes({ ws, registry: new AppRegistry(), layout: new LayoutStore(db), sessions, runtimes, runs, defaultModel: "sonnet", develop });
    chatRoute = (agentRoutes["/api/agents/:app/:agent/chat"] as { POST: typeof chatRoute }).POST;
    const teamRoutes = createTeamRoutes({ team, modelOptions: () => [], agents: () => [{ id: "space/director", title: "Director", description: "" }, { id: "space/engineer", title: "Engineer", description: "" }, { id: "space/developer", title: "Developer", description: "" }, { id: "david/space/developer", title: "Developer", description: "", peer: "david" }] });
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: { ...agentRoutes, ...teamRoutes, ...createDevelopRoutes({ service: develop, status, heartbeatMs: 50 }) } });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    server.stop(true);
    status.close();
    develop.close();
    await runs.shutdown(0);
    // The live CLIs stay for the next turn, in the project's directory: they go before the folder (Windows).
    await runtimes.closeLive();
    db.close();
    await removeTemp(root);
  });

  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as T };
  };
  const view = async (id: number) => (await call<{ session: SessionView }>("GET", `/api/develop/sessions/${id}`)).body.session;
  const turn = async (id: number, message: string) => {
    const r = await fetch(`${base}/api/agents/space/developer/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ develop: id, message, interactive: true }) });
    const runId = r.headers.get("x-run-id");
    if (runId) void r.body?.cancel();
    return { status: r.status, runId, error: runId ? "" : await r.text() };
  };
  const until = async (id: number, ok: (s: SessionView) => boolean): Promise<SessionView> => {
    for (let i = 0; i < 200; i++) {
      const s = await view(id);
      if (ok(s)) return s;
      await Bun.sleep(20);
    }
    throw new Error(`session ${id} never got there: ${JSON.stringify(await view(id))}`);
  };
  /** A recorded turn the stand-in plays back. */
  const fixture = async (name: string, sid: string, last: Record<string, unknown>, extra: Record<string, unknown>[] = []) => {
    const path = join(fixtures, `${name}.jsonl`);
    const lines = [
      { type: "system", subtype: "init", session_id: sid, model: "claude-sonnet-5-5" },
      { type: "user", message: { role: "user", content: `fixture:${path}` }, session_id: sid, isReplay: true },
      ...extra,
      { type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "Read the cart." }], usage: { input_tokens: 3, cache_read_input_tokens: 9000, cache_creation_input_tokens: 1000, output_tokens: 40 } }, session_id: sid },
      { type: "result", subtype: "success", session_id: sid, ...last },
    ];
    await writeFile(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return `fixture:${path}`;
  };
  const newSession = async () => (await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: projectId, mode: "checkout" })).body.session;

  let projectId = 0;

  test("a turn: one ledger row with what the runtime reported, the session's totals, the limit window it heard of, a model title", async () => {
    projectId = (await call<{ project: { id: number } }>("POST", "/api/develop/projects", { path: project })).body.project.id;
    const s = await newSession();
    expect(s).toMatchObject({ usage: null, notice: null, state: "idle" });
    const resets = Math.floor(Date.now() / 1000) + 7200;
    const message = await fixture("one", "cafe0101-0000-4000-8000-000000000000", { is_error: false, result: "Read the cart.", total_cost_usd: 0.12, usage: { input_tokens: 3, cache_read_input_tokens: 9000, cache_creation_input_tokens: 1000, output_tokens: 40 }, modelUsage: { "claude-sonnet-5-5": { inputTokens: 3, outputTokens: 40, costUSD: 0.12, contextWindow: 1_000_000 } } }, [{ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: resets, rateLimitType: "five_hour", utilization: 0.91 }, session_id: "cafe0101-0000-4000-8000-000000000000" }]);
    expect((await turn(s.id, message)).status).toBe(200);
    const done = await until(s.id, (x) => x.state === "done" && x.usage !== null && x.title === "Look at the cart");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ app: "space", tag: DEVELOP_TURN_TAG, runtime: "claude", model: "claude-sonnet-5-5", backend: "agent:claude", origin: "run", status: "ok", usage: { inputTokens: 3, outputTokens: 40, cacheReadTokens: 9000, cacheWriteTokens: 1000 }, costUsd: 0.12 });
    expect(done.usage).toMatchObject({ inputTokens: 3, outputTokens: 40, cacheReadTokens: 9000, cacheWriteTokens: 1000, costUsd: 0.12, turns: 1, contextTokens: 10003, contextWindow: 1_000_000, model: "claude-sonnet-5-5" });
    expect(titled).toEqual([message]);
    // The turn is kept with its run and figures, for its footer when the transcript is read back.
    const logged = turnLog.of(s.id);
    expect(logged).toEqual([expect.objectContaining({ runId: done.runId, sessionId: s.id, status: "done", model: "claude-sonnet-5-5", usage: { inputTokens: 3, outputTokens: 40, cacheReadTokens: 9000, cacheWriteTokens: 1000 }, costUsd: 0.12 })]);
    expect(logged[0]!.endedAt - logged[0]!.startedAt).toBe(logged[0]!.durationMs);
    expect(logged[0]).not.toHaveProperty("runtimeTurn");
    const page = await call<{ limits: { runtime: string; window: string; status: string; utilization: number; resetsAt: string }[]; summary: { done: number } }>("GET", "/api/develop");
    expect(page.body.limits).toEqual([expect.objectContaining({ runtime: "claude", window: "five_hour", status: "warning", utilization: 0.91, resetsAt: new Date(resets * 1000).toISOString() })]);
    expect(page.body.summary.done).toBe(1);
    // The default setting tells only when a session needs the person.
    expect(sent).toEqual([]);
    // The person's title is never overwritten: a session they named gets no model title.
    titled.length = 0;
    const named = await newSession();
    await call("PATCH", `/api/develop/sessions/${named.id}`, { title: "My name" });
    await turn(named.id, await fixture("named", "cafe0102-0000-4000-8000-000000000000", { is_error: false, result: "ok" }));
    expect((await until(named.id, (x) => x.state === "done")).title).toBe("My name");
    expect(titled).toEqual([]);
    // A title call that fails keeps the first line.
    titleAnswer = undefined;
    const kept = await newSession();
    await turn(kept.id, await fixture("kept", "cafe0103-0000-4000-8000-000000000000", { is_error: false, result: "ok" }));
    await until(kept.id, (x) => x.state === "done");
    await Bun.sleep(20);
    expect((await view(kept.id)).title.startsWith("fixture:")).toBe(true);
  });

  test("a turn's cost and tokens hold its subagents': in a new process, in the same one, and in one that resumed the conversation", async () => {
    const s = await newSession();
    const sid = "cafe0105-0000-4000-8000-000000000000";
    const call = { type: "assistant", parent_tool_use_id: "toolu_1", message: { model: "claude-haiku-5-5", content: [] }, session_id: sid };
    const figures = (total: number, cost: number, more = {}) => ({ is_error: false, result: "ok", total_cost_usd: cost, usage: { input_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 150 }, modelUsage: { "claude-sonnet-5-5": { inputTokens: total, outputTokens: 20150, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cost } }, ...more });
    const next = async (n: number, name: string, last: Record<string, unknown>, extra: Record<string, unknown>[] = []) => {
      await turn(s.id, await fixture(name, sid, last, extra));
      return (await until(s.id, (x) => x.usage?.turns === n && x.state === "done")).usage!;
    };
    expect(await next(1, "kids-1", figures(402_000, 1.5083), [call])).toMatchObject({ costUsd: 1.5083, estimated: 0, inputTokens: 402_000, outputTokens: 20_150 });
    expect(rows.at(-1)).toMatchObject({ costUsd: 1.5083, usage: { inputTokens: 402_000 } });
    // The same process: the growth.
    expect((await next(2, "kids-2", figures(502_000, 2.0083, { usage: { input_tokens: 2000, output_tokens: 0 } }))).lastTurn!.costUsd).toBeCloseTo(0.5, 6);
    // The process went; the next one goes on counting from what the conversation had spent.
    await runtimes.closeLive();
    expect((await next(3, "kids-3", figures(602_000, 2.2583, { usage: { input_tokens: 2000, output_tokens: 0 } }), [call])).lastTurn!.costUsd).toBeCloseTo(0.25, 6);
    // Its CLI spent more meanwhile: what was known no longer holds, and the figure says that it is worked out.
    await runtimes.closeLive();
    status.cliUsed(s.id);
    listPrice = { input: 3, output: 15 };
    const last = await next(4, "kids-4", figures(902_000, 9), [call]);
    listPrice = undefined;
    expect(last).toMatchObject({ estimated: 1, lastTurn: { tokens: 2150 } });
    expect(last.lastTurn!.costUsd).toBeLessThan(0.1);
    expect(turnLog.of(s.id).map((t) => t.estimated ?? false)).toEqual([false, false, false, true]);
  });

  test("a turn a limit stopped says so with the reset time; it is in the ledger as an error", async () => {
    const s = await newSession();
    const at = Math.floor(Date.now() / 1000) + 3600;
    await turn(s.id, await fixture("limit", "cafe0104-0000-4000-8000-000000000000", { is_error: true, result: `Claude AI usage limit reached|${at}` }));
    const failed = await until(s.id, (x) => x.state === "failed" && x.notice !== null);
    expect(failed.notice).toMatchObject({ kind: "limit", message: "Claude AI usage limit reached", resetsAt: new Date(at * 1000).toISOString() });
    expect(rows.at(-1)).toMatchObject({ tag: DEVELOP_TURN_TAG, status: "error" });
  });

  test("states: working, needs you while an approval waits (told once, with the session as reply target), done; answered from the inbox", async () => {
    const s = await newSession();
    const watched: unknown[] = [];
    const stream = await fetch(`${base}/api/develop/watch`);
    const reader = stream.body!.getReader();
    void (async () => {
      for (;;) {
        const r = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (r.done) return;
        for (const frame of new TextDecoder().decode(r.value).split("\n\n")) if (frame.startsWith("data: ")) watched.push(JSON.parse(frame.slice(6)));
      }
    })();
    const sentBefore = sent.length;
    expect((await turn(s.id, "approve:rm -rf build")).status).toBe(200);
    const waiting = await until(s.id, (x) => x.state === "needs-you");
    expect(waiting.state).toBe("needs-you");
    expect((await call<{ summary: { needsYou: number } }>("GET", "/api/develop/summary")).body.summary.needsYou).toBe(1);
    await Bun.sleep(50);
    expect(sent.slice(sentBefore)).toEqual([expect.objectContaining({ level: "warn", key: `develop:${s.id}:needs`, url: `/#develop=${s.id}`, session: s.id, text: "Bash: rm -rf build" })]);
    expect(watched).toContainEqual({ type: "session", id: s.id });
    expect(watched).toContainEqual({ type: "summary", summary: expect.objectContaining({ needsYou: 1 }) });
    // From the inbox: the thread shows what waits and answers it.
    const port = developReplyPort({ chat: chatRoute, runs, service: develop });
    const target = await port.view({ kind: "develop", session: s.id });
    const asked = { ...target!.waiting[0]! };
    expect(target).toMatchObject({ state: "needs-you", url: `/#develop=${s.id}` });
    expect(asked).toMatchObject({ tool: "Bash", title: "rm -rf build", run: waiting.runId! });
    expect(await port.answer({ kind: "develop", session: s.id }, asked.run, asked.id, "allow")).toBe(true);
    await until(s.id, (x) => x.state === "done");
    await reader.cancel();
    // A reply from the inbox is the session's next turn.
    expect(await port.reply({ kind: "develop", session: s.id }, "and now?")).toMatchObject({ how: "turn" });
    await until(s.id, (x) => x.state === "done" && (x.usage?.turns ?? 0) === 2);
  });

  test("a session open in a visible page is not notified; with `all`, an end elsewhere is", async () => {
    const s = await newSession();
    const before = sent.length;
    // Aborted, not its body cancelled: Bun 1.3.0 (CI's) keeps the connection, and the page open, after a cancel.
    const page = new AbortController();
    const open = await fetch(`${base}/api/develop/watch?open=${s.id}`, { signal: page.signal });
    await turn(s.id, "approve:ls");
    await until(s.id, (x) => x.state === "needs-you");
    await Bun.sleep(30);
    expect(sent.length).toBe(before);
    expect(open.ok).toBe(true);
    page.abort();
    const run = (await view(s.id)).runId!;
    runs.stop(run);
    await until(s.id, (x) => x.state === "idle");
    // Open in the shell, as a conversation, is open too.
    inShell = s.id;
    await turn(s.id, "approve:ls");
    const again = (await until(s.id, (x) => x.state === "needs-you")).runId!;
    await Bun.sleep(30);
    expect(sent.length).toBe(before);
    runs.stop(again);
    await until(s.id, (x) => x.state === "idle");
    inShell = 0;
    expect((await call("PATCH", "/api/develop/settings", { notify: "loud" })).status).toBe(400);
    expect((await call<{ notify: string }>("PATCH", "/api/develop/settings", { notify: "all" })).body.notify).toBe("all");
    await turn(s.id, "plain");
    await until(s.id, (x) => x.state === "done");
    await Bun.sleep(30);
    expect(sent.at(-1)).toMatchObject({ level: "success", key: `develop:${s.id}:end`, session: s.id });
    await call("PATCH", "/api/develop/settings", { notify: "off" });
    expect((await call<{ notify: string }>("GET", "/api/develop/settings")).body.notify).toBe("off");
  });

  test("the Space's budget: checked before a Developer turn starts, refused as a state the conversation shows; other agents unchanged", async () => {
    const s = await newSession();
    refusal = { message: "budget exceeded: the daily budget of this Space is used up", resetsAt: Date.now() + 3_600_000 };
    const rowsBefore = rows.length;
    const r = await turn(s.id, "plain");
    expect(r.status).toBe(429);
    expect(r.error).toContain("budget exceeded");
    expect((await view(s.id)).notice).toMatchObject({ kind: "budget", message: refusal.message });
    expect(rows.length).toBe(rowsBefore);
    // Space Assistant's turn is not asked about the budget, and writes no ledger row here.
    const other = await fetch(`${base}/api/agents/space/assistant/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "plain", interactive: true }) });
    expect(other.status).toBe(200);
    await other.text();
    await Bun.sleep(50);
    expect(rows.length).toBe(rowsBefore);
    refusal = undefined;
    expect((await turn(s.id, "plain")).status).toBe(200);
    expect((await until(s.id, (x) => x.state === "done")).notice).toBeNull();
  });

  test("search finds Develop sessions by title", async () => {
    const hits = (await call<{ hits: { session: number; title: string }[] }>("GET", `/api/develop/search?q=${encodeURIComponent("my NAME")}`)).body.hits;
    expect(hits.map((h) => h.title)).toEqual(["My name"]);
    expect((await call("GET", "/api/develop/search?q=")).status).toBe(400);
  });

  test("a worktree removed under a session: missing, and made again on its branch", async () => {
    const s = (await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: projectId, mode: "worktree", branch: "try-again" })).body.session;
    await git(project, "worktree", "remove", s.cwd);
    expect((await view(s.id)).missing).toBe(true);
    const r = await call<{ session: SessionView }>("POST", `/api/develop/sessions/${s.id}/worktree`);
    expect(r.status).toBe(200);
    expect(r.body.session).toMatchObject({ missing: false, branch: "try-again" });
    expect((await call("POST", `/api/develop/sessions/${s.id}/worktree`)).status).toBe(409);
    await rm(s.cwd, { recursive: true, force: true });
  });

  test("the Developer is offered only on the Develop page: not in the agent list, not a team member, not a delegate", async () => {
    const listed = (await call<{ agents: { id: string }[] }>("GET", "/api/agents")).body.agents.map((a) => a.id);
    expect(listed).toContain("space/assistant");
    expect(listed).not.toContain("space/developer");
    expect((await call<{ agents: { id: string }[] }>("GET", "/api/agents?develop=1")).body.agents.map((a) => a.id)).toContain("space/developer");
    const teamView = await call<{ agents: { id: string }[] }>("GET", "/api/team");
    expect(teamView.body.agents.map((a) => a.id)).toEqual(["space/director", "space/engineer"]);
    expect((await call("PUT", "/api/team", { members: [{ role: "dev", title: "Dev", agent: "space/developer" }] })).status).toBe(400);
    expect(memberable(DEVELOPER_AGENT)).toBe(false);
    expect(memberable("david/space/developer")).toBe(false);
    expect(memberable("space/engineer")).toBe(true);
    expect(delegable({ agent: DEVELOPER_AGENT })).toBe(false);
    expect(delegable({ agent: "space/engineer" })).toBe(true);
  });
});
