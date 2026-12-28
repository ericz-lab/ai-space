import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunBusyError, RunRegistry } from "../agents/runs.ts";
import { createOrdersRoutes } from "../orders/api.ts";
import { rosterSection } from "../orders/prompt.ts";
import { OrdersService } from "../orders/service.ts";
import { OrdersStore } from "../orders/store.ts";
import type { ChatCallbacks, ChatTurn, RuntimeAdapter } from "../runtimes/types.ts";
import { FIXER_AGENT } from "../agents/builtin.ts";
import { TeamStore, delegable } from "../team/store.ts";
import { removeTemp } from "../testing.ts";
import { localFixer } from "./fixer.ts";
import { fixOrders } from "./orders.ts";
import { FeedbackService } from "./service.ts";
import { FeedbackStore } from "./store.ts";
import { type Caller, TodoSink } from "./todo.ts";

/**
 * Fix this through Orders (docs/feedback.md#through-orders): the feedback service over the real
 * orders service and run registry, the chat route stood in by a starter of scripted turns.
 */

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map(removeTemp)));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64");
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";
const RESULT = (status: string, summary = "did it") => `Summary.\nRESULT: {"status":"${status}","summary":"${summary}","commit":"abc1234","pushed":true}`;
const text = (t: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const body = (words: string, extra: Record<string, unknown> = {}) => ({ text: words, context: { url: "https://todo.example.com/?view=review", viewport: { w: 375, h: 812, dpr: 3 }, theme: "dark", lang: "en" }, ...extra });

type Turn = { agent: string; turn: ChatTurn; end: (reply?: string, sid?: string) => void };

function harness(o: { refuse?: () => string | null; machines?: string[] } = {}) {
  const data = mkdtempSync(join(tmpdir(), "fix-orders-"));
  dirs.push(data);
  const db = new Database(":memory:");
  const ordersStore = new OrdersStore(db, { dataDir: data });
  const team = new TeamStore(db);
  const runs = new RunRegistry(db);
  const turns: Turn[] = [];
  const bodies: (Record<string, unknown> & { path: string })[] = [];
  const notes: { title: string; text: string }[] = [];
  let starting = "";
  const runtime = {
    name: "fake",
    kind: "claude-code",
    capabilities: { chat: true },
    chat(turn: ChatTurn, cb: ChatCallbacks) {
      turns.push({ agent: starting, turn, end: (reply, sid = "sid-1") => { cb.onSession?.(sid); if (reply) cb.onEvent(text(reply)); cb.onFinish(null); } });
      return { kill: () => queueMicrotask(() => cb.onFinish("aborted")), steer: async () => {} };
    },
  } as unknown as RuntimeAdapter;
  const chat = async (req: Request & { params: Record<string, string> }) => {
    const b = (await req.json()) as Record<string, unknown>;
    bodies.push({ ...b, path: new URL(req.url).pathname });
    const refused = o.refuse?.();
    if (refused) return Response.json({ ok: false, error: refused }, { status: 400 });
    starting = `${req.params.app}/${req.params.agent}`;
    try {
      const run = runs.start({ agent: starting, runtime, turn: { message: String(b.message), images: (b.images as never) ?? [], sessionId: b.sessionId as string | undefined, permissionMode: b.permissionMode as string | undefined, interactive: true, cwd: "/" } });
      return new Response("data: {}\n\n", { headers: { "x-run-id": run.id } });
    } catch (e) {
      if (e instanceof RunBusyError) return Response.json({ ok: false, error: e.message }, { status: 409 });
      throw e;
    }
  };
  const orders = new OrdersService({
    store: ordersStore,
    team,
    runs,
    chat,
    decide: async () => '{"new": "A topic"}',
    notify: async (n) => { notes.push(n); },
    modelOptions: () => [{ value: "claude/intermediate", runtime: "claude" }, { value: "codex/intermediate", runtime: "codex" }],
    sessionRuntime: () => "claude",
    chatFeatures: () => ({ plan: true, effort: true, steer: true, fork: true, compact: true, aside: true }),
    scheduleTicker: false,
    log: () => {},
  });
  orders.start();
  const todoCalls: string[] = [];
  const todoCall: Caller = async (capability) => {
    todoCalls.push(capability);
    return capability === "add" ? { status: 201, text: '{"ok":true,"todos":[{"id":301}]}' } : { status: 200, text: '{"ok":true}' };
  };
  const store = new FeedbackStore(db);
  const local = localFixer(chat, runs);
  const service = new FeedbackService({
    store,
    name: "home",
    app: (app) => (app === "ai-todo" ? { title: "AI Todo", zhTitle: "AI 待办", repo: "git@example.com:me/ai-todo.git", hasDeployCheck: true } : undefined),
    todo: () => new TodoSink(todoCall, "", "https://todo.example.com/"),
    fixer: { start: (machine, b) => (machine ? Promise.resolve("peer-run") : local.start(machine, b)), wait: (machine, runId) => (machine ? new Promise(() => {}) : local.wait(machine, runId)) },
    orders: fixOrders(orders, ordersStore, team),
    imageDir: join(data, "feedback", "images"),
    panelBase: "https://panel.example.com",
    machines: () => o.machines ?? [],
    log: () => {},
  });
  store.saveSettings({ enabled: true });
  const routes = createOrdersRoutes({ service: orders, store: ordersStore, team });
  return { data, ordersStore, team, runs, turns, bodies, notes, orders, store, service, todoCalls, routes };
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(1);
  expect(cond()).toBe(true);
};

describe("a fix on this machine", () => {
  test("is an order in a topic the Fix Engineer leads: no ai-todo task, the brief as its turn, done when fixed", async () => {
    const h = harness();
    const sent = await h.service.submit("ai-todo", body("The add button covers the last row", { images: [{ name: "shot.png", data: PNG }] }), UA);
    expect(sent).toMatchObject({ status: "queued", todoId: null, todoUrl: null });
    await until(() => h.store.get(sent.id)!.status === "fixing");
    expect(h.todoCalls).toEqual([]);

    const row = h.store.get(sent.id)!;
    const order = h.ordersStore.get(row.orderId!)!;
    const topic = h.ordersStore.topic(row.topicId!)!;
    expect(topic).toMatchObject({ agent: FIXER_AGENT, title: "[AI Todo] The add button covers the last row", state: "working", effort: "xhigh", model: "claude/intermediate" });
    expect(order).toMatchObject({ via: "fix", routedBy: "person", runId: row.runId, imageMime: "image/png" });
    // The page shows the person's words; the engineer's turn gets the whole request.
    expect(order.text).toBe("The add button covers the last row\n\nAI Todo · /?view=review");
    expect(h.bodies[0]).toMatchObject({ path: "/api/agents/space/ui-fixer/chat", permissionMode: "bypassPermissions", model: "claude/intermediate", effort: "xhigh", interactive: true });
    const message = String(h.bodies[0]!.message);
    expect(message).toContain('Fix request for the app "AI Todo" (`ai-todo`)');
    expect(message).toContain(`### Request #${sent.id}`);
    // The picture is a file the engineer is pointed at, and the first one goes with the turn.
    expect(row.images).toHaveLength(1);
    expect(existsSync(row.images[0]!.path)).toBe(true);
    expect(message).toContain(`- ${row.images[0]!.path}`);
    expect((h.bodies[0]!.images as unknown[]).length).toBe(1);

    h.turns[0]!.end(RESULT("fixed"));
    await h.service.idle();
    expect(h.store.get(sent.id)).toMatchObject({ status: "done", note: expect.stringContaining("did it") });
    expect(h.ordersStore.topic(topic.id)).toMatchObject({ state: "done", sessionId: "sid-1", summary: expect.stringContaining("Fixed. did it") });
    expect(h.ordersStore.topic(topic.id)!.summary).not.toContain("RESULT:");
    expect(h.notes).toEqual([]);
    // The app's page links to the order in the panel.
    expect(h.service.recent("ai-todo")[0]).toMatchObject({ status: "done", orderId: order.id, orderUrl: `https://panel.example.com/#order=${order.id}` });
  });

  test("a request that needs a person makes its topic wait for them, and says so once", async () => {
    const h = harness();
    const sent = await h.service.submit("ai-todo", body("Give everyone a free year"), UA);
    await until(() => h.turns.length === 1);
    h.turns[0]!.end(RESULT("needs-person", "a pricing decision"));
    await h.service.idle();
    expect(h.store.get(sent.id)!.status).toBe("skipped");
    expect(h.ordersStore.topic(h.store.get(sent.id)!.topicId!)).toMatchObject({ state: "needs-you", summary: expect.stringContaining("a pricing decision") });
    await until(() => h.notes.length === 1);
    expect(h.notes[0]!.title).toContain("[AI Todo] Give everyone a free year");
  });

  test("a fix that is not made leaves its topic failed; Fix again goes on in the same topic and conversation", async () => {
    const h = harness();
    const sent = await h.service.submit("ai-todo", body("The list jumps"), UA);
    await until(() => h.turns.length === 1);
    h.turns[0]!.end(RESULT("not-fixed", "could not reproduce"));
    await h.service.idle();
    const first = h.store.get(sent.id)!;
    expect(first.status).toBe("failed");
    expect(h.ordersStore.topic(first.topicId!)!.state).toBe("failed");

    expect(h.service.fix({ ids: [sent.id] })).toEqual({ queued: 1 });
    await until(() => h.turns.length === 2);
    const again = h.store.get(sent.id)!;
    expect(again.topicId).toBe(first.topicId);
    expect(again.orderId).not.toBe(first.orderId);
    expect(h.bodies[1]).toMatchObject({ sessionId: "sid-1" });
    expect(String(h.bodies[1]!.message)).toContain("could not reproduce");
    h.turns[1]!.end(RESULT("fixed"));
    await h.service.idle();
    expect(h.store.get(sent.id)!.status).toBe("done");
    expect(h.ordersStore.ofTopic(first.topicId!).map((o) => o.via)).toEqual(["fix", "fix"]);
  });

  test("a turn that does not start fails the request, takes the order back and keeps the reason on the topic", async () => {
    let refuse: string | null = "Not logged in";
    const h = harness({ refuse: () => refuse });
    const sent = await h.service.submit("ai-todo", body("The list jumps"), UA);
    await until(() => h.store.get(sent.id)!.status === "failed");
    const row = h.store.get(sent.id)!;
    expect(row.note).toContain("Not logged in");
    expect(row.orderId).toBeNull();
    expect(h.ordersStore.topic(row.topicId!)).toMatchObject({ state: "failed", summary: expect.stringContaining("Not logged in") });
    expect(h.ordersStore.ofTopic(row.topicId!)).toEqual([]);
    // The next try is one order, not two.
    refuse = null;
    h.service.fix({ ids: [sent.id] });
    await until(() => h.turns.length === 1);
    expect(h.ordersStore.ofTopic(row.topicId!)).toHaveLength(1);
    h.turns[0]!.end(RESULT("fixed"));
    await h.service.idle();
  });

  test("the Fix Engineer disabled on the team: nothing starts, and the note says where to enable it", async () => {
    const h = harness();
    h.team.update("fixer", { enabled: false });
    const sent = await h.service.submit("ai-todo", body("The list jumps"), UA);
    await until(() => h.store.get(sent.id)!.status === "failed");
    expect(h.store.get(sent.id)!.note).toContain("disabled on the team");
    expect(h.turns).toEqual([]);
  });

  test("Fix later waits without an order; requests started together are one order", async () => {
    const h = harness();
    const a = await h.service.submit("ai-todo", body("One", { mode: "later" }), UA);
    const b = await h.service.submit("ai-todo", body("Two", { mode: "later" }), UA);
    expect([a.status, b.status]).toEqual(["later", "later"]);
    expect(h.ordersStore.topics()).toEqual([]);
    expect(h.service.fix({ app: "ai-todo" })).toEqual({ queued: 2 });
    await until(() => h.turns.length === 1);
    const rows = [h.store.get(a.id)!, h.store.get(b.id)!];
    expect(rows[0]!.orderId).toBe(rows[1]!.orderId);
    expect(h.ordersStore.get(rows[0]!.orderId!)!.text).toContain(`#${a.id} One\n\n#${b.id} Two`);
    expect(h.ordersStore.topic(rows[0]!.topicId!)!.title).toBe("[AI Todo] One (+1)");
    h.turns[0]!.end(RESULT("fixed"));
    await h.service.idle();
    expect(rows.map((r) => h.store.get(r.id)!.status)).toEqual(["done", "done"]);
  });
});

describe("what stays as it was", () => {
  test("a fix on a peer still makes an ai-todo task and no order", async () => {
    const h = harness({ machines: ["hub"] });
    const sent = await h.service.submit("ai-todo", body("The list jumps", { machine: "hub" }), UA);
    expect(sent.todoId).toBe(301);
    await until(() => h.store.get(sent.id)!.status === "fixing");
    expect(h.store.get(sent.id)).toMatchObject({ orderId: null, topicId: null, runMachine: "hub" });
    expect(h.ordersStore.topics()).toEqual([]);
    expect(h.todoCalls).toContain("add");
  });

  test("the Director is not offered the Fix Engineer", () => {
    const h = harness();
    const fixer = h.team.get("fixer")!;
    expect(fixer).toMatchObject({ agent: FIXER_AGENT, permission: "full", builtin: true });
    expect(delegable(fixer)).toBe(false);
    const roster = rosterSection(h.team.list());
    expect(roster).toContain("- engineer");
    expect(roster).not.toContain("fixer");
  });

  test("a typed order cannot carry a brief", async () => {
    const h = harness();
    const req = Object.assign(new Request("http://space.local/api/orders", { method: "POST", body: JSON.stringify({ text: "Look at notes", to: "fixer", brief: "do something else" }), headers: { "content-type": "application/json" } }), { params: {} });
    const res = await h.routes["/api/orders"]!.POST!(req);
    await h.orders.idle();
    if (res.status === 201) expect(h.bodies[0]!.message).toBe("Look at notes");
    else expect(res.status).toBe(400);
    for (const t of h.turns) t.end("ok");
    await h.orders.idle();
  });
});
