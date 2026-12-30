import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgents } from "../agents/api.ts";
import { DelegationStore } from "../agents/delegation-store.ts";
import type { DelegationView } from "../agents/delegation-view.ts";
import { sessionReplyPort } from "../agents/inbox-reply.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { DevelopStore, type NotifySetting } from "../develop/store.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { OrdersStore } from "../orders/store.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import type { ChatCallbacks, RuntimeAdapter } from "../runtimes/types.ts";
import { workspacePaths } from "../workspace.ts";
import { createConversationRoutes, createPeerConversationRoutes } from "./api.ts";
import { type ConversationNotice, ConversationNotices } from "./notices.ts";
import { ConversationService } from "./service.ts";
import { ConversationStore } from "./store.ts";

/** What an ordinary conversation tells the person, over the real run registry and the real stores of the three kinds. */

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

const ASSISTANT = "space/assistant";
const WAIT = 25;

function space(setting: NotifySetting = "needs-you") {
  const db = new Database(":memory:");
  const answered: unknown[][] = [];
  const turns: ChatCallbacks[] = [];
  const runtime = {
    name: "fake",
    kind: "claude-code",
    capabilities: { chat: true },
    chat: (_: unknown, cb: ChatCallbacks) => {
      turns.push(cb);
      return {
        kill: () => queueMicrotask(() => cb.onFinish("aborted")),
        respond: (id: string, decision: string) => {
          answered.push([id, decision]);
          cb.onEvent(JSON.stringify({ type: "approval_resolved", id, decision }));
          return true;
        },
      };
    },
  } as unknown as RuntimeAdapter;
  const runs = new RunRegistry(db);
  const sessions = new SessionStore(db);
  const orders = new OrdersStore(db, { dataDir: "/nonexistent" });
  const develop = new DevelopStore(db);
  const delegations = new DelegationStore(db);
  const conversations = new ConversationService({ store: new ConversationStore(db), runs, sessions, orders, patchTopic: () => {}, develop, developService: { updateSession: () => {} } as never });
  const sent: ConversationNotice[] = [];
  const talks = new Set<string>();
  /** The keys the inbox still has to handle. */
  const toHandle = new Set<string>();
  const now = { setting };
  let delegated: (d: DelegationView) => void = () => {};
  let held: (d: DelegationView, why: string) => void = () => {};
  const notices = new ConversationNotices({
    runs, conversations, open: conversations.open, delegationOf: (id) => delegations.ofRun(id), onDelegation: (fn) => ((delegated = fn), () => {}), onHeld: (fn) => ((held = fn), () => {}),
    isTalk: (id) => talks.has(id), setting: () => now.setting, notify: async (n) => void (sent.push(n), toHandle.add(n.key)), settled: (key) => void toHandle.delete(key), panelBase: "https://home.example", unansweredMs: WAIT,
  });
  cleanups.push(() => notices.close(), () => conversations.close());
  const start = (agent: string, message: string, opts: { sessionId?: string; unattended?: boolean; aside?: boolean } = {}) => {
    const { sessionId, ...rest } = opts;
    const run = runs.start({ agent, runtime, ...rest, turn: { message, cwd: "/", ...(sessionId ? { sessionId } : {}) } });
    const cb = turns.at(-1)!;
    return {
      run,
      id: conversations.ofRun(run)!,
      cb,
      ask: (id = "a1", more: Record<string, unknown> = {}) => cb.onEvent(JSON.stringify({ type: "approval_request", id, tool: "Bash", title: "rm -rf build", ...more })),
      answer: (id = "a1") => cb.onEvent(JSON.stringify({ type: "approval_resolved", id, decision: "allow" })),
    };
  };
  return { runs, orders, develop, delegations, conversations, sent, toHandle, talks, now, start, answered, delegated: (d: unknown) => delegated(d as DelegationView), held: (d: unknown, why: string) => held(d as DelegationView, why) };
}
const later = () => Bun.sleep(WAIT * 2);

