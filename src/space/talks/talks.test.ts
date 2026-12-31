import { Database } from "bun:sqlite";
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRoutes } from "../agents/api.ts";
import { ASSISTANT_AGENT, DEVELOPER_AGENT } from "../agents/builtin.ts";
import { DelegationStore } from "../agents/delegation-store.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { ConversationService } from "../conversations/service.ts";
import { ConversationStore } from "../conversations/store.ts";
import { DevelopService } from "../develop/service.ts";
import { DevelopStatus, type DevelopNotification, type TurnRow } from "../develop/status.ts";
import { DevelopStatusStore, DevelopStore } from "../develop/store.ts";
import type { Handler } from "../http.ts";
import { parseManifest } from "../manifest/manifest.ts";
import { OrdersStore } from "../orders/store.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { PermissionService } from "../permissions/service.ts";
import { PermissionStore } from "../permissions/store.ts";
import type { Level, SwitchValue } from "../permissions/types.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import { TeamStore } from "../team/store.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createTalkGrantRoutes, createTalkRoutes } from "./api.ts";
import { createTalkPageRoutes } from "./page.ts";
import { LIMITS, TalkService } from "./service.ts";
import { TalkStore } from "./store.ts";
import type { TalkGrantsView, TalkView } from "./types.ts";

/**
 * Conversations apps start (docs/talks.md): above all that nothing runs before the person's yes, that the level is
 * theirs, and that an app reaches its own conversations through these routes alone. Over the real chat route, stores
 * and permissions, with a stand-in runtime.
 */

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

// Each conversation of the stand-in's has a session id of its own.
process.env.FAKE_LIVE_SESSION = "unique";
afterAll(() => {
  delete process.env.FAKE_LIVE_SESSION;
});

const KEY = "router-key";
type Body = Record<string, unknown>;
const TODO = { ref: "todo/7", title: "Book the hall", text: "Find a hall for May" };

