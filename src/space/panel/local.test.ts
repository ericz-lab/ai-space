import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEnvOverrides, loopbackUrl } from "../router/app-url.ts";
import { personsClient } from "../auth/caller.ts";
import { type AuthMode, SESSION_COOKIE, composeRoutes, gateRoutes } from "../auth/gate.ts";
import { AuthService } from "../auth/service.ts";
import { AuthStore } from "../auth/store.ts";
import { localViewer } from "../auth/hosts.ts";
import type { PeerHub } from "../peers/hub.ts";
import { mergeApps } from "../peers/merge.ts";
import { createPeerServeRoutes } from "../peers/serve.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { workspacePaths } from "../workspace.ts";
import { localOpenFor } from "../assistant/direct-session.ts";
import { createPanelRoutes } from "./api.ts";
import { HealthProbe } from "./health.ts";
import { LayoutStore } from "./layout.ts";
import { PetFeed } from "./pets.ts";
import { AppRegistry } from "./registry.ts";
import type { AppView } from "./view.ts";
import { WidgetFeed } from "./widgets.ts";

// A viewer at the app's own machine opens it on loopback (docs/router.md#a-viewer-on-this-machine).

const DOMAIN = "example.com";
const fakeFetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/api/widget")) return Response.json({ ok: true, items: [{ text: "One", url: "/n/1" }, { text: "Elsewhere", url: "https://other.example.org/x" }], blocks: [{ type: "metric", label: "N", value: 1, url: "/?f=1" }] });
  if (url.endsWith("/api/mood")) return Response.json({ ok: true, animation: "idle", link: "/today" });
  return new Response("ok");
}) as typeof fetch;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;
type H = (req: Request & { params: Record<string, string> }, server?: unknown) => Response | Promise<Response | undefined> | undefined;
const loopback = { requestIP: () => ({ address: "127.0.0.1" }) };
const viaTunnel = { "x-forwarded-for": "203.0.113.9" };

/** A person's client as index.ts tells it, with no device. */
const client = (r: Request) => personsClient(r, { isDevice: () => false });

