import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Layout } from "../panel/layout.ts";
import { createDashboardRoutes } from "./api.ts";
import { type Catalogue, seedDashboards } from "./seed.ts";
import { DashboardService } from "./service.ts";
import { DashboardStore } from "./store.ts";
import { type BoardNews, type DashboardList, type DashboardView, boardTitle } from "./types.ts";

const CATALOGUE: Catalogue = {
  apps: ["todo", "calendar", "mac/notes", ...Array.from({ length: 12 }, (_, i) => `app${i}`)],
  widgets: [{ id: "todo/today", size: "2x1" }, ...Array.from({ length: 8 }, (_, i) => ({ id: `w/${i}`, size: "1x1" }))],
};
const SCREENS: Layout["screens"] = [
  { id: "home", name: "", items: ["app:calendar", "widget:todo/today", "agent:x/y", "builtin:tasks"] },
  { id: "s1", name: "Work", items: ["widget:w/1", "app:todo", "agent:x/y"] },
  { id: "s2", name: "", items: ["app:gone"] },
];
let n = 0;
const newId = () => `i${++n}`;

describe("the first dashboards", () => {
  test("the home screen's widgets become Home, every other screen a dashboard with its apps as icons, and the rail opens with Home and the agents", () => {
    const s = seedDashboards(SCREENS, CATALOGUE, { fresh: false, zh: false, newId });
    expect(s.dashboards.map((d) => [d.title, d.items.map((i) => [i.ref, i.w, i.h])])).toEqual([
      ["Home", [["widget:todo/today", 2, 2]]],
      ["Work", [["widget:w/1", 1, 2], ["app:todo", 1, 1]]],
      ["Dashboard 3", [["app:gone", 1, 1]]],
    ]);
    expect(s.rail).toEqual(["dashboard:home", "agent:space/director", "agent:space/engineer", "app:calendar"]);
  });

  test("without screens, or without widgets on the home screen, Home takes the first six widgets and the rail the first apps, ten entries in all", () => {
    for (const screens of [null, [{ id: "home", name: "", items: [] }]]) {
      const s = seedDashboards(screens, CATALOGUE, { fresh: false, zh: true, newId });
      expect(s.dashboards).toHaveLength(1);
      expect(s.dashboards[0]!.title).toBe("主页");
      expect(s.dashboards[0]!.items.map((i) => i.ref)).toEqual(CATALOGUE.widgets.slice(0, 6).map((w) => `widget:${w.id}`));
      expect(s.rail).toHaveLength(10);
      expect(s.rail[3]).toBe("app:todo");
    }
  });

  test("a title they were made with follows the reader's language, a person's own stays", () => {
    const shown = (id: string, title: string) => [boardTitle({ id, title }, false), boardTitle({ id, title }, true)];
    expect(shown("home", "Home")).toEqual(["Home", "主页"]);
    expect(shown("home", "主页")).toEqual(["Home", "主页"]);
    expect(shown("x1", "Dashboard 3")).toEqual(["Dashboard 3", "仪表盘 3"]);
    expect(shown("home", "Our house")).toEqual(["Our house", "Our house"]);
    expect(shown("x1", "Home")).toEqual(["Home", "Home"]);
    expect(shown("x1", "Dashboard 2 b")).toEqual(["Dashboard 2 b", "Dashboard 2 b"]);
  });
});

const TOKENS: Record<string, { agent: string; runId: string } | "stale"> = { "srt_dir": { agent: "space/director", runId: "r1" }, "srt_other": { agent: "space/engineer", runId: "r2" }, "srt_old": "stale" };

