import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRoutes } from "../agents/api.ts";
import { DEVELOPER_AGENT, DIRECTOR_AGENT } from "../agents/builtin.ts";
import { DelegationStore } from "../agents/delegation-store.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { DevelopStore } from "../develop/store.ts";
import type { Handler } from "../http.ts";
import { OrdersStore } from "../orders/store.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import type { ChatCallbacks, RuntimeAdapter } from "../runtimes/types.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createConversationRoutes, createPeerConversationRoutes } from "./api.ts";
import { type ConversationsOptions, ConversationService } from "./service.ts";
import { ConversationStore, titleOf } from "./store.ts";

/** The conversation record over the real stores of the three kinds, their turns driven by the test. */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

const ASSISTANT = "space/assistant";

function space(db = new Database(":memory:")) {
  const turns: ChatCallbacks[] = [];
  const runtime = { name: "fake", kind: "claude-code", capabilities: { chat: true }, chat: (_: unknown, cb: ChatCallbacks) => (turns.push(cb), { kill: () => queueMicrotask(() => cb.onFinish("aborted")) }) } as unknown as RuntimeAdapter;
  const runs = new RunRegistry(db);
  const sessions = new SessionStore(db);
  const orders = new OrdersStore(db, { dataDir: "/nonexistent" });
  const develop = new DevelopStore(db);
  const delegations = new DelegationStore(db);
  const make = (askTitle?: (prompt: string) => Promise<string>, network?: Pick<ConversationsOptions, "spaceId" | "peers">, delegateWaits?: () => boolean) => {
    const service = new ConversationService({
      store: new ConversationStore(db),
      ...network,
      ...(askTitle ? { askTitle } : {}),
      ...(delegateWaits ? { delegateWaits } : {}),
      runs,
      sessions,
      orders,
      patchTopic: (t, p) => orders.patchTopic(t.id, p),
      develop,
      developService: { updateSession: (id: number, p: { title?: string; pinned?: boolean; archived?: boolean; read?: boolean }) => void develop.updateSession(id, { ...(p.title ? { title: p.title } : {}), ...(p.pinned !== undefined ? { pinned: p.pinned } : {}), ...(p.archived !== undefined ? { archived: p.archived } : {}), ...(p.read !== undefined ? { unread: !p.read } : {}) }) } as never,
    });
    cleanups.push(() => service.close());
    return service;
  };
  /** A turn as the chat route runs it: its session recorded as the runtime names it. */
  const start = (agent: string, message: string, sessionId?: string) => {
    let current = sessionId;
    const run = runs.start({ agent, runtime, turn: { message, cwd: "/", ...(sessionId ? { sessionId } : {}) }, onSession: (sid) => { sessions.record(agent, sid, current, message, "fake"); current = sid; } });
    const cb = turns.at(-1)!;
    return { run, cb, end: async () => { cb.onFinish(null); await Bun.sleep(1); } };
  };
  return { db, runs, sessions, orders, develop, delegations, make, start };
}
const all = (s: ConversationService) => s.list({ archived: true }).conversations;

test("a new chat is listed before the runtime names its session, and keeps its id through every session id", async () => {
  const s = space();
  const service = s.make();
  const t = s.start(ASSISTANT, "Plan the week");
  const [c] = all(service);
  expect(c).toMatchObject({ source: "chat", agent: ASSISTANT, sid: null, app: null, title: "Plan the week", derived: true, state: "working", runId: t.run.id, unread: false, machine: null });
  t.cb.onSession?.("one");
  t.cb.onSession?.("two");
  expect(all(service)).toEqual([expect.objectContaining({ id: c!.id, sid: "two" })]);
  t.cb.onEvent(JSON.stringify({ type: "approval_request", id: "a", tool: "Bash" }));
  expect(all(service)[0]!.state).toBe("needs-you");
  t.cb.onEvent(JSON.stringify({ type: "approval_resolved", id: "a" }));
  expect(all(service)[0]!.state).toBe("working");
  await t.end();
  expect(all(service)[0]).toMatchObject({ state: "done", unread: true });
  expect(await service.patch(c!.id, { read: true })).toMatchObject({ state: "idle", unread: false });
  // The next turn, from a window that knows the session only, is in the same conversation.
  const next = s.start(ASSISTANT, "and Sunday", "two");
  next.cb.onSession?.("three");
  expect(all(service)).toEqual([expect.objectContaining({ id: c!.id, sid: "three", title: "Plan the week", state: "working" })]);
  expect(service.ofRun(next.run)).toBe(c!.id);
});