/** One registry and one panel per switch setting and client test; the peer is a stub hub with one app. */
async function panel(on: boolean, isClient = client, direct?: { origins: () => Map<string, string>; space: string; open?: (app: string) => string | undefined; site?: (app: string) => string | undefined }, handoff?: "ticket" | "trusted", mesh?: { site: (app: string) => string | undefined; space: string }) {
  const home = await mkdtemp(join(tmpdir(), "space-local-"));
  const ws = workspacePaths(home);
  const registry = new AppRegistry();
  const write = async (name: string, yaml: string) => {
    await mkdir(join(ws.apps, name), { recursive: true });
    await writeFile(join(ws.apps, name, "space.yaml"), yaml);
    return loadManifest(join(ws.apps, name));
  };
  const env = { SPACE_APP_URL_USAGE: "https://usage.hub.example.net/" };
  const register = async (name: string, yaml: string) => {
    const m = await write(name, yaml);
    const localUrl = loopbackUrl(m, env, { domain: DOMAIN });
    const localOpen = localOpenFor(m, localUrl, handoff);
    await registry.set(applyEnvOverrides(m, env, { domain: DOMAIN }), { localUrl, ...(localOpen ? { localOpen } : {}) });
  };
  await register("notes", "name: notes\nurl: /docs\nservice: { command: x, port: 8712 }\nwidgets:\n  - { name: recent, source: /api/widget, link: /#recent }\npets:\n  - { name: cat, sheet: /a.png, grid: 1x2, animations: { walk: { row: 0, frames: 1, ms: 500 }, idle: { row: 1, frames: 1, ms: 500 } }, rest: idle, mood: /api/mood }\n");
  await register("usage", "name: usage\nurl: /\nservice: { command: x, port: 8720 }\n");
  await register("site", "name: site\nurl: https://site.example.org/\nservice: { command: x, port: 8730 }\n");
  // An app with an assistant; its widget only where a test looks at it (the other tests read the first widget).
  await register("board", `name: board\nurl: /b?lang={lang}\nservice: { command: x, port: 8740 }\nagents: [{ name: analyst }]\nassistant: { agent: analyst }\n${handoff ? "widgets:\n  - { name: recent, source: /api/widget, link: /#recent }\n" : ""}`);
  const peerApp = { id: "david/notes", name: "notes", peer: "david", title: "Notes", icon: "", url: "https://notes.david.example.net/docs", status: "active", manifestOnly: false, hidden: false, agents: [], widgets: [] } as AppView;
  const peers = { apps: () => [peerApp], widgets: () => [], services: () => [], status: () => [], agents: () => [] } as unknown as PeerHub;
  const routes = createPanelRoutes({
    ws, registry, layout: new LayoutStore(new Database(":memory:")), widgets: new WidgetFeed(registry, { fetch: fakeFetch }), pets: new PetFeed(registry, { fetch: fakeFetch }),
    health: new HealthProbe({ fetch: fakeFetch }), onCreate: async () => {}, onRemove: async () => {}, fetch: fakeFetch, peers,
    localViewer: (req, server) => localViewer(req, server, { on, client: isClient }),
    ...(direct ? { direct } : {}),
    ...(mesh ? { mesh } : {}),
  }) as unknown as Record<string, Record<string, H>>;
  const get = async (path: string, server: unknown, headers: Record<string, string> = {}): Promise<Body> => {
    const req = Object.assign(new Request(`http://127.0.0.1:8700${path}`, { headers }), { params: { app: "notes", name: "cat" } });
    const route = { "/api/apps/notes": "/api/apps/:app", "/api/pets/notes/cat/mood": "/api/pets/:app/:name/mood" }[path] ?? path;
    return (await routes[route]!.GET!(req, server))!.json();
  };
  const post = async (path: string, server: unknown): Promise<Body> => {
    const req = Object.assign(new Request(`http://127.0.0.1:8700${path}`, { method: "POST" }), { params: { app: "notes", name: "recent" } });
    return (await routes["/api/widgets/:app/:name/refresh"]!.POST!(req, server))!.json();
  };
  return { routes, get, post, registry };
}

let on: Awaited<ReturnType<typeof panel>>;
let off: Awaited<ReturnType<typeof panel>>;
beforeAll(async () => {
  on = await panel(true);
  off = await panel(false);
});

const byName = (apps: Body[], id: string) => apps.find((a) => a.id === id);