test("a turn that waits is told of once, with the conversation as its link and the session as its reply target", async () => {
  const s = space();
  const t = s.start(ASSISTANT, "Clean the build");
  t.cb.onSession?.("sess-0001");
  t.ask();
  t.ask("a2"); // still the same wait
  await later();
  expect(s.sent).toEqual([{ level: "warn", title: "Waiting for you: Clean the build", text: "Bash: rm -rf build", plain: "The agent asks you something.", url: `https://home.example/#/talk/${t.id}`, key: `conversation:${t.id}:needs`, reply: { kind: "session", agent: ASSISTANT, session: "sess-0001" } }]);
  // The approval is answered through the target, from the inbox.
  const { reply } = s.sent[0]!;
  const port = sessionReplyPort({ chat: async () => new Response(), runs: s.runs });
  const waiting = (await port.view(reply!))!.waiting;
  expect(waiting.map((w) => w.id)).toEqual(["a1", "a2"]);
  expect(await port.answer(reply!, waiting[0]!.run, "a1", "allow")).toBe(true);
  expect(s.answered).toEqual([["a1", "allow"]]);
  t.answer("a2");
  // A later wait is another one; a question's own words are the text.
  t.ask("q", { tool: "AskUserQuestion", title: "Which one?", questions: [{ id: "x", header: "", question: "Which one?", options: [], multiSelect: false }] });
  await later();
  expect(s.sent.map((n) => n.text)).toEqual(["Bash: rm -rf build", "Which one?"]);
  // Its end is not told of by default.
  t.answer("q");
  t.cb.onFinish(null);
  await later();
  expect(s.sent).toHaveLength(2);
});

test("a request that came while another waited is told of once that one is answered, unless it is answered soon too", async () => {
  const s = space();
  const t = s.start(ASSISTANT, "one");
  t.ask("a1", { title: "ls" });
  t.ask("a2", { title: "rm x" });
  await later();
  expect(s.sent.map((n) => n.text)).toEqual(["Bash: ls"]);
  t.answer("a1");
  expect(s.sent).toHaveLength(1);
  await later();
  expect(s.sent.map((n) => n.text)).toEqual(["Bash: ls", "Bash: rm x"]);
  // While the one they know of waits, another says nothing; answered one after another, nothing more is sent.
  t.ask("a3");
  await later();
  t.answer("a2");
  t.answer("a3");
  await later();
  expect(s.sent).toHaveLength(2);
  // Seen, and left with the rest unanswered.
  t.ask("b1", { title: "pwd" });
  t.ask("b2", { title: "rm y" });
  await later();
  const leave = s.conversations.open.look([t.id]);
  t.answer("b1");
  await later();
  expect(s.sent.map((n) => n.text).slice(2)).toEqual(["Bash: pwd"]);
  leave();
  await later();
  expect(s.sent.map((n) => n.text).slice(2)).toEqual(["Bash: pwd", "Bash: rm y"]);
});

test("answered in the conversation: the inbox has nothing to handle any more; failed unanswered, it has until the person goes on", async () => {
  const s = space();
  const t = s.start(ASSISTANT, "one");
  t.cb.onSession?.("sess-0001");
  t.ask();
  t.ask("a2");
  await later();
  const key = `conversation:${t.id}:needs`;
  t.answer();
  expect([...s.toHandle]).toEqual([key]);
  t.answer("a2");
  expect([...s.toHandle]).toEqual([]);
  t.ask("a3");
  await later();
  t.cb.onFinish("the CLI crashed");
  expect([...s.toHandle]).toEqual([key]);
  expect(s.start(ASSISTANT, "go on", { sessionId: "sess-0001" }).id).toBe(t.id);
  expect([...s.toHandle]).toEqual([]);
});

test("answered in time, or stopped: nothing is sent", async () => {
  const s = space();
  const t = s.start(ASSISTANT, "one");
  t.ask();
  t.answer();
  const u = s.start(ASSISTANT, "two");
  u.ask();
  s.runs.stop(u.run.id);
  await later();
  expect(s.sent).toEqual([]);
});

test("open in a visible page: not told of; left without an answer: told of then, once", async () => {
  const s = space();
  const t = s.start(ASSISTANT, "one");
  const routes = createConversationRoutes({ service: s.conversations });
  const page = await routes["/api/conversations/watch"]!.GET!(Object.assign(new Request(`http://x/api/conversations/watch?open=${t.id}`), { params: {} }));
  t.ask();
  await later();
  expect(s.sent).toEqual([]);
  await page.body!.cancel();
  await later();
  expect(s.sent).toHaveLength(1);
  // Looked at and left again: it was said already.
  s.conversations.open.look([t.id])();
  await later();
  expect(s.sent).toHaveLength(1);
});

test("a hub's page counts for its peer, for as long as the hub says so", async () => {
  const s = space("all");
  const t = s.start(ASSISTANT, "one");
  const routes = createPeerConversationRoutes(s.conversations, () => true);
  await routes["/api/peer/conversations"]!.GET!(Object.assign(new Request(`http://x/api/peer/conversations?known=x&open=${t.id}`), { params: {} }));
  expect([s.conversations.open.has(t.id), s.conversations.open.all()]).toEqual([true, []]);
  t.cb.onFinish(null);
  expect(s.sent).toEqual([]);
  s.conversations.open.hold([t.id], 5);
  await Bun.sleep(20);
  expect(s.conversations.open.has(t.id)).toBe(false);
});