test("what was there before is taken in once: no doubles for the sessions of topics, groups and Develop", () => {
  const s = space();
  const say = (agent: string, sid: string) => s.sessions.record(agent, sid, undefined, `about ${sid}`);
  for (const sid of ["mine", "topic-sid", "member-sid"]) say(DIRECTOR_AGENT, sid);
  say(DEVELOPER_AGENT, "dev-sid");
  say(DEVELOPER_AGENT, "left-of-a-removed-session");
  const topic = s.orders.addTopic("The topic");
  s.orders.patchTopic(topic.id, { sessionId: "topic-sid", state: "done" });
  const group = s.orders.addGroup("The group", "director");
  s.orders.groups.addMember(group.id, "director", DIRECTOR_AGENT);
  s.orders.groups.setSession(group.id, "director", "member-sid");
  const project = s.develop.addProject("/p", "p");
  const dev = s.develop.addSession({ projectId: project.id, cwd: "/p", worktreeId: null, title: "Fix it", model: null, permission: "ask", effort: null });
  s.develop.updateSession(dev.id, { sid: "dev-sid" });
  const first = all(s.make());
  expect(first.map((c) => `${c.source} ${c.title}`).sort()).toEqual(["chat about mine", "develop Fix it", "topic The group", "topic The topic"]);
  expect(first.find((c) => c.title === "The group")).toMatchObject({ group: true, sid: null, ref: group.id });
  expect(first.find((c) => c.source === "develop")).toMatchObject({ ref: dev.id, sid: "dev-sid", agent: DEVELOPER_AGENT });
  // Another boot gives the same records the same ids.
  const ids = (cs: typeof first) => cs.map((c) => c.id).sort();
  expect(ids(all(s.make()))).toEqual(ids(first));
});

test("a topic's first turn, which it claims after the turn began, is not a chat beside it", async () => {
  const s = space();
  const service = s.make();
  const topic = s.orders.addTopic("Ship it");
  const t = s.start(DIRECTOR_AGENT, "Ship it, please");
  s.orders.patchTopic(topic.id, { runId: t.run.id });
  expect(all(service)).toEqual([expect.objectContaining({ source: "topic", ref: topic.id, state: "working" })]);
  const id = all(service)[0]!.id;
  expect(service.ofRun(t.run)).toBe(id);
  t.cb.onSession?.("sid");
  s.orders.patchTopic(topic.id, { sessionId: "sid" });
  s.orders.patchTopic(topic.id, { state: "done" });
  await t.end();
  expect(all(service)).toEqual([expect.objectContaining({ id, state: "done", unread: true, sid: "sid" })]);
});

test("a topic whose lead ended its turn with a question waits here until that was read, and longer while something stands still for the answer", async () => {
  const s = space();
  let delegate = false;
  const service = s.make(undefined, undefined, () => delegate);
  const topic = s.orders.addTopic("Which colour?");
  const state = () => all(service)[0]!.state;
  const t = s.start(DIRECTOR_AGENT, "Paint it");
  s.orders.patchTopic(topic.id, { runId: t.run.id, sessionId: "sid", state: "needs-you" });
  const id = all(service)[0]!.id;
  // An approval of the running turn: reading the topic does not answer it.
  await service.patch(id, { read: true });
  expect(state()).toBe("needs-you");
  await t.end();
  expect(state()).toBe("needs-you");
  await service.patch(id, { read: true });
  expect(state()).toBe("idle");
  // Its delegate asks something.
  delegate = true;
  expect(state()).toBe("needs-you");
  delegate = false;
  // Its goal stands still, long after the last turn was read.
  service.topicWaits(topic.id);
  expect(state()).toBe("needs-you");
  // Orders still lists it as waiting.
  expect(s.orders.topic(topic.id)!.state).toBe("needs-you");
});