describe("a viewer at this machine", () => {
  test("loopbackUrl: only a path url with a port that a domain made public, and no override", async () => {
    expect(on.registry.get("notes")?.manifest.url).toBe("https://notes.example.com/docs");
    expect(on.registry.get("notes")?.localUrl).toBe("http://127.0.0.1:8712/docs");
    expect(on.registry.get("usage")?.localUrl).toBeUndefined();
    expect(on.registry.get("site")?.localUrl).toBeUndefined();
  });

  test("GET /api/apps gives a loopback request the loopback url and its widget links; a forwarded one the public", async () => {
    const local = (await on.get("/api/apps", loopback)).apps;
    expect(byName(local, "notes")).toMatchObject({ url: "http://127.0.0.1:8712/docs", widgets: [{ link: "http://127.0.0.1:8712/#recent" }] });
    expect(byName(local, "usage").url).toBe("https://usage.hub.example.net/");
    expect(byName(local, "site").url).toBe("https://site.example.org/");
    // A peer app is never rewritten.
    expect(byName(local, "david/notes").url).toBe("https://notes.david.example.net/docs");
    const remote = (await on.get("/api/apps", loopback, viaTunnel)).apps;
    expect(byName(remote, "notes")).toMatchObject({ url: "https://notes.example.com/docs", widgets: [{ link: "https://notes.example.com/#recent" }] });
    expect(byName(await on.get("/api/apps", { requestIP: () => ({ address: "192.168.1.5" }) }).then((b) => b.apps), "notes").url).toBe("https://notes.example.com/docs");
    expect((await on.get("/api/apps/notes", loopback)).app.url).toBe("http://127.0.0.1:8712/docs");
    expect((await on.get("/api/apps/notes", loopback, viaTunnel)).app.url).toBe("https://notes.example.com/docs");
  });

  test("widget payload links follow the viewer, from one cached read", async () => {
    const local = (await on.get("/api/widgets", loopback)).widgets[0];
    expect(local).toMatchObject({ link: "http://127.0.0.1:8712/#recent", items: [{ url: "http://127.0.0.1:8712/n/1" }, { url: "https://other.example.org/x" }], blocks: [{ url: "http://127.0.0.1:8712/?f=1" }] });
    const remote = (await on.get("/api/widgets", loopback, viaTunnel)).widgets[0];
    expect(remote).toMatchObject({ link: "https://notes.example.com/#recent", items: [{ url: "https://notes.example.com/n/1" }, { url: "https://other.example.org/x" }], blocks: [{ url: "https://notes.example.com/?f=1" }] });
    expect((await on.post("/api/widgets/notes/recent/refresh", loopback)).widget.items[0].url).toBe("http://127.0.0.1:8712/n/1");
    expect((await on.post("/api/widgets/notes/recent/refresh", undefined)).widget.items[0].url).toBe("https://notes.example.com/n/1");
  });

  test("a pet's link follows the viewer", async () => {
    expect((await on.get("/api/pets/notes/cat/mood", loopback)).link).toBe("http://127.0.0.1:8712/today");
    expect((await on.get("/api/pets/notes/cat/mood", loopback, viaTunnel)).link).toBe("https://notes.example.com/today");
  });

  test("SPACE_LOCAL_OPEN=off gives everyone the public url", async () => {
    const apps = (await off.get("/api/apps", loopback)).apps;
    expect(byName(apps, "notes")).toMatchObject({ url: "https://notes.example.com/docs", widgets: [{ link: "https://notes.example.com/#recent" }] });
    expect((await off.get("/api/widgets", loopback)).widgets[0].items[0].url).toBe("https://notes.example.com/n/1");
  });

  test("the peer snapshot always carries the public url, whatever address the hub's request came from", async () => {
    // Every agent route the peer side mirrors answers an empty list.
    const empty = () => Response.json({ ok: true, agents: [] });
    const agents = new Proxy({}, { get: () => ({ GET: empty, POST: empty }) });
    const serve = createPeerServeRoutes({ token: "s3cret", name: "box", panel: on.routes as never, agents: agents as never }) as unknown as Record<string, Record<string, H>>;
    const req = Object.assign(new Request("http://127.0.0.1:8700/api/peer/snapshot", { headers: { authorization: "Bearer s3cret" } }), { params: {} });
    const snap = (await (await serve["/api/peer/snapshot"]!.GET!(req, loopback))!.json()) as Body;
    expect(byName(snap.apps, "notes")).toMatchObject({ url: "https://notes.example.com/docs", widgets: [{ link: "https://notes.example.com/#recent" }] });
    expect(snap.widgets[0].items[0].url).toBe("https://notes.example.com/n/1");
    // A peer's call mirrored onto a panel route is not a viewer here either.
    expect(localViewer(new Request("http://127.0.0.1:8700/api/peer/agents/notes/a/sessions/x"), loopback, { client })).toBe(false);
  });
});

