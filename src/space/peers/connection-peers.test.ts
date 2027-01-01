import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { gzipped } from "../compress.ts";
import { RemoteCatalogue } from "../packages/catalogue.ts";
import { Connections } from "../packages/connections.ts";
import { PackageLinks, createConnectionRoutes } from "../packages/links.ts";
import { PREVIEW_CSP } from "../pages/api.ts";
import { peerPreview } from "../pages/peers.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import type { WsAttachment } from "../terminal/service.ts";
import { createTerminalRoutes, terminalWebSocket } from "../terminal/api.ts";
import { createPeerRoutes } from "./api.ts";
import { ConnectionPeers } from "./connection-peers.ts";
import { createConnectionPeerServe } from "./connection-serve.ts";
import { PeerHub } from "./hub.ts";
import { createPeerRuntime } from "./model.ts";
import { PEER_ROUTES, PEER_SCOPES, type PeerScope } from "./scopes.ts";
import { createPeerServeHandlers, createPeerServeRoutes, type PeerServeOptions } from "./serve.ts";
import { PeerStore, } from "./store.ts";
import type { PeerSnapshot } from "./client.ts";
import { eventually } from "../testing.ts";

// A hub and a peer Space in one process, joined by a package connection the peer dials: the peer's
// /api/peer/* answers over the channel under the scopes it grants, and the hub shows it as a peer.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

type Req = Request & { params: Record<string, string> };
/** What reached a stubbed route of the peer: enough to tell the hub's credentials did not travel. */
const seen: { route: string; authorization: string | null; cookie: string | null; caller: string | null }[] = [];
/** A conversation long enough to be worth packing. */
/** A conversation as a peer from before parts sends it: all of it, whatever part is asked for. */
const WHOLE = { ok: true, context: null, messages: Array.from({ length: 60 }, (_, n) => ({ role: n % 2 ? "ai" : "user", text: `said ${n}` })) };
const LONG = { ok: true, text: "said again and again ".repeat(2000) };
const echo = (route: string) => async (req: Req) => {
  seen.push({ route, authorization: req.headers.get("authorization"), cookie: req.headers.get("cookie"), caller: req.headers.get("x-space-caller") });
  return Response.json({ ok: true, route, params: req.params, skip: new URL(req.url).searchParams.get("skip") }, { headers: { "set-cookie": "peer_session=leak; Path=/", "x-internal": "no" } });
};
/** A stream that sends `first` and then a tick every 20 ms until it is cancelled; `aborted` says when. */
function ticking(first: string, onAbort: () => void, signal?: AbortSignal) {
  let timer: ReturnType<typeof setInterval>;
  signal?.addEventListener("abort", onAbort);
  return new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(first)); timer = setInterval(() => { try { c.enqueue(new TextEncoder().encode("data: tick\n\n")); } catch { clearInterval(timer); } }, 20); },
    cancel() { clearInterval(timer); onAbort(); },
  }), { headers: { "content-type": "text/event-stream", "x-run-id": "run-1", "x-conversation-id": "c-1" } });
}