type World = { screens?: Layout["screens"]; catalogue?: Catalogue; used?: (arriving?: string) => boolean; onNew?: () => void; db?: Database };
function boards(world: World = {}) {
  let at = 1000;
  const { screens = SCREENS, catalogue = CATALOGUE, used = () => true, onNew = () => {}, db = new Database(":memory:") } = world;
  const service = new DashboardService({ store: new DashboardStore(db), screens: () => screens, catalogue: () => catalogue, componentExists: (id) => id === "c1", used, onNew, now: () => ++at });
  const routes = createDashboardRoutes({ service, runCaller: (t) => TOKENS[t], owner: async (req) => (req.headers.get("authorization") ? Response.json({ ok: false, error: "no" }, { status: 403 }) : undefined) });
  async function call<T = { ok: boolean; error?: string; dashboard: DashboardView }>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown, token?: string): Promise<{ status: number; body: T }> {
    const known = path in routes;
    const h = routes[known ? path : "/api/dashboards/:id"]![method]!;
    const req = new Request(`http://space.test${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const res = await h(Object.assign(req, { params: { id: path.split("/")[3] ?? "" } }));
    return { status: res.status, body: (await res.json()) as T };
  }
  const list = async () => (await call<DashboardList>("GET", "/api/dashboards")).body;
  return { service, routes, call, list };
}

describe("a new Space's Home fills itself", () => {
  /** A new Space, and apps to install into it: `a0`…, each with two widgets, and `plain` without one. */
  const start = (db?: Database) => {
    const catalogue: Catalogue = { apps: [], widgets: [] };
    const b = boards({ ...NEW, catalogue, ...(db ? { db } : {}) });
    const install = (...apps: string[]) => {
      for (const a of apps) {
        catalogue.apps.push(a);
        if (a !== "plain") catalogue.widgets.push({ id: `${a}/first`, size: "2x1" }, { id: `${a}/second`, size: "1x1" });
        b.service.arrived(a);
      }
    };
    const home = () => b.service.get("home");
    return { ...b, catalogue, install, home, refs: () => home().items.map((i) => i.ref) };
  };

  test("the first card of an app that arrives goes there at its own size, and Home to the top of the rail", async () => {
    const { list, install, home, refs, service } = start();
    await list();
    install("plain");
    expect([refs(), service.rail()]).toEqual([[], ["builtin:store", "app:plain"]]);
    install("a0");
    expect(home().items).toMatchObject([{ ref: "widget:a0/first", w: 2, h: 2 }]);
    expect(service.rail()).toEqual(["dashboard:home", "builtin:store", "app:plain", "app:a0"]);
    install("a1");
    expect(refs()).toEqual(["widget:a0/first", "widget:a1/first"]);
    // Installed again: its card is still there.
    service.arrived("a1");
    expect(refs()).toEqual(["widget:a0/first", "widget:a1/first"]);
  });

  test("an app that gets its first card later has it there then", async () => {
    const { list, install, catalogue, refs, service } = start();
    await list();
    install("plain");
    service.carded("plain");
    expect(refs()).toEqual([]);
    catalogue.widgets.push({ id: "plain/new", size: "1x1" });
    service.carded("plain");
    expect([refs(), service.rail()]).toEqual([["widget:plain/new"], ["dashboard:home", "builtin:store", "app:plain"]]);
  });

  test("six at most", async () => {
    const { list, install, refs } = start();
    await list();
    install(...Array.from({ length: 8 }, (_, i) => `a${i}`));
    expect(refs()).toEqual(Array.from({ length: 6 }, (_, i) => `widget:a${i}/first`));
  });

  test("any change of its cards ends it, also taking the last one off; a new name or layout does not", async () => {
    type Items = DashboardView["items"];
    const changes: [string, (items: Items) => unknown][] = [
      ["removed", (i) => i.slice(1)],
      ["all removed", () => []],
      ["added", (i) => [...i, { ref: "widget:a0/second" }]],
      ["resized", (i) => [{ ...i[0]!, h: 3 }, ...i.slice(1)]],
      ["put in another order", (i) => [...i].reverse()],
    ];
    for (const [what, change] of changes) {
      const { list, service, install, home, refs } = start();
      await list();
      install("a0", "a1");
      service.change("home", { title: "Mine", layout: "canvas", items: home().items });
      install("a2");
      expect([what, refs().length, home().fills]).toEqual([what, 3, true]);
      expect(service.change("home", { items: change(home().items) }).fills).toBeUndefined();
      const kept = refs();
      install("a3");
      expect([what, refs()]).toEqual([what, kept]);
    }
  });

  test("Home is put in the rail once: taken off, it stays off, whoever put it there", async () => {
    const one = start();
    await one.list();
    one.install("a0");
    one.service.setRail(["app:a0"]);
    one.install("a1");
    expect(one.service.rail()).toEqual(["app:a0", "app:a1"]);
    expect(one.refs()).toHaveLength(2);
    // Pinned by the person while it was empty, and taken off again.
    const two = start();
    await two.list();
    two.service.setRail(["builtin:store", "dashboard:home"]);
    two.install("a0");
    expect(two.service.rail()).toEqual(["builtin:store", "dashboard:home", "app:a0"]);
    two.service.setRail(["builtin:store"]);
    two.install("a1");
    expect(two.service.rail()).toEqual(["builtin:store", "app:a1"]);
  });

  test("a first card the person or an agent puts there shows Home too, and is the last to come with its place", async () => {
    const { list, install, refs, service } = start();
    await list();
    service.change("home", { items: [{ ref: "component:c1" }] });
    expect(service.rail()).toEqual(["dashboard:home", "builtin:store"]);
    install("a0");
    expect([refs(), service.rail()]).toEqual([["component:c1"], ["dashboard:home", "builtin:store", "app:a0"]]);
  });

  test("how far it is outlives a restart", async () => {
    const db = new Database(":memory:");
    await start(db).list();
    const second = start(db);
    second.install("a0");
    expect([second.refs().length, second.service.rail()[0]]).toEqual([1, "dashboard:home"]);
    second.service.change("home", { items: [] });
    const third = start(db);
    third.install("a0", "a1");
    expect(third.refs()).toEqual([]);
  });
});

/** What an earlier version left in `space.db`: its tables as they were, a Home, and the rail given. */
function kept(rail: readonly string[], items = '[{"id":"a","ref":"widget:todo/today","w":2,"h":2,"x":1,"y":3}]'): Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE dashboards (id TEXT PRIMARY KEY, title TEXT NOT NULL, items TEXT NOT NULL, agent TEXT, layout TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
  db.exec("CREATE TABLE dashboard_rail (pos INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE)");
  db.exec(`INSERT INTO dashboards VALUES ('home', 'Home', '${items}', NULL, 'canvas', 1, 5), ('d2', 'Work', '[]', NULL, NULL, 2, 2)`);
  rail.forEach((ref, i) => db.query("INSERT INTO dashboard_rail VALUES (?, ?)").run(i, ref));
  return db;
}

const NEW = { screens: null, catalogue: { apps: [], widgets: [] }, used: () => false } satisfies World;
const TODO: Catalogue = { apps: ["todo"], widgets: [{ id: "todo/today", size: "2x1" }] };

describe("a new Space", () => {
  test("its rail is the App Store alone: Home is empty, and the person has not met the Director and the Engineer", async () => {
    const { rail, dashboards } = await boards(NEW).list();
    expect(rail).toEqual(["builtin:store"]);
    expect(dashboards).toMatchObject([{ id: "home", items: [], fills: true }]);
  });

  test("it is told of once, as its first dashboards are made; a used one is not", async () => {
    let told = 0;
    const b = boards({ ...NEW, onNew: () => { told++; } });
    await b.list();
    await b.list();
    await boards({ ...NEW, used: () => true, onNew: () => { told++; } }).list();
    expect(told).toBe(1);
  });

  test("the app whose installation comes before the page was ever opened does not make it a used one; another app does", async () => {
    const one = boards({ ...NEW, catalogue: TODO, used: (arriving) => arriving !== "todo" });
    one.service.arrived("todo");
    expect((await one.list()).rail).toEqual(["dashboard:home", "builtin:store", "app:todo"]);
    expect((await one.list()).dashboards[0]!.items.map((i) => i.ref)).toEqual(["widget:todo/today"]);
    const two = boards({ ...NEW, catalogue: { ...TODO, apps: ["calendar", "todo"] } });
    two.service.arrived("todo");
    expect((await two.list()).rail).toEqual(["dashboard:home", "agent:space/director", "agent:space/engineer", "app:calendar", "app:todo"]);
  });
});

describe("a Space that was in use keeps what it had", () => {
  const RAILS: [string, string[]][] = [
    ["the first rail of earlier versions", ["dashboard:home", "agent:space/director", "agent:space/engineer", "app:todo"]],
    ["a rail in the person's own order", ["app:todo", "builtin:tasks", "agent:space/engineer", "dashboard:d2", "dashboard:home"]],
    ["one the Director was taken off", ["dashboard:home", "agent:space/engineer"]],
    ["one Home and both agents were taken off", ["app:todo"]],
    ["an empty one", []],
  ];
  for (const [what, rail] of RAILS)
    test(`${what}: its order, and every card's size and place`, async () => {
      // Also where nothing else would show that it was used.
      for (const world of [{}, NEW]) {
        const { list, service } = boards({ ...world, db: kept(rail) });
        const now = await list();
        expect(now.rail).toEqual(rail);
        expect(now.dashboards.map((d) => [d.id, d.title, d.layout, d.items, d.updatedAt])).toEqual([
          ["home", "Home", "canvas", [{ id: "a", ref: "widget:todo/today", w: 2, h: 2, x: 1, y: 3 }], 5],
          ["d2", "Work", "page", [], 2],
        ]);
        expect(now.dashboards.map((d) => d.fills)).toEqual([undefined, undefined]);
        // A new app joins the rail's end, as before, and nothing else moves.
        service.arrived("calendar");
        const after = await list();
        expect(after.rail).toEqual([...rail, "app:calendar"]);
        expect(after.dashboards).toEqual(now.dashboards);
      }
    });

  test("its Home takes no card by itself, with room or empty, in the rail or not", async () => {
    const catalogue = { apps: ["new"], widgets: [{ id: "new/card", size: "2x1" }] };
    for (const items of [undefined, "[]"])
      for (const rail of [["dashboard:home", "agent:space/director", "agent:space/engineer"], ["app:todo"]]) {
        const { list, service } = boards({ ...NEW, catalogue, db: kept(rail, items) });
        const before = (await list()).dashboards;
        service.arrived("new");
        service.carded("new");
        expect(await list()).toMatchObject({ dashboards: before, rail: [...rail, "app:new"] });
      }
  });

  test("one from before there were dashboards begins as it always did, whatever shows its use: screens, an app, a conversation or an order", async () => {
    const agents = ["dashboard:home", "agent:space/director", "agent:space/engineer"];
    expect((await boards({ ...NEW, screens: SCREENS }).list()).rail).toEqual([...agents, "app:calendar"]);
    expect((await boards({ ...NEW, catalogue: TODO }).list()).rail).toEqual([...agents, "app:todo"]);
    expect((await boards({ ...NEW, used: () => true }).list()).rail).toEqual(agents);
  });
});