// The direct origin (docs/router.md#the-direct-origin): the owner tells which of its apps have a direct site.
describe("an app's direct site", () => {
  const direct = { origins: () => new Map([["notes", "https://notes.lan.example.com:8443"]]), space: "space-1" };

  test("a local app with a direct site carries it, derived from the public url whatever the viewer; the others none", async () => {
    const p = await panel(true, client, direct);
    const want = { url: "https://notes.lan.example.com:8443/docs", space: "space-1" };
    const remote = (await p.get("/api/apps", loopback, viaTunnel)).apps;
    expect(byName(remote, "notes")).toMatchObject({ url: "https://notes.example.com/docs", direct: want });
    const local = (await p.get("/api/apps", loopback)).apps;
    expect(byName(local, "notes")).toMatchObject({ url: "http://127.0.0.1:8712/docs", direct: want });
    expect(byName(local, "usage").direct).toBeUndefined();
    expect(byName(local, "david/notes").direct).toBeUndefined();
    expect((await p.get("/api/apps/notes", loopback, viaTunnel)).app.direct).toEqual(want);
    expect(byName((await on.get("/api/apps", loopback)).apps, "notes").direct).toBeUndefined();
  });

  test("it reaches the peer snapshot, and a hub's /api/apps passes it on unchanged", async () => {
    const p = await panel(true, client, direct);
    const empty = () => Response.json({ ok: true, agents: [] });
    const agents = new Proxy({}, { get: () => ({ GET: empty, POST: empty }) });
    const serve = createPeerServeRoutes({ token: "s3cret", name: "box", panel: p.routes as never, agents: agents as never }) as unknown as Record<string, Record<string, H>>;
    const req = Object.assign(new Request("http://127.0.0.1:8700/api/peer/snapshot", { headers: { authorization: "Bearer s3cret" } }), { params: {} });
    const snap = (await (await serve["/api/peer/snapshot"]!.GET!(req, loopback))!.json()) as Body;
    expect(byName(snap.apps, "notes").direct).toEqual({ url: "https://notes.lan.example.com:8443/docs", space: "space-1" });
    const merged = mergeApps("box", snap, new Set(), false);
    // The hub runs none of these apps (one opening the same url would be the same tile).
    const hub = { registry: new AppRegistry() };
    const peers = { apps: () => merged, widgets: () => [], services: () => [], status: () => [], agents: () => [] } as unknown as PeerHub;
    const hubRoutes = createPanelRoutes({
      ws: workspacePaths(await mkdtemp(join(tmpdir(), "space-hub-"))), registry: hub.registry, layout: new LayoutStore(new Database(":memory:")), widgets: new WidgetFeed(hub.registry, { fetch: fakeFetch }),
      health: new HealthProbe({ fetch: fakeFetch }), onCreate: async () => {}, onRemove: async () => {}, fetch: fakeFetch, peers,
    }) as unknown as Record<string, Record<string, H>>;
    const list = (await (await hubRoutes["/api/apps"]!.GET!(Object.assign(new Request("https://space.example.com/api/apps", { headers: viaTunnel }), { params: {} }), undefined))!.json()) as Body;
    expect(byName(list.apps, "box/notes")).toMatchObject({ peer: "box", url: "https://notes.example.com/docs", direct: { url: "https://notes.lan.example.com:8443/docs", space: "space-1" } });
  });
});

// A Space whose packages are its only apps with a page still gives the panel a direct url to probe.
describe("a package's direct site", () => {
  const site = (app: string) => (app === "usage" ? "https://usage-0123456789abcdef.lan.example.com:8443" : undefined);
  test("given only while no app of this Space has a direct site, with this Space's id", async () => {
    const none = await panel(true, client, { origins: () => new Map(), space: "space-1", site });
    for (const headers of [viaTunnel, {}]) {
      const apps = (await none.get("/api/apps", loopback, headers)).apps;
      expect(byName(apps, "usage").direct).toEqual({ url: "https://usage-0123456789abcdef.lan.example.com:8443", space: "space-1" });
      expect(byName(apps, "notes").direct).toBeUndefined();
      expect(byName(apps, "david/notes").direct).toBeUndefined();
    }
    // An app with a direct site of its own is the probe target already: the package gets none, the app keeps its own.
    const some = await panel(true, client, { origins: () => new Map([["notes", "https://notes.lan.example.com:8443"]]), space: "space-1", site });
    const apps = (await some.get("/api/apps", loopback, viaTunnel)).apps;
    expect(byName(apps, "usage").direct).toBeUndefined();
    expect(byName(apps, "notes").direct).toEqual({ url: "https://notes.lan.example.com:8443/docs", space: "space-1" });
  });
});