test("a change to a topic or a Develop session is made in its own store; a chat's title in its session", async () => {
  const s = space();
  const topic = s.orders.addTopic("Old");
  const dev = s.develop.addSession({ projectId: s.develop.addProject("/p", "p").id, cwd: "/p", worktreeId: null, title: "Old", model: null, permission: "ask", effort: null });
  s.sessions.record(ASSISTANT, "sid", undefined, "Old");
  const service = s.make();
  for (const c of all(service)) expect(await service.patch(c.id, { title: " New ", pinned: true, archived: true })).toMatchObject({ id: c.id, title: "New", pinned: true, archived: true });
  expect(s.orders.topic(topic.id)).toMatchObject({ title: "New", archived: true });
  expect(s.develop.session(dev.id)).toMatchObject({ title: "New", archived: true, pinned: true });
  expect(s.sessions.get(ASSISTANT, "sid")?.title).toBe("New");
  // The person gave the chat its title: it is the first message's no more.
  expect(all(service).find((c) => c.source === "chat")?.derived).toBeUndefined();
  expect(service.list().conversations).toEqual([]);
  // Writing in an archived chat brings it back.
  s.start(ASSISTANT, "again", "sid");
  expect(service.list().conversations.map((c) => c.source)).toEqual(["chat"]);
});

test("a session an agent started for another is its child, also after the delegation is gone", () => {
  const s = space();
  const service = s.make();
  const parent = s.start(DIRECTOR_AGENT, "Get it done");
  parent.cb.onSession?.("boss");
  const child = s.start("space/engineer", "Do the work");
  const d = s.delegations.create({ fromAgent: DIRECTOR_AGENT, fromSession: "boss", fromRun: parent.run.id, toAgent: "space/engineer", toRole: "engineer", toTitle: "Engineer", permission: "ask", orderId: null, continued: 0 }, "Do the work");
  s.delegations.patch(d.id, { runId: child.run.id });
  const of = (agent: string) => all(service).find((c) => c.agent === agent)!;
  expect(of("space/engineer").parentId).toBe(of(DIRECTOR_AGENT).id);
  expect(of(DIRECTOR_AGENT).parentId).toBeNull();
  s.db.exec("DELETE FROM delegations");
  expect(of("space/engineer").parentId).toBe(of(DIRECTOR_AGENT).id);
});

test("both ends of a remote delegation group the session only in the merged rail", async () => {
  const a = space(), b = space();
  const network = (spaceId: string, name: string, remote: () => ConversationService, id = name) => ({
    spaceId,
    peers: {
      spaceOf: (peer: string) => peer === name ? id : undefined,
      read: () => ({ machines: [], conversations: remote().local().map((c) => ({ ...c, machine: name, id: name + "/" + c.id })) }),
      attend: () => () => {}, onChange: () => () => {}, patch: async (): Promise<never> => { throw Error("unused"); },
    },
  });
  const mac: ConversationService = a.make(undefined, network("mac", "seoul", () => seoul));
  const seoul: ConversationService = b.make(undefined, network("seoul", "mac", () => mac));
  const parent = a.start(DIRECTOR_AGENT, "Parent");
  parent.cb.onSession?.("owner");
  const child = b.start(ASSISTANT, "Child");
  const d = a.delegations.create({ fromAgent: DIRECTOR_AGENT, fromSession: "owner", fromRun: parent.run.id, toMachine: "seoul", toAgent: ASSISTANT, toRole: "assistant", toTitle: "Assistant", permission: "ask", orderId: null, continued: 0 }, "Child");
  a.delegations.patch(d.id, { runId: child.run.id });
  const id = mac.local()[0]!.id;
  expect(all(mac).find((c) => c.machine)?.railParentId).toBe(id);
  expect(all(seoul).find((c) => !c.machine)?.railParentId).toBe("mac/" + id);
  child.cb.onSession?.("remote-session");
  a.delegations.patch(d.id, { runId: null, toSession: "remote-session" });
  a.start(ASSISTANT, "Unrelated").cb.onSession?.("remote-session");
  expect(all(mac).find((c) => c.machine)?.railParentId).toBe(id);
  expect(all(mac).every((c) => !c.childKeys && (c.machine || !c.railParentId))).toBe(true);
  expect(seoul.local()[0]!.parentId).toBeNull();
  expect(seoul.local()[0]!.railParentId).toBeUndefined();
  // The person goes on in the child, and its runtime gives the session a new id: nothing tells the delegator.
  await child.end();
  b.start(ASSISTANT, "and then", "remote-session").cb.onSession?.("renamed");
  expect(all(mac).find((c) => c.machine)).toMatchObject({ sid: "renamed", railParentId: id });
  expect(all(seoul).find((c) => !c.machine)?.railParentId).toBe("mac/" + id);
  // Also after a restart, and while the machine that delegated goes by another name.
  const again = b.make(undefined, network("seoul", "laptop", () => mac, "mac"));
  expect(all(again).find((c) => !c.machine)?.railParentId).toBe("laptop/" + id);
  expect(seoul.local()[0]!.parentId).toBeNull();
  // The parent archived there: the child stands by itself.
  a.db.exec("UPDATE conversations SET archived = 1");
  expect(again.list().conversations.map((c) => c.railParentId)).toEqual([undefined]);
});