describe("the routes", () => {
  test("a new card must exist and gets its size; a card whose app left stays", async () => {
    const { call, list } = boards();
    const s2 = (await list()).dashboards.find((d) => d.title === "Dashboard 3")!;
    const r = await call("PATCH", `/api/dashboards/${s2.id}`, { items: [...s2.items, { ref: "widget:todo/today" }, { ref: "component:c1" }, { ref: "app:mac/notes", w: 2, h: 4 }] });
    expect(r.body.dashboard.items.map((i) => [i.ref, i.w, i.h])).toEqual([["app:gone", 1, 1], ["widget:todo/today", 2, 2], ["component:c1", 2, 2], ["app:mac/notes", 2, 4]]);
    for (const [ref, says] of [["component:nope", "no component nope"], ["widget:nope/x", "no widget"], ["dashboard:zzz", "no dashboard"], ["script:x", "must be widget"], [`dashboard:${s2.id}`, "itself"]] as const) {
      const bad = await call("PATCH", `/api/dashboards/${s2.id}`, { items: [{ ref }] });
      expect([bad.status, bad.body.error]).toEqual([400, expect.stringContaining(says)]);
    }
    expect((await call("PATCH", `/api/dashboards/${s2.id}`, { items: [{ ref: "app:todo", w: 9, h: 1 }] })).status).toBe(400);
  });

  test("a card has a place on the canvas, by quarters; a client that does not send it leaves it", async () => {
    const { call, list } = boards();
    const patch = (items: unknown) => call("PATCH", "/api/dashboards/home", { items });
    const put = (await patch([{ ref: "app:todo", w: 1.5, h: 2.25, x: -2, y: 0.75 }, { ref: "app:calendar" }])).body.dashboard.items;
    expect(put[0]).toMatchObject({ w: 1.5, h: 2.25, x: -2, y: 0.75 });
    expect(put[1]).not.toHaveProperty("x");
    expect((await list()).dashboards[0]!.items).toEqual(put);
    const old = (await patch(put.map(({ id, ref, w, h }) => ({ id, ref, w, h })))).body.dashboard.items;
    expect(old).toEqual(put);
    expect((await patch([{ ...put[0], x: 1, y: 1 }])).body.dashboard.items[0]).toMatchObject({ x: 1, y: 1 });
    for (const bad of [{ x: 1 }, { x: 0.1, y: 0 }, { x: 1001, y: 0 }, { w: 0.25 }, { h: 12.25 }, { w: "2" }]) expect((await patch([{ ref: "app:todo", ...bad }])).status).toBe(400);
  });

  test("a dashboard is a page until its layout is changed, which touches no card; one saved before there were layouts is a page too", async () => {
    const { call, list } = boards();
    const home = (await list()).dashboards[0]!;
    expect(home.layout).toBe("page");
    expect((await call("PATCH", "/api/dashboards/home", { layout: "canvas" })).body.dashboard).toMatchObject({ layout: "canvas", items: home.items });
    expect((await call("PATCH", "/api/dashboards/home", { title: "Today" })).body.dashboard.layout).toBe("canvas");
    expect((await call("PATCH", "/api/dashboards/home", { layout: "wall" })).body.error).toBe("layout must be page or canvas");
    const db = new Database(":memory:");
    db.exec("CREATE TABLE dashboards (id TEXT PRIMARY KEY, title TEXT NOT NULL, items TEXT NOT NULL, agent TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
    db.exec(`INSERT INTO dashboards VALUES ('old', 'Old', '[{"id":"a","ref":"app:todo","w":1,"h":1,"x":-3,"y":2}]', NULL, 1, 1)`);
    expect(new DashboardStore(db).get("old")).toMatchObject({ layout: "page", items: [{ x: -3, y: 2 }] });
  });

  test("a dashboard made from a screen with more cards than one may hold can be tidied, not filled further", async () => {
    const { call, list } = boards({ screens: [{ id: "big", name: "Big", items: Array.from({ length: 70 }, (_, i) => `app:a${i}`) }] });
    const big = (await list()).dashboards.find((d) => d.title === "Big")!;
    expect(big.items).toHaveLength(70);
    expect((await call("PATCH", `/api/dashboards/${big.id}`, { items: [...big.items, { ref: "app:todo" }] })).status).toBe(400);
    expect((await call("PATCH", `/api/dashboards/${big.id}`, { items: big.items.slice(1) })).body.dashboard.items).toHaveLength(69);
  });

  test("a change made on an older copy is refused with the present one", async () => {
    const { call, list } = boards();
    const home = (await list()).dashboards[0]!;
    expect((await call("PATCH", "/api/dashboards/home", { title: "Today", base: home.updatedAt })).status).toBe(200);
    const late = await call("PATCH", "/api/dashboards/home", { items: [], base: home.updatedAt });
    expect(late.status).toBe(409);
    expect(late.body.dashboard).toMatchObject({ title: "Today", items: home.items });
  });

  test("Home stays; a deleted dashboard leaves the rail and the dashboards that link to it", async () => {
    const { call, list } = boards();
    await list();
    expect((await call("DELETE", "/api/dashboards/home")).status).toBe(409);
    const trip = (await call("POST", "/api/dashboards", { title: " Kyoto  trip " })).body.dashboard;
    expect(trip.title).toBe("Kyoto trip");
    await call("PATCH", "/api/dashboards/home", { items: [{ ref: `dashboard:${trip.id}` }] });
    await call("PUT", "/api/dashboards/rail", { refs: ["dashboard:home", `dashboard:${trip.id}`, "builtin:tasks"] });
    expect((await call("DELETE", `/api/dashboards/${trip.id}`)).status).toBe(200);
    const after = await list();
    expect(after.rail).toEqual(["dashboard:home", "builtin:tasks"]);
    expect(after.dashboards[0]!.items).toEqual([]);
    // Another window that still has the old rail moves an entry.
    expect((await call<{ rail: string[] }>("PUT", "/api/dashboards/rail", { refs: ["builtin:tasks", `dashboard:${trip.id}`, "dashboard:home"] })).body.rail).toEqual(["builtin:tasks", "dashboard:home"]);
  });

  test("an app that was just installed joins the end of the rail, once", async () => {
    const { service, list } = boards();
    const before = (await list()).rail;
    service.arrived("pomodoro");
    service.arrived("pomodoro");
    expect((await list()).rail).toEqual([...before, "app:pomodoro"]);
  });

  test("a turn makes and changes dashboards, deletes only its agent's, and leaves the rail alone; an ended turn and another token are refused", async () => {
    const { call, list } = boards();
    const made = (await call("POST", "/api/dashboards", { title: "Week" }, "srt_dir")).body.dashboard;
    expect(made).not.toHaveProperty("agent");
    expect((await call("PATCH", "/api/dashboards/home", { title: "Mine" }, "srt_other")).status).toBe(200);
    expect((await call("DELETE", `/api/dashboards/${made.id}`, undefined, "srt_other")).status).toBe(403);
    expect((await call("DELETE", `/api/dashboards/${made.id}`, undefined, "srt_dir")).status).toBe(200);
    expect((await call("PUT", "/api/dashboards/rail", { refs: [] }, "srt_dir")).status).toBe(403);
    expect((await call("GET", "/api/dashboards", undefined, "srt_old")).status).toBe(401);
    expect((await call("GET", "/api/dashboards", undefined, "app-token")).status).toBe(403);
    expect((await list()).rail).toContain("dashboard:home");
  });

  test("the watch tells a change and lets go when the page leaves", async () => {
    const { service, routes, call } = boards();
    const req = Object.assign(new Request("http://space.test/api/dashboards/watch"), { params: {} });
    const res = await routes["/api/dashboards/watch"]!.GET!(req);
    const reader = res.body!.getReader();
    const text = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await text()).toBe(": watching\n\n");
    await call("PATCH", "/api/dashboards/home", { title: "Now" });
    expect(await text()).toBe('data: {"type":"dashboards"}\n\n');
    await reader.cancel();
    const after: BoardNews[] = [];
    service.watch((x) => after.push(x));
    service.tell({ type: "dashboards" });
    expect(after).toHaveLength(1);
  });
});