async function space() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "space-talks-")));
  cleanups.push(() => removeTemp(home));
  const ws = workspacePaths(home);
  const work = join(home, "work");
  for (const d of [ws.apps, work, join(ws.apps, "todo"), join(ws.apps, "other")]) await mkdir(d, { recursive: true });
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  const sessions = new SessionStore(db);
  new DelegationStore(db);
  const orders = new OrdersStore(db, { dataDir: "/nonexistent" });
  const developStore = new DevelopStore(db);
  const registry = new AppRegistry();
  const manifest = (app: string, title: string, rest = "") => registry.set(parseManifest(`name: ${app}\ntitle: ${title}\n${rest}`, join(ws.apps, app)));
  await manifest("todo", "To Do", "agents:\n  - { name: helper, title: Helper }\ni18n:\n  zh: { title: 待办 }\n");
  await manifest("other", "Other", "agents:\n  - { name: bot, title: Bot }\n");
  const team = new TeamStore(db);
  const permissions = new PermissionService({ store: new PermissionStore(db, (a) => team.byAgent(a)?.permission), team, subjects: async () => [], machines: () => [], runs, home, topicArchived: () => false, publish: () => {}, pr: () => undefined } as never);
  const ledger: TurnRow[] = [];
  const told: { title: string; text: string; url: string }[] = [];
  const developTold: DevelopNotification[] = [];
  const status = new DevelopStatus({ store: developStore, status: new DevelopStatusStore(db), runs, ledger: (r: TurnRow) => ledger.push(r), notify: async (n: DevelopNotification) => void developTold.push(n) } as never);
  const develop = new DevelopService({ store: developStore, runs, worktrees: { add: async () => ({ id: 1, path: work, branch: "b" }), get: () => undefined }, hooks: status } as never);
  const project = await develop.addProject(work);
  const runtimes = claudeOnly(fakeLiveBin("claude"));
  cleanups.push(() => runtimes.closeLive());
  const store = new TalkStore(db);
  const conversations = new ConversationService({ store: new ConversationStore(db), runs, sessions, orders, patchTopic: () => {}, develop: developStore, developService: develop, origins: () => store.origins() } as never);
  cleanups.push(() => conversations.close());
  const tokens: Record<string, string> = { "todo-token": "todo", "other-token": "other" };
  const callerApp = async (req: Request) => {
    const t = req.headers.get("authorization")?.replace("Bearer ", "");
    return t ? (tokens[t] ?? "") : null;
  };
  let talks: TalkService | undefined;
  const agentRoutes = createAgentRoutes({
    ws, registry, layout: new LayoutStore(db), sessions, runtimes, runs, conversations: () => conversations, callerApp, agentCallers: ["other"], clipMode: (a, m) => permissions.clip(a, m), isTalk: (a, at) => talks?.holds(a, at) ?? false,
    develop: { turn: (id) => develop.turn(id), place: (at) => develop.place(at), started: (id, run) => develop.started(id, run), sessionStarted: (id, sid) => develop.sessionStarted(id, sid) },
  }) as Record<string, Partial<Record<string, Handler>>>;
  /** What reached the chat route, for the level a turn was started at. */
  const turns: Body[] = [];
  const chat: Handler = async (req) => {
    turns.push((await req.clone().json()) as Body);
    return agentRoutes["/api/agents/:app/:agent/chat"]!.POST!(req);
  };
  let clock = Date.now();
  const make = () => {
    const service = new TalkService({
      store, runs, conversations, develop, projects: developStore, permissions, chat, agentCallers: ["other"], base: "https://space.example", unansweredMs: 5, now: () => clock,
      app: (name) => {
        const m = registry.get(name)?.manifest;
        return m && { title: m.title ?? name, ...(m.i18n?.zh?.title ? { zh: m.i18n.zh.title } : {}), agents: m.agents.map((a) => `${name}/${a.name}`) };
      },
      notify: async (n) => void told.push(n),
    });
    cleanups.push(() => service.close());
    talks = service;
    return service;
  };
  const service = make();
  const serve = () => ({ ...agentRoutes, ...createTalkRoutes({ service: talks!, callerApp }), ...createTalkGrantRoutes({ service: talks!, callerApp }), ...createTalkPageRoutes({ service: talks!, script: async () => 'open("%SPACE_PANEL%")', base: "https://space.example", routerKey: KEY, trust: { directTrusted: false } }).routes });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, routes: serve() as never });
  cleanups.push(() => server.stop(true));
  /** The service of the next process, behind the routes too: the one before does not see what this one starts. */
  const restart = () => {
    const next = make();
    server.reload({ routes: serve() as never });
    return next;
  };
  const call = async (path: string, init: { as?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.port}${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), headers: { ...(init.as ? { authorization: `Bearer ${init.as}` } : {}), ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
    const text = await r.text();
    let body: Body = {};
    try {
      body = JSON.parse(text) as Body;
    } catch {}
    return { status: r.status, body, text, talk: body.talk as TalkView, talks: body.talks as TalkView[] };
  };
  const start = (body: Body = {}, as = "todo-token") => call("/api/talks", { as, body: { ...TODO, ...body } });
  const talk = async (id: string, as = "todo-token") => (await call("/api/talks", { as })).talks.find((t) => t.id === id)!;
  const until = async <T>(what: string, read: () => T | Promise<T>): Promise<Exclude<T, false | null | undefined>> => {
    const end = Date.now() + 10_000;
    for (;;) {
      const v = await read();
      if (v) return v as Exclude<T, false | null | undefined>;
      if (Date.now() > end) throw new Error(`timed out: ${what}`);
      await Bun.sleep(10);
    }
  };
  /** The person's answer in the conversation, through the approvals' route as the shell sends it. */
  const answer = async (id: string, decision: "allow" | "deny", extra: Body = {}, headers: { as?: string } = {}) => {
    const c = conversations.local().find((v) => v.id === id)!;
    const run = runs.get(c.runId!)!;
    return call(`/api/agents/${run.agent}/runs/${run.id}/approvals/${runs.askingOf(run.id)[0]}`, { ...headers, body: { decision, ...extra } });
  };
  const over = (id: string) => until("the turn's end", async () => { const t = await talk(id); return (t.state === "done" || t.state === "failed") && t; });
  const grant = (app: string, value: SwitchValue, projectId: number | null = null) => call("/api/permissions/talks", { method: "PUT", body: { app, project: projectId, value } });
  const level = (kind: "space" | "agent" | "app" | "project", ref: string, l: Level | null) => permissions.set({ kind, ref }, { level: l });
  return { db, runs, conversations, develop, developStore, store, restart, call, start, talk, answer, over, until, grant, level, turns, told, developTold, ledger, project, work, service, tick: (ms: number) => (clock += ms) };
}