/** Every route the peer's /api/peer/* mirrors, stubbed; the snapshot's lists are small and fixed. */
function peerOptions(state: { chatAborted: boolean; terminalClosed: boolean; calls: string[] }): Omit<PeerServeOptions, "token"> {
  const app = { id: "media", name: "media", title: "Media", icon: "/api/apps/media/icon", url: "https://media.example", status: "active", manifestOnly: false, hidden: false, agents: [], widgets: [] };
  const panel = {
    "/api/apps": { GET: () => Response.json({ ok: true, apps: [app, { ...app, id: "pkg", name: "pkg" }] }) },
    "/api/services": { GET: () => Response.json({ ok: true, services: [] }) },
    "/api/widgets": { GET: () => Response.json({ ok: true, widgets: [] }) },
    "/api/apps/:app": { DELETE: echo("uninstall") },
    "/api/apps/:app/icon": { GET: echo("icon") },
    "/api/agents/:app/:agent/avatar": { GET: echo("avatar") },
    "/api/widgets/:app/:name/embed": { GET: echo("embed") },
  };
  const agents: Record<string, Record<string, (req: Req) => Response | Promise<Response>>> = {
    "/api/agents": { GET: () => Response.json({ ok: true, agents: [{ id: "media/helper", app: "media", name: "helper", title: "Helper", avatar: "/api/agents/media/helper/avatar", appIcon: "" }, { id: "pkg/keeper", app: "pkg", name: "keeper", title: "Keeper", avatar: "/api/agents/pkg/keeper/avatar", appIcon: "" }] }) },
    "/api/agents/:app/:agent/chat": { POST: (req) => ticking("data: hello\n\n", () => { state.chatAborted = true; }, req.signal) },
  };
  for (const p of ["sessions", "sessions/:sid", "sessions/:sid/image", "sessions/:sid/file", "runs", "runs/:id", "runs/:id/events", "watch"]) agents[`/api/agents/:app/:agent/${p}`] = { GET: (req) => (req.params.sid === "long" ? Response.json(LONG) : req.params.sid === "whole" ? Response.json(WHOLE) : echo(`agents ${p}`)(req)) };
  for (const p of ["warm", "runs/:id/stop", "runs/:id/steer", "runs/:id/approvals/:rid"]) agents[`/api/agents/:app/:agent/${p}`] = { POST: echo(`agents ${p}`) };
  agents["/api/agents/runs"] = { GET: () => Response.json({ ok: true, runs: [{ id: "r1", agent: "media/helper" }, { id: "r2", agent: "pkg/keeper" }] }) };
  // The terminal's socket: an echo, and `terminalClosed` once it is closed from either end.
  const terminal = {
    "/api/terminal": { GET: echo("terminal") },
    "/api/terminal/sessions": { POST: echo("terminal session") },
    "/api/terminal/sessions/:id/resume": { POST: echo("terminal resume") },
    "/api/terminal/sessions/:id": { DELETE: echo("terminal kill") },
    "/api/terminal/ws": { GET: (req: Req, server: { upgrade: (r: Request, o: unknown) => boolean }) => {
      if (new URL(req.url).searchParams.get("ticket") !== "t1") return Response.json({ ok: false, error: "ticket is unknown" }, { status: 401 });
      const attachment: WsAttachment = { open: (ws) => void ws.send("ready"), message: (ws, m) => {
        if (m !== "bye") return void ws.send(`echo:${m}`);
        ws.send("x".repeat(900_000));
        ws.close(4000, "opened somewhere else");
      }, close: () => { state.terminalClosed = true; } };
      return server.upgrade(req, { data: { attachment } }) ? undefined : Response.json({ ok: false }, { status: 400 });
    } },
  };
  const pages: Record<string, unknown> = {
    "/api/pages/sites": { GET: () => Response.json({ ok: true, sites: [{ name: "plan" }] }) },
    "/api/peer/pages/preview/*": { GET: (req: Req) => {
      seen.push({ route: "page preview", authorization: req.headers.get("authorization"), cookie: req.headers.get("cookie"), caller: req.headers.get("x-pages-base") });
      if (req.headers.get("range")) return new Response("la", { status: 206, headers: { "content-type": "video/mp4", "accept-ranges": "bytes", "content-range": "bytes 1-2/4" } });
      return new Response("<h1>plan</h1>", { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "none" } });
    } },
  };
  for (const p of ["versions", "chat", "view", "live"]) pages[`/api/pages/sites/:name/${p}`] = { GET: echo(`pages ${p}`) };
  const sse = (text: string) => new Response(`event: done\ndata: ${JSON.stringify({ text, call: { model: "codex/gpt" } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  return {
    name: "box", id: "box-space-id", panel: panel as never, agents: agents as never, terminal: terminal as never,
    develop: { "/api/develop/projects": { GET: echo("projects"), POST: echo("new project") }, "/api/develop/dirs": { GET: echo("dirs") }, "/api/develop/sessions": { POST: echo("new session") } },
    permissions: { "/api/permissions/resolve": { GET: echo("level") } },
    allowApp: (a) => a !== "pkg",
    servicePort: () => undefined,
    bus: {
      capabilities: () => [{ app: "media", provides: [{ name: "clip" }], publishes: [], consumes: [] }],
      call: async (caller: string, app: string, capability: string) => { state.calls.push(`${caller} -> ${app}/${capability}`); return { status: 200, body: JSON.stringify({ ok: true }), contentType: "application/json", record: { id: 7, durationMs: 1 } }; },
    } as never,
    events: { listEventsSince: (since: number) => (since < 2 ? [{ id: 2, app: "media", name: "media/clip.added", data: { n: 1 }, at: 1_700_000_000_000 }] : []), latestEventId: () => 2 } as never,
    model: {
      "/api/peer/model/run": { POST: async (req: Req) => { state.calls.push(`model ${req.headers.get("x-space-caller")}`); return sse("answer from box"); } },
      "/api/peer/model/runs/:ref/cancel": { POST: echo("model cancel") },
      "/api/peer/model/image": { POST: echo("model image") },
    } as never,
    modelInfo: () => ({ serves: [{ name: "codex", kind: "codex-cli", image: false, tiers: {} }], cells: [] }),
    ledger: { "/api/peer/model/usage": { GET: echo("usage") }, "/api/peer/model/calls": { GET: echo("calls") } } as never,
    appModels: { "/api/peer/model/apps": { GET: () => Response.json({ ok: true, apps: [] }) }, "/api/peer/apps/:app/model": { PATCH: echo("app model") } } as never,
    tasks: {
      "/api/peer/tasks": { GET: () => Response.json({ ok: true, tasks: [] }) },
      "/api/peer/tasks/models": { GET: echo("task models") },
      "/api/peer/tasks/:id": { GET: () => Response.json({ ok: true, task: { app: "media" } }) },
      "/api/peer/tasks/:id/runs": { GET: echo("task runs") },
      "/api/peer/tasks/:id/model": { PATCH: echo("task model") },
    } as never,
    feedback: {
      "/api/peer/feedback/settings": { GET: () => Response.json({ ok: true, apps: [] }), PUT: () => Response.json({ ok: true, apps: [] }) },
      "/api/peer/feedback": { GET: () => Response.json({ ok: true, items: [] }) },
      "/api/peer/feedback/fix": { POST: echo("feedback fix") },
    } as never,
    pages: pages as never,
  };
}

async function setup(opts: { scopes?: PeerScope[]; fullTrust?: boolean; alias?: string; legacy?: "other" | "same"; stored?: { name: string; snapshot: PeerSnapshot }; extraRoute?: boolean; grantMedia?: boolean; grantPackage?: boolean } = {}) {
  const state = { chatAborted: false, terminalClosed: false, calls: [] as string[], mirrored: [] as string[] };
  seen.length = 0;
  // ---- the peer: dials the hub, answers `peer` operations from its own /api/peer/* handlers
  const peerDb = new Database(":memory:"); cleanups.push(() => peerDb.close());
  const peerConns = new Connections(peerDb, crypto.randomUUID());
  const talksWith = (id: string, app: string) => peerConns.allows(id, app) && peerConns.allowsScope(id, "agents");
  const handlers = createPeerServeHandlers({ ...peerOptions(state), talksWith });
  if (opts.extraRoute) handlers["/api/peer/extra"] = { GET: () => Response.json({ ok: true, unmapped: true }) };
  const env: Record<string, string | undefined> = {};
  // `media` is a spec-1 app the snapshot lists; with `grantMedia` the connection also shares it by an app grant (API only).
  // `pkg` is an installed package: out of the snapshot's apps, shared by its app grant alone.
  const peerLinks = new PackageLinks(peerConns, { env, name: "box", isPackage: (a) => a === "pkg", apps: () => [{ app: "media", title: "Media", version: "", page: false }, { app: "pkg", title: "Package", version: "1.0.0" }] });
  peerLinks.peer = createConnectionPeerServe({ routes: handlers, allows: (id, scope) => peerConns.allowsScope(id, scope) });
  cleanups.push(() => peerLinks.close());

  // ---- the hub: accepts the connection, keeps peers, serves /api/peers/* and the terminal bridge
  const hubDb = new Database(":memory:"); cleanups.push(() => hubDb.close());
  const hubConns = new Connections(hubDb, crypto.randomUUID());
  const hubLinks = new PackageLinks(hubConns, { env: {}, name: "hub", apps: () => [] });
  cleanups.push(() => hubLinks.close());
  const store = new PeerStore(hubDb);
  if (opts.stored) store.set(opts.stored.name, opts.stored.snapshot);
  let legacyServer: ReturnType<typeof Bun.serve> | undefined;
  if (opts.legacy) {
    legacyServer = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createPeerServeRoutes({ token: "tok", ...peerOptions(state), talksWith, name: "david", id: opts.legacy === "same" ? peerConns.spaceId : "david-space-id" }) as never, websocket: terminalWebSocket });
    cleanups.push(() => { legacyServer!.stop(true); });
  }
  const invite = hubConns.create({ remoteSpaceId: peerConns.spaceId, direction: "incoming", ...(opts.alias ? { alias: opts.alias } : {}) });
  const peers = new PeerHub(legacyServer ? [{ name: "david", url: legacyServer.url.origin, token: "tok", headers: {}, refreshMs: 3_600_000 }] : [], {
    store,
    channel: (id, meta, body, signal, o) => hubLinks.request(id, meta, body, signal, o),
    onEvents: (peer, list) => { for (const e of list) state.mirrored.push(`${peer}:${e.app}/${e.name}`); },
  }, hubConns.list().map((c) => c.alias ?? c.remoteSpaceId.slice(0, 8)));
  cleanups.push(() => peers.stop());
  peers.start();
  const catalogue = new RemoteCatalogue(hubLinks, { refreshMs: 3_600_000 }); cleanups.push(() => catalogue.close());
  const connectionPeers = new ConnectionPeers({ hub: peers, catalogue, connections: hubConns, refreshMs: 3_600_000, reserved: (n) => n === "notes" });
  cleanups.push(() => connectionPeers.close());
  hubLinks.peerState = (id) => connectionPeers.status().find((s) => s.connection === id);
  const registry = new AppRegistry();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }),
    routes: { ...createConnectionRoutes({ links: hubLinks, token: "operator" }), ...createPeerRoutes({ hub: peers, layout: new LayoutStore(hubDb), registry, rename: async () => { throw new Error("not reached") } }), ...createTerminalRoutes({ service: { enabled: false } as never, name: "hub", hub: peers }) } as never,
  });
  cleanups.push(() => { server.stop(true); });

  env.HUB_TOKEN = invite.token;
  const outgoing = peerConns.create({ remoteSpaceId: hubConns.spaceId, direction: "outgoing", url: server.url.origin, tokenEnv: "HUB_TOKEN", scopes: opts.scopes ?? [], fullTrust: opts.fullTrust ?? false, apps: [...(opts.grantMedia ? ["media"] : []), ...(opts.grantPackage ? ["pkg"] : [])] }).connection;
  // The name the hub gave itself, as the peer's catalogue of the hub learns it: a call from the hub runs as `hub/<app>` there.
  peerConns.setRemoteName(outgoing.id, "hub");
  for (let i = 0; i < 200 && !(peerLinks.status()[0]?.connected && hubLinks.status()[0]?.connected); i++) { peerLinks.refresh(); await Bun.sleep(10); }
  expect(hubLinks.status()[0]?.connected).toBe(true);
  await catalogue.refresh();
  const connection = invite.connection.id;
  /** A `peer` operation straight on the channel, as the hub's client sends it. */
  const op = (method: string, path: string, headers: [string, string][] = []) => hubLinks.request(connection, { operation: "peer", method, path, headers });
  return { state, peers, catalogue, connectionPeers, peerConns, hubConns, hubLinks, outgoing, connection, base: server.url.origin, legacyBase: legacyServer?.url.origin, op, store };
}

/** A JSON answer's text; a stream (a chat turn) is let go unread. */
const textOf = async (r: Response) => (r.headers.get("content-type")?.includes("json") ? r.text() : (await r.body?.cancel(), ""));
/** A concrete path for a route pattern, for the app `media`. */
const concrete = (pattern: string) => pattern.replace(":app", "media").replace(/:[a-z]+/g, "x1").replace("*", "api/data");

test("the snapshot travels over the channel and the peer's apps show on the hub under its name", async () => {
  const s = await setup({ scopes: ["panel"] });
  expect(s.connectionPeers.status()).toEqual([{ connection: s.connection, name: "box", state: "peer", granted: { scopes: ["panel"], fullTrust: false } }]);
  const client = s.peers.get("box")!;
  expect(client.via).toBe("connection");
  await client.refresh();
  expect(client.error).toBeUndefined();
  // The stable id is the Space the connection is bound to, whatever the snapshot says.
  expect(client.snapshot?.id).toBe(s.peerConns.spaceId);
  const apps = s.peers.apps(new Set());
  // The package `pkg` stays out of the snapshot: a connection lists packages by its own app grant.
  expect(apps.map((a) => a.id)).toEqual(["box/media"]);
  expect(apps[0]).toMatchObject({ peer: "box", icon: "/api/peers/box/apps/media/icon", stale: false });
  expect(s.peers.agents(new Set()).map((a) => a.id)).toEqual(["box/media/helper"]);
  const listed = await (await fetch(`${s.base}/api/peers`)).json() as { peers: { name: string; via: string; connection?: string }[] };
  expect(listed.peers).toEqual([expect.objectContaining({ name: "box", via: "connection", connection: s.connection })]);
  // What the hub's connection list says about it.
  const conns = await (await fetch(`${s.base}/api/connections`, { headers: { authorization: "Bearer operator" } })).json() as { connections: { peer?: unknown }[] };
  expect(conns.connections[0]!.peer).toMatchObject({ name: "box", state: "peer" });
  // An icon through the hub's own route, over the channel.
  const icon = await fetch(`${s.base}/api/peers/box/apps/media/icon`);
  expect(await icon.json()).toMatchObject({ route: "icon", params: { app: "media" } });
});

test("an app both in the snapshot and shared by an app grant has one id, so the hub lists it once", async () => {
  const s = await setup({ scopes: ["panel"], grantMedia: true });
  await s.peers.get("box")!.refresh();
  const fromSnapshot = s.peers.apps(new Set()).map((a) => a.id);
  const fromCatalogue = s.catalogue.views(new Set()).map((a) => a.id);
  expect(fromSnapshot).toEqual(["box/media"]);
  expect(fromCatalogue).toEqual(["box/media"]);
  // panel/api.ts `listApps` drops a shared entry whose id a peer app already has (`taken`); this is the same rule.
  const taken = new Set(fromSnapshot);
  expect(s.catalogue.views(new Set()).filter((v) => !taken.has(v.id))).toEqual([]);
});

test("the connection routes carry scopes, full trust and the alias, strictly validated", async () => {
  const s = await setup({ scopes: [] });
  const patch = (body: unknown) => fetch(`${s.base}/api/connections/${s.connection}`, { method: "PATCH", headers: { authorization: "Bearer operator", "content-type": "application/json" }, body: JSON.stringify(body) });
  const ok = await patch({ scopes: ["terminal", "panel"], alias: "office" });
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { connection: unknown }).connection).toMatchObject({ scopes: ["panel", "terminal"], fullTrust: false, alias: "office" });
  for (const bad of [{ scopes: ["root"] }, { fullTrust: 1 }, { alias: "Office" }, { owner: true }]) {
    const r = await patch(bad);
    expect(r.status).toBe(400);
    await r.body?.cancel();
  }
  const created = await fetch(`${s.base}/api/connections`, { method: "POST", headers: { authorization: "Bearer operator", "content-type": "application/json" }, body: JSON.stringify({ remoteSpaceId: crypto.randomUUID(), direction: "incoming", fullTrust: true, alias: "lab" }) });
  expect(((await created.json()) as { connection: unknown }).connection).toMatchObject({ scopes: [], fullTrust: true, alias: "lab" });
});

test("each scope gates its routes; a route not in the table and a path outside /api/peer/ are refused", async () => {
  const s = await setup({ scopes: [], extraRoute: true });
  const refusedFor = async (scope: PeerScope | undefined) => {
    const out: string[] = [];
    for (const r of PEER_ROUTES) {
      const res = await s.op(r.method, concrete(r.path), [["content-type", "application/json"]]);
      const body = await textOf(res);
      if (res.status === 403 && body.includes("does not grant")) out.push(`${r.method} ${r.path}`);
      if (r.scope === scope) expect(body).not.toContain("does not grant");
    }
    return out;
  };
  // Nothing granted: every route refused by its scope.
  expect(await refusedFor(undefined)).toHaveLength(PEER_ROUTES.length);
  for (const scope of PEER_SCOPES) {
    s.peerConns.update(s.outgoing.id, { scopes: [scope] });
    const refused = await refusedFor(scope);
    expect(refused).toEqual(PEER_ROUTES.filter((r) => r.scope !== scope).map((r) => `${r.method} ${r.path}`));
  }
  s.peerConns.update(s.outgoing.id, { fullTrust: true });
  const unmapped = await s.op("GET", "/api/peer/extra");
  expect(unmapped.status).toBe(403);
  expect(await unmapped.json()).toMatchObject({ error: expect.stringContaining("not available over a connection") });
  for (const path of ["/api/connections", "/api/peer/../connections", "/api/peer/%2e%2e/connections", "/api/peers/box/apps/media/icon"]) {
    const r = await s.op("GET", path);
    expect([400, 403]).toContain(r.status);
    await r.body?.cancel();
  }
  // A method the table does not give the path.
  expect((await s.op("POST", "/api/peer/snapshot")).status).toBe(403);
});

test("a transcript travels the channel gzipped to a hub that asks for it, and reaches the browser whole", async () => {
  const s = await setup({ scopes: ["panel", "agents"] });
  const path = "/api/peer/agents/media/helper/sessions/long";
  const packed = await s.op("GET", path, [["accept-encoding", "gzip"]]);
  expect(packed.headers.get("content-encoding")).toBe("gzip");
  const bytes = new Uint8Array(await packed.arrayBuffer());
  expect(bytes.byteLength).toBeLessThan(LONG.text.length / 10);
  expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes)))).toEqual(LONG);
  // A hub from before asks for nothing, and gets it as it always did.
  const plain = await s.op("GET", path);
  expect([plain.headers.get("content-encoding"), await plain.json()]).toEqual([null, LONG]);
  const relayed = await fetch(`${s.base}/api/peers/box/agents/media/helper/sessions/long`, { headers: { "accept-encoding": "gzip" }, decompress: false });
  expect([relayed.status, relayed.headers.get("content-encoding"), await relayed.json()]).toEqual([200, null, LONG]);
  // Packed for the browser by the hub's own wrapper (index.ts `packReads`), once.
  const hub = gzipped(new Request("http://hub.test/", { headers: { "accept-encoding": "gzip" } }), await fetch(`${s.base}/api/peers/box/agents/media/helper/sessions/long`));
  expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await (await hub).arrayBuffer()))))).toEqual(LONG);
});

test("a part of a transcript is cut on the hub when the peer sends all of it", async () => {
  const s = await setup({ scopes: ["panel", "agents"] });
  const read = async (query: string) => (await fetch(`${s.base}/api/peers/box/agents/media/helper/sessions/whole${query}`)).json();
  expect(await read("?turns=5")).toEqual({ ...WHOLE, messages: WHOLE.messages.slice(50), from: 50, total: 60 });
  expect(await read("")).toEqual(WHOLE);
});

test("a peer's Develop projects, folders and new sessions travel under the agents scope, and the rest of Develop does not", async () => {
  const s = await setup({ scopes: ["panel", "agents"] });
  const ask = async (method: string, path: string) => {
    const r = await fetch(`${s.base}/api/peers/box/develop/${path}`, { method, headers: { "content-type": "application/json", cookie: "space_session=hub" }, ...(method === "POST" ? { body: "{}" } : {}) });
    return r.status === 200 ? ((await r.json()) as { route: string }).route : (await r.body?.cancel(), r.status);
  };
  expect([await ask("GET", "projects"), await ask("POST", "projects"), await ask("GET", "dirs?path=/srv"), await ask("POST", "sessions")]).toEqual(["projects", "new project", "dirs", "new session"]);
  expect(seen.at(-1)).toMatchObject({ authorization: null, cookie: null });
  expect([await ask("GET", "sessions"), await ask("GET", "sessions/1/files"), await ask("PATCH", "sessions/1")]).toEqual([404, 404, 404]);
  s.peerConns.update(s.outgoing.id, { scopes: ["panel", "terminal"] });
  expect([await ask("GET", "projects"), await ask("POST", "sessions")]).toEqual([403, 403]);
});

test("the level a conversation begins with travels under the agents scope; setting one does not travel", async () => {
  const s = await setup({ scopes: ["panel", "agents"] });
  const ask = async (method: string, path: string) => {
    const r = await fetch(`${s.base}/api/peers/box/${path}`, { method, headers: { cookie: "space_session=hub" }, ...(method === "PUT" ? { body: "{}" } : {}) });
    return r.status === 200 ? ((await r.json()) as { route: string }).route : (await r.body?.cancel(), r.status);
  };
  expect([await ask("GET", "permissions/resolve?agent=space/developer&project=1"), await ask("PUT", "permissions"), await ask("GET", "permissions")]).toEqual(["level", 404, 404]);
  s.peerConns.update(s.outgoing.id, { scopes: ["panel"] });
  expect(await ask("GET", "permissions/resolve?agent=space/developer")).toBe(403);
});

test("the peer's pages travel under the pages scope: lists, and a preview the hub sandboxes itself", async () => {
  const s = await setup({ scopes: ["panel", "pages"] });
  await s.peers.get("box")!.refresh();
  expect(s.peers.get("box")!.snapshot?.pages).toBe(true);
  expect(await (await fetch(`${s.base}/api/peers/box/pages/sites`)).json()).toMatchObject({ sites: [{ name: "plan" }] });
  expect(await (await fetch(`${s.base}/api/peers/box/pages/sites/plan/chat`)).json()).toMatchObject({ route: "pages chat", params: { name: "plan" } });
  // Reading only: no write has a route.
  expect((await fetch(`${s.base}/api/peers/box/pages/sites/plan/chat`, { method: "POST" })).status).not.toBe(200);
  expect((await s.op("DELETE", "/api/peer/pages/sites/plan")).status).toBe(403);

  const preview = peerPreview(s.peers);
  const base = `/pages/open/${"a".repeat(32)}/box/plan@1`;
  const r = await preview(new Request(`http://hub${base}/`, { headers: { cookie: "space_session=hub" } }), { peer: "box", name: "plan", num: 1, rest: "/" }, { base });
  expect(await r.text()).toBe("<h1>plan</h1>");
  expect(r.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
  expect(seen.at(-1)).toEqual({ route: "page preview", authorization: null, cookie: null, caller: base });
  // A player asks for a part of a video, and is told which part it gets.
  const part = await preview(new Request(`http://hub${base}/a.mp4`, { headers: { range: "bytes=1-2" } }), { peer: "box", name: "plan", num: 1, rest: "/a.mp4" }, { base });
  expect([part.status, part.headers.get("content-range"), part.headers.get("accept-ranges"), await part.text()]).toEqual([206, "bytes 1-2/4", "bytes", "la"]);

  s.peerConns.update(s.outgoing.id, { scopes: ["panel"] });
  expect((await fetch(`${s.base}/api/peers/box/pages/sites`)).status).toBe(403);
  const refused = await preview(new Request(`http://hub${base}/`), { peer: "box", name: "plan", num: 1, rest: "/" }, { base });
  expect(refused.status).toBe(403);
  expect(refused.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
});

test("full trust grants every scope and is told apart from every scope ticked", async () => {
  const ticked = await setup({ scopes: [...PEER_SCOPES] });
  expect(ticked.catalogue.peerGrants()[0]!.grant).toEqual({ scopes: [...PEER_SCOPES], fullTrust: false });
  expect(ticked.peerConns.get(ticked.outgoing.id)).toMatchObject({ scopes: [...PEER_SCOPES], fullTrust: false });
  const s = await setup({ fullTrust: true });
  expect(s.peerConns.get(s.outgoing.id)).toMatchObject({ scopes: [], fullTrust: true });
  expect(s.catalogue.peerGrants()[0]!.grant).toEqual({ scopes: [...PEER_SCOPES], fullTrust: true });
  for (const r of PEER_ROUTES) {
    const res = await s.op(r.method, concrete(r.path), [["content-type", "application/json"]]);
    expect(await textOf(res)).not.toContain("does not grant");
  }
  // Turning full trust off keeps only what is ticked, and says which scopes went.
  const changes: unknown[] = [];
  s.peerConns.onChange((_id, c) => changes.push(c));
  s.peerConns.update(s.outgoing.id, { fullTrust: false, scopes: ["panel"] });
  expect(changes).toEqual([{ kind: "grants", revoked: [], revokedScopes: PEER_SCOPES.filter((x) => x !== "panel") }]);
  expect((await s.op("GET", "/api/peer/terminal")).status).toBe(403);
});

test("a chat stream survives an unrelated grant change and is cut when the agents scope goes", async () => {
  const s = await setup({ scopes: ["panel", "agents", "terminal"] });
  const chat = await fetch(`${s.base}/api/peers/box/agents/media/helper/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "hi" }) });
  expect(chat.status).toBe(200);
  expect(chat.headers.get("x-run-id")).toBe("run-1");
  // The conversation as this hub's list names it.
  expect(chat.headers.get("x-conversation-id")).toBe("box/c-1");
  const reader = chat.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("hello");
  // Another scope and the app list change: nothing closes.
  s.peerConns.update(s.outgoing.id, { scopes: ["panel", "agents"], apps: [] });
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("tick");
  expect(s.state.chatAborted).toBe(false);
  // Its own scope taken away: the stream ends, the peer's handler is aborted, the channel stays.
  s.peerConns.update(s.outgoing.id, { scopes: ["panel"] });
  const drained = async () => { for (;;) { const r = await reader.read(); if (r.done) return "ended"; } };
  // The hub ends the browser's response (api.ts `relayed`), as it ends one a dropped link cuts.
  expect(await drained()).toBe("ended");
  await eventually(() => s.state.chatAborted);
  expect(s.state.chatAborted).toBe(true);
  expect(s.hubLinks.status()[0]?.connected).toBe(true);
  // New turns are refused at once.
  const again = await fetch(`${s.base}/api/peers/box/agents/media/helper/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  expect(again.status).toBe(403);
});

test("a package's agents are reached with its app grant and the agents scope together, and nothing else of it", async () => {
  const s = await setup({ scopes: ["panel", "agents", "tasks", "manage"], grantPackage: true });
  const shared = () => s.peers.withAgents(s.catalogue.views(new Set()), new Set()).map((v) => [v.id, v.agents.map((a) => a.name)]);
  const status = async (method: string, path: string) => { const r = await s.op(method, path); await r.body?.cancel(); return r.status; };
  const talk = ["/api/peer/agents/pkg/keeper/sessions", "/api/peer/agents/pkg/keeper/runs", "/api/peer/agents/pkg/keeper/avatar"];
  const runs = async () => ((await (await s.op("GET", "/api/peer/agents/runs")).json()) as { runs: { agent: string }[] }).runs.map((r) => r.agent);
  await s.peers.refreshAll();
  expect(s.peers.agents(new Set()).map((a) => a.id)).toEqual(["box/media/helper", "box/pkg/keeper"]);
  expect(shared()).toEqual([["box/pkg", ["keeper"]]]);
  expect(await Promise.all(talk.map((p) => status("GET", p)))).toEqual([200, 200, 200]);
  expect(await runs()).toEqual(["media/helper", "pkg/keeper"]);
  // The icon is the face of its assistant. The rest of the package stays out: its tile in the peer's list, removing it.
  expect(s.peers.apps(new Set()).map((a) => a.id)).toEqual(["box/media"]);
  expect([await status("GET", "/api/peer/apps/pkg/icon"), await status("DELETE", "/api/peer/apps/pkg")]).toEqual([200, 403]);

  // The app grant alone, or the scope alone, is not enough.
  for (const grant of [{ scopes: ["panel"] as PeerScope[], apps: ["pkg"] }, { scopes: ["panel", "agents"] as PeerScope[], apps: [] }]) {
    s.peerConns.update(s.outgoing.id, grant);
    await s.peers.refreshAll();
    expect(s.peers.agents(new Set()).map((a) => a.id)).toEqual(["box/media/helper"]);
    expect(shared().flatMap(([, agents]) => agents)).toEqual([]);
    expect(await Promise.all([...talk.slice(0, 2), "/api/peer/apps/pkg/icon"].map((p) => status("GET", p)))).toEqual([403, 403, 403]);
  }
  expect(await runs()).toEqual(["media/helper"]);
});

test("taking a package off the app list ends the conversations with it, and no other app's", async () => {
  const s = await setup({ scopes: ["panel", "agents"], grantPackage: true, grantMedia: true });
  const open = async (agent: string) => {
    const r = await s.op("POST", `/api/peer/agents/${agent}/chat`);
    expect(r.status).toBe(200);
    const reader = r.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("hello");
    return reader;
  };
  const [pkg, media] = [await open("pkg/keeper"), await open("media/helper")];
  s.peerConns.update(s.outgoing.id, { apps: [] });
  const ended = async () => { try { for (;;) if ((await pkg.read()).done) return true; } catch { return true; } };
  expect(await ended()).toBe(true);
  expect(new TextDecoder().decode((await media.read()).value)).toContain("tick");
  await media.cancel();
});

test("the legacy channel never reaches a package's agents", async () => {
  const s = await setup({ scopes: ["panel", "agents"], grantPackage: true, legacy: "other" });
  const r = await fetch(`${s.legacyBase}/api/peer/agents/pkg/keeper/sessions`, { headers: { authorization: "Bearer tok" } });
  expect(r.status).toBe(403);
  const snap = (await (await fetch(`${s.legacyBase}/api/peer/snapshot`, { headers: { authorization: "Bearer tok" } })).json()) as PeerSnapshot;
  expect(snap.agents.map((a) => a.id)).toEqual(["media/helper"]);
});

test("the reason a peer closes a socket for arrives, behind a large message and with more on its way from the viewer", async () => {
  const s = await setup({ scopes: ["panel", "terminal"] });
  for (let i = 0; i < 5; i++) {
    const ws = new WebSocket(`${s.base.replace("http", "ws")}/api/peers/box/terminal/ws?ticket=t1`);
    const closed = new Promise<string>((r) => { ws.onclose = (e) => r(`${e.code} ${e.reason}`); });
    await new Promise((r) => { ws.onmessage = r; });
    for (const m of ["one", "bye", "two", "three"]) ws.send(m);
    expect(await closed).toBe("4000 opened somewhere else");
  }
});

test("a terminal socket is bridged over the channel, survives another scope's removal and closes with its own", async () => {
  const s = await setup({ scopes: ["panel", "agents", "terminal"] });
  const ws = new WebSocket(`${s.base.replace("http", "ws")}/api/peers/box/terminal/ws?ticket=t1`);
  cleanups.push(() => ws.close());
  const inbox: string[] = [];
  let closed: { code: number; reason: string } | undefined;
  ws.onmessage = (e) => inbox.push(String(e.data));
  ws.onclose = (e) => { closed = { code: e.code, reason: e.reason }; };
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("socket failed")); });
  const next = async (n: number) => { await eventually(() => inbox.length >= n); return inbox[n - 1]; };
  expect(await next(1)).toBe("ready");
  ws.send("ls");
  expect(await next(2)).toBe("echo:ls");
  s.peerConns.update(s.outgoing.id, { scopes: ["panel", "terminal"] });
  ws.send("pwd");
  expect(await next(3)).toBe("echo:pwd");
  s.peerConns.update(s.outgoing.id, { scopes: ["panel"] });
  await eventually(() => closed !== undefined);
  expect(closed).toBeDefined();
  await eventually(() => s.state.terminalClosed);
  expect(s.state.terminalClosed).toBe(true);
  // A wrong ticket is the peer's refusal, before any socket opens.
  const bad = new WebSocket(`${s.base.replace("http", "ws")}/api/peers/box/terminal/ws?ticket=nope`);
  s.peerConns.update(s.outgoing.id, { scopes: ["panel", "terminal"] });
  const refusal = await new Promise<{ code: number; reason: string }>((resolve) => { bad.onclose = (e) => resolve({ code: e.code, reason: e.reason }); });
  expect(refusal.reason).toMatch(/refused|ticket/);
});

