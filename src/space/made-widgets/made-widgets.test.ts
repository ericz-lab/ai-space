import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SHOW_RE, showLine } from "../components/types.ts";
import type { BoardNews } from "../dashboards/types.ts";
import type { WidgetActResult } from "../panel/widgets.ts";
import { createMadeWidgetRoutes } from "./api.ts";
import { MadeWidgetService } from "./service.ts";
import { MadeWidgetStore } from "./store.ts";
import { type MadeWidgetView, madeIdOf, madeWidgetId } from "./types.ts";

const AGENTS: Record<string, { agent: string; runId: string }> = {
  srt_assistant: { agent: "space/assistant", runId: "r1" },
  srt_director: { agent: "space/director", runId: "scheduled" },
  srt_notes: { agent: "notes/assistant", runId: "scheduled" },
  srt_other: { agent: "space/director", runId: "r2" },
};
type Answer = { ok: boolean; error?: string; widget: MadeWidgetView; widgets: MadeWidgetView[] };

const list = (...checks: object[]) => ({ blocks: checks.map((c, i) => ({ type: "status", label: `L${i}`, value: "v", action: { kind: "check", label: "Done", ...c } })) });

function made() {
  const news: BoardNews[] = [];
  const forgotten: string[] = [];
  const orders: string[] = [];
  let now = Date.parse("2026-12-08T00:00:00Z");
  const service = new MadeWidgetService({
    store: new MadeWidgetStore(new Database(":memory:")),
    tell: (x) => news.push(x),
    forget: (ref, id) => forgotten.push(ref, id),
    conversationOf: (run) => (run === "r1" ? "conv 1" : null),
    scheduled: (by) => (by.runId === "scheduled" ? orders : []),
    now: () => now,
  });
  const refused = () => Response.json({ ok: false, error: "no" }, { status: 403 });
  const routes = createMadeWidgetRoutes({ service, runCaller: (t) => (t === "srt_old" ? "stale" : AGENTS[t]), owner: async (req) => (req.headers.get("authorization") ? refused() : undefined) });
  const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", id: string, body?: unknown, token?: string) => {
    const req = new Request(`http://space.test/api/made-widgets${id && `/${id}`}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const r = await routes[id ? "/api/made-widgets/:id" : "/api/made-widgets"]![method]!(Object.assign(req, { params: { id } }));
    return { status: r.status, body: (await r.json()) as Answer };
  };
  const make = async (payload: unknown = list({ id: "a" }), token?: string) => (await call("POST", "", { title: "Shopping", payload }, token)).body.widget.id;
  return { service, news, forgotten, orders, call, make, tick: (ms: number) => (now += ms) };
}
const doneIn = (r: WidgetActResult) => (r.ok && r.widget.ok ? r.widget.blocks!.map((b) => b.action?.done ?? false) : r);

describe("made widgets", () => {
  test("a turn makes one, bound to its agent and conversation, and it is in the panel's list", async () => {
    const { call, service, news } = made();
    const r = await call("POST", "", { title: " Shopping  list ", icon: "🛒", size: "2x1", payload: list({ id: "milk" }) }, "srt_assistant");
    expect(r.status).toBe(201);
    const { id } = r.body.widget;
    expect(id).toMatch(/^[a-z0-9]{8,}$/);
    expect(r.body.widget).toMatchObject({ title: "Shopping list", agent: "space/assistant", conversationId: "conv 1" });
    expect(news).toEqual([{ type: "widget", id }]);
    expect(service.views()).toMatchObject([
      { id: `space/made-${id}`, app: "space", name: `made-${id}`, title: "Shopping list", icon: "🛒", size: "2x1", kind: "items", link: "/#/talk/conv%201", conversation: "conv 1", ok: true, items: [{ text: "L0 · v", url: "", time: "" }], asOf: "2026-12-08T00:00:00.000Z" },
    ]);
    expect(service.cards()).toEqual([{ id: madeWidgetId(id), size: "2x1", title: "Shopping list" }]);
    expect(madeIdOf(`made-${id}`)).toBe(id);
    expect(madeIdOf("work")).toBeNull();
    // An agent shows it with the line the chats know.
    expect(showLine("widget", madeWidgetId(id))).toMatch(SHOW_RE);
    const all = await call("GET", "", undefined, "srt_assistant");
    expect(all.body.widgets).toMatchObject([{ id }]);
    expect(all.body.widgets[0]).not.toHaveProperty("payload");
  });

  test("the fields beside the content are checked too", async () => {
    const { call } = made();
    const post = async (body: object) => (await call("POST", "", { title: "T", payload: list({ id: "a" }), ...body })).body.error;
    expect(await post({ title: "" })).toContain("title must be 1 to 80");
    for (const title of ["a\ud83d", "a\x1b[2J", "a\u202eb"]) expect(await post({ title })).toContain("title holds a broken, control");
    for (const icon of ["https://evil.example/x.png", "abc", "<b>", "🛒🛒", ""]) expect(await post({ icon })).toBe("icon must be one emoji");
    for (const icon of ["☀️", "☀", "👨‍👩‍👧", "🇫🇷"]) expect(await post({ icon })).toBeUndefined();
    expect(await post({ size: "3x3" })).toContain("size must be one of 1x1");
    expect(await post({ payload: undefined })).toContain("the content must be a JSON object");
  });

  test("an agent changes what its agent made; the person changes everything; a stranger's token nothing", async () => {
    const { call, make, forgotten } = made();
    const id = await make(undefined, "srt_assistant");
    expect((await call("PATCH", id, { title: "X" }, "srt_other")).status).toBe(403);
    expect((await call("DELETE", id, undefined, "srt_other")).status).toBe(403);
    expect((await call("PATCH", id, { title: "X" }, "srt_old")).status).toBe(401);
    for (const token of ["app-token", "peer-token"]) {
      expect((await call("POST", "", { title: "X", payload: list({ id: "a" }) }, token)).status).toBe(403);
      expect((await call("PATCH", id, { title: "X" }, token)).status).toBe(403);
      expect((await call("DELETE", id, undefined, token)).status).toBe(403);
    }
    expect((await call("PATCH", id, { title: "Mine" }, "srt_assistant")).body.widget.title).toBe("Mine");
    expect((await call("PATCH", id, { size: "2x2" })).body.widget).toMatchObject({ size: "2x2", agent: "space/assistant" });
    expect((await call("PATCH", id, {})).status).toBe(400);
    expect((await call("DELETE", id)).status).toBe(200);
    expect(forgotten).toEqual([`widget:space/made-${id}`, `space/made-${id}`]);
    expect((await call("GET", id)).status).toBe(404);
  });

  test("a scheduled order that names the widget keeps it current through the Director, but not through an app's agent", async () => {
    const { call, make, orders } = made();
    const id = await make(undefined, "srt_assistant");
    const change = (token: string) => call("PATCH", id, { payload: list({ id: "b" }) }, token);
    orders.push("Update the shopping widget");
    const no = await change("srt_director");
    expect(no.status).toBe(403);
    expect(no.body.error).toContain(`its text must name made-${id}`);
    orders.push(`Read the list and run: space widget update made-${id} -`);
    const yes = await change("srt_director");
    expect(yes.status).toBe(200);
    // It stays its maker's.
    expect(yes.body.widget).toMatchObject({ agent: "space/assistant", conversationId: "conv 1" });
    expect((await change("srt_notes")).status).toBe(403);
    expect((await change("srt_other")).status).toBe(403);
    expect((await call("DELETE", id, undefined, "srt_director")).status).toBe(403);
  });

  test("a check is ticked and unticked, and the agent sees it", async () => {
    const { call, make, service, news } = made();
    const id = await make(list({ id: "a" }, { id: "b" }));
    const before = (await call("GET", id)).body.widget.updatedAt;
    expect(doneIn(service.act(id, "a"))).toEqual([true, false]);
    expect(news.at(-1)).toEqual({ type: "widget", id });
    const seen = (await call("GET", id, undefined, "srt_assistant")).body.widget;
    expect(seen.payload.blocks!.map((b) => b.action)).toEqual([{ id: "a", kind: "check", label: "Done", done: true }, { id: "b", kind: "check", label: "Done" }]);
    expect(seen.updatedAt).toBe(before);
    expect(doneIn(service.refresh(id))).toEqual([true, false]);
    expect(doneIn(service.act(id, "a"))).toEqual([false, false]);
    // A card that is behind says what the person wants, and cannot undo a tick made elsewhere.
    expect(doneIn(service.act(id, "b", true))).toEqual([false, true]);
    const told = news.length;
    expect(doneIn(service.act(id, "b", true))).toEqual([false, true]);
    expect(news.length).toBe(told);
    expect(doneIn(service.act(id, "b", false))).toEqual([false, false]);
    expect(service.act(id, "b", "yes")).toMatchObject({ ok: false, status: 400 });
    expect(service.act(id, "gone")).toMatchObject({ ok: false, status: 404 });
    expect(service.act(id, 1)).toMatchObject({ ok: false, status: 404 });
    expect(service.act("nobody", "a")).toMatchObject({ ok: false, status: 404 });
  });

  test("a tick stays through a rewrite while its check is there, unless the new content says done itself", async () => {
    const { call, make, service } = made();
    const id = await make(list({ id: "a" }, { id: "b", done: true }, { id: "c" }));
    const rewrite = async (payload: object) => {
      await call("PATCH", id, { payload });
      return doneIn(service.refresh(id));
    };
    service.act(id, "a");
    expect(doneIn(service.refresh(id))).toEqual([true, true, false]);
    expect(await rewrite(list({ id: "c" }, { id: "b" }, { id: "a" }))).toEqual([false, true, true]);
    expect(await rewrite(list({ id: "a", done: false }, { id: "c", done: true }))).toEqual([false, true]);
    // `b` went away with its check, so it is a new one when it comes back.
    expect(await rewrite(list({ id: "b" }))).toEqual([false]);
    await call("PATCH", id, { title: "Only the title" });
    service.act(id, "b");
    await call("PATCH", id, { title: "Again" });
    expect(doneIn(service.refresh(id))).toEqual([true]);
  });

  test("a check in two views is one check; views give the card its blocks", async () => {
    const { make, service } = made();
    const block = list({ id: "a" }).blocks;
    const id = await make({ views: [{ id: "today", label: "Today", blocks: block }, { id: "all", label: "All", blocks: [...block, ...list({ id: "b" }).blocks] }], asOf: "2026-12-07T10:00:00+09:00", staleAfter: 60.0004 });
    service.act(id, "a");
    const [w] = service.views();
    if (!w?.ok) throw new Error("not ok");
    expect(w.views!.map((v) => v.blocks.map((b) => b.action?.done ?? false))).toEqual([[true], [true, false]]);
    expect(w.blocks).toEqual(w.views![0]!.blocks);
    expect(w).toMatchObject({ items: [{ text: "L0 · v" }], asOf: "2026-12-07T10:00:00+09:00", staleAfterMs: 60_000 });
  });

  test("at most a hundred", async () => {
    const { call, make } = made();
    for (let i = 0; i < 100; i++) await make();
    expect((await call("POST", "", { title: "T", payload: list({ id: "a" }) })).status).toBe(409);
  });
});