test("nothing runs before the person's yes; the conversation is theirs, and says what it came from", async () => {
  const s = await space();
  const { status, talk } = await s.start();
  expect(status).toBe(200);
  expect(talk).toMatchObject({ ref: "todo/7", title: "Book the hall", state: "needs-you", summary: "", url: `https://space.example/#/talk/${talk.id}` });
  expect(s.turns).toEqual([]);
  const c = s.conversations.local()[0]!;
  expect(c).toMatchObject({ id: talk.id, agent: ASSISTANT_AGENT, title: "Book the hall", state: "needs-you", from: { app: "todo", ref: "todo/7", title: "Book the hall" } });
  const question = JSON.parse(s.runs.openRequests(c.runId!)[0]!) as Body;
  expect(question).toMatchObject({ type: "approval_request", title: "Let To Do start this conversation?", scopes: ["always"], zh: { title: "让「待办」开始这段对话？" } });
  // Nobody is there: it waits in the inbox, once.
  expect(s.told).toEqual([expect.objectContaining({ title: "Waiting for you: Book the hall", url: talk.url })]);

  expect((await s.answer(talk.id, "allow")).status).toBe(200);
  const done = await s.over(talk.id);
  expect(done).toMatchObject({ id: talk.id, state: "done" });
  expect(done.summary).toStartWith("echo: Find a hall for May");
  expect(s.turns).toEqual([expect.objectContaining({ message: TODO.text, conversationId: talk.id, interactive: true })]);
  expect(s.conversations.local()).toHaveLength(1);
  // "Allow" was for this one.
  expect((await s.start({ ref: "todo/8" })).talk.state).toBe("needs-you");
});

test("a no puts the conversation away and nothing ran; the app cannot go on with it", async () => {
  const s = await space();
  const { talk } = await s.start();
  await s.answer(talk.id, "deny");
  expect(await s.over(talk.id)).toMatchObject({ state: "failed", error: "the person said no" });
  expect(s.conversations.local()[0]).toMatchObject({ id: talk.id, archived: true });
  expect((await s.call(`/api/talks/${talk.id}/messages`, { as: "todo-token", body: { text: "please" } })).status).toBe(409);
  expect(s.turns).toEqual([]);
  // The person goes on with it alone: the app hears nothing of that.
  const before = s.conversations.local()[0]!.runId;
  const said = await s.call("/api/agents/space/assistant/chat", { body: { message: "between us", conversationId: talk.id, interactive: true } });
  expect(said.text).toContain("between us");
  await s.until("the person's own turn", () => { const c = s.conversations.local()[0]!; return c.runId !== before && c.state === "done"; });
  expect(await s.talk(talk.id)).toMatchObject({ state: "failed", summary: "" });
  expect((await s.start()).talk.id).not.toBe(talk.id);
});

test("\"always\" starts what else the app asked for the same place, and later ones at once; another app is asked for itself", async () => {
  const s = await space();
  const one = (await s.start()).talk;
  const two = (await s.start({ ref: "todo/8" })).talk;
  const inFolder = (await s.start({ ref: "todo/9", project: s.work })).talk;
  const theirs = (await s.start({}, "other-token")).talk;
  await s.answer(one.id, "allow", { scope: "always" });
  await s.over(one.id);
  await s.over(two.id);
  expect((await s.talk(inFolder.id)).state).toBe("needs-you");
  expect((await s.talk(theirs.id, "other-token")).state).toBe("needs-you");
  const three = (await s.start({ ref: "todo/10" })).talk;
  expect(["working", "done"]).toContain(three.state);
  expect((await s.over(three.id)).state).toBe("done");
});