test("a forwarded model call runs on the peer as the hub's caller", async () => {
  const s = await setup({ scopes: ["panel", "model"] });
  const client = s.peers.get("box")!;
  await client.refresh();
  expect(client.snapshot?.model?.serves.map((r) => r.name)).toEqual(["codex"]);
  const rt = createPeerRuntime(client, "hub", { name: "codex", kind: "codex-cli", image: false });
  const out = await rt.complete({ prompt: "hi", model: "basic", timeoutMs: 5000, caller: "notes" } as never);
  expect(out).toMatchObject({ ok: true, text: "answer from box", backend: "peer:box" });
  expect(s.state.calls).toContain("model hub/notes");
});

test("a ledger read leaves out the hub's calls under the label they were recorded with", async () => {
  const s = await setup({ scopes: ["panel", "model"] });
  const skipOf = async (path: string) => ((await (await s.op("GET", path)).json()) as { skip: string | null }).skip;
  expect(await skipOf("/api/peer/model/usage?window=7d&skip=hub")).toBe("hub");
  // The peer's owner named the hub otherwise: its calls run, and are recorded, as `office/<app>`.
  s.peerConns.update(s.outgoing.id, { alias: "office" });
  expect(await skipOf("/api/peer/model/usage?window=7d&skip=hub")).toBe("office");
  expect(await skipOf("/api/peer/model/calls?limit=5&skip=hub")).toBe("office");
  expect(await skipOf("/api/peer/model/calls?limit=5")).toBeNull();
});

