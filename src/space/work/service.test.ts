import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { DelegationStore } from "../agents/delegation-store.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { createPeerConversationRoutes } from "../conversations/api.ts";
import { PeerConversations } from "../conversations/peers.ts";
import { ConversationService } from "../conversations/service.ts";
import { ConversationStore } from "../conversations/store.ts";
import { DevelopStore } from "../develop/store.ts";
import type { Handler } from "../http.ts";
import { OrdersStore } from "../orders/store.ts";
import { PeerHub } from "../peers/hub.ts";
import type { ChatCallbacks, RuntimeAdapter } from "../runtimes/types.ts";
import { createPeerWorkRoutes, createWorkRoutes } from "./api.ts";
import { Asks } from "./asks.ts";
import { OutsideSessions } from "./outside.ts";
import { WorkService } from "./service.ts";
import type { WorkDetail, WorkList } from "./types.ts";

/** A phone and a computer, each with the real run registry and record, joined over HTTP: work that waits on the computer is allowed from the phone. */

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

type Table = Record<string, Partial<Record<"GET" | "POST" | "PUT" | "PATCH", Handler>>>;

/** One Space, with turns of a runtime the test speaks for. */
function space(name: string, peers: PeerHub = new PeerHub([])) {
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  const turns: { cb: ChatCallbacks; heard: unknown[] }[] = [];
  const runtime = {
    name: "fake", kind: "claude-code", capabilities: { chat: true, steer: true },
    chat: (_: unknown, cb: ChatCallbacks) => {
      const heard: unknown[] = [];
      turns.push({ cb, heard });
      return {
        kill: () => queueMicrotask(() => cb.onFinish("aborted")),
        steer: async (m: unknown) => void heard.push(m),
        respond: (id: string, decision: string, answers?: unknown) => {
          heard.push(answers ? [id, decision, answers] : [id, decision]);
          cb.onEvent(JSON.stringify({ type: "approval_resolved", id, decision }));
          return true;
        },
      };
    },
  } as unknown as RuntimeAdapter;
  new DelegationStore(db);
  const store = new ConversationStore(db);
  const conversationPeers = new PeerConversations(peers, store, { timeoutMs: 400 });
  const outside = new OutsideSessions({ alive: () => true });
  const asks = new Asks({ runs, orders: () => undefined, outside });
  const sessions = new SessionStore(db);
  const conversations = new ConversationService({ store, runs, outside, sessions, orders: new OrdersStore(db, { dataDir: "/nonexistent" }), patchTopic: () => {}, develop: new DevelopStore(db), developService: { updateSession: () => {} } as never, peers: conversationPeers, askOf: (c) => asks.line(c) });
  cleanups.push(() => conversations.close());
  const work = new WorkService({ name, conversations, asks, peers: conversationPeers, hub: peers, timeoutMs: 400 });
  const setting = { on: false };
  const routes: Table = createWorkRoutes({ service: work, notices: { on: () => setting.on, turn: (on) => void (setting.on = on) }, callerApp: async (req) => req.headers.get("x-app") });
  const start = () => {
    const run = runs.start({ agent: "space/assistant", runtime, turn: { message: "Fix the login", cwd: "/" } });
    const { cb, heard } = turns.at(-1)!;
    return { run: run.id, id: conversations.ofRun(run)!, heard, cb, ask: (id: string, more: Record<string, unknown> = {}) => cb.onEvent(JSON.stringify({ type: "approval_request", id, tool: "Bash", title: "bun test", ...more })) };
  };
  return { hub: peers, outside, sessions, conversations, conversationPeers, work, routes, start, setting };
}