test("a project's folder is asked for by itself, and the Developer works there; its question is no turn", async () => {
  const s = await space();
  await s.grant("todo", "allow");
  const { talk } = await s.start({ project: `${s.work}/` });
  expect(talk.state).toBe("needs-you");
  const c = s.conversations.local()[0]!;
  expect(c).toMatchObject({ id: talk.id, source: "develop", agent: DEVELOPER_AGENT });
  expect(JSON.parse(s.runs.openRequests(c.runId!)[0]!)).toMatchObject({ title: "Let To Do work in work?", detail: `${s.work} · It asks you before it changes anything.` });
  // A Develop session that waits tells of itself, once.
  expect([s.told.length, s.developTold.length]).toEqual([0, 1]);
  await s.answer(talk.id, "allow", { scope: "always" });
  expect((await s.over(talk.id)).summary).toStartWith("echo: ");
  expect(s.turns).toHaveLength(1);
  expect(s.ledger).toHaveLength(1);
  expect((await s.call("/api/permissions/talks")).body).toEqual({ ok: true, apps: [{ app: "todo", grants: [{ project: null, value: "allow" }, { project: { id: s.project.id, name: "work" }, value: "allow" }] }] });

  for (const [body, why] of [[{ project: "/elsewhere" }, "not a Develop project"], [{ project: "work" }, "absolute path"], [{ project: s.work, agent: "todo/helper" }, "leave agent out"]] as const) {
    const r = await s.start(body);
    expect([r.status, r.body.error]).toEqual([400, expect.stringContaining(why)]);
  }
});

test("the level is the person's for the place, read when the turn starts; an app asks for less, never for more", async () => {
  const s = await space();
  await s.grant("todo", "allow");
  const mode = async (body: Body) => {
    await s.over((await s.start({ ref: crypto.randomUUID(), ...body })).talk.id);
    return s.turns.at(-1)!.permissionMode;
  };
  expect(await mode({ permission: "full" })).toBe("default");
  s.level("agent", ASSISTANT_AGENT, "edit");
  expect(await mode({ permission: "full" })).toBe("acceptEdits");
  expect(await mode({ permission: "plan" })).toBe("plan");
  // The app's own level bounds what it starts with the Space's assistant too.
  s.level("app", "todo", "plan");
  expect(await mode({})).toBe("plan");
  s.level("app", "todo", null);
  // A follow-up is held to what is set by then.
  const { talk } = await s.start();
  await s.over(talk.id);
  s.level("agent", ASSISTANT_AGENT, "plan");
  expect((await s.call(`/api/talks/${talk.id}/messages`, { as: "todo-token", body: { text: "and June" } })).status).toBe(200);
  expect((await s.until("the second answer", async () => { const t = await s.talk(talk.id); return t.summary.startsWith("echo: and June") && t; })).id).toBe(talk.id);
  expect(s.turns.at(-1)).toMatchObject({ message: "and June", permissionMode: "plan" });

  await s.grant("todo", "allow", s.project.id);
  s.level("project", String(s.project.id), "edit");
  expect(await mode({ project: s.work, permission: "full" })).toBe("acceptEdits");
});