test("events are mirrored and bus calls forwarded over the channel, each under its scope", async () => {
  const s = await setup({ scopes: ["panel"] });
  const client = s.peers.get("box")!;
  await client.refresh();
  // Without the events scope the mirror has nothing to pull, and the snapshot still refreshes.
  expect(client.error).toBeUndefined();
  expect(s.state.mirrored).toEqual([]);
  s.peerConns.update(s.outgoing.id, { scopes: ["panel", "events"] });
  await client.refresh();
  expect(s.state.mirrored).toEqual(["box:media/clip.added"]);
  expect(client.provides("media", "clip")).toBe(true);
  const r = await client.forward(new Request("http://peer/", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), "/api/peer/call/media/clip", { headers: { "x-space-caller": "hub/space" } });
  expect(r.status).toBe(200);
  expect(s.state.calls).toEqual(["hub/space -> media/clip"]);
  // The caller is the connection's Space and the app named last, never this Space's own `space` or an app of it.
  for (const caller of ["space", "notes", "box/space", "other/x/notes"]) {
    expect((await s.op("POST", "/api/peer/call/media/clip", [["x-space-caller", caller]])).status).toBe(200);
  }
  expect(s.state.calls.slice(1)).toEqual(["hub/space -> media/clip", "hub/notes -> media/clip", "hub/space -> media/clip", "hub/notes -> media/clip"]);
  expect((await s.op("POST", "/api/peer/call/media/clip", [["x-space-caller", " / "]])).status).toBe(400);
});