test("an order topic's and a Develop session's delegates on another machine stand under them", () => {
  const s = space();
  const topic = s.orders.addTopic("Fix the page"), session = s.develop.addSession({ projectId: s.develop.addProject("/p", "p").id, cwd: "/p", worktreeId: null, title: "Work", model: null, permission: "ask", effort: null });
  s.orders.patchTopic(topic.id, { sessionId: "lead" });
  s.develop.updateSession(session.id, { sid: "dev" });
  const far = (sid: string) => ({ id: `mac/${sid}`, machine: "mac", source: "chat" as const, agent: "space/engineer", sid, ref: null, app: null, title: sid, state: "working" as const, runId: null, unread: false, pinned: false, archived: false, parentId: null, createdAt: 1, lastActiveAt: 1 });
  const service = s.make(undefined, { spaceId: "hub", peers: { spaceOf: () => "mac-space", read: () => ({ machines: [], conversations: [far("a"), far("b")] }), attend: () => () => {}, onChange: () => () => {}, patch: async (): Promise<never> => { throw Error("unused"); } } });
  for (const [fromAgent, fromSession, toSession] of [[DIRECTOR_AGENT, "lead", "a"], [DEVELOPER_AGENT, "dev", "b"]] as const) {
    const d = s.delegations.create({ fromAgent, fromSession, fromRun: null, toMachine: "mac", toAgent: "space/engineer", toRole: "engineer", toTitle: "Engineer", permission: "ask", orderId: null, continued: null }, "Goal: x");
    s.delegations.patch(d.id, { toSession });
  }
  const list = all(service), of = (source: string) => list.find((c) => c.source === source)!.id;
  expect(list.filter((c) => c.machine).map((c) => [c.sid, c.railParentId]).sort()).toEqual([["a", of("topic")], ["b", of("develop")]]);
});

test("a turn the last process left running reads as failed after a restart, in Develop too", () => {
  const s = space();
  const before = s.make();
  s.start(ASSISTANT, "Long work").cb.onSession?.("sid");
  const dev = s.develop.addSession({ projectId: s.develop.addProject("/p", "p").id, cwd: "/p", worktreeId: null, title: "Build", model: null, permission: "ask", effort: null });
  s.develop.updateSession(dev.id, { runId: s.start(DEVELOPER_AGENT, "Build").run.id });
  const ids = all(before).map((c) => c.id).sort();
  before.close();
  const after = all(space(s.db).make());
  expect(after.map((c) => c.id).sort()).toEqual(ids);
  expect(after.map((c) => [c.state, c.unread])).toEqual([["failed", true], ["failed", true]]);
});

test("a topic's first turn cut off before its session had a name leaves no chat beside the topic", () => {
  const s = space();
  const following = s.make();
  const topic = s.orders.addTopic("Ship it");
  s.orders.patchTopic(topic.id, { runId: s.start(DIRECTOR_AGENT, "Ship it, please").run.id, state: "working" });
  // Nobody read the list before the process ended.
  following.close();
  expect(all(space(s.db).make()).map((c) => c.source)).toEqual(["topic"]);
});

test("a topic killed in its first turn, with a session it had not taken yet, is one entry after the restart", () => {
  const s = space();
  const before = s.make();
  const topic = s.orders.addTopic("Ship it");
  const t = s.start(DIRECTOR_AGENT, "Ship it, please");
  s.orders.patchTopic(topic.id, { runId: t.run.id, state: "working" });
  t.cb.onSession?.("sid");
  const id = all(before)[0]!.id;
  before.close();
  // The topic takes its session when the turn ends, or as Orders starts, after this record is made.
  expect(all(space(s.db).make()).map((c) => c.id)).toEqual([id]);
});