test("an end and a failure are told of with `all` only, a stop never, nothing with `off`", async () => {
  const s = space();
  s.start(ASSISTANT, "quiet").cb.onFinish(null);
  s.now.setting = "all";
  const done = s.start(ASSISTANT, "done");
  done.cb.onFinish(null);
  s.start(ASSISTANT, "broken").cb.onFinish("the model is away");
  const stopped = s.start(ASSISTANT, "stopped");
  s.runs.stop(stopped.run.id);
  await later();
  expect(s.sent.map((n) => [n.level, n.title, n.text])).toEqual([
    ["success", "Done: done", "The turn ended."],
    ["warn", "Failed: broken", "the model is away"],
  ]);
  expect(s.sent[0]!.key).toBe(`conversation:${done.id}:end`);
  s.now.setting = "off";
  const t = s.start(ASSISTANT, "off");
  t.ask();
  await later();
  t.cb.onFinish(null);
  expect(s.sent).toHaveLength(2);
});

test("no second message: a topic, a Develop session, an app's talk, a run nobody talks with, a side question", async () => {
  const s = space("all");
  const topic = s.orders.addTopic("Order");
  s.orders.patchTopic(topic.id, { sessionId: "top-0001" });
  const lead = s.start("space/director", "go on", { sessionId: "top-0001" });
  const project = s.develop.addProject("/p", "p");
  const session = s.develop.addSession({ projectId: project.id, cwd: "/p", worktreeId: null, title: "", model: null, permission: "ask", effort: null });
  const dev = s.start("space/developer", "fix it");
  s.develop.updateSession(session.id, { runId: dev.run.id });
  const script = s.start(ASSISTANT, "nightly", { unattended: true });
  const aside = s.start(ASSISTANT, "btw", { aside: true });
  for (const t of [lead, dev, script, aside]) t.ask();
  await later();
  for (const t of [lead, dev, script, aside]) t.cb.onFinish(null);
  expect(s.sent).toEqual([]);
  // An app's talk asks through the talks service; how it ended nobody else says.
  const talk = s.start("notes/helper", "talk");
  s.talks.add(talk.id);
  talk.ask();
  await later();
  expect(s.sent).toEqual([]);
  talk.cb.onFinish(null);
  expect(s.sent.map((n) => n.title)).toEqual(["Done: talk"]);
  // What ai-space asks itself only the person can answer, also in a run nobody talks with.
  const own = s.start("notes/helper", "own", { unattended: true });
  void s.runs.askPerson(own.run.id, { title: "Start Engineer?" });
  await later();
  expect(s.sent.at(-1)).toMatchObject({ title: "Waiting for you: own", text: "AI Space: Start Engineer?" });
});

test("a delegate's result that is held is told of once with its reason, not while the conversation is open, never a topic's", async () => {
  const s = space();
  const parent = s.start(ASSISTANT, "Plan it");
  parent.cb.onSession?.("root-0001");
  parent.cb.onFinish(null);
  const d = { id: 4, label: "Delegation #4", from: { agent: ASSISTANT, session: "root-0001" }, to: { title: "Engineer", role: "engineer" } };
  const key = `conversation:${parent.id}:held`;
  s.held(d, "4 results in a row had started a turn by themselves");
  expect(s.sent).toEqual([{ level: "warn", title: "Waiting for you: Plan it", text: "Delegation #4 (Engineer) came back and the agent has not read it: 4 results in a row had started a turn by themselves. Write in the conversation to go on.", url: `https://home.example/#/talk/${parent.id}`, key, reply: { kind: "session", agent: ASSISTANT, session: "root-0001" } }]);
  await later();
  expect(s.sent).toHaveLength(1);
  // The person goes on: dealt with.
  expect([...s.toHandle]).toEqual([key]);
  s.start(ASSISTANT, "go on", { sessionId: "root-0001" });
  expect([...s.toHandle]).toEqual([]);
  // What a delegate of its delegate brought back is the first conversation's.
  s.held({ ...d, id: 5, from: { agent: "space/engineer", session: "child-01" }, root: { agent: ASSISTANT, session: "root-0001" } }, "");
  expect(s.sent[1]).toMatchObject({ url: `https://home.example/#/talk/${parent.id}` });
  const leave = s.conversations.open.look([parent.id]);
  s.held(d, "");
  leave();
  s.now.setting = "off";
  s.held(d, "");
  s.now.setting = "needs-you";
  const topic = s.orders.addTopic("Order");
  s.orders.patchTopic(topic.id, { sessionId: "top-0001" });
  s.held({ ...d, from: { agent: "space/director", session: "top-0001" } }, "");
  s.held({ ...d, from: { agent: ASSISTANT, session: "gone-0001" } }, "");
  await later();
  expect(s.sent).toHaveLength(2);
});