test("Off: nothing starts anywhere, what waits is answered with no, and what runs gets no more from the app", async () => {
  const s = await space();
  await s.grant("todo", "allow");
  const going = (await s.start()).talk;
  await s.over(going.id);
  await s.grant("todo", "ask");
  const waiting = (await s.start({ ref: "todo/8" })).talk;
  await s.grant("todo", "off");
  expect((await s.over(waiting.id)).error).toBe("the person said no");
  for (const r of [await s.start({ ref: "x" }), await s.start({ ref: "x", project: s.work }), await s.call(`/api/talks/${going.id}/messages`, { as: "todo-token", body: { text: "more" } })]) expect(r.status).toBe(403);
  expect(s.turns).toHaveLength(1);
  // A folder can be off by itself.
  await s.grant("todo", "allow");
  await s.grant("todo", "off", s.project.id);
  expect((await s.start({ ref: "x", project: s.work })).status).toBe(403);
});

test("an app has no way around the question, and reaches its own conversations only", async () => {
  const s = await space();
  const own = (await s.start({ agent: "helper" })).talk;
  // It cannot answer for the person, stop the question or write into it, though the agent is its own.
  expect(await s.answer(own.id, "allow", {}, { as: "todo-token" })).toMatchObject({ status: 403 });
  const run = s.conversations.local()[0]!.runId!;
  for (const path of ["stop", "steer"]) expect((await s.call(`/api/agents/todo/helper/runs/${run}/${path}`, { as: "todo-token", body: { message: "go" } })).status).toBe(403);
  expect((await s.call("/api/agents/todo/helper/chat", { as: "todo-token", body: { message: "go", conversationId: own.id } })).status).toBe(403);
  expect(s.turns).toEqual([]);
  await s.answer(own.id, "allow");
  await s.over(own.id);
  // Nor past these routes afterwards, by its session.
  const sid = s.conversations.local()[0]!.sid!;
  expect((await s.call("/api/agents/todo/helper/chat", { as: "todo-token", body: { message: "go", sessionId: sid } })).status).toBe(403);
  // A conversation of its agent that it did not start this way stays as open to it as before.
  expect((await s.call("/api/agents/todo/helper/chat", { as: "todo-token", body: { message: "hello" } })).status).toBe(200);

  expect((await s.call("/api/talks", { as: "other-token" })).talks).toEqual([]);
  expect((await s.call(`/api/talks/${own.id}/messages`, { as: "other-token", body: { text: "hi" } })).status).toBe(404);
  expect((await s.call("/api/talks?ref=todo%2F7", { as: "todo-token" })).talks.map((t) => t.id)).toEqual([own.id]);
  expect((await s.call("/api/talks?ref=todo%2F8", { as: "todo-token" })).talks).toEqual([]);
  // Whose: an app's token and nothing else; the grants are the owner's alone.
  expect([(await s.call("/api/talks")).status, (await s.call("/api/talks", { as: "nonsense" })).status]).toEqual([403, 401]);
  expect((await s.call("/api/permissions/talks", { as: "todo-token" })).status).toBe(403);
  expect((await s.call("/api/permissions/talks", { as: "todo-token", method: "PUT", body: { app: "todo", value: "allow" } })).status).toBe(403);
});

test("who may answer: the Space's assistant, the app's own agents, and others' only for an app the operator listed", async () => {
  const s = await space();
  for (const agent of ["other/bot", "space/director", "space/developer", "nobody"]) expect((await s.start({ agent })).status).toBe(400);
  expect((await s.start({ agent: "todo/helper" })).status).toBe(200);
  expect((await s.start({ agent: "todo/helper" }, "other-token")).status).toBe(200);
  expect((await s.start({ agent: "space/developer" }, "other-token")).status).toBe(400);
});

test("a button pressed twice is one conversation, and an app may start, ask and write only so much in an hour", async () => {
  const s = await space();
  const [a, b] = await Promise.all([s.start(), s.start()]);
  expect(a.talk.id).toBe(b.talk.id);
  for (let i = 1; i < LIMITS.asking; i++) expect((await s.start({ ref: `n${i}` })).status).toBe(200);
  expect((await s.start({ ref: "one more" })).status).toBe(429);
  await s.grant("todo", "off");
  await s.grant("todo", "allow");
  await s.until("the questions' end", () => s.store.asking("todo").length === 0);
  for (let i = LIMITS.asking; i < LIMITS.starts; i++) s.store.add({ ...s.store.get(a.talk.id)!, id: `made-${i}`, createdAt: Date.now() });
  expect((await s.start({ ref: "too many" })).body.error).toContain("in an hour");
  s.tick(3_600_001);
  const { talk } = await s.start({ ref: "later" });
  await s.over(talk.id);
  const many = await Promise.all(Array.from({ length: 3 }, () => s.call(`/api/talks/${talk.id}/messages`, { as: "todo-token", body: { text: "wait" } })));
  // One turn at a time: the rest hear that it runs.
  expect(many.map((r) => r.status).sort()).toEqual([200, 409, 409]);
});