test("none of the hub caller's credentials reach the peer and none of the peer's cookies come back", async () => {
  const s = await setup({ scopes: ["panel", "agents"] });
  const r = await fetch(`${s.base}/api/peers/box/agents/media/helper/avatar`, { headers: { cookie: "__space_session=secret", authorization: "Bearer operator-token" } });
  expect(r.status).toBe(200);
  expect(r.headers.get("set-cookie")).toBeNull();
  expect(seen.at(-1)).toEqual({ route: "avatar", authorization: null, cookie: null, caller: null });
  // The client's raw request: the peer's answer carries only the headers a hub uses.
  const raw = await s.peers.get("box")!.request("/api/peer/agents/media/helper/sessions", { headers: { authorization: "Bearer leaked", cookie: "a=b" } });
  expect(raw.headers.get("set-cookie")).toBeNull();
  expect(raw.headers.get("x-internal")).toBeNull();
  expect(raw.headers.get("content-type")).toContain("application/json");
  expect(seen.at(-1)).toMatchObject({ authorization: null, cookie: null });
});

test("a legacy peer and a connection peer side by side; one of the same name is not shown twice", async () => {
  const s = await setup({ scopes: ["panel"], legacy: "other" });
  await s.peers.refreshAll();
  expect(s.peers.status().map((p) => [p.name, p.via])).toEqual([["box", "connection"], ["david", "http"]]);
  expect(s.peers.apps(new Set()).map((a) => a.id)).toEqual(["box/media", "david/media"]);
  // The connection named after the legacy peer: the legacy one wins, the machine is listed once.
  s.hubConns.update(s.connection, { alias: "david" });
  s.connectionPeers.sync();
  expect(s.peers.status().map((p) => [p.name, p.via])).toEqual([["david", "http"]]);
  expect(s.connectionPeers.status()[0]).toMatchObject({ name: "david", state: "shadowed" });
  // A rename to a local app's name is not taken either.
  s.hubConns.update(s.connection, { alias: "notes" });
  s.connectionPeers.sync();
  expect(s.connectionPeers.status()[0]).toMatchObject({ name: "notes", state: "reserved" });
  s.hubConns.update(s.connection, { alias: null });
  s.connectionPeers.sync();
  expect(s.peers.names()).toEqual(["box", "david"]);
  // The rename route is the legacy one's; a connection peer is renamed by its alias.
  const rename = await fetch(`${s.base}/api/peers/box/rename`, { method: "POST", body: JSON.stringify({ to: "x" }) });
  expect(rename.status).toBe(400);
  expect(await rename.json()).toMatchObject({ error: expect.stringContaining("alias") });
});

