import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DashboardService } from "../dashboards/service.ts";
import { DashboardStore } from "../dashboards/store.ts";
import type { BoardNews } from "../dashboards/types.ts";
import { createInterfaceRoutes } from "./api.ts";
import { InterfaceService } from "./service.ts";
import { InterfaceStore } from "./store.ts";
import { DEFAULT_INTERFACE, type InterfacePatch, type InterfaceView } from "./types.ts";

const LIGHT = { ground: "#f7f7f7", sheet: "#ffffff", text: "#1a1c1f", accent: "#0169cc" };
const DARK = { ground: "#101010", sheet: "#1b1b1b", text: "#e6e6e6", accent: "#7cbcff" };
const TOKENS: Record<string, { agent: string; runId: string } | "stale"> = { srt_a: { agent: "space/assistant", runId: "r1" }, srt_b: { agent: "space/assistant", runId: "r2" }, srt_old: "stale" };
type Answer = InterfaceView & { error: string; view: InterfaceView };

function shell(db = new Database(":memory:")) {
  const components = new Set(["c1", "c2"]);
  const widgets = [{ id: "todo/today", size: "2x1" }];
  let at = 1000, ids = 0, runs = 0;
  const dashboards = new DashboardService({ store: new DashboardStore(db), screens: () => null, catalogue: () => ({ apps: ["todo", "calendar"], widgets }), componentExists: (id) => components.has(id), used: () => true, now: () => ++at });
  const service = new InterfaceService({ store: new InterfaceStore(db), dashboards, componentExists: (id) => components.has(id), now: () => ++at, newId: () => `p${++ids}` });
  const news: BoardNews[] = [];
  dashboards.watch((n) => news.push(n));
  const routes = createInterfaceRoutes({ service, runCaller: (t) => (t === "srt_each" ? { agent: "space/assistant", runId: `each${++runs}` } : TOKENS[t]), owner: async (req) => (req.headers.get("authorization") ? Response.json({ ok: false, error: "no" }, { status: 403 }) : undefined) });
  const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", body?: unknown, token?: string, path: "/api/interface" | "/api/interface/undo" = method === "POST" ? "/api/interface/undo" : "/api/interface") => {
    const req = new Request(`http://space.test${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const res = await routes[path]![method]!(Object.assign(req, { params: {} }));
    return { status: res.status, body: (await res.json()) as Answer };
  };
  /** Each in a turn of its own, unless a token says which. */
  const patch = async (p: InterfacePatch, token = "srt_each") => (await call("PATCH", p, token)).body;
  return { db, components, widgets, dashboards, service, news, call, patch };
}

describe("a change", () => {
  test("sets only what it names, says who made it and what it touched, and reaches the open pages", async () => {
    const { patch, call, news } = shell();
    expect((await call("GET")).body).toMatchObject({ ok: true, interface: DEFAULT_INTERFACE, rev: 0, changes: [] });
    await patch({ look: { light: { ...LIGHT, accent: "#0169CC" } } });
    const v = await patch({ look: { dark: DARK, text: "large" }, layout: { railSide: "right" } });
    expect(v.interface.look).toEqual({ ...DEFAULT_INTERFACE.look, light: LIGHT, dark: DARK, text: "large" });
    expect(v.interface.layout).toEqual({ ...DEFAULT_INTERFACE.layout, railSide: "right" });
    expect(v.changes.map((c) => [c.by, c.what])).toEqual([["space/assistant", ["colours", "text", "rail"]], ["space/assistant", ["colours"]]]);
    expect(news).toEqual([{ type: "interface", rev: 1 }, { type: "interface", rev: 2 }]);
    const mine = await call("PATCH", { look: { theme: "warm" } });
    expect(mine.body.changes[0]).toMatchObject({ by: null, what: ["theme"] });
  });

  test("that changes nothing leaves no trace", async () => {
    const { patch, news, dashboards } = shell();
    const v = await patch({ look: { text: "normal" }, layout: { hide: [] }, parts: [], rail: dashboards.rail() });
    expect([v.rev, v.changes, news]).toEqual([0, [], []]);
  });

  test("is refused by the field's name when it is out of bounds, and nothing of it is kept", async () => {
    const { call } = shell();
    const cases: [unknown, string][] = [
      [{ colour: "red" }, 'unknown key "colour"'],
      [{ look: { font: "x" } }, 'look has unknown key "font"'],
      [{ look: { theme: "neon" } }, "look.theme must be one of aurora, plain"],
      [{ look: { radius: 29 } }, "look.radius must be an integer from 0 to 28"],
      [{ look: { light: { ...LIGHT, accent: "blue" } } }, "look.light.accent must be a colour"],
      [{ look: { light: { ...LIGHT, text: "#999999" } } }, "text #999999 on sheet #ffffff is 2.8:1, at least 7:1 is needed"],
      [{ look: { dark: LIGHT } }, "the sheet #ffffff is light"],
      [{ layout: { railWidth: 199 } }, "layout.railWidth must be an integer from 200 to 420"],
      [{ layout: { hide: ["settings"] } }, "layout.hide[0] must be one of recent, all, inbox"],
      [{ layout: { open: "https://x.test" } }, "layout.open must be start"],
      [{ layout: { open: "dashboard:nope" } }, "there is no dashboard nope"],
      [{ layout: { title: "x".repeat(121) } }, "layout.title must be 1 to 120 characters"],
      [{ layout: { shortcuts: [{ label: "Plan" }] } }, "layout.shortcuts[0].text"],
      [{ parts: [{ place: "foot", ref: "component:c1", h: 100 }] }, "parts[0].place must be one of rail-top"],
      [{ parts: [{ place: "talk", ref: "app:todo", h: 100 }] }, "parts[0].ref must be widget:APP/NAME or component:ID"],
      [{ parts: [{ place: "talk", ref: "component:c1", h: 481 }] }, "parts[0].h must be an integer from 40 to 480"],
      [{ parts: [{ place: "talk", ref: "component:nope", h: 100 }] }, "there is no component nope"],
      [{ parts: [{ place: "talk", ref: "widget:nope/x", h: 100 }] }, "there is no widget nope/x"],
      [{ parts: Array.from({ length: 4 }, () => ({ place: "talk", ref: "component:c1", h: 100 })) }, "at most 3 in talk"],
      [{ look: { text: "huge" }, rail: ["https://x.test"] }, "the rail must be a list"],
      [[], "send { look?"],
    ];
    for (const [body, says] of cases) {
      const r = await call("PATCH", body, "srt_a");
      expect([r.status, r.body.error]).toEqual([400, expect.stringContaining(says)]);
    }
    expect((await call("GET")).body).toMatchObject({ interface: DEFAULT_INTERFACE, rev: 0, changes: [] });
  });

  test("made on an older copy is refused with the present one", async () => {
    const { call, patch } = shell();
    await patch({ look: { text: "large" }, base: 0 });
    const late = await call("PATCH", { look: { text: "small" }, base: 0 }, "srt_a");
    expect([late.status, late.body.ok, late.body.view.rev, late.body.view.interface.look.text]).toEqual([409, false, 1, "large"] as never);
    expect((await call("POST", { base: 0 })).status).toBe(409);
    expect((await call("POST", { base: 1 })).body.interface.look.text).toBe("normal");
  });
});

describe("the way back", () => {
  test("the last twenty changes are undone one after another, then there is nothing to undo", async () => {
    const { call, patch } = shell();
    for (let w = 201; w <= 222; w++) await patch({ layout: { railWidth: w } });
    const first = (await call("GET")).body;
    expect(first.changes).toHaveLength(20);
    let last = first;
    for (let i = 0; i < 20; i++) last = (await call("POST", undefined, "srt_a")).body;
    expect([last.interface.layout.railWidth, last.changes, last.rev]).toEqual([202, [], first.rev + 20]);
    const none = await call("POST");
    expect([none.status, none.body.error]).toEqual([409, "there is no change to undo"]);
  });

  test("what one turn changed step by step goes back at once, the rail too, and a person's change between ends it", async () => {
    const { patch, call, dashboards } = shell();
    dashboards.setRail(["dashboard:home", "app:todo"]);
    await patch({ look: { text: "large" } }, "srt_b");
    await patch({ rail: ["dashboard:home"] }, "srt_a");
    await patch({ look: { light: LIGHT, dark: DARK } }, "srt_a");
    const last = await patch({ parts: [{ place: "rail-bottom", ref: "component:c1", h: 100 }] }, "srt_a");
    expect(last.changes.map((c) => c.what)).toEqual([["colours", "rail", "parts"], ["text"]]);
    const back = (await call("POST", {})).body;
    expect(back.interface).toEqual({ ...DEFAULT_INTERFACE, look: { ...DEFAULT_INTERFACE.look, text: "large" } });
    expect(back.rail).toEqual(["dashboard:home", "app:todo"]);
    await patch({ look: { radius: 4 } }, "srt_a");
    await call("PATCH", { look: { density: "roomy" } });
    expect((await patch({ look: { radius: 8 } }, "srt_a")).changes.map((c) => c.what)).toEqual([["corners"], ["density"], ["corners"], ["text"]]);
  });

  test("a turn that puts back what it changed leaves no change", async () => {
    const { patch } = shell();
    await patch({ look: { text: "huge" } }, "srt_a");
    expect((await patch({ look: { text: "normal" } }, "srt_a")).changes).toEqual([]);
  });

  test("the defaults come back in one change, which can be undone", async () => {
    const { call, patch } = shell();
    await patch({ look: { theme: "warm", light: LIGHT }, layout: { title: "What now?" }, parts: [{ place: "start", ref: "component:c1", h: 120 }] });
    const plain = (await call("DELETE", undefined, "srt_a")).body;
    expect(plain.interface).toEqual(DEFAULT_INTERFACE);
    expect(plain.changes[0]!.what).toEqual(["theme", "colours", "start", "parts"]);
    expect((await call("DELETE")).body.rev).toBe(plain.rev);
    const back = (await call("POST")).body.interface;
    expect([back.look.theme, back.layout.title, back.parts]).toEqual(["warm", "What now?", [{ id: "p1", place: "start", ref: "component:c1", h: 120 }]]);
  });

  test("undo takes back a rail set in the same change, and leaves what the person pinned or took off since", async () => {
    const { call, patch, dashboards } = shell();
    const before = dashboards.rail();
    const v = await patch({ look: { density: "compact" }, rail: ["app:todo", "app:calendar", "dashboard:gone", "builtin:tasks"] });
    expect([v.rail, v.changes[0]!.what]).toEqual([["app:todo", "app:calendar", "builtin:tasks"], ["density", "rail"]]);
    dashboards.setRail(["app:todo", "builtin:tasks", "app:new"]);
    const back = (await call("POST")).body;
    expect(back.interface.look.density).toBe("normal");
    expect(back.rail).toEqual([...before.filter((r) => r !== "app:calendar"), "app:new"]);
  });

  test("a rail the dashboards refuse keeps the look as it was", async () => {
    const { db, patch, call } = shell();
    await patch({ look: { text: "large" } });
    db.exec("CREATE TRIGGER no BEFORE INSERT ON dashboard_rail BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await expect(patch({ look: { text: "huge" }, rail: ["app:todo"] })).rejects.toThrow("disk full");
    const v = (await call("GET")).body;
    expect([v.rev, v.interface.look.text, v.changes.length, v.rail.length > 1]).toEqual([1, "large", 1, true]);
  });
});

describe("the parts", () => {
  test("a deleted component leaves its places and an undo does not bring it back; a widget stays while its app is away", async () => {
    const { components, widgets, dashboards, patch, call, news } = shell();
    await patch({ look: { text: "large" } });
    await patch({ parts: [{ place: "talk", ref: "component:c1", h: 100 }] });
    await patch({ parts: [{ place: "talk", ref: "component:c1", h: 100 }, { place: "rail-bottom", ref: "widget:todo/today", h: 90 }] });
    widgets.length = 0;
    components.delete("c1");
    news.length = 0;
    dashboards.forget("component:c1");
    expect(news).toContainEqual({ type: "interface", rev: 4 });
    const v = (await call("GET")).body;
    expect([v.interface.parts.map((p) => p.ref), v.changes.length]).toEqual([["widget:todo/today"], 3]);
    // The widget is not offered now, but it was there: it can be resized.
    expect((await patch({ parts: v.interface.parts.map((p) => ({ ...p, h: 200 })) })).interface.parts[0]!.h).toBe(200);
    await call("POST");
    expect((await call("POST")).body.interface.parts).toEqual([]);
    // The change that added c1 has nothing left to take back, so the one before it is undone.
    expect((await call("POST")).body.interface.look.text).toBe("normal");
  });

  test("a deleted dashboard is not opened any more", async () => {
    const { dashboards, patch, call } = shell();
    const trip = dashboards.create("Trip", [], null);
    await patch({ layout: { open: `dashboard:${trip.id}` } });
    dashboards.remove(trip.id, null);
    expect((await call("GET")).body).toMatchObject({ rev: 2, interface: { layout: { open: "start" } } });
  });
});

test("a stored document of another version keeps what holds and gets defaults for the rest", async () => {
  const { db, patch, call } = shell();
  await patch({ look: { text: "large", light: LIGHT }, parts: [{ place: "talk", ref: "component:c1", h: 100 }] });
  const kept = { id: "p1", place: "talk", ref: "component:c1", h: 100 };
  db.query("UPDATE interface SET doc = ?").run(JSON.stringify({ look: { text: "large", light: { ...LIGHT, text: "#cccccc" }, sound: "on" }, layout: { railWidth: 9000, recent: 7 }, parts: [{ id: "x", place: "moon", ref: "component:c1", h: 100 }, kept] }));
  const v = (await call("GET")).body.interface;
  expect(v).toEqual({ look: { ...DEFAULT_INTERFACE.look, text: "large" }, layout: { ...DEFAULT_INTERFACE.layout, recent: 7 }, parts: [kept as (typeof v.parts)[number]] });
  db.query("UPDATE interface SET doc = 'not json'").run();
  expect((await call("GET")).body).toMatchObject({ interface: DEFAULT_INTERFACE, rev: 1 });
});

test("the person and a running turn may call; an ended turn and any other token may not", async () => {
  const { call } = shell();
  for (const [method, body] of [["GET"], ["PATCH", { look: { text: "large" } }], ["POST"], ["DELETE"]] as const) {
    expect([method, (await call(method, body, "srt_old")).status, (await call(method, body, "app-token")).status]).toEqual([method, 401, 403]);
    expect([method, (await call(method, body, "srt_a")).status]).toEqual([method, 200]);
  }
  expect((await call("PATCH", { look: { text: "large" } })).status).toBe(200);
});