test("a delegate's conversation is titled by its brief, not by the header before it", () => {
  const s = space();
  const message = "〔Delegation #1 · from the Director〕\n修复登录页在手机上的布局";
  const live = s.make();
  s.start("space/engineer", message).cb.onSession?.("sid");
  expect(all(live)[0]!.title).toBe("修复登录页在手机上的布局");
  live.close();
  // One from before the record: its session's title ends with the header.
  s.db.exec("DELETE FROM conversations; UPDATE chat_sessions SET title = '〔Delegation #1 · from the Director〕'");
  s.delegations.create({ fromAgent: DIRECTOR_AGENT, fromSession: "boss", fromRun: null, toAgent: "space/engineer", toRole: "engineer", toTitle: "Engineer", permission: "ask", orderId: null, continued: 0 }, "修复登录页在手机上的布局\nand the rest");
  s.db.exec("UPDATE delegations SET to_session = 'sid'");
  expect(all(s.make())[0]!.title).toBe("修复登录页在手机上的布局");
  // Nor by the label a brief starts with.
  for (const brief of ["Goal: Make the tests faster\nWhere: app-src/notes", "**Goal:** Make the tests faster", "## Goal\nMake the tests faster", "目标：Make the tests faster"]) expect(titleOf(`〔Delegation #2 · from space/assistant〕\n${brief}`)).toBe("Make the tests faster");
  expect(titleOf("Goals for next year")).toBe("Goals for next year");
  expect(titleOf("Goal:")).toBe("Goal:");
});

test("the watch tells of a change once, also of one made in another window, and not of a write that changes nothing", async () => {
  const s = space();
  const topic = s.orders.addTopic("Old");
  const service = s.make();
  let told = 0;
  const stop = service.watch(() => told++);
  s.orders.patchTopic(topic.id, { title: "Renamed in Orders" });
  const until = Date.now() + 4000;
  while (!told && Date.now() < until) await Bun.sleep(20);
  expect(told).toBe(1);
  s.db.exec("CREATE TABLE elsewhere (n INTEGER)");
  s.db.exec("INSERT INTO elsewhere VALUES (1)");
  await Bun.sleep(1200);
  expect(told).toBe(1);
  stop();
});

test("over the routes: a chat learns its conversation, goes on in it by id alone, and the list is the owner's", async () => {
  const home = await mkdtemp(join(tmpdir(), "space-conversations-"));
  cleanups.push(() => removeTemp(home));
  await mkdir(workspacePaths(home).apps, { recursive: true });
  const s = space();
  const service = s.make();
  const runtimes = claudeOnly(fakeLiveBin("claude"));
  cleanups.push(() => runtimes.closeLive());
  let caller: string | null = null;
  const routes = {
    ...createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(s.db), sessions: s.sessions, runtimes, runs: s.runs, conversations: () => service }),
    ...createConversationRoutes({ service, callerApp: async () => caller }),
    ...createPeerConversationRoutes(service, () => false),
  } as Record<string, Partial<Record<string, Handler>>>;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, routes: routes as never });
  cleanups.push(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, method: string, body?: unknown) => fetch(base + path, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
  const chat = (body: unknown) => send(`/api/agents/${ASSISTANT}/chat`, "POST", body);

  const watch = await send("/api/conversations/watch", "GET");
  const lines = watch.body!.pipeThrough(new TextDecoderStream()).getReader();
  expect((await lines.read()).value).toBe(": watching\n\n");

  const first = await chat({ interactive: true, message: "hello" });
  const id = first.headers.get("x-conversation-id")!;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(await first.text()).toContain("echo: hello");
  expect((await lines.read()).value).toBe('data: {"type":"changed"}\n\n');
  await lines.cancel();

  // A session id the client kept from before is not what decides; a hub's name for the conversation works too.
  const second = await chat({ interactive: true, message: "more", conversationId: `mac/${id}`, sessionId: "stale" });
  expect(second.headers.get("x-conversation-id")).toBe(id);
  await second.text();
  const list = (await (await send("/api/conversations", "GET")).json()) as { ok: boolean; conversations: { id: string }[]; machines: unknown[] };
  expect(list).toMatchObject({ ok: true, conversations: [{ id, sid: "live-session", title: "hello" }], machines: [] });
  expect((await chat({ interactive: true, message: "x", conversationId: crypto.randomUUID() })).status).toBe(404);

  expect((await send(`/api/conversations/${id}`, "PATCH", { pinned: true })).status).toBe(200);
  for (const wrong of [{ pinned: "yes" }, { title: " " }, { read: false }, { colour: "red" }, [1]]) expect((await send(`/api/conversations/${id}`, "PATCH", wrong)).status).toBe(400);
  expect((await send("/api/conversations/nope", "PATCH", { pinned: true })).status).toBe(404);

  const peer = async (query = "") => (await (await send(`/api/peer/conversations${query}`, "GET")).json()) as { digest: string; unchanged?: boolean; conversations?: { pinned: boolean }[] };
  const heard = await peer();
  expect(heard.conversations).toEqual([expect.objectContaining({ id, pinned: true })]);
  expect(await peer(`?known=${heard.digest}`)).toEqual({ ok: true, digest: heard.digest, unchanged: true } as never);
  // An app the channel does not share is neither listed nor changed there.
  s.start("secret/bot", "psst");
  const hidden = service.local().find((c) => c.app === "secret")!;
  expect((await peer()).conversations).toHaveLength(1);
  expect((await send(`/api/peer/conversations/${hidden.id}`, "PATCH", { pinned: true })).status).toBe(404);

  caller = "notes";
  expect((await send("/api/conversations", "GET")).status).toBe(403);
  expect((await send(`/api/conversations/${id}`, "PATCH", { pinned: false })).status).toBe(403);
});