test("a legacy peer that is the same Space as a connection wins under its own name", async () => {
  const s = await setup({ scopes: ["panel"], legacy: "same" });
  await s.peers.refreshAll();
  s.connectionPeers.sync();
  expect(s.peers.status().map((p) => [p.name, p.via])).toEqual([["david", "http"]]);
  expect(s.connectionPeers.status()[0]).toMatchObject({ name: "box", state: "shadowed", reason: expect.stringContaining("david") });
});

test("a hub that starts while the machine is asleep still has it, from what it last said; a revoked scope is not brought back", async () => {
  const s = await setup({ scopes: ["panel"] });
  await s.peers.get("box")!.refresh();
  /** The hub started again on the same database, with no channel open. */
  const again = () => {
    const links = new PackageLinks(s.hubConns, { env: {}, name: "hub", apps: () => [] });
    const hub = new PeerHub([], { store: s.store, channel: (id, meta, body, signal, o) => links.request(id, meta, body, signal, o) }, ["box"]);
    const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
    const peers = new ConnectionPeers({ hub, catalogue, connections: s.hubConns, refreshMs: 3_600_000 });
    cleanups.push(() => { peers.close(); catalogue.close(); hub.stop(); links.close(); });
    return { hub, catalogue, peers };
  };
  const asleep = again();
  expect(asleep.peers.status()).toEqual([{ connection: s.connection, name: "box", state: "peer", granted: { scopes: ["panel"], fullTrust: false } }]);
  expect(asleep.hub.apps(new Set()).map((a) => [a.id, a.stale])).toEqual([["box/media", true]]);
  await asleep.catalogue.refresh();
  expect(asleep.hub.names()).toEqual(["box"]);
  s.peerConns.update(s.outgoing.id, { scopes: [] });
  await s.catalogue.refresh();
  expect(again().hub.names()).toEqual([]);
  s.hubConns.update(s.connection, { enabled: false });
  expect(again().peers.status()).toEqual([]);
});