/** Calls a route as Bun would, the id one encoded segment. */
async function call(routes: Table, method: "GET" | "POST" | "PUT", path: string, id?: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(new Request(`http://space${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { params: { ...(id === undefined ? {} : { id }) } });
  const r = await routes[path.split("?")[0]!]![method]!(req);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

/** A computer behind HTTP and a phone that has it as a peer. `road` stands between them. */
function pair() {
  const mac = space("mac");
  const table: Table = { ...createPeerConversationRoutes(mac.conversations, () => true), ...createPeerWorkRoutes(mac.work, () => true) };
  const road: { before?: (path: string) => Response | undefined; after?: (path: string) => Response | undefined } = {};
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      const early = road.before?.(pathname);
      if (early) return early;
      const m = /^\/api\/peer\/conversations(?:\/([^/]+)(?:\/(asks|answer))?)?$/.exec(pathname);
      const h = m && table[`/api/peer/conversations${m[1] ? "/:id" : ""}${m[2] ? `/${m[2]}` : ""}`]?.[req.method as "GET"];
      if (!h) return new Response("not found", { status: 404 });
      const r = await h(Object.assign(req, { params: { id: decodeURIComponent(m[1] ?? "") } }));
      return road.after?.(pathname) ?? r;
    },
  });
  cleanups.push(() => server.stop(true));
  const hub = new PeerHub([{ name: "mac", url: server.url.origin, token: "t", headers: {}, refreshMs: 3_600_000, spaceId: "mac-space" }]);
  cleanups.push(() => hub.stop?.());
  const phone = space("phone", hub);
  return { mac, phone, road, server, seen: () => phone.conversationPeers.refresh("mac") };
}
const listOf = async (p: { routes: Table }) => (await call(p.routes, "GET", "/api/work")).body as unknown as WorkList;
const detailOf = async (p: { routes: Table }, id: string) => (await call(p.routes, "GET", "/api/work/:id", id)).body as unknown as WorkDetail;
const answer = (p: { routes: Table }, id: string, body: unknown) => call(p.routes, "POST", "/api/work/:id/answer", id, body);
const allow = (d: WorkDetail, i = 0) => ({ run: d.requests[i]!.run, request: d.requests[i]!.id, shown: d.requests[i]!.shown, decision: "allow" });

test("work that waits on the computer is seen on the phone, allowed there, and goes on", async () => {
  const { mac, phone, seen } = pair();
  const t = mac.start();
  await seen();
  expect((await listOf(phone)).running).toMatchObject([{ title: "Fix the login", machine: "mac", online: true }]);
  t.ask("a1", { body: "with API_KEY=sk-ant-REDACTED", detail: "to see it pass" });
  await seen();
  const [row] = (await listOf(phone)).waiting;
  expect(row).toMatchObject({ id: `mac/${t.id}`, ask: { kind: "permission", text: "Bash: bun test", count: 1 }, url: `/#/work/mac%2F${t.id}` });
  const d = await detailOf(phone, row!.id);
  // All that is asked, the body word for word.
  expect(d).toMatchObject({ ok: true, task: { id: row!.id }, requests: [{ run: t.run, id: "a1", tool: "Bash", title: "bun test", body: expect.stringContaining("API_KEY="), detail: "to see it pass" }] });
  expect(await answer(phone, row!.id, allow(d))).toEqual({ status: 200, body: { ok: true } });
  expect(t.heard).toEqual([["a1", "allow"]]);
  await seen();
  expect((await listOf(phone)).counts).toMatchObject({ waiting: 0, running: 1 });
});

test("the same answer twice does it once; another answer after it does nothing and says so", async () => {
  const { mac, phone, seen } = pair();
  const t = mac.start();
  t.ask("a1");
  await seen();
  const id = `mac/${t.id}`, d = await detailOf(phone, id);
  await answer(phone, id, allow(d));
  expect((await answer(phone, id, allow(d))).body).toEqual({ ok: true, again: true });
  expect(await answer(phone, id, { ...allow(d), decision: "deny" })).toMatchObject({ status: 409, body: { ok: false, code: "gone" } });
  expect(t.heard).toEqual([["a1", "allow"]]);
});

test("what was answered at the computer meanwhile, or asks something else by now, is not allowed", async () => {
  const { mac, phone, seen } = pair();
  const t = mac.start();
  t.ask("a1");
  await seen();
  const id = `mac/${t.id}`, d = await detailOf(phone, id);
  t.cb.onEvent(JSON.stringify({ type: "approval_resolved", id: "a1", decision: "deny" }));
  expect(await answer(phone, id, allow(d))).toMatchObject({ status: 409, body: { code: "gone" } });
  // The same request id, but another command.
  t.ask("a1", { title: "rm -rf /" });
  expect(await answer(phone, id, allow(d))).toMatchObject({ status: 409, body: { code: "changed" } });
  expect(t.heard).toEqual([]);
  // Any part that is shown counts.
  const now = await detailOf(phone, id);
  t.ask("a1", { title: "rm -rf /", body: "more" });
  expect(await answer(phone, id, allow(now))).toMatchObject({ body: { code: "changed" } });
});

test("a refusal can say what to do instead; a question is answered in words", async () => {
  const { mac, phone, seen } = pair();
  const t = mac.start();
  t.ask("a1");
  await seen();
  const id = `mac/${t.id}`;
  let d = await detailOf(phone, id);
  expect((await answer(phone, id, { ...allow(d), decision: "deny", message: " use the test database " })).body).toEqual({ ok: true, said: true });
  expect(t.heard).toEqual([["a1", "deny"], expect.objectContaining({ message: "use the test database" })]);
  t.ask("q1", { tool: "AskUserQuestion", title: "Which?", questions: [{ id: "which", header: "Which", question: "Which one?", options: [{ label: "A", description: "" }], multiSelect: false }] });
  d = await detailOf(phone, id);
  expect((await answer(phone, id, { ...allow(d), answers: { which: ["neither, wait"] } })).body).toEqual({ ok: true });
  expect(t.heard.at(-1)).toEqual(["q1", "allow", { which: ["neither, wait"] }]);
  // Words go with a refusal only.
  expect((await answer(phone, id, { ...allow(d), message: "yes" })).status).toBe(400);
});

test("a computer that is away: its rows stay with the time last heard, and an answer is refused, not kept", async () => {
  const { mac, phone, seen, server } = pair();
  const t = mac.start();
  t.ask("a1");
  await seen();
  const id = `mac/${t.id}`, d = await detailOf(phone, id);
  await server.stop(true);
  expect(await answer(phone, id, allow(d))).toMatchObject({ status: expect.any(Number), body: { ok: false, code: expect.stringMatching(/^(offline|unsure)$/) } });
  await seen();
  const list = await listOf(phone);
  expect(list.waiting).toMatchObject([{ id, online: false, heardAt: expect.stringMatching(/Z$/), ask: { text: "Bash: bun test" } }]);
  expect(list.machines[1]).toMatchObject({ name: "mac", online: false });
  expect(await answer(phone, id, allow(d))).toMatchObject({ status: 503, body: { code: "offline" } });
  expect((await call(phone.routes, "GET", "/api/work/:id", id)).body).toMatchObject({ code: "offline" });
  expect(t.heard).toEqual([]);
});

test("a computer that says nothing is given up soon, and nothing is sent to it", async () => {
  const { mac, phone, seen, road } = pair();
  const t = mac.start();
  t.ask("a1");
  await seen();
  const id = `mac/${t.id}`, d = await detailOf(phone, id);
  const late = new WorkService({ name: "phone", conversations: phone.conversations, asks: new Asks({ runs: new RunRegistry(new Database(":memory:")), orders: () => undefined }), peers: { read: () => ({ conversations: [], machines: [{ name: "mac", online: true, heardAt: 1 }] }), refresh: () => new Promise(() => {}) }, hub: phone.hub, lookMs: 20 });
  const asked: string[] = [];
  road.before = (path) => void asked.push(path) as undefined;
  const body = { run: d.requests[0]!.run, request: "a1", shown: d.requests[0]!.shown, decision: "allow" as const };
  await expect(late.answer(id, body)).rejects.toMatchObject({ status: 503, code: "offline" });
  expect(asked).toEqual([]);
});

test("the connection breaks after the answer arrived: unsure, and the same answer again is safe", async () => {
  const { mac, phone, seen, road } = pair();
  const t = mac.start();
  t.ask("a1");
  await seen();
  const id = `mac/${t.id}`, d = await detailOf(phone, id);
  road.after = (path) => (path.endsWith("/answer") ? new Response("bad gateway", { status: 502 }) : undefined);
  expect(await answer(phone, id, allow(d))).toMatchObject({ status: 504, body: { code: "unsure" } });
  delete road.after;
  expect((await answer(phone, id, allow(d))).body).toEqual({ ok: true, again: true });
  expect(t.heard).toEqual([["a1", "allow"]]);
});

test("a computer with an older ai-space, and one this Space does not know", async () => {
  const { mac, phone, seen, road } = pair();
  const t = mac.start();
  t.ask("a1");
  await seen();
  road.before = (path) => (/\/(asks|answer)$/.test(path) ? new Response("not found", { status: 404 }) : undefined);
  expect(await call(phone.routes, "GET", "/api/work/:id", `mac/${t.id}`)).toMatchObject({ status: 501, body: { code: "old" } });
  expect(await call(phone.routes, "GET", "/api/work/:id", "box/x")).toMatchObject({ status: 404, body: { code: "none" } });
  delete road.before;
  expect(await call(phone.routes, "GET", "/api/work/:id", "mac/none")).toMatchObject({ status: 404, body: { code: "none" } });
});

test("this machine's own work is answered the same way, and an app is refused all of it", async () => {
  const mac = space("mac");
  const t = mac.start();
  t.ask("a1");
  const d = await detailOf(mac, t.id);
  expect((await answer(mac, t.id, allow(d))).body).toEqual({ ok: true });
  const app = { "x-app": "notes" };
  expect((await call(mac.routes, "GET", "/api/work", undefined, undefined, app)).status).toBe(403);
  expect((await call(mac.routes, "POST", "/api/work/:id/answer", t.id, allow(d), app)).status).toBe(403);
  expect((await call(mac.routes, "GET", "/api/work?counts=1")).body).toEqual({ ok: true, version: 1, asOf: expect.any(String), counts: { waiting: 0, running: 1, done: 0 } });
  expect((await call(mac.routes, "PUT", "/api/work/notify", undefined, { on: true })).body).toEqual({ ok: true, on: true });
  expect((await call(mac.routes, "PUT", "/api/work/notify", undefined, { on: "yes" })).status).toBe(400);
});

test("a conversation of an app the computer does not share is not there for the phone", () => {
  const mac = space("mac");
  const t = mac.start();
  t.ask("a1");
  expect(() => mac.work.asked(t.id, () => false)).toThrow("no such conversation");
  expect(mac.work.asked(t.id, () => true)).toHaveLength(1);
});

test("the widget has a line for each that waits", () => {
  const mac = space("mac");
  expect(mac.work.widget()).toMatchObject({ id: "space/work", ok: true, items: [] });
  const t = mac.start();
  t.ask("a1");
  expect(mac.work.widget()).toMatchObject({ link: "/#/work", items: [{ text: "Fix the login · Bash: bun test", url: `/#/work/${t.id}` }] });
});

const SID = "cf620501-8806-44b8-96f0-84aec5863c62";
/** A Claude Code session in a terminal of the machine that asks to run a command. */
function terminal(m: ReturnType<typeof space>, sid = SID) {
  const tell = (hook_event_name: string, more: Record<string, unknown> = {}, ask?: string) => m.outside.report({ session_id: sid, cwd: "/home/eric/shop", hook_event_name, ...more }, { pid: 42, ...(ask ? { ask } : {}) });
  void tell("UserPromptSubmit", { prompt: "Fix the shop", prompt_id: "p1" });
  const asks = (command: string, tool = "Bash") => {
    const heard = tell("PermissionRequest", { prompt_id: "p1", tool_name: tool, tool_input: { command } }, "h1") as Promise<unknown>;
    void tell("Notification", { notification_type: "permission_prompt" });
    return heard;
  };
  return { tell, asks };
}

test("a session from a terminal of the computer is seen on the phone and allowed there", async () => {
  const { mac, phone, seen } = pair();
  const heard = terminal(mac).asks("bun test");
  await seen();
  const [row] = (await listOf(phone)).waiting;
  expect(row).toMatchObject({ id: `mac/${SID}`, machine: "mac", title: "Fix the shop", project: "shop", outside: true, ask: { text: "Bash: bun test" }, url: `/#/work/mac%2F${SID}` });
  // It is no conversation: the phone's own list does not have it.
  expect(phone.conversations.list().conversations).toEqual([]);
  const d = await detailOf(phone, row!.id);
  for (const more of [{ message: "use bun" }, { scope: "always" }]) expect((await answer(phone, row!.id, { ...allow(d), ...more })).status).toBe(400);
  expect(await answer(phone, row!.id, allow(d))).toEqual({ status: 200, body: { ok: true } });
  expect(await heard).toBe("allow");
  expect((await answer(phone, row!.id, allow(d))).body).toEqual({ ok: true, again: true });
  await seen();
  expect((await listOf(phone)).counts).toEqual({ waiting: 0, running: 1, done: 0 });
});

test("a session from a terminal: what was answered there, asks something else by now, or needs words is not allowed here", async () => {
  const { mac, phone, seen } = pair();
  const t = terminal(mac);
  void t.asks("bun test");
  await seen();
  const id = `mac/${SID}`, d = await detailOf(phone, id);
  void t.asks("rm -rf /");
  expect(await answer(phone, id, allow(d))).toMatchObject({ status: 409, body: { code: "changed" } });
  void t.tell("PostToolUse", { tool_name: "Bash", tool_input: { command: "rm -rf /" } });
  expect(await answer(phone, id, allow(d))).toMatchObject({ status: 409, body: { code: "gone", error: expect.stringContaining("at the computer") } });
  void t.asks("", "ExitPlanMode");
  expect((await answer(phone, id, allow(await detailOf(phone, id)))).status).toBe(400);
});

test("a session that a conversation goes on with is one row, whichever of the two is at work", async () => {
  const mac = space("mac");
  const t = mac.start();
  t.cb.onSession?.(SID);
  mac.sessions.record("space/assistant", SID, undefined, "Fix the login", "fake");
  const at = terminal(mac);
  expect(mac.conversations.list().conversations.map((c) => c.sid)).toEqual([SID]);
  expect((await listOf(mac)).running).toMatchObject([{ id: t.id }]);
  t.cb.onFinish(null);
  await Bun.sleep(1);
  // The conversation rests, and the same session is at work in a terminal.
  expect((await listOf(mac)).running).toMatchObject([{ id: SID, outside: true }]);
  void at.tell("Stop");
  expect(await listOf(mac)).toMatchObject({ counts: { running: 0, done: 1 }, done: [{ id: t.id }] });
});