test("a chat is named by a model once its first turn ended, from the message and the answer; the person's name stands", async () => {
  const s = space();
  const asked: string[] = [];
  let answer = "\"Digest every 12 hours\"";
  const service = s.make(async (prompt) => (asked.push(prompt), answer));
  const t = s.start(ASSISTANT, "change it to that, every twelve hours");
  t.cb.onSession?.("one");
  expect(asked).toEqual([]);
  t.cb.onEvent(JSON.stringify({ type: "result", result: "Signal Desk now writes a digest every 12 hours." }));
  await t.end();
  expect(asked.length).toBe(1);
  expect(asked[0]).toContain("change it to that");
  expect(asked[0]).toContain("Signal Desk now writes");
  expect(all(service)[0]).toMatchObject({ title: "Digest every 12 hours" });
  expect(all(service)[0]!.derived).toBeUndefined();
  expect(s.sessions.get(ASSISTANT, "one")?.title).toBe("Digest every 12 hours");
  // Later turns ask no more.
  await s.start(ASSISTANT, "thanks", "one").end();
  expect(asked.length).toBe(1);

  // Named by the person while the model thought.
  answer = "A model's name";
  let go = () => {};
  const slow = s.make(() => new Promise((ok) => (go = () => ok(answer))));
  service.close();
  const u = s.start(ASSISTANT, "second");
  u.cb.onSession?.("two");
  await u.end();
  const id = all(slow).find((c) => c.sid === "two")!.id;
  await slow.patch(id, { title: "Mine" });
  go();
  await Bun.sleep(1);
  expect(all(slow).find((c) => c.id === id)).toMatchObject({ title: "Mine" });
});

test("a failed title keeps the first message, and the next start names the chats without one", async () => {
  const s = space();
  let calls = 0;
  const service = s.make(async () => (calls++, Promise.reject(new Error("over budget"))));
  const t = s.start(ASSISTANT, "Plan the week");
  t.cb.onSession?.("one");
  await t.end();
  await s.start(ASSISTANT, "and Sunday", "one").end();
  expect(calls).toBe(1);
  expect(all(service)[0]).toMatchObject({ title: "Plan the week", derived: true });
  service.close();

  const asked: string[] = [];
  const later = s.make(async (prompt) => (asked.push(prompt), "The week's plan"));
  later.nameOlder();
  await Bun.sleep(1);
  expect(asked.length).toBe(1);
  expect(asked[0]).toContain("Plan the week");
  expect(all(later)[0]).toMatchObject({ title: "The week's plan" });
});