test("a machine moved from a legacy peer to a connection under the same name keeps its stored snapshot", async () => {
  const snapshot: PeerSnapshot = { name: "box", id: "box-space-id", apps: [{ id: "old", name: "old", title: "Old", icon: "", status: "active", manifestOnly: false, hidden: false, agents: [], widgets: [] } as never], services: [], widgets: [], agents: [], terminal: false, capabilities: [], asOf: "2026-01-01T00:00:00.000Z" };
  const s = await setup({ scopes: [], alias: "office", stored: { name: "office", snapshot } });
  // Before the peer grants the panel scope there is no peer, and the stored rows were kept (`keep`).
  expect(s.peers.names()).toEqual([]);
  expect(s.store.get("office")?.apps.map((a) => a.name)).toEqual(["old"]);
  s.peerConns.update(s.outgoing.id, { scopes: ["panel"] });
  await s.catalogue.refresh();
  const client = s.peers.get("office")!;
  // Restored from what the hub kept under that name, shown stale until the first refresh.
  expect(s.peers.apps(new Set()).map((a) => [a.id, a.stale])).toEqual([["office/old", true]]);
  await client.refresh();
  expect(s.peers.apps(new Set()).map((a) => a.id)).toEqual(["office/media"]);
  expect(s.store.get("office")?.apps.map((a) => a.name)).toEqual(["media"]);
});