test("what waited through a restart is asked again in the same conversation", async () => {
  const s = await space();
  const { talk } = await s.start();
  await s.runs.shutdown(100);
  await Bun.sleep(1);
  expect(s.store.get(talk.id)).toMatchObject({ status: "asking" });
  s.service.close();
  // The registry of the next process.
  const runs = s.runs as unknown as { closing: boolean };
  runs.closing = false;
  s.restart().resume();
  expect(s.conversations.local()).toEqual([expect.objectContaining({ id: talk.id, state: "needs-you" })]);
  expect(s.told).toHaveLength(1);
  await s.answer(talk.id, "allow");
  expect((await s.over(talk.id)).state).toBe("done");
});

test("a turn that cannot start after the yes says so in the conversation, and leaves nothing when nobody was asked", async () => {
  const s = await space();
  const { talk } = await s.start({ model: "claude/none such" });
  await s.answer(talk.id, "allow");
  const failed = await s.over(talk.id);
  expect(failed).toMatchObject({ state: "failed", error: expect.any(String) });
  expect(s.conversations.local()[0]).toMatchObject({ id: talk.id, state: "failed", archived: false });
  await s.grant("todo", "allow");
  expect((await s.start({ ref: "n", model: "claude/none such" })).status).toBe(400);
  expect(s.conversations.local()).toHaveLength(1);
});

test("a turn that asks for something while nobody is there is told in the inbox", async () => {
  const s = await space();
  await s.grant("todo", "allow");
  const { talk } = await s.start({ text: "approve:rm -rf /tmp/x" });
  await s.until("the notice", () => s.told.length);
  expect(s.told[0]).toMatchObject({ title: "Waiting for you: Book the hall", text: "The conversation To Do started asks you something." });
  expect((await s.talk(talk.id)).state).toBe("needs-you");
  // The app may not go on with it, or answer it.
  expect((await s.call(`/api/talks/${talk.id}/messages`, { as: "todo-token", body: { text: "yes" } })).status).toBe(409);
  await s.answer(talk.id, "deny");
  await s.over(talk.id);
});

test("a request that came while another waited is told of once that one is answered, unless it is answered soon too", async () => {
  const s = await space();
  await s.grant("todo", "allow");
  const { talk } = await s.start({ text: "wait" });
  const runId = await s.until("the turn", () => s.conversations.local().find((c) => c.id === talk.id)?.runId);
  // Requests of ai-space's own: the turn goes on when they are answered.
  const ask = (title: string) => void s.runs.askPerson(runId, { title });
  const answer = (n = 0) => s.runs.respond(runId, s.runs.askingOf(runId)[n]!, "deny");
  ask("one");
  ask("two");
  await s.until("the notice", () => s.told.length);
  await Bun.sleep(30);
  expect(s.told).toHaveLength(1);
  answer();
  await Bun.sleep(30);
  expect(s.told).toEqual([expect.objectContaining({ url: talk.url }), expect.objectContaining({ title: "Waiting for you: Book the hall", url: talk.url })]);
  // Another one while that is known, then both answered in a row: nothing more is said.
  ask("three");
  answer();
  answer();
  await Bun.sleep(30);
  expect(s.told).toHaveLength(2);
  // A later wait is another one.
  ask("four");
  await Bun.sleep(30);
  expect(s.told).toHaveLength(3);
  s.runs.stop(runId);
  await s.until("the end", () => s.runs.get(runId)!.status !== "running");
});