// The mesh origin (docs/router.md#the-mesh-origin): a package's site there, where a panel probes `/_space/mesh`.
describe("an app's mesh site", () => {
  test("an app the owner names a mesh site for carries it with this Space's id, whatever the viewer; the others none", async () => {
    const p = await panel(true, client, undefined, undefined, { site: (app) => (app === "notes" ? "https://notes-0123456789abcdef.box.mesh.example.com:8443" : undefined), space: "space-1" });
    const want = { url: "https://notes-0123456789abcdef.box.mesh.example.com:8443", space: "space-1" };
    for (const headers of [viaTunnel, {}]) {
      const apps = (await p.get("/api/apps", loopback, headers)).apps;
      expect(byName(apps, "notes").mesh).toEqual(want);
      expect(byName(apps, "usage").mesh).toBeUndefined();
      expect(byName(apps, "david/notes").mesh).toBeUndefined();
    }
    expect((await p.get("/api/apps/notes", loopback, viaTunnel)).app.mesh).toEqual(want);
    expect(byName((await on.get("/api/apps", loopback)).apps, "notes").mesh).toBeUndefined();
  });
});

// Who is a viewer is told by the credential (docs/router.md#a-viewer-on-this-machine): an app calls these
// routes from its own server over loopback and hands the url on to its users, wherever they are.
describe("only a person's client is a viewer, through the gate and a real loopback socket", () => {
  /** The panel behind the gate as index.ts composes it (`/api/apps` and `/api/apps/:app` are app-read), served on 127.0.0.1. */
  async function serve(mode: AuthMode) {
    const auth = new AuthService(new AuthStore(new Database(":memory:")), { hashCost: { memoryCost: 1024, timeCost: 1 } });
    await auth.init("correct horse");
    const login = await auth.login("correct horse", { client: "t" });
    if (!login.ok) throw new Error("login failed");
    const device = auth.addDevice("phone").token;
    const p = await panel(true, (r) => personsClient(r, { isDevice: (t) => Boolean(auth.verifyDevice(t)) }));
    const { routes, policies } = composeRoutes([["owner", p.routes]], { "/api/apps": "app-read", "/api/apps/:app": "app-read" });
    const gated = gateRoutes(routes, policies, { mode, auth, operatorToken: "op", isAppCredential: async (t) => t === "app-token" || t === "consumer-key" });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: gated as never, fetch: () => new Response("missing", { status: 404 }) });
    const get = async (path: string, headers: Record<string, string>) => fetch(new URL(path, server.url), { headers });
    const urls = async (headers: Record<string, string>) => {
      const list = (await (await get("/api/apps", headers)).json()) as Body;
      const one = (await (await get("/api/apps/notes", headers)).json()) as Body;
      return [byName(list.apps, "notes").url, one.app.url];
    };
    return { server, urls, get, session: login.token, device };
  }
  const LOCAL = ["http://127.0.0.1:8712/docs", "http://127.0.0.1:8712/docs"];
  const PUBLIC = ["https://notes.example.com/docs", "https://notes.example.com/docs"];
  const bearerOf = (t: string) => ({ authorization: `Bearer ${t}` });

  test("builtin: an app's, a consumer's or the operator's token gets the public url; the session and a device the loopback one", async () => {
    const s = await serve("builtin");
    try {
      expect(await s.urls(bearerOf("app-token"))).toEqual(PUBLIC);
      expect(await s.urls(bearerOf("consumer-key"))).toEqual(PUBLIC);
      expect(await s.urls({ cookie: `${SESSION_COOKIE}=${s.session}` })).toEqual(LOCAL);
      expect(await s.urls(bearerOf(s.device))).toEqual(LOCAL);
      // The operator token is the CLI's, but also agent runs', jobs' and scripts', whose links are read elsewhere.
      expect(await s.urls(bearerOf("op"))).toEqual(PUBLIC);
      // An app's token next to the owner's cookie is still the app's call.
      expect(await s.urls({ ...bearerOf("app-token"), cookie: `${SESSION_COOKIE}=${s.session}` })).toEqual(PUBLIC);
      // A bearer the gate does not know is refused, as before.
      expect((await s.get("/api/apps", bearerOf("forged"))).status).toBe(401);
    } finally { s.server.stop(true); }
  });

  test("external: no bearer is the panel; any bearer but a device's gets the public url", async () => {
    const s = await serve("external");
    try {
      expect(await s.urls({})).toEqual(LOCAL);
      expect(await s.urls(bearerOf(s.device))).toEqual(LOCAL);
      for (const t of ["op", "app-token", "consumer-key", "hub-token", "forged"]) expect(await s.urls(bearerOf(t))).toEqual(PUBLIC);
      // The network test still comes first: a device through a proxy is not a viewer here.
      expect(await s.urls({ ...bearerOf(s.device), "x-forwarded-for": "203.0.113.9" })).toEqual(PUBLIC);
    } finally { s.server.stop(true); }
  });
});

