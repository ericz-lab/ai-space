import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunBusyError, RunRegistry } from "../agents/runs.ts";
import { type ChatCallbacks, type ChatFeatures, type ChatTurn, type RuntimeAdapter, type SteerInput, chatFeatures } from "../runtimes/types.ts";
import { TeamStore } from "../team/store.ts";
import { removeTemp } from "../testing.ts";
import { createOrdersRoutes } from "./api.ts";
import { directorSystemPrompt } from "./prompt.ts";
import { isInstant, parseOrderSchedule, parseProposal, proposePrompt, scheduleClientId, scheduleTopicTitle } from "./schedules.ts";
import { DIRECTOR_AGENT } from "../agents/builtin.ts";
import { OrdersService } from "./service.ts";
import { endsWithQuestion, statusLine } from "./status.ts";
import { OrdersStore } from "./store.ts";

/**
 * The command desk (docs/orders.md#the-command-desk-as-built): a topic led by a team member, plan mode
 * and effort, queue versus steer, and scheduled orders, over a real run registry with the chat route
 * stood in by a starter of scripted turns (as orders.test.ts does).
 */

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "orders-desk-"));
  dirs.push(d);
  return d;
};
afterAll(() => Promise.all(dirs.map(removeTemp)));

const uuid = () => crypto.randomUUID();
const text = (t: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
type Turn = { agent: string; turn: ChatTurn; cb: ChatCallbacks; steered: SteerInput[]; end: (reply?: string, sid?: string) => void };

/** An in-process runtime: the test ends each turn; steering is offered. */
function scripted(turns: Turn[], agent: () => string) {
  return {
    name: "fake",
    kind: "claude-code",
    capabilities: { chat: true },
    chat(turn: ChatTurn, cb: ChatCallbacks) {
      const t: Turn = { agent: agent(), turn, cb, steered: [], end: (reply, sid = "sid-1") => { cb.onSession?.(sid); if (reply) cb.onEvent(text(reply)); cb.onFinish(null); } };
      turns.push(t);
      return { kill: () => queueMicrotask(() => cb.onFinish("aborted")), steer: async (input: SteerInput) => { t.steered.push(input); } };
    },
  } as unknown as RuntimeAdapter;
}

const MODELS = [{ value: "claude/advanced", runtime: "claude" }, { value: "claude/basic", runtime: "claude" }, { value: "codex/intermediate", runtime: "codex" }];
/** Each runtime's chat features in the harness: Claude takes all, Codex no effort, DeepSeek Harness no plan or effort. */
const FEATURES: Record<string, ChatFeatures> = { claude: { plan: true, effort: true, steer: true, fork: true, compact: true, aside: true }, codex: { plan: true, effort: false, steer: true, fork: true, compact: true, aside: true }, dsh: { plan: false, effort: false, steer: false, fork: false, compact: false, aside: false } };

function harness(opts: { decide?: (prompt: string) => string | undefined; propose?: (prompt: string) => Promise<string | undefined> | string | undefined; sessionRuntimes?: Record<string, string>; agentRuntimes?: Record<string, string>; missing?: string[]; db?: Database; data?: string; clock?: { now: number }; refuse?: () => string | undefined } = {}) {
  const clock = opts.clock ?? { now: Date.parse("2026-12-07T00:00:00Z") };
  const now = () => clock.now;
  const db = opts.db ?? new Database(":memory:");
  const data = opts.data ?? tempDir();
  const store = new OrdersStore(db, { dataDir: data, now });
  const team = new TeamStore(db);
  const runs = new RunRegistry(db);
  const turns: Turn[] = [];
  let starting: string = DIRECTOR_AGENT;
  const runtime = scripted(turns, () => starting);
  const bodies: (Record<string, unknown> & { path: string })[] = [];
  const prompts: string[] = [];
  const proposals: string[] = [];
  const notes: { title: string; text: string; url: string; level?: string; topic?: number }[] = [];
  const logs: string[] = [];
  const chat = async (req: Request & { params: Record<string, string> }) => {
    const refused = opts.refuse?.();
    if (refused) return Response.json({ ok: false, error: refused }, { status: 503 });
    const body = (await req.json()) as Record<string, unknown>;
    const agent = `${req.params.app}/${req.params.agent}`;
    bodies.push({ ...body, path: new URL(req.url).pathname });
    starting = agent;
    try {
      const run = runs.start({ agent, runtime, turn: { message: String(body.message), images: (body.images as never) ?? [], sessionId: body.sessionId as string | undefined, ...(body.fork === true ? { fork: true } : {}), permissionMode: body.permissionMode as string | undefined, interactive: true, cwd: "/" } });
      return new Response("data: {}\n\n", { headers: { "x-run-id": run.id } });
    } catch (e) {
      if (e instanceof RunBusyError) return Response.json({ ok: false, error: e.message }, { status: 409 });
      throw e;
    }
  };
  const service = new OrdersService({
    store,
    team,
    runs,
    chat,
    decide: async (prompt) => {
      prompts.push(prompt);
      return opts.decide ? opts.decide(prompt) : '{"new": "A topic"}';
    },
    propose: async (prompt) => {
      proposals.push(prompt);
      return opts.propose ? await opts.propose(prompt) : undefined;
    },
    notify: async (n) => { notes.push(n); },
    modelOptions: () => MODELS,
    sessionRuntime: (sid) => opts.sessionRuntimes?.[sid],
    agentExists: (agent) => !(opts.missing ?? []).includes(agent),
    agentRuntime: (agent) => opts.agentRuntimes?.[agent],
    chatFeatures: (rt) => FEATURES[rt],
    scheduleTicker: false,
    sortTimeoutMs: 1000,
    log: (l) => logs.push(l),
    now,
  });
  service.start();
  const routes = createOrdersRoutes({ service, store, team, capabilities: () => FEATURES });
  /** A route by its exact pattern: literal paths first, as Bun.serve matches them. */
  const call = async (path: string, method = "GET", body?: unknown) => {
    const pathname = path.split("?")[0]!;
    const keys = Object.keys(routes).sort((a, b) => (a.includes(":") ? 1 : 0) - (b.includes(":") ? 1 : 0));
    const key = keys.find((k) => new RegExp(`^${k.replace(/:[a-z]+/g, "([^/]+)")}$`).test(pathname))!;
    const m = new RegExp(`^${key.replace(/:[a-z]+/g, "([^/]+)")}$`).exec(pathname)!;
    const names = [...key.matchAll(/:([a-z]+)/g)].map((x) => x[1]!);
    const params = Object.fromEntries(names.map((n, i) => [n, m[i + 1]!]));
    const res = await routes[key]![method as "GET"]!(Object.assign(new Request(`http://space.local${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), { params }));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { db, data, clock, store, team, runs, turns, bodies, prompts, proposals, notes, logs, service, call };
}

const engineer = "space/engineer";

describe("forking a topic", () => {
  test("a fork keeps the lead and settings; its first turn copies the conversation, then it goes on in its own", async () => {
    const h = harness({ sessionRuntimes: { "sid-eng": "claude" } });
    await h.call("/api/orders", "POST", { text: "Fix the header of notes", to: "engineer" });
    await h.service.idle();
    // Nothing to fork before the topic has a conversation.
    expect((await h.call("/api/orders/topics/1/fork", "POST")).status).toBe(409);
    h.turns[0]!.end("Fixed.", "sid-eng");
    await h.service.idle();
    h.service.renameTopic(1, { mode: "plan", effort: "high" });
    const r = await h.call("/api/orders/topics/1/fork", "POST");
    expect(r.status).toBe(201);
    expect(r.body.topic).toMatchObject({ id: 2, title: "Fix the header of notes (fork)", state: "done", sessionId: null, forkedFrom: 1, forkPending: true, lead: { agent: engineer }, mode: "plan", effort: "high", runtime: "claude" });
    // The session the fork copies is kept for it until its first turn has one of its own.
    expect(h.store.pinnedSessions(engineer)).toEqual(["sid-eng"]);
    await h.service.submit({ clientId: uuid(), text: "try another way", topicId: 2 });
    await h.service.idle();
    expect(h.bodies[1]).toMatchObject({ path: "/api/agents/space/engineer/chat", sessionId: "sid-eng", fork: true, message: "try another way", permissionMode: "plan", effort: "high" });
    // The fork's turn is not the parent topic's, though it names the parent's session.
    expect(h.runs.get(h.store.topic(2)!.runId!)!.sessionId).toBeNull();
    expect(h.store.topic(1)!.runId).not.toBe(h.store.topic(2)!.runId);
    h.turns[1]!.end("Another way.", "sid-fork");
    await h.service.idle();
    expect(h.store.topic(2)).toMatchObject({ sessionId: "sid-fork", forkedFrom: 1, state: "done" });
    expect(h.store.topic(1)).toMatchObject({ sessionId: "sid-eng" });
    expect((await h.call("/api/orders/topics/2")).body.topic).toMatchObject({ forkedFrom: 1 });
    expect((await h.call("/api/orders/topics/2")).body.topic.forkPending).toBeUndefined();
    // Its next turn resumes its own conversation.
    await h.service.submit({ clientId: uuid(), text: "go on", topicId: 2 });
    await h.service.idle();
    expect(h.bodies[2]).toMatchObject({ sessionId: "sid-fork" });
    expect(h.bodies[2]!.fork).toBeUndefined();
  });

  test("a runtime that cannot fork, a group and an unknown topic are refused", async () => {
    const h = harness({ sessionRuntimes: { "sid-d": "dsh" } });
    await h.call("/api/orders", "POST", { text: "a question", to: "engineer" });
    await h.service.idle();
    h.turns[0]!.end("ok", "sid-d");
    await h.service.idle();
    const r = await h.call("/api/orders/topics/1/fork", "POST");
    expect(r.status).toBe(501);
    expect(r.body.error).toBe("runtime dsh cannot fork a conversation");
    expect((await h.call("/api/orders/topics/99/fork", "POST")).status).toBe(404);
  });
});

describe("a topic led by a team member", () => {
  test("opens its own topic with no sorting call; its turns go to the member's agent, plain, with its model and permission", async () => {
    const h = harness();
    h.team.update("engineer", { model: "claude/basic" });
    const r = await h.call("/api/orders", "POST", { text: "Fix the header of notes\nit overlaps", to: "engineer" });
    expect(r.status).toBe(201);
    await h.service.idle();
    expect(h.prompts).toEqual([]);
    const topic = h.store.topic(1)!;
    expect(topic).toMatchObject({ title: "Fix the header of notes", agent: engineer, state: "working" });
    expect(h.store.get(1)).toMatchObject({ topicId: 1, routedBy: "person" });
    expect(h.bodies[0]).toMatchObject({ path: "/api/agents/space/engineer/chat", message: "Fix the header of notes\nit overlaps", permissionMode: "acceptEdits", model: "claude/basic", interactive: true });
    expect(h.turns[0]!.agent).toBe(engineer);
    // A follow-up while it runs: steered in, plain.
    await h.call("/api/orders", "POST", { text: "and the footer", topic: 1 });
    await h.service.idle();
    expect(h.turns[0]!.steered.map((s) => s.message)).toEqual(["and the footer"]);
    // The view names the lead.
    const list = await h.call("/api/orders");
    expect(list.body.topics[0]).toMatchObject({ id: 1, lead: { agent: engineer, role: "engineer", title: "App Engineer", i18n: { zh: { title: "应用工程师" } }, permission: "edit" }, mode: null, effort: null, queued: 0 });
    // Ended with no status line: done. The session is the member's, and pinned for that agent only.
    h.turns[0]!.end("Fixed both.", "sid-eng");
    await h.service.idle();
    expect(h.store.topic(1)).toMatchObject({ state: "done", sessionId: "sid-eng", summary: "Fixed both." });
    expect(h.store.pinnedSessions(engineer)).toEqual(["sid-eng"]);
    expect(h.store.pinnedSessions(DIRECTOR_AGENT)).toEqual([]);
    // The next order in the topic continues its session; a status line is not the member's to write.
    await h.service.submit({ clientId: uuid(), text: "deploy it", topicId: 1 });
    await h.service.idle();
    expect(h.bodies[1]).toMatchObject({ path: "/api/agents/space/engineer/chat", sessionId: "sid-eng", message: "deploy it" });
    expect(h.bodies[1]!.model).toBeUndefined();
    h.turns[1]!.end(`Deployed.\n${statusLine("needs-you")}`, "sid-eng");
    await h.service.idle();
    expect(h.store.topic(1)!.state).toBe("done");
    // A Director order is sorted among the Director's topics only.
    await h.service.submit({ clientId: uuid(), text: "weather?" });
    await h.service.idle();
    expect(h.prompts[0]).toContain("There are no open topics.");
  });

  test("an approval or a question in its turn, or a last line that asks, waits for the person", async () => {
    const h = harness();
    await h.service.submit({ clientId: uuid(), text: "clean up", to: "engineer" });
    await h.service.idle();
    h.turns[0]!.cb.onEvent(JSON.stringify({ type: "approval_request", id: "a1", tool: "Bash", title: "Run rm old/" }));
    expect(h.store.topic(1)!.state).toBe("needs-you");
    expect(h.notes[0]).toMatchObject({ title: "Waiting for you: clean up", text: "Run rm old/" });
    h.turns[0]!.cb.onEvent(JSON.stringify({ type: "approval_resolved", id: "a1", decision: "allow" }));
    expect(h.store.topic(1)!.state).toBe("working");
    h.turns[0]!.end("Two folders are left. Shall I remove **both**?");
    await h.service.idle();
    expect(h.store.topic(1)).toMatchObject({ state: "needs-you" });
    expect(h.notes[1]!.text).toBe("Two folders are left. Shall I remove both?");
    // Failed runs are failed.
    await h.service.submit({ clientId: uuid(), text: "again", topicId: 1 });
    await h.service.idle();
    h.turns[1]!.cb.onFinish("the CLI crashed");
    await h.service.idle();
    expect(h.store.topic(1)).toMatchObject({ state: "failed", summary: "the CLI crashed" });
  });

  test("the Director's reply without a status line asks when its last line is a question", async () => {
    const h = harness();
    await h.service.submit({ clientId: uuid(), text: "x" });
    await h.service.idle();
    h.turns[0]!.end("Which of the two?");
    await h.service.idle();
    expect(h.store.topic(1)!.state).toBe("needs-you");
    await h.service.submit({ clientId: uuid(), text: "y" });
    await h.service.idle();
    // A status line wins over the question mark.
    h.turns[1]!.end(`Is that all? I think so.\nShall I?\n${statusLine("done")}`);
    await h.service.idle();
    expect(h.store.topic(2)!.state).toBe("done");
    expect(endsWithQuestion("好的，要我继续吗？")).toBe(true);
    expect(endsWithQuestion("Done.")).toBe(false);
    expect(endsWithQuestion("Pick one (A or B?)")).toBe(true);
  });

  test("a turn the person starts with the member on the topic's session is followed", async () => {
    const h = harness();
    await h.service.submit({ clientId: uuid(), text: "first", to: "engineer" });
    await h.service.idle();
    h.turns[0]!.end("ok", "sid-e");
    await h.service.idle();
    const turns: Turn[] = [];
    const run = h.runs.start({ agent: engineer, runtime: scripted(turns, () => engineer), turn: { message: "from the chat", sessionId: "sid-e", cwd: "/" } });
    expect(h.store.topic(1)!.runId).toBe(run.id);
    expect(h.store.topic(1)!.state).toBe("working");
    // The Director on that session id is not the topic's lead: not adopted.
    turns[0]!.end("Want me to go on?", "sid-e");
    await h.service.idle();
    expect(h.store.topic(1)!.state).toBe("needs-you");
  });

  test("two members on one agent: the topic keeps the one the order named", async () => {
    const h = harness();
    const second = { title: "Engineer (Full)", i18n: {}, agent: engineer, summary: "", model: "claude/basic", permission: "full" as const, enabled: true };
    h.team.add({ role: "engineer-full", ...second });
    const r = await h.call("/api/orders", "POST", { text: "rebuild it", to: "engineer-full" });
    await h.service.idle();
    expect(h.bodies[0]).toMatchObject({ path: "/api/agents/space/engineer/chat", model: "claude/basic", permissionMode: "bypassPermissions" });
    const topic = h.store.topic(r.body.order.topic)!;
    expect(h.service.leadView(topic)).toMatchObject({ role: "engineer-full", title: "Engineer (Full)", permission: "full" });
    expect((await h.call("/api/orders", "POST", { text: "x", to: "engineer", topic: topic.id })).status).toBe(400);
    expect((await h.call("/api/orders", "POST", { text: "x", to: "engineer-full", topic: topic.id })).status).toBe(201);
    // Removed: the topic does not pass to the other member, nor its permission.
    h.team.remove("engineer-full");
    expect(h.service.leadView(topic)).toEqual({ agent: engineer, role: "", title: engineer, permission: "ask" });
  });

  test("refusals: an unknown role, a disabled member, another machine's member, an agent that left, a topic led by someone else", async () => {
    const h = harness({ missing: ["notes/writer"] });
    h.team.add({ role: "remote", title: "David's engineer", i18n: {}, agent: "david/space/engineer", summary: "", model: null, permission: "ask", enabled: true });
    h.team.add({ role: "writer", title: "Writer", i18n: {}, agent: "notes/writer", summary: "", model: null, permission: "ask", enabled: true });
    h.team.update("engineer", { enabled: false });
    const refused = async (body: Record<string, unknown>, words: string) => {
      const r = await h.call("/api/orders", "POST", { text: "x", ...body });
      expect(r.status).toBe(400);
      expect(r.body.error).toContain(words);
    };
    await refused({ to: "designer" }, "designer is not a role of the team; the team has director, fixer, remote, writer");
    await refused({ to: "engineer" }, "Engineer (engineer) is disabled on the team");
    await refused({ to: "remote" }, "David's engineer runs on david; a topic's lead must be an agent of this Space. Give the order to the Director, who can delegate there.");
    await refused({ to: "writer" }, "Writer's agent notes/writer is not on this Space any more");
    await refused({ to: 7 }, "to must be the role");
    expect(h.store.unsorted()).toEqual([]);
    // With a topic: `to` is its lead or nothing.
    const t = h.store.addTopic("Director's");
    await refused({ to: "writer", topic: t.id }, `topic ${t.id} is led by Director`);
    expect((await h.call("/api/orders", "POST", { text: "ok", to: "director", topic: t.id })).status).toBe(201);
    h.team.update("engineer", { enabled: true });
    const led = h.store.addTopic("Engineer's", engineer);
    await refused({ topic: led.id, to: "director" }, "is led by App Engineer");
    expect((await h.call("/api/orders", "POST", { text: "ok", to: "engineer", topic: led.id })).status).toBe(201);
    // A removed member's topic: the lead is synthesized from its agent.
    const gone = h.store.addTopic("Gone", "old/agent");
    expect(h.service.leadView(gone)).toEqual({ agent: "old/agent", role: "", title: "old/agent", permission: "ask" });
  });
});

describe("mode and effort", () => {
  test("saved on the topic the order lands in, new or sorted, and by PATCH; invalid values are refused", async () => {
    const h = harness({ decide: () => '{"continue": 2}' });
    expect((await h.call("/api/orders", "POST", { text: "a", to: "engineer", mode: "plan", effort: "high" })).status).toBe(201);
    expect(h.store.topic(1)).toMatchObject({ mode: "plan", effort: "high" });
    // Sorted into the Director's topic: saved once it is filed.
    const dt = h.store.addTopic("Director's");
    h.store.patchTopic(dt.id, { state: "done" });
    await h.call("/api/orders", "POST", { text: "b", mode: "plan" });
    await h.service.idle();
    expect(h.store.get(2)!.topicId).toBe(dt.id);
    expect(h.store.topic(dt.id)!.mode).toBe("plan");
    expect(h.store.topic(dt.id)!.effort).toBeNull();
    // null clears; an order without them leaves the topic's.
    await h.call("/api/orders", "POST", { text: "c", topic: 1, effort: null });
    expect(h.store.topic(1)).toMatchObject({ mode: "plan", effort: null });
    expect((await h.call("/api/orders/topics/1", "PATCH", { mode: null, effort: "max" })).body.topic).toMatchObject({ mode: null, effort: "max" });
    for (const bad of [{ mode: "yolo" }, { effort: "huge" }, { effort: 3 }]) {
      expect((await h.call("/api/orders/topics/1", "PATCH", bad)).status).toBe(400);
      expect((await h.call("/api/orders", "POST", { text: "z", ...bad })).status).toBe(400);
    }
    expect((await h.call("/api/orders", "POST", { text: "z", when: "later" })).status).toBe(400);
  });

  test("plan replaces the lead's permission and effort goes as asked, each left out when the runtime cannot take it", async () => {
    const h = harness({ sessionRuntimes: { "sid-dsh": "dsh" }, agentRuntimes: { [engineer]: "claude", [DIRECTOR_AGENT]: "mystery" } });
    // Claude (from the agent list): both.
    await h.service.submit({ clientId: uuid(), text: "a", to: "engineer", mode: "plan", effort: "high" });
    await h.service.idle();
    expect(h.bodies[0]).toMatchObject({ permissionMode: "plan", effort: "high" });
    // Codex (from the topic's model): plan, no effort.
    await h.service.submit({ clientId: uuid(), text: "b", to: "engineer", model: "codex/intermediate", mode: "plan", effort: "high" });
    await h.service.idle();
    expect(h.bodies[1]).toMatchObject({ permissionMode: "plan", model: "codex/intermediate" });
    expect(h.bodies[1]!.effort).toBeUndefined();
    expect(h.logs.some((l) => l.includes("codex takes no effort setting"))).toBe(true);
    // DeepSeek Harness (from the session's record): neither; the member's own permission stays.
    const t = h.store.addTopic("dsh", engineer);
    h.store.patchTopic(t.id, { sessionId: "sid-dsh", mode: "plan", effort: "low" });
    await h.service.submit({ clientId: uuid(), text: "c", topicId: t.id });
    await h.service.idle();
    expect(h.bodies[2]).toMatchObject({ sessionId: "sid-dsh", permissionMode: "acceptEdits" });
    expect(h.bodies[2]!.effort).toBeUndefined();
    expect(h.logs.some((l) => l.includes("dsh has no plan mode"))).toBe(true);
    // A runtime the features do not know: as asked. The Director under Ask in plan mode gets plan.
    await h.service.submit({ clientId: uuid(), text: "d", mode: "plan", effort: "max" });
    await h.service.idle();
    expect(h.bodies[3]).toMatchObject({ path: "/api/agents/space/director/chat", permissionMode: "plan", effort: "max" });
    // No mode: the Director's Ask sends none.
    await h.service.submit({ clientId: uuid(), text: "e" });
    await h.service.idle();
    expect(h.bodies[4]!.permissionMode).toBeUndefined();
  });

  test("capabilities: the map the routes are given, and the runtimes' own table", async () => {
    const h = harness();
    expect((await h.call("/api/orders")).body.capabilities).toEqual(FEATURES);
    expect(chatFeatures({ kind: "claude-code", capabilities: { chat: true } })).toEqual({ plan: true, effort: true, steer: true, fork: true, compact: true, aside: true });
    expect(chatFeatures({ kind: "codex-cli", capabilities: { chat: true } })).toEqual({ plan: true, effort: false, steer: true, fork: true, compact: true, aside: true });
    expect(chatFeatures({ kind: "deepseek-harness", capabilities: { chat: true } })).toEqual({ plan: false, effort: false, steer: false, fork: false, compact: false, aside: false });
    expect(chatFeatures({ kind: "agy-cli", capabilities: { chat: true } })).toEqual({ plan: true, effort: true, steer: false, fork: false, compact: true, aside: true });
    expect(chatFeatures({ kind: "anthropic-api", capabilities: { chat: false } })).toEqual({ plan: false, effort: false, steer: false, fork: false, compact: false, aside: false });
    expect(chatFeatures({ kind: "claude-code", capabilities: { chat: false } })).toEqual({ plan: false, effort: false, steer: false, fork: false, compact: false, aside: false });
  });
});

describe("queue versus steer", () => {
  test("a queued order waits for the running turn's end and starts the next one; an idle topic takes it at once", async () => {
    const h = harness();
    await h.service.submit({ clientId: uuid(), text: "first", to: "engineer" });
    await h.service.idle();
    const q = await h.call("/api/orders", "POST", { text: "after that", topic: 1, when: "queue" });
    expect(q.body.order).toMatchObject({ waiting: true, queued: true });
    await h.call("/api/orders", "POST", { text: "right now", topic: 1 });
    await h.service.idle();
    // The one given now is steered; the queued one waits.
    expect(h.turns[0]!.steered.map((s) => s.message)).toEqual(["right now"]);
    expect((await h.call("/api/orders/topics/1")).body.topic.queued).toBe(1);
    expect((await h.call("/api/orders/topics/1")).body.orders.map((o: { queued: boolean }) => o.queued)).toEqual([false, true, false]);
    h.turns[0]!.end("ok", "sid-q");
    await h.service.idle();
    expect(h.turns).toHaveLength(2);
    expect(h.bodies[1]).toMatchObject({ sessionId: "sid-q", message: "after that" });
    expect(h.store.get(2)).toMatchObject({ queued: false, runId: h.store.topic(1)!.runId });
    // Idle: queue is now.
    h.turns[1]!.end("ok", "sid-q");
    await h.service.idle();
    await h.service.submit({ clientId: uuid(), text: "idle one", topicId: 1, when: "queue" });
    await h.service.idle();
    expect(h.turns).toHaveLength(3);
    expect(h.store.get(4)!.queued).toBe(false);
  });

  test("the list counts each topic's orders and the queued ones among them", async () => {
    const h = harness();
    const { topic } = (await h.call("/api/orders", "POST", { text: "one", to: "engineer" })).body.order;
    await h.service.idle();
    await h.call("/api/orders", "POST", { text: "two", topic, when: "queue" });
    await h.service.idle();
    const bare = h.store.addTopic("Bare").id;
    const listed = (await h.call("/api/orders")).body.topics.map((t: { id: number; orders: number; queued: number }) => [t.id, t.orders, t.queued]);
    expect(listed.sort()).toEqual([[topic, 2, 1], [bare, 0, 0]]);
    expect((await h.call(`/api/orders/topics/${topic}`)).body.topic).toMatchObject({ orders: 2, queued: 1 });
  });

  test("POST /api/orders/:id/now steers a queued order into the running turn; 409 when it is not waiting", async () => {
    const h = harness();
    await h.service.submit({ clientId: uuid(), text: "first" });
    await h.service.idle();
    await h.service.submit({ clientId: uuid(), text: "later", topicId: 1, when: "queue" });
    await h.service.idle();
    expect(h.turns[0]!.steered).toEqual([]);
    expect(await h.call("/api/orders/2/now", "POST")).toEqual({ status: 200, body: { ok: true } });
    await h.service.idle();
    expect(h.turns[0]!.steered[0]!.message).toContain("〔Order #2");
    expect(h.store.get(2)).toMatchObject({ queued: false, runId: h.store.get(1)!.runId });
    const again = await h.call("/api/orders/2/now", "POST");
    expect(again.status).toBe(409);
    expect(again.body.error).toContain("is not waiting");
    expect((await h.call("/api/orders/99/now", "POST")).status).toBe(404);
    // Deleting a waiting queued order still works.
    await h.service.submit({ clientId: uuid(), text: "drop me", topicId: 1, when: "queue" });
    expect((await h.call("/api/orders/3", "DELETE")).status).toBe(200);
  });
});

describe("scheduled orders", () => {
  const cron = { kind: "cron", expr: "0 9 * * *", tz: "Asia/Seoul" };

  test("the schedule is checked strictly: a cron's zone, an instant's offset and calendar, a minute at least, no unknown field", async () => {
    expect(parseOrderSchedule(cron)).toEqual(cron as never);
    const bad: [unknown, string][] = [
      [{ kind: "cron", expr: "0 9 * * *" }, "needs tz"],
      [{ kind: "cron", expr: "0 9 * * *", tz: "KST" }, "needs tz"],
      [{ kind: "cron", expr: "0 9 * *", tz: "UTC" }, "five fields"],
      [{ kind: "cron", expr: "0 99 * * *", tz: "UTC" }, "invalid cron"],
      [{ kind: "at", at: "2026-12-08T09:00:00" }, "offset or Z"],
      [{ kind: "at", at: "2026-02-30T09:00:00Z" }, "offset or Z"],
      [{ kind: "every", everyMs: 30_000 }, "at least 60000"],
      [{ kind: "every", everyMs: 60_000, extra: 1 }, "unknown field extra"],
      [{ kind: "manual" }, "kind must be"],
      ["daily", "schedule must be"],
    ];
    for (const [s, words] of bad) expect(() => parseOrderSchedule(s)).toThrow(words);
    expect(isInstant("2026-12-08T09:00:00+09:00")).toBe(true);
    expect(isInstant("2028-02-29T23:59Z")).toBe(true);
    expect(isInstant("2027-02-29T10:00:00Z")).toBe(false);
    expect(isInstant("2026-12-08 09:00:00Z")).toBe(false);
    const h = harness();
    const created = await h.call("/api/orders/schedules", "POST", { title: "Morning brief", text: "Summarise my inbox", schedule: cron, extra: true });
    expect(created).toMatchObject({ status: 400, body: { error: "unknown field extra" } });
    expect((await h.call("/api/orders/schedules", "POST", { title: "x", text: "y" })).body.error).toBe("schedule is required");
    expect((await h.call("/api/orders/schedules", "POST", { title: "x", text: "y", schedule: cron, to: "nobody" })).status).toBe(400);
    expect((await h.call("/api/orders/schedules", "POST", { title: "x", text: "y", schedule: cron, model: "nope/x" })).status).toBe(400);
    expect((await h.call("/api/orders/schedules", "POST", { title: "x", text: "y", schedule: cron, into: "old" })).status).toBe(400);
    expect((await h.call("/api/orders/schedules", "POST", { title: "x", text: "y", schedule: { kind: "at", at: "2026-12-06T09:00:00Z" } })).body.error).toContain("its time is past");
  });

  test("a due schedule opens a topic of its own, titled with the date in its zone; missed runs give one order; restart gives none twice", async () => {
    const h = harness();
    const r = await h.call("/api/orders/schedules", "POST", { title: "Morning brief", text: "Summarise my inbox", schedule: cron });
    expect(r.status).toBe(201);
    // 2026-12-07T00:00Z is 09:00 in Seoul: the next run is tomorrow's.
    expect(r.body.schedule).toEqual({ id: 1, title: "Morning brief", text: "Summarise my inbox", to: null, model: null, schedule: cron, into: "new", topicId: null, enabled: true, createdAt: "2026-12-07T00:00:00.000Z", lastAt: null, nextAt: "2026-12-08T00:00:00.000Z", lastOrderId: null, lastError: null, errorAt: null, tellDone: null });
    await h.service.scheduled.tickSchedules();
    expect(h.store.unsorted()).toEqual([]);
    expect(h.store.topics()).toEqual([]);
    // Three days later (two slots missed): one order, then the next slot from now.
    h.clock.now = Date.parse("2026-12-10T03:00:00Z");
    await h.service.scheduled.tickSchedules();
    await h.service.idle();
    expect(h.prompts).toEqual([]);
    const topic = h.store.topics()[0]!;
    expect(topic).toMatchObject({ title: "Morning brief · 2026-12-10", agent: null });
    expect(h.store.ofTopic(topic.id).map((o) => [o.text, o.via, o.routedBy])).toEqual([["Summarise my inbox", "schedule", "schedule"]]);
    expect(h.bodies[0]).toMatchObject({ path: "/api/agents/space/director/chat" });
    const after = h.store.schedules.get(1)!;
    expect(after).toMatchObject({ lastAt: h.clock.now, nextAt: Date.parse("2026-12-11T00:00:00Z"), lastOrderId: 1, topicId: null });
    // A restart between the order and the bookkeeping: the same due time answers the first order.
    h.store.schedules.patch(1, { nextAt: Date.parse("2026-12-08T00:00:00Z") });
    await h.service.scheduled.tickSchedules();
    await h.service.idle();
    expect(h.store.topics()).toHaveLength(1);
    expect(scheduleClientId(1, 5)).toBe(scheduleClientId(1, 5));
    expect(scheduleClientId(1, 5)).not.toBe(scheduleClientId(1, 6));
    expect(scheduleClientId(1, 5)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("into same keeps adding to its topic while it is open and led by the same lead; a member's schedule goes to the member", async () => {
    const h = harness();
    await h.call("/api/orders/schedules", "POST", { title: "Check builds", text: "Check the builds", to: "engineer", schedule: { kind: "every", everyMs: 3_600_000 }, into: "same" });
    const s = h.store.schedules.get(1)!;
    expect(s.schedule).toEqual({ kind: "every", everyMs: 3_600_000, anchorMs: h.clock.now });
    expect(s.to).toBe("engineer");
    h.clock.now += 3_600_000;
    await h.service.scheduled.tickSchedules();
    await h.service.idle();
    const first = h.store.schedules.get(1)!.topicId!;
    expect(h.store.topic(first)).toMatchObject({ agent: engineer, title: "Check builds · 2026-12-07 UTC" });
    expect(h.bodies[0]).toMatchObject({ path: "/api/agents/space/engineer/chat", message: "Check the builds" });
    h.turns[0]!.end("green", "sid-b");
    await h.service.idle();
    h.clock.now += 3_600_000;
    await h.service.scheduled.tickSchedules();
    await h.service.idle();
    expect(h.store.ofTopic(first)).toHaveLength(2);
    expect(h.bodies[1]).toMatchObject({ sessionId: "sid-b" });
    h.turns[1]!.end("green", "sid-b");
    await h.service.idle();
    // Archived: a new topic, which becomes the one it keeps.
    h.service.renameTopic(first, { archived: true });
    h.clock.now += 3_600_000;
    await h.service.scheduled.tickSchedules();
    await h.service.idle();
    const second = h.store.schedules.get(1)!.topicId!;
    expect(second).not.toBe(first);
    expect(h.store.ofTopic(second)).toHaveLength(1);
    // Another lead: the kept topic is dropped.
    expect((await h.call("/api/orders/schedules/1", "PATCH", { to: null })).body.schedule).toMatchObject({ to: null, topicId: null });
  });

  test("into same: a slot is skipped, and says so, while the topic waits for the person or has not read the last order", async () => {
    const h = harness();
    await h.call("/api/orders/schedules", "POST", { title: "Clean", text: "Clean the disk", schedule: { kind: "every", everyMs: 3_600_000 }, into: "same" });
    const slot = async () => {
      h.clock.now += 3_600_000;
      await h.service.scheduled.tickSchedules();
      await h.service.idle();
      return h.store.schedules.get(1)!;
    };
    const id = (await slot()).topicId!;
    const given = () => h.store.ofTopic(id).length;
    h.turns[0]!.end(`Which one should I delete?\n${statusLine("needs-you")}`);
    await h.service.idle();
    expect(await slot()).toMatchObject({ lastError: expect.stringContaining("waits for your answer"), nextAt: h.clock.now + 3_600_000, enabled: true });
    expect(h.store.topic(id)).toMatchObject({ state: "needs-you" });
    expect([given(), h.turns.length]).toEqual([1, 1]);
    // The question, and once that the schedule stands still because of it.
    await slot();
    expect(h.notes.map((n) => n.title)).toEqual([expect.stringContaining("Waiting for you"), "Scheduled order not given: Clean"]);

    // Run now is the person's own word; after it the schedule goes on.
    expect((await h.call("/api/orders/schedules/1/run", "POST")).status).toBe(200);
    await h.service.idle();
    h.turns[1]!.cb.onEvent(JSON.stringify({ type: "approval_request", id: "a", tool: "Bash", title: "rm x" }));
    for (let i = 0; i < 3; i++) await slot();
    expect([given(), h.turns[1]!.steered.length]).toEqual([2, 0]);
    h.turns[1]!.cb.onEvent(JSON.stringify({ type: "approval_resolved", id: "a", decision: "allow" }));
    // Working: one order goes into the turn, no second one until it was read.
    expect((await slot()).lastError).toBeNull();
    expect((await slot()).lastError).toContain("has not read the last order");
    expect([given(), h.turns[1]!.steered.length]).toEqual([3, 1]);
    h.turns[1]!.cb.onEvent(JSON.stringify({ type: "steer", text: h.turns[1]!.steered[0]!.message }));
    expect((await slot()).lastError).toBeNull();
    expect(given()).toBe(4);
  });

  test("a schedule whose order is refused is not recorded as run: a recurring one moves on, an at one is disabled", async () => {
    const h = harness();
    await h.call("/api/orders/schedules", "POST", { title: "Check builds", text: "Check the builds", to: "engineer", schedule: { kind: "every", everyMs: 3_600_000 } });
    await h.call("/api/orders/schedules", "POST", { title: "Call", text: "Remind me to call", to: "engineer", schedule: { kind: "at", at: "2026-12-07T00:30:00Z" } });
    h.team.update("engineer", { enabled: false });
    h.clock.now += 3_600_000;
    await h.service.scheduled.tickSchedules();
    await h.service.idle();
    expect(h.store.topics()).toEqual([]);
    expect(h.store.schedules.get(1)).toMatchObject({ lastAt: null, enabled: true, nextAt: h.clock.now + 3_600_000 });
    expect(h.store.schedules.get(2)).toMatchObject({ lastAt: null, enabled: false, nextAt: null });
    expect(h.logs.some((l) => l.includes("the order was not given"))).toBe(true);
  });

  test("a refused order leaves its reason on the schedule and tells the person once, until an order was given again", async () => {
    const h = harness();
    await h.call("/api/orders/schedules", "POST", { title: "Check builds", text: "Check the builds", to: "engineer", schedule: { kind: "every", everyMs: 3_600_000 } });
    const tick = async () => {
      h.clock.now += 3_600_000;
      await h.service.scheduled.tickSchedules();
      await h.service.idle();
      return (await h.call("/api/orders/schedules")).body.schedules[0];
    };
    h.team.update("engineer", { enabled: false });
    expect(await tick()).toMatchObject({ lastError: expect.stringContaining("is disabled on the team"), errorAt: new Date(h.clock.now).toISOString(), lastAt: null, enabled: true });
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toMatchObject({ title: "Scheduled order not given: Check builds", text: expect.stringContaining("is disabled on the team") });
    await tick();
    await tick();
    expect(h.notes).toHaveLength(1);
    h.team.update("engineer", { enabled: true });
    expect(await tick()).toMatchObject({ lastError: null, errorAt: null, lastAt: new Date(h.clock.now).toISOString() });
    h.team.update("engineer", { enabled: false });
    await tick();
    expect(h.notes).toHaveLength(2);
    // Notifications off: the reason stays on the schedule.
    h.service.setSettings({ notify: "off" });
    h.team.update("engineer", { enabled: true });
    await tick();
    h.team.update("engineer", { enabled: false });
    expect((await tick()).lastError).toContain("is disabled");
    expect(h.notes).toHaveLength(2);
  });

  test("a scheduled order's turn that does not start or fails is told once with its reason, until one went well", async () => {
    let refuse: string | undefined = "Not logged in";
    const h = harness({ refuse: () => refuse });
    await h.call("/api/orders/schedules", "POST", { title: "Brief", text: "Brief me", schedule: { kind: "every", everyMs: 3_600_000 } });
    const tick = async (end?: (t: Turn) => void) => {
      h.clock.now += 3_600_000;
      await h.service.scheduled.tickSchedules();
      await h.service.idle();
      end?.(h.turns.at(-1)!);
      await h.service.idle();
      return (await h.call("/api/orders/schedules")).body.schedules[0];
    };
    expect(await tick()).toMatchObject({ lastError: "The Director's turn did not start: Not logged in", errorAt: new Date(h.clock.now).toISOString(), lastAt: new Date(h.clock.now).toISOString() });
    expect(h.notes).toEqual([expect.objectContaining({ title: "Scheduled order failed: Brief", text: expect.stringContaining("Not logged in"), url: "/#order=1", topic: 1 })]);
    refuse = undefined;
    // Given again: its row is clean while the turn runs, then says why that one failed; no second notice.
    expect((await tick()).lastError).toBeNull();
    h.turns.at(-1)!.cb.onFinish("API quota exceeded");
    await h.service.idle();
    expect(h.store.schedules.get(1)!.lastError).toBe("API quota exceeded");
    expect((await tick((t) => t.end(`I could not reach the calendar.\n${statusLine("failed")}`))).lastError).toBe("I could not reach the calendar.");
    expect(h.notes).toHaveLength(1);
    // One that went well ends the streak; a failure in what the person goes on with there is not the schedule's.
    expect((await tick((t) => t.end("All quiet."))).lastError).toBeNull();
    const topic = h.store.get(h.store.schedules.get(1)!.lastOrderId!)!.topicId!;
    await h.service.submit({ text: "And tomorrow?", topicId: topic });
    await h.service.idle();
    h.turns.at(-1)!.cb.onFinish("API quota exceeded");
    await h.service.idle();
    expect(h.store.schedules.get(1)!.lastError).toBeNull();
    expect(h.notes).toHaveLength(1);
    await tick((t) => t.cb.onFinish("API quota exceeded"));
    expect(h.notes).toHaveLength(2);
    // Off: the reason stays on the schedule.
    h.service.setSettings({ notify: "off" });
    await tick((t) => t.end("Fine."));
    expect((await tick((t) => t.cb.onFinish("overloaded"))).lastError).toBe("overloaded");
    expect(h.notes).toHaveLength(2);
  });

  test("a scheduled order the person stopped is no failure; one a restart cut is", async () => {
    const h = harness();
    await h.call("/api/orders/schedules", "POST", { title: "Brief", text: "Brief me", schedule: { kind: "every", everyMs: 3_600_000 } });
    const tick = async () => {
      h.clock.now += 3_600_000;
      await h.service.scheduled.tickSchedules();
      await h.service.idle();
      return h.store.topic(h.store.get(h.store.schedules.get(1)!.lastOrderId!)!.topicId!)!;
    };
    h.runs.stop((await tick()).runId!);
    await Bun.sleep(5);
    expect(h.store.schedules.get(1)!.lastError).toBeNull();
    await tick();
    h.service.stop();
    // The next process: the run is gone.
    const next = harness({ db: h.db, data: h.data, clock: h.clock });
    await next.service.idle();
    expect(next.store.schedules.get(1)!.lastError).toContain("restarted during the turn");
    expect(next.notes.map((n) => n.title)).toEqual(["Scheduled order failed: Brief"]);
  });

  test("a scheduled order that is done is told of when its schedule says so: a one-time one by itself, a repeating one when chosen", async () => {
    const h = harness();
    const run = async (id: number, reply: string) => {
      h.clock.now += 3_600_000;
      await h.service.scheduled.tickSchedules();
      await h.service.idle();
      h.turns.at(-1)!.end(reply, `sid-${h.turns.length}`);
      await h.service.idle();
      return h.store.get(h.store.schedules.get(id)!.lastOrderId!)!.topicId!;
    };
    await h.call("/api/orders/schedules", "POST", { title: "Call", text: "Look up the number", schedule: { kind: "at", at: "2026-12-07T00:30:00Z" } });
    const topic = await run(1, `It is 02-123-4567.\n\nOpen until six.\n${statusLine("done")}`);
    expect(h.notes).toEqual([expect.objectContaining({ level: "info", title: "Scheduled order done: Call", text: "It is 02-123-4567. Open until six.", url: `/#order=${topic}`, topic })]);
    // What the person goes on with there is not announced.
    await h.service.submit({ text: "And on Sunday?", topicId: topic });
    await h.service.idle();
    h.turns.at(-1)!.end("Closed.", "sid-1");
    expect(h.notes).toHaveLength(1);

    await h.call("/api/orders/schedules", "POST", { title: "Check", text: "Check the builds", schedule: { kind: "every", everyMs: 3_600_000 } });
    await run(2, "All green.");
    expect(h.notes).toHaveLength(1);
    expect((await h.call("/api/orders/schedules/2", "PATCH", { tellDone: "yes" })).status).toBe(400);
    expect((await h.call("/api/orders/schedules/2", "PATCH", { tellDone: true })).body.schedule).toMatchObject({ tellDone: true });
    await run(2, "All green.");
    expect(h.notes.at(-1)).toMatchObject({ title: "Scheduled order done: Check" });
    // One that asks is the topic's own notice; answered, its work ends and is told of once.
    const asks = await run(2, `Which branch?\n${statusLine("needs-you")}`);
    expect(h.notes.slice(2).map((n) => n.title)).toEqual([expect.stringContaining("Waiting for you")]);
    await h.service.submit({ text: "main", topicId: asks });
    await h.service.idle();
    h.turns.at(-1)!.end("Green on main.", `sid-${h.turns.length - 1}`);
    expect(h.notes.slice(3).map((n) => n.text)).toEqual(["Green on main."]);
    h.service.setSettings({ notify: "off" });
    await run(2, "All green.");
    expect(h.notes).toHaveLength(4);
    expect((await h.call("/api/orders/schedules/2", "PATCH", { tellDone: null })).body.schedule).toMatchObject({ tellDone: null });
  });

  test("an older table: the orders it gave are over, so what goes on in their topics is not told of", async () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE order_schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, text TEXT NOT NULL, to_role TEXT, model TEXT, schedule TEXT NOT NULL, "into" TEXT NOT NULL DEFAULT 'new', topic_id INTEGER, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_at INTEGER, next_at INTEGER, last_order_id INTEGER)`);
    db.exec(`INSERT INTO order_schedules (title, text, schedule, created_at, last_order_id) VALUES ('Brief', 'Brief me', '{"kind":"every","everyMs":3600000}', 1, 7)`);
    const h = harness({ db });
    expect(h.store.schedules.get(1)).toMatchObject({ lastError: null, failing: false, overOrderId: 7, tellDone: null });
  });

  test("a one-time order that could not be given is run now, or switched on again and given at once", async () => {
    const h = harness();
    const at = { kind: "at", at: "2026-12-07T00:30:00Z" };
    for (const title of ["Call", "Write"]) await h.call("/api/orders/schedules", "POST", { title, text: title, to: "engineer", schedule: at });
    h.team.update("engineer", { enabled: false });
    h.clock.now += 3_600_000;
    await h.service.scheduled.tickSchedules();
    expect(h.notes).toHaveLength(2);
    // The form sends every field; a schedule that is off keeps its reason.
    expect((await h.call("/api/orders/schedules/2", "PATCH", { title: "Write it", schedule: at, into: "new" })).body.schedule).toMatchObject({ enabled: false, lastError: expect.any(String) });
    // It does not try again by itself.
    await h.service.scheduled.tickSchedules();
    expect(h.store.topics()).toEqual([]);
    expect((await h.call("/api/orders/schedules/1/run", "POST")).status).toBe(400);
    h.team.update("engineer", { enabled: true });
    expect((await h.call("/api/orders/schedules/1/run", "POST")).status).toBe(200);
    expect((await h.call("/api/orders/schedules/2", "PATCH", { enabled: true })).body.schedule).toMatchObject({ enabled: true, lastError: null });
    await h.service.scheduled.tickSchedules();
    await h.service.scheduled.tickSchedules();
    await h.service.idle();
    expect(h.store.topics()).toHaveLength(2);
    for (const id of [1, 2]) expect(h.store.schedules.get(id)).toMatchObject({ enabled: false, nextAt: null, lastError: null, lastAt: h.clock.now });
    // Given now: its time is past, as for any other.
    expect((await h.call("/api/orders/schedules/2", "PATCH", { enabled: true })).body.error).toContain("its time is past");
  });

  test("an at schedule runs once and disables itself; run now leaves the next run alone; PATCH and DELETE", async () => {
    const h = harness();
    await h.call("/api/orders/schedules", "POST", { title: "Call", text: "Remind me to call", schedule: { kind: "at", at: "2026-12-07T18:00:00+09:00" } });
    h.clock.now = Date.parse("2026-12-07T09:00:00Z");
    await h.service.scheduled.tickSchedules();
    await h.service.idle();
    expect(h.store.topics()[0]!.title).toBe("Call · 2026-12-07");
    expect(h.store.schedules.get(1)).toMatchObject({ enabled: false, nextAt: null });
    await h.service.scheduled.tickSchedules();
    expect(h.store.topics()).toHaveLength(1);
    // A cron, run by hand: an order now, its next run unchanged.
    await h.call("/api/orders/schedules", "POST", { title: "Brief", text: "Brief me", schedule: cron, enabled: false });
    expect(h.store.schedules.get(2)!.nextAt).toBeNull();
    const ran = await h.call("/api/orders/schedules/2/run", "POST");
    expect(ran.body.order).toMatchObject({ text: "Brief me", via: "schedule" });
    expect(h.store.scheduledTexts(h.store.get(ran.body.order.id)!.topicId!)).toEqual(["Brief me"]);
    expect(h.store.schedules.get(2)).toMatchObject({ nextAt: null, lastOrderId: ran.body.order.id });
    // Enabled again: the next run from now.
    expect((await h.call("/api/orders/schedules/2", "PATCH", { enabled: true, title: "Daily brief" })).body.schedule).toMatchObject({ enabled: true, title: "Daily brief", nextAt: "2026-12-08T00:00:00.000Z" });
    expect((await h.call("/api/orders/schedules/2", "PATCH", { into: "maybe" })).status).toBe(400);
    expect((await h.call("/api/orders/schedules")).body.schedules.map((s: { id: number }) => s.id)).toEqual([1, 2]);
    expect((await h.call("/api/orders/schedules/1", "DELETE")).status).toBe(200);
    expect((await h.call("/api/orders/schedules/1", "DELETE")).status).toBe(404);
    expect((await h.call("/api/orders/schedules/9/run", "POST")).status).toBe(404);
  });

  test("a topic's title from the schedule's zone; the propose call reads a time out of the words", async () => {
    const at = Date.parse("2026-12-07T16:00:00Z");
    expect(scheduleTopicTitle({ title: "T", schedule: { kind: "cron", expr: "0 1 * * *", tz: "Asia/Seoul" } }, at)).toBe("T · 2026-12-08");
    expect(scheduleTopicTitle({ title: "T", schedule: { kind: "cron", expr: "0 1 * * *", tz: "America/New_York" } }, at)).toBe("T · 2026-12-07");
    expect(scheduleTopicTitle({ title: "T", schedule: { kind: "at", at: "2026-12-08T01:00:00+09:00" } }, at)).toBe("T · 2026-12-08");
    let answer: string | undefined = '{"title": "Morning brief", "text": "Summarise my inbox", "schedule": {"kind": "cron", "expr": "0 9 * * 1-5", "tz": "Asia/Seoul"}}';
    const h = harness({ propose: () => answer });
    const ok = await h.call("/api/orders/schedules/propose", "POST", { text: "every weekday at 9 summarise my inbox", timezone: "Asia/Seoul" });
    expect(ok).toEqual({ status: 200, body: { ok: true, proposal: { title: "Morning brief", text: "Summarise my inbox", schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "Asia/Seoul" }, nextAt: "2026-12-08T00:00:00.000Z" } } });
    // The model was given the instant in the person's zone.
    expect(h.proposals[0]).toContain("Now: 2026-12-07T09:00:00+09:00 (Asia/Seoul), a Monday.");
    expect(h.proposals[0]).toContain("every weekday at 9 summarise my inbox");
    const unusable: [string | undefined, string][] = [
      ['{"none": true}', "no time was understood"],
      ["I am not sure", "not JSON"],
      ['{"title": "x", "text": "y", "schedule": {"kind": "cron", "expr": "0 9 * * *"}}', "needs tz"],
      ['{"title": "x", "text": "y", "schedule": {"kind": "at", "at": "2026-12-01T09:00:00Z"}}', "already past"],
      ['{"title": "", "text": "y", "schedule": {"kind": "every", "everyMs": 600000}}', "title must be"],
      [undefined, "the model did not answer"],
    ];
    for (const [a, words] of unusable) {
      answer = a;
      const r = await h.call("/api/orders/schedules/propose", "POST", { text: "do it", timezone: "Asia/Seoul" });
      expect(r.status).toBe(422);
      expect(r.body.error).toContain(words);
    }
    expect((await h.call("/api/orders/schedules/propose", "POST", { text: "x", timezone: "KST" })).status).toBe(400);
    expect((await h.call("/api/orders/schedules/propose", "POST", { text: "x" })).status).toBe(400);
    expect(proposePrompt("x", "UTC", Date.parse("2026-12-07T00:00:00Z"))).toContain("Now: 2026-12-07T00:00:00Z (UTC)");
    expect(parseProposal('{"title": "t", "text": "x", "schedule": {"kind": "every", "everyMs": 600000}}', 0)).toMatchObject({ nextAt: 600000 });
  });

  test("the routes on a real server: the literal schedule paths are not read as an order's id", async () => {
    const h = harness();
    const routes = createOrdersRoutes({ service: h.service, store: h.store, team: h.team });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: routes as never });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      expect(await (await fetch(`${base}/api/orders/schedules`)).json()).toEqual({ ok: true, schedules: [] });
      const made = await fetch(`${base}/api/orders/schedules`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "t", text: "x", schedule: cron }) });
      expect(made.status).toBe(201);
      const run = await fetch(`${base}/api/orders/schedules/1/run`, { method: "POST" });
      expect(((await run.json()) as { order: { id: number } }).order.id).toBe(1);
      expect((await fetch(`${base}/api/orders/1`)).status).toBe(200);
      expect((await fetch(`${base}/api/orders/schedules/propose`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x", timezone: "UTC" }) })).status).toBe(422);
      await h.service.idle();
    } finally {
      server.stop(true);
    }
  });
});

test("the Director reports at checkpoints and does not split work a single delegate can do", () => {
  const p = directorSystemPrompt("/ws");
  expect(p).toContain("Never split work across delegates when one can do it.");
  expect(p).toContain('report at checkpoints only (started, blocked, a decision is needed, done) and say the count ("2 of 3 done")');
});