test("an app that is removed leaves no word behind, and what it asked is no", async () => {
  const s = await space();
  await s.grant("todo", "allow", s.project.id);
  const { talk } = await s.start();
  s.service.forget("todo");
  await s.until("the no", () => s.store.get(talk.id)!.status === "refused");
  expect(s.turns).toEqual([]);
  expect(((await s.call("/api/permissions/talks")).body as TalkGrantsView).apps).toEqual([]);
});

test("a later app of a removed one's name has none of its conversations; the person keeps them", async () => {
  const s = await space();
  const agreed = (await s.start()).talk;
  await s.answer(agreed.id, "allow");
  await s.over(agreed.id);
  const broken = (await s.start({ ref: "todo/8", model: "claude/none such" })).talk;
  await s.answer(broken.id, "allow");
  await s.over(broken.id);
  s.service.forget("todo");
  // The person goes on in both, which a failed one takes up again.
  for (const { id } of [agreed, broken]) {
    await s.call("/api/agents/space/assistant/chat", { body: { message: "between us", conversationId: id, interactive: true } });
    await s.until("the person's own turn", () => s.conversations.local().find((c) => c.id === id)!.state === "done");
    expect((await s.call(`/api/talks/${id}/messages`, { as: "todo-token", body: { text: "go on" } })).status).toBe(404);
    expect(s.store.get(id)!.summary).not.toContain("between us");
  }
  expect((await s.call("/api/talks", { as: "todo-token" })).talks).toEqual([]);
  expect((await s.call("/api/talks?ref=todo/7", { as: "todo-token" })).talks).toEqual([]);
  // Nor the way round, through the agent.
  expect((await s.call("/api/agents/todo/helper/chat", { as: "todo-token", body: { message: "go on", conversationId: agreed.id, interactive: true } })).status).toBe(403);
  // To the person each still says where it came from.
  expect(s.conversations.local().map((c) => c.from?.app)).toEqual(["todo", "todo"]);
  // The new one begins its own.
  const own = (await s.start()).talk;
  expect((await s.call("/api/talks", { as: "todo-token" })).talks.map((t) => t.id)).toEqual([own.id]);
});

test("wrong input is refused by name", async () => {
  const s = await space();
  for (const [body, why] of [[{ ref: "" }, "ref"], [{ title: undefined }, "title"], [{ text: " " }, "text"], [{ permission: "admin" }, "permission"], [{ permissions: "full" }, "permissions"]] as const) {
    const r = await s.start(body);
    expect([r.status, r.body.error]).toEqual([400, expect.stringContaining(why)]);
  }
  expect(s.conversations.local()).toEqual([]);
});

test("on the page: the app is the router's word, a signed-in person is behind it, and the question is asked all the same", async () => {
  const s = await space();
  const own = { origin: "http://todo.example", host: "todo.example", "x-space-app": "todo", "x-space-router": KEY, "cf-access-authenticated-user-email": "owner@example.com" };
  const post = (headers: Record<string, string>, body: Body = {}) => s.call("/_space/talks", { headers, body: { ...TODO, ...body } });
  const without = (k: keyof typeof own) => Object.fromEntries(Object.entries(own).filter(([key]) => key !== k));
  expect((await post(without("x-space-router"))).status).toBe(400);
  expect((await post(without("cf-access-authenticated-user-email"))).status).toBe(401);
  expect((await post({ ...own, origin: "http://evil.example" })).status).toBe(403);
  expect((await post({ ...own, authorization: "Bearer todo-token" })).status).toBe(403);
  // The level and the model are the app's server's to ask for, not a page's.
  expect((await post(own, { permission: "plan" })).status).toBe(400);
  const { status, talk } = await post(own);
  expect([status, talk.state]).toEqual([200, "needs-you"]);
  expect((await s.talk(talk.id)).id).toBe(talk.id);
  expect((await s.call("/_space/talk.js")).text).toBe('open("https://space.example")');
});
