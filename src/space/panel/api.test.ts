import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkDirectory } from "../host-fs.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { workspacePaths } from "../workspace.ts";
import { createPanelRoutes } from "./api.ts";
import { HealthProbe } from "./health.ts";
import { LayoutStore } from "./layout.ts";
import { AppRegistry } from "./registry.ts";
import { WidgetFeed, type WidgetView } from "./widgets.ts";
import { SESSION_COOKIE, composeRoutes, gateRoutes } from "../auth/gate.ts";
import { AuthService } from "../auth/service.ts";
import { AuthStore } from "../auth/store.ts";

let server: ReturnType<typeof Bun.serve>;
let panelOpts: Parameters<typeof createPanelRoutes>[0];
let base = "";
let home = "";
const registry = new AppRegistry();
const removed: string[] = [];
const stopCalls: string[] = [];
/** Task runs the fake scheduler reports as in flight, per app. */
const running: Record<string, string[]> = {};
/** Apps a connected Space shares, as the catalogue cache reports them; empty outside the test that fills it. */
let shared: { id: string; url?: string }[] = [];

// Loopback calls the panel makes (health, widget sources) are answered here.
/** Actions the fake widget source received. */
const widgetPosts: unknown[] = [];
let widgetReads = 0;
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/healthz")) return new Response("ok");
  if (url.endsWith("/api/widget") && init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { action: string };
    widgetPosts.push(body);
    return body.action === "fail" ? Response.json({ ok: false, error: "the list is locked" }, { status: 500 }) : Response.json({ ok: true, message: { en: "Done" } });
  }
  if (url.endsWith("/api/widget")) {
    widgetReads++;
    return Response.json({
      ok: true,
      items: [{ text: "First", url: "https://notes.example.com/1", time: "2026-09-04T09:00:00Z", extra: 1 }],
      asOf: "2026-09-04T09:00:00Z",
      staleAfter: 600,
      blocks: [
        { type: "metric", label: "Notes", value: 12, url: "/?filter=today" },
        { type: "metric", label: "Bad link", value: 1, url: "javascript:alert(1)" },
        { type: "tanks", label: "Tanks", tanks: [{ label: "a", value: 1, max: 2, url: "/?a=1" }, { label: "b", value: 1, max: 2, url: "javascript:alert(1)" }] },
        { type: "nope", label: "x" },
      ],
      actions: [{ id: "rerun", kind: "button", label: "Run" }, { id: "fail", kind: "button", label: "Fail" }],
    });
  }
  if (url.endsWith("/api/broken")) return Response.json({ ok: false, error: "db locked" });
  if (url.endsWith("/board?theme=dark")) return new Response("<html>board dark</html>", { headers: { "content-type": "text/html" } });
  if (url.endsWith("/board?theme=light&lang=zh")) return new Response("<html>board zh</html>", { headers: { "content-type": "text/html" } });
  return new Response("<html><head><meta name=\"theme-color\" content=\"#123456\"></head></html>", { headers: { "content-type": "text/html" } });
}) as typeof fetch;
const health = new HealthProbe({ fetch: fakeFetch });

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "space-panel-"));
  const ws = workspacePaths(home);
  await mkdir(join(ws.apps, "notes", "agents"), { recursive: true });
  await writeFile(
    join(ws.apps, "notes", "space.yaml"),
    `spec: 1
name: notes
title: Notes
description: Personal notes.
icon: icon.svg
url: https://notes.example.com
service: { command: bun src/index.ts, port: 8712, health: /healthz }
agents:
  - { name: librarian, title: Librarian, prompt: agents/librarian.md, tools: [Read] }
widgets:
  - { name: recent, title: Notes · Recent, source: /api/widget, link: /#recent, size: 2x1 }
  - { name: broken, source: /api/broken }
  - { name: board, kind: embed, source: /board }
`,
  );
  await writeFile(join(ws.apps, "notes", "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  await writeFile(join(ws.apps, "notes", "agents", "librarian.md"), "You are the librarian.");
  await mkdir(join(ws.apps, "notes", ".git"), { recursive: true });
  await mkdir(join(ws.apps, "docs"), { recursive: true });
  await writeFile(join(ws.apps, "docs", "space.yaml"), "name: docs\ntitle: Docs\nicon: '📚'\nurl: https://docs.example.com\nwidgets:\n  - { name: w, source: /api/widget }\n");
  await mkdir(join(ws.apps, "old"), { recursive: true });
  await writeFile(join(ws.apps, "old", "space.yaml"), "name: old\nstatus: archived\n");
  // A service with no page: a row under Services, no tile.
  await mkdir(join(ws.apps, "feed", ".git"), { recursive: true });
  await writeFile(join(ws.apps, "feed", "space.yaml"), "name: feed\ntitle: Feed\nicon: '📡'\nservice: { command: bun src/server.ts, port: 8713, health: /healthz }\n");
  for (const n of ["notes", "docs", "old", "feed"]) await registry.set(await loadManifest(join(ws.apps, n)));

  const db = new Database(":memory:");
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    routes: createPanelRoutes(panelOpts = {
      ws,
      registry,
      layout: new LayoutStore(db),
      widgets: new WidgetFeed(registry, { fetch: fakeFetch }),
      health,
      onCreate: async (dir) => {
        await registry.set(await loadManifest(dir));
      },
      onRemove: async (app) => {
        removed.push(app);
      },
      runningTasks: (app) => running[app] ?? [],
      sharedApps: (hidden) =>
        shared.map((a) => ({ ...a, name: a.id.split("/")[1]!, peer: "david", connection: "c1", stale: false, title: a.id, icon: "", status: "active" as const, manifestOnly: false, hidden: hidden.has(a.id), agents: [], widgets: [] })),
      stopService: async (app) => {
        stopCalls.push(app);
        return app === "stubborn" ? { ok: false, error: "exit 1: unit not found" } : { ok: true };
      },
      resolveLink: async (link) => ({ name: "resolved-app", title: "Resolved", icon: "🔗", description: `from ${link}`, url: "" }),
      fetch: fakeFetch,
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;
const call = (path: string, init?: RequestInit) => fetch(base + path, init).then(async (r) => ({ status: r.status, body: (await r.json()) as Body }));
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("panel api", () => {
  test("lists visible apps with health, agents and widgets; archived apps stay out", async () => {
    // The first list does not wait for the probes: health is "unknown" until they answer.
    const cold = await call("/api/apps");
    expect(cold.status).toBe(200);
    expect(cold.body.apps[1]).toMatchObject({ name: "notes", service: { port: 8712, health: "unknown" } });
    await health.settle();
    const r = await call("/api/apps");
    expect(r.body.apps.map((a: Body) => a.name)).toEqual(["docs", "notes"]);
    const notes = r.body.apps[1];
    expect(notes).toMatchObject({ title: "Notes", icon: "/api/apps/notes/icon", url: "https://notes.example.com", manifestOnly: false, hidden: false, service: { port: 8712, health: "ok" } });
    expect(notes.agents[0]).toMatchObject({ id: "notes/librarian", title: "Librarian", avatar: "/api/apps/notes/icon" });
    expect(notes.widgets[0]).toMatchObject({ id: "notes/recent", link: "https://notes.example.com/#recent", size: "2x1" });
    expect(r.body.apps[0]).toMatchObject({ name: "docs", icon: "📚", manifestOnly: true });
    expect(JSON.stringify(r.body)).not.toContain("8712/api");
    expect((await call("/api/apps?all=1")).body.apps.map((a: Body) => a.name)).toEqual(["docs", "feed", "notes", "old"]);
  });

  test("apps without a url have no tile; every service is listed with its health", async () => {
    expect((await call("/api/apps/feed")).body.app).toMatchObject({ name: "feed", hidden: false, service: { port: 8713, health: "ok" } });
    expect((await call("/api/apps/feed")).body.app).not.toHaveProperty("url");
    const r = await call("/api/services");
    expect(r.status).toBe(200);
    expect(r.body.services).toEqual([
      { app: "feed", title: "Feed", icon: "📡", port: 8713, health: "ok", status: "active", hidden: false },
      { app: "notes", title: "Notes", icon: "/api/apps/notes/icon", port: 8712, health: "ok", status: "active", hidden: false },
    ]);
  });

  test("serves icons and avatars from the app directory only", async () => {
    const icon = await fetch(`${base}/api/apps/notes/icon`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toContain("svg");
    // Shown again at once, and read again behind it: its address does not say when it changes.
    expect(icon.headers.get("cache-control")).toContain("stale-while-revalidate");
    expect((await fetch(`${base}/api/agents/notes/librarian/avatar`)).status).toBe(200);
    const own = await fetch(`${base}/api/agents/space/engineer/avatar`);
    expect([own.status, own.headers.get("content-type")]).toEqual([200, "image/svg+xml"]);
    expect((await call("/api/apps/docs/icon")).status).toBe(404);
    expect((await call("/api/apps/nope/icon")).status).toBe(404);
  });

  test("layout: order and hidden set are stored and applied", async () => {
    const put = await call("/api/panel/layout", jsonInit("PUT", { order: { apps: ["notes", "docs"] }, hidden: ["docs"] }));
    expect(put.body.layout).toEqual({ order: { apps: ["notes", "docs"], agents: [], widgets: [] }, hidden: ["docs"], sizes: {}, hiddenWidgets: [], screens: null, frames: {}, widgetAlign: "start" });
    expect((await call("/api/apps")).body.apps.map((a: Body) => a.name)).toEqual(["notes"]);
    expect((await call("/api/apps?all=1")).body.apps.map((a: Body) => a.name)).toEqual(["notes", "docs", "feed", "old"]);
    const unhide = await call("/api/apps/docs", jsonInit("PATCH", { hidden: false }));
    expect(unhide.body.app.hidden).toBe(false);
    expect((await call("/api/apps/docs", jsonInit("PATCH", { hidden: "yes" }))).status).toBe(400);
    expect((await call("/api/panel/layout", jsonInit("PUT", { order: { apps: "x" } }))).status).toBe(400);
  });

  test("layout: screens are stored home first and survive a reload; malformed lists are refused", async () => {
    expect((await call("/api/panel/layout")).body.layout.screens).toBeNull();
    const put = await call(
      "/api/panel/layout",
      jsonInit("PUT", { screens: [{ id: "s1", name: " Work ", items: ["app:notes", "app:notes", "widget:notes/recent"] }, { id: "home", name: "", items: ["builtin:settings"] }] }),
    );
    expect(put.status).toBe(200);
    const want = [
      { id: "home", name: "", items: ["builtin:settings"] },
      { id: "s1", name: "Work", items: ["app:notes", "widget:notes/recent"] },
    ];
    expect(put.body.layout.screens).toEqual(want);
    expect((await call("/api/panel/layout")).body.layout.screens).toEqual(want);
    // Without a home screen one is added in front.
    const noHome = await call("/api/panel/layout", jsonInit("PUT", { screens: [{ id: "s2", name: "x", items: [] }] }));
    expect(noHome.body.layout.screens.map((s: Body) => s.id)).toEqual(["home", "s2"]);
    expect((await call("/api/panel/layout", jsonInit("PUT", { screens: "x" }))).status).toBe(400);
    expect((await call("/api/panel/layout", jsonInit("PUT", { screens: [{ id: "a b", items: [] }] }))).status).toBe(400);
    expect((await call("/api/panel/layout", jsonInit("PUT", { screens: [{ id: "a" }, { id: "a" }] }))).status).toBe(400);
    expect((await call("/api/panel/layout", jsonInit("PUT", { screens: [{ id: "a", items: "x" }] }))).status).toBe(400);
  });

  test("layout: a widget size chosen on the panel overrides the manifest's until cleared", async () => {
    const sized = await call("/api/panel/layout", jsonInit("PUT", { sizes: { "notes/recent": "1x2" } }));
    expect(sized.body.layout.sizes).toEqual({ "notes/recent": "1x2" });
    expect((await call("/api/widgets")).body.widgets.find((w: Body) => w.id === "notes/recent").size).toBe("1x2");
    expect((await call("/api/panel/layout", jsonInit("PUT", { sizes: { "notes/recent": "3x3" } }))).status).toBe(400);
    expect((await call("/api/panel/layout", jsonInit("PUT", { sizes: ["1x1"] }))).status).toBe(400);
    const cleared = await call("/api/panel/layout", jsonInit("PUT", { sizes: { "notes/recent": null } }));
    expect(cleared.body.layout.sizes).toEqual({});
    expect((await call("/api/widgets")).body.widgets.find((w: Body) => w.id === "notes/recent").size).toBe("2x1");
  });

  test("layout: a frame stored on the panel rides on the widget views, the list and the action answer", async () => {
    try {
      const put = await call("/api/panel/layout", jsonInit("PUT", { frames: { "notes/recent": { w: 0.4, h: 360 } }, sizes: { "notes/recent": "1x1" }, widgetAlign: "center" }));
      expect(put.body.layout).toMatchObject({ frames: { "notes/recent": { w: 0.4, h: 360 } }, sizes: { "notes/recent": "1x1" }, widgetAlign: "center" });
      const listed = (await call("/api/widgets")).body.widgets;
      expect(listed.find((w: Body) => w.id === "notes/recent")).toMatchObject({ size: "1x1", frame: { w: 0.4, h: 360 } });
      expect(listed.find((w: Body) => w.id === "docs/w")).not.toHaveProperty("frame");
      const fresh = await call("/api/widgets/notes/recent/refresh", { method: "POST" });
      expect(fresh.body.widget).toMatchObject({ id: "notes/recent", size: "1x1", frame: { w: 0.4, h: 360 } });
      expect((await call("/api/panel/layout", jsonInit("PUT", { frames: { "notes/recent": { w: 2, h: 360 } } }))).status).toBe(400);
      expect((await call("/api/panel/layout", jsonInit("PUT", { widgetAlign: "end" }))).status).toBe(400);
    } finally {
      await call("/api/panel/layout", jsonInit("PUT", { frames: { "notes/recent": null }, sizes: { "notes/recent": null }, widgetAlign: "start" }));
    }
    expect((await call("/api/widgets")).body.widgets.find((w: Body) => w.id === "notes/recent")).not.toHaveProperty("frame");
  });

  test("layout: a widget removed on the panel stays removed until shown again, and its app stays", async () => {
    const removed = await call("/api/panel/layout", jsonInit("PUT", { hiddenWidgets: { "notes/recent": true } }));
    expect(removed.body.layout.hiddenWidgets).toEqual(["notes/recent"]);
    const after = (await call("/api/widgets")).body;
    expect(after.widgets.some((w: Body) => w.id === "notes/recent")).toBe(false);
    expect(after.hidden).toEqual(["notes/recent"]);
    expect((await call("/api/apps")).body.apps.map((a: Body) => a.name)).toContain("notes");
    expect((await call("/api/panel/layout", jsonInit("PUT", { hiddenWidgets: { "notes/recent": 1 } }))).status).toBe(400);
    const shown = await call("/api/panel/layout", jsonInit("PUT", { hiddenWidgets: { "notes/recent": false } }));
    expect(shown.body.layout.hiddenWidgets).toEqual([]);
    expect((await call("/api/widgets")).body.widgets.some((w: Body) => w.id === "notes/recent")).toBe(true);
  });

  test("widgets: cached payloads, honest errors, embed proxied with the theme", async () => {
    const r = await call("/api/widgets");
    expect(r.body.widgets.map((w: Body) => w.id)).toEqual(["docs/w", "notes/board", "notes/broken", "notes/recent"]);
    const byId = Object.fromEntries(r.body.widgets.map((w: Body) => [w.id, w]));
    expect(byId["notes/recent"]).toMatchObject({ ok: true, items: [{ text: "First", url: "https://notes.example.com/1", time: "2026-09-04T09:00:00Z" }], link: "https://notes.example.com/#recent" });
    expect(byId["notes/recent"].items[0]).not.toHaveProperty("extra");
    // Blocks pass validated, their links resolved against the app's URL and limited to http(s).
    expect(byId["notes/recent"]).toMatchObject({
      asOf: "2026-09-04T09:00:00Z",
      staleAfterMs: 600_000,
      blocks: [
        { type: "metric", label: "Notes", value: 12, url: "https://notes.example.com/?filter=today" },
        { type: "metric", label: "Bad link", value: 1 },
        { type: "tanks", label: "Tanks", tanks: [{ label: "a", value: 1, max: 2, url: "https://notes.example.com/?a=1" }, { label: "b", value: 1, max: 2 }] },
      ],
    });
    expect(byId["notes/recent"].blocks[1]).not.toHaveProperty("url");
    expect(byId["notes/recent"].blocks[2].tanks[1]).not.toHaveProperty("url");
    expect(byId["notes/broken"]).toMatchObject({ ok: false, error: "db locked" });
    expect(byId["docs/w"]).toMatchObject({ ok: false, error: expect.stringContaining("no service") });
    expect(byId["notes/board"]).toMatchObject({ kind: "embed", ok: true });
    const embed = await fetch(`${base}/api/widgets/notes/board/embed?theme=dark`);
    expect(await embed.text()).toBe("<html>board dark</html>");
    // The app's HTML is on the panel's origin: sandboxed even when the address is opened directly.
    expect(embed.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
    expect(await (await fetch(`${base}/api/widgets/notes/board/embed?lang=zh`)).text()).toBe("<html>board zh</html>");
    // A language that is not a tag is dropped, so the page gets only theme (and the fake answers its default).
    expect(await (await fetch(`${base}/api/widgets/notes/board/embed?theme=dark&lang=../x`)).text()).toBe("<html>board dark</html>");
    expect((await call("/api/widgets/notes/recent/embed")).status).toBe(404);
  });

  test("widget actions and refresh: a declared action reaches the source, the fresh card comes back", async () => {
    await call("/api/panel/layout", jsonInit("PUT", { sizes: { "notes/recent": "2x2" } }));
    try {
      const before = widgetReads;
      const done = await call("/api/widgets/notes/recent/action", jsonInit("POST", { action: "rerun", value: "x" }));
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ ok: true, message: { en: "Done" }, widget: { id: "notes/recent", ok: true, size: "2x2", actions: [{ id: "rerun" }, { id: "fail" }] } });
      expect(widgetPosts.at(-1)).toEqual({ action: "rerun" });
      expect(widgetReads).toBeGreaterThan(before);
      const failed = await call("/api/widgets/notes/recent/action", jsonInit("POST", { action: "fail" }));
      expect(failed).toEqual({ status: 502, body: { ok: false, error: "the list is locked" } });
      const posts = widgetPosts.length;
      expect((await call("/api/widgets/notes/recent/action", jsonInit("POST", { action: "rm -rf" }))).status).toBe(400);
      expect((await call("/api/widgets/notes/recent/action", { method: "POST", body: "nope" })).status).toBe(400);
      expect((await call("/api/widgets/notes/board/action", jsonInit("POST", { action: "rerun" }))).status).toBe(404);
      expect((await call("/api/widgets/ghost/w/action", jsonInit("POST", { action: "rerun" }))).status).toBe(404);
      expect(widgetPosts.length).toBe(posts);
      const reads = widgetReads;
      const fresh = await call("/api/widgets/notes/recent/refresh", { method: "POST" });
      expect(fresh.body).toMatchObject({ ok: true, widget: { id: "notes/recent", size: "2x2" } });
      expect(widgetReads).toBe(reads + 1);
      expect((await call("/api/widgets/notes/board/refresh", { method: "POST" })).status).toBe(404);
    } finally {
      await call("/api/panel/layout", jsonInit("PUT", { sizes: { "notes/recent": null } }));
    }
  });

  test("a tick and a refresh of a widget an agent made are the store's, with the operator's size", async () => {
    const acted: unknown[] = [];
    const view: WidgetView = { id: "space/made-ab12cd34", app: "space", name: "made-ab12cd34", title: "Shopping", icon: "x", link: "", kind: "items", size: "1x1", refreshMs: 60_000, ok: true, items: [] };
    const routes = createPanelRoutes({ ...panelOpts, ownWidgets: async () => [view], madeWidgets: { act: async (_req, id, action) => (acted.push([id, action]), action === "milk" ? { ok: true, widget: view } : { ok: false, status: 403, error: "only the person ticks a check" }), refresh: () => ({ ok: true, widget: view }) } });
    const post = (path: "action" | "refresh", name: string, body = "{}") =>
      (routes[`/api/widgets/:app/:name/${path}`] as Record<string, (r: Request) => Promise<Response>>).POST!(Object.assign(new Request("http://127.0.0.1/", { method: "POST", body }), { params: { app: "space", name } }));
    await call("/api/panel/layout", jsonInit("PUT", { sizes: { [view.id]: "2x2" } }));
    try {
      expect(await (await post("action", "made-ab12cd34", JSON.stringify({ action: "milk" }))).json()).toMatchObject({ ok: true, widget: { id: view.id, size: "2x2" } });
      expect((await post("action", "made-ab12cd34", JSON.stringify({ action: "x" }))).status).toBe(403);
      expect(await (await post("refresh", "made-ab12cd34")).json()).toMatchObject({ ok: true, widget: { size: "2x2" } });
      expect((await post("action", "work", JSON.stringify({ action: "x" }))).status).toBe(404);
      expect(acted).toEqual([["ab12cd34", "milk"], ["ab12cd34", "x"]]);
    } finally {
      await call("/api/panel/layout", jsonInit("PUT", { sizes: { [view.id]: null } }));
    }
  });

  test("widget actions and refresh are operator routes: no session or an app token is refused", async () => {
    const auth = new AuthService(new AuthStore(new Database(":memory:")), { hashCost: { memoryCost: 1024, timeCost: 1 } });
    await auth.init("correct horse");
    const login = await auth.login("correct horse", { client: "t" });
    if (!login.ok) throw new Error("login failed");
    // The panel's table is composed as an owner table in src/index.ts, with no override for these keys.
    const { routes, policies } = composeRoutes([["owner", createPanelRoutes(panelOpts)]]);
    const gated = gateRoutes(routes, policies, { mode: "builtin", auth, operatorToken: "op", isAppCredential: async (t) => t === "app-t" });
    const posts = widgetPosts.length;
    for (const path of ["/api/widgets/:app/:name/action", "/api/widgets/:app/:name/refresh"]) {
      expect(policies.get(path)).toBe("owner");
      const h = (gated[path] as Record<string, (r: Request) => Promise<Response>>).POST!;
      const req = (headers: Record<string, string>) => Object.assign(new Request(`http://127.0.0.1/${path.replace(":app", "notes").replace(":name", "recent")}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ action: "rerun" }) }), { params: { app: "notes", name: "recent" } });
      expect((await h(req({}))).status).toBe(401);
      expect((await h(req({ authorization: "Bearer app-t" }))).status).toBe(401);
      expect((await h(req({ authorization: "Bearer op" }))).status).toBe(200);
      expect((await h(req({ cookie: `${SESSION_COOKIE}=${login.token}` }))).status).toBe(200);
    }
    expect(widgetPosts.length).toBe(posts + 2);
  });

  test("creates a manifest-only app from a link or fields, deletes only those", async () => {
    const fromLink = await call("/api/apps", jsonInit("POST", { link: "https://example.com/tool" }));
    expect(fromLink.status).toBe(201);
    expect(fromLink.body.app).toMatchObject({ name: "resolved-app", title: "Resolved", icon: "🔗", url: "https://example.com/tool", manifestOnly: true });
    expect(await Bun.file(join(home, "apps", "resolved-app", "space.yaml")).text()).toContain('url: "https://example.com/tool"');
    expect((await call("/api/apps", jsonInit("POST", { link: "https://example.com/tool" }))).status).toBe(409);

    const byHand = await call("/api/apps", jsonInit("POST", { name: "Hand-Made", title: "Hand", url: "https://h.example.com" }));
    expect(byHand.status).toBe(201);
    expect(byHand.body.app.name).toBe("hand-made");
    expect((await call("/api/apps", jsonInit("POST", { name: "bad name" }))).status).toBe(400);
    expect((await call("/api/apps", jsonInit("POST", { name: "x", icon: "icon.svg" }))).status).toBe(400);

    const del = await call("/api/apps/hand-made", { method: "DELETE" });
    expect(del.body).toMatchObject({ ok: true, app: "hand-made", stopped: "none", dir: { kind: "deleted" }, data: join(home, "data", "hand-made") });
    expect(removed).toEqual(["hand-made"]);
    expect(await Bun.file(join(home, "apps", "hand-made", "space.yaml")).exists()).toBe(false);
    expect((await call("/api/apps/hand-made")).status).toBe(404);
  });

  test("uninstalls a code app: the service is stopped, the checkout moves to trash, the app is forgotten", async () => {
    const apps = join(home, "apps");
    await mkdir(join(apps, "leaving", ".git"), { recursive: true });
    await writeFile(join(apps, "leaving", "space.yaml"), "name: leaving\ntitle: Leaving\nurl: https://l.example.com\nservice: { command: bun x.ts, port: 8790 }\n");
    await writeFile(join(apps, "leaving", "keep-me.txt"), "code");
    await registry.set(await loadManifest(join(apps, "leaving")));
    // A symlinked checkout (the deployment layout; a junction on Windows): the link goes, the target stays.
    await mkdir(join(home, "checkouts", "linked", ".git"), { recursive: true });
    await writeFile(join(home, "checkouts", "linked", "space.yaml"), "name: linked\ntitle: Linked\nurl: https://k.example.com\n");
    await linkDirectory(join(home, "checkouts", "linked"), join(apps, "linked"));
    await registry.set(await loadManifest(join(apps, "linked")));
    // A service whose stop command fails: nothing changes.
    await mkdir(join(apps, "stubborn", ".git"), { recursive: true });
    await writeFile(join(apps, "stubborn", "space.yaml"), "name: stubborn\nservice: { command: bun x.ts, port: 8791 }\n");
    await registry.set(await loadManifest(join(apps, "stubborn")));
    removed.length = 0;
    stopCalls.length = 0;

    const moved = await call("/api/apps/leaving", { method: "DELETE" });
    expect(moved.body).toMatchObject({ ok: true, stopped: "ok", dir: { kind: "moved" } });
    expect(stopCalls).toEqual(["leaving"]);
    expect(moved.body.dir.to.startsWith(join(home, "trash", "leaving-"))).toBe(true);
    expect(await Bun.file(join(moved.body.dir.to, "keep-me.txt")).text()).toBe("code");
    expect(await Bun.file(join(apps, "leaving", "space.yaml")).exists()).toBe(false);
    expect((await call("/api/apps/leaving")).status).toBe(404);

    const unlinked = await call("/api/apps/linked", { method: "DELETE" });
    expect(unlinked.body).toMatchObject({ ok: true, stopped: "none", dir: { kind: "unlinked" } });
    expect((await readdir(apps)).includes("linked")).toBe(false);
    expect(await Bun.file(join(home, "checkouts", "linked", "space.yaml")).exists()).toBe(true);
    expect(removed).toEqual(["leaving", "linked"]);

    const failed = await call("/api/apps/stubborn", { method: "DELETE" });
    expect(failed.status).toBe(502);
    expect(failed.body.error).toContain("unit not found");
    expect(registry.get("stubborn")).toBeDefined();
    expect(await Bun.file(join(apps, "stubborn", "space.yaml")).exists()).toBe(true);
    expect(removed).toEqual(["leaving", "linked"]);
  });

  test("uninstall waits for a running task unless it is forced", async () => {
    const apps = join(home, "apps");
    await mkdir(join(apps, "busy"), { recursive: true });
    await writeFile(join(apps, "busy", "space.yaml"), "name: busy\ntitle: Busy\nurl: https://busy.example.com\n");
    await registry.set(await loadManifest(join(apps, "busy")));
    running.busy = ["digest", "sync"];

    const refused = await call("/api/apps/busy", { method: "DELETE" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("digest, sync");
    expect(registry.get("busy")).toBeDefined();
    expect(await Bun.file(join(apps, "busy", "space.yaml")).exists()).toBe(true);

    const forced = await call("/api/apps/busy?force=1", { method: "DELETE" });
    expect(forced.body).toMatchObject({ ok: true, app: "busy" });
    expect(registry.get("busy")).toBeUndefined();
    delete running.busy;
  });
});

test("GET /api/apps lists apps a connected Space shares, unless a local app has the id or they are hidden", async () => {
  shared = [{ id: "david/voice-chat", url: "/_space/connections/c1/apps/voice-chat" }, { id: "david/nightly" }, { id: "notes", url: "/_space/connections/c1/apps/notes" }];
  try {
    const grid = (await call("/api/apps")).body.apps as Body[];
    expect(grid.find((a) => a.id === "david/voice-chat")).toMatchObject({ peer: "david", connection: "c1", url: "/_space/connections/c1/apps/voice-chat" });
    // No page, so nothing to open from the grid; the full list still has it.
    expect(grid.some((a) => a.id === "david/nightly")).toBe(false);
    expect(grid.filter((a) => a.id === "notes").map((a) => a.connection)).toEqual([undefined]);
    expect(((await call("/api/apps?all=1")).body.apps as Body[]).some((a) => a.id === "david/nightly")).toBe(true);

    await call("/api/panel/layout", jsonInit("PUT", { hidden: ["david/voice-chat"] }));
    expect(((await call("/api/apps")).body.apps as Body[]).some((a) => a.id === "david/voice-chat")).toBe(false);
  } finally {
    shared = [];
    await call("/api/panel/layout", jsonInit("PUT", { hidden: [] }));
  }
});