// An app with an assistant opens on its direct origin, signed in (docs/assistant.md#signing-in-on-the-direct-origin).
describe("an app with an assistant, for a viewer at this machine", () => {
  const origins = () => new Map([["notes", "https://notes.lan.example.com:8443"], ["board", "https://board.lan.example.com:8443"]]);
  const direct = { origins, space: "space-1", open: (app: string) => (app === "board" ? "/_space/open/board" : undefined) };

  test("with a direct origin, its local link is the panel's open entry, and every link derived from it; an app without one keeps loopback", async () => {
    const p = await panel(true, client, direct, "ticket");
    const local = (await p.get("/api/apps", loopback)).apps;
    const board = byName(local, "board");
    expect(board.url).toBe("/_space/open/board?path=%2Fb%3Flang%3D%7Blang%7D");
    expect(board.widgets[0].link).toBe("/_space/open/board?path=%2F%23recent");
    expect(board.direct).toEqual({ url: "https://board.lan.example.com:8443/b?lang={lang}", space: "space-1", open: "/_space/open/board" });
    // The widget's payload links too, and the Preview tab's list keeps the loopback address.
    const w = (await p.get("/api/widgets", loopback)).widgets.find((x: Body) => x.id === "board/recent");
    expect(w).toMatchObject({ link: "/_space/open/board?path=%2F%23recent", items: [{ url: "/_space/open/board?path=%2Fn%2F1" }, { url: "https://other.example.org/x" }], blocks: [{ url: "/_space/open/board?path=%2F%3Ff%3D1" }] });
    expect(p.registry.get("board")?.localUrl).toBe("http://127.0.0.1:8740/b?lang={lang}");
    // Without an assistant: today's loopback address exactly.
    expect(byName(local, "notes")).toMatchObject({ url: "http://127.0.0.1:8712/docs", widgets: [{ link: "http://127.0.0.1:8712/#recent" }] });
    expect(byName(local, "notes").direct).toEqual({ url: "https://notes.lan.example.com:8443/docs", space: "space-1" });
    // A viewer elsewhere: the public url, with the open entry offered for the panel's direct links.
    const remote = byName((await p.get("/api/apps", loopback, viaTunnel)).apps, "board");
    expect(remote.url).toBe("https://board.example.com/b?lang={lang}");
    expect(remote.direct.open).toBe("/_space/open/board");
  });

  test("without a direct origin (no handoff), nothing changes: loopback, no open entry", async () => {
    const p = await panel(true, client);
    const board = byName((await p.get("/api/apps", loopback)).apps, "board");
    expect(board.url).toBe("http://127.0.0.1:8740/b?lang={lang}");
    expect(board.direct).toBeUndefined();
    expect(p.registry.get("board")?.localOpen).toBeUndefined();
  });

  test("a hub passes a peer's direct site on without its open entry", async () => {
    const p = await panel(true, client, direct, "ticket");
    const snapshot = { name: "box", apps: (await p.get("/api/apps", loopback, viaTunnel)).apps, services: [], widgets: [], agents: [] };
    const merged = mergeApps("box", snapshot as never, new Set(), false);
    expect(byName(merged, "box/board").direct).toEqual({ url: "https://board.lan.example.com:8443/b?lang={lang}", space: "space-1" });
  });
});