test("a delegate: its wait is told of unless a topic started it or its delegator is open, its end never", async () => {
  const s = space("all");
  const parent = s.start(ASSISTANT, "Plan it");
  parent.cb.onSession?.("root-0001");
  const under = (rootSession: string, rootAgent = ASSISTANT) => {
    const child = s.start("space/engineer", "part");
    const d = s.delegations.create({ fromAgent: rootAgent, fromSession: rootSession, fromRun: null, toAgent: "space/engineer", toRole: "engineer", toTitle: "Engineer", permission: "ask", orderId: null, continued: null }, "part");
    s.delegations.patch(d.id, { runId: child.run.id });
    return child;
  };
  const topic = s.orders.addTopic("Order");
  s.orders.patchTopic(topic.id, { sessionId: "top-0001" });
  const ordered = under("top-0001", "space/director");
  ordered.ask();
  const leave = s.conversations.open.look([parent.id]);
  const child = under("root-0001");
  child.ask();
  await later();
  expect(s.sent).toEqual([]);
  leave();
  await later();
  expect(s.sent.map((n) => n.url)).toEqual([`https://home.example/#/talk/${child.id}`]);
  child.answer();
  child.cb.onFinish(null);
  // On another machine: here only, as the delegator's.
  const away = { id: 9, from: { agent: ASSISTANT, session: "root-0001" }, to: { machine: "david", title: "Engineer", role: "engineer" }, asking: ["Run the tests?"] };
  s.delegated({ ...away, state: "waiting" });
  s.delegated({ ...away, id: 10, from: { agent: "space/director", session: "top-0001" }, state: "waiting" });
  await later();
  expect(s.sent.slice(1)).toEqual([{ level: "warn", title: "Waiting for you: Plan it", text: "Engineer on david: Run the tests?", plain: "Engineer on david asks you something.", url: `https://home.example/#/talk/${parent.id}`, key: `conversation:${parent.id}:needs` }]);
  // Two of its delegates there wait: the notice is done with the last of them.
  s.delegated({ ...away, id: 11, state: "waiting" });
  await later();
  s.delegated({ ...away, state: "running" });
  expect(s.toHandle).toContain(`conversation:${parent.id}:needs`);
  s.delegated({ ...away, id: 11, state: "done" });
  expect(s.toHandle).not.toContain(`conversation:${parent.id}:needs`);
});

test("the chat route marks a turn a person talks with: not a caller that cannot answer, an app, or another Space", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "space-notices-")));
  const ws = workspacePaths(home);
  const dir = join(ws.apps, "notes");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "space.yaml"), "name: notes\ntitle: Notes\nagents:\n  - { name: helper, tools: [Read] }\n");
  const registry = new AppRegistry();
  await registry.set(await loadManifest(dir));
  const runs = new RunRegistry(new Database(":memory:"));
  const { routes } = createAgents({ ws, registry, layout: new LayoutStore(new Database(":memory:")), sessions: new SessionStore(new Database(":memory:")), runs, runtimes: claudeOnly(fakeLiveBin("claude")), defaultModel: "sonnet", home, callerApp: async (req) => req.headers.get("x-test-app") });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
  cleanups.push(() => server.stop(true));
  const seen: boolean[] = [];
  cleanups.push(runs.watch((news) => void (news.type === "run" && news.run.status === "running" && seen.push(runs.unattended(news.run.id)))));
  const turn = async (body: Record<string, unknown>, app?: string) => {
    const r = await fetch(`http://127.0.0.1:${server.port}/api/agents/notes/helper/chat`, { method: "POST", headers: { "content-type": "application/json", ...(app ? { "x-test-app": app } : {}) }, body: JSON.stringify({ message: "hello", ...body }) });
    expect(r.status).toBe(200);
    for (const run of runs.running()) runs.stop(run.id);
    await r.text();
    return seen.at(-1);
  };
  expect(await turn({ interactive: true })).toBe(false);
  expect(await turn({})).toBe(true);
  expect(await turn({ interactive: true }, "notes")).toBe(true);
  expect(await turn({ interactive: true, delegated: true })).toBe(true);
  expect(seen).toHaveLength(4);
  expect(runs.unattended("no such run")).toBe(true);
});
