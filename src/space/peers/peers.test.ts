import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataBlock } from "../agents/anchor.ts";
import { createAgentRoutes } from "../agents/api.ts";
import { claudeTranscriptPath } from "../runtimes/transcripts.ts";
import { SessionStore } from "../agents/sessions.ts";
import { createBusRoutes } from "../bus/api.ts";
import { Bus } from "../bus/bus.ts";
import { BusStore } from "../bus/store.ts";
import { Store } from "../scheduler/store.ts";
import { createPanelRoutes } from "../panel/api.ts";
import { HealthProbe } from "../panel/health.ts";
import { IconPacks } from "../panel/icons.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { WidgetFeed } from "../panel/widgets.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { workspacePaths } from "../workspace.ts";
import { createPeerRoutes } from "./api.ts";
import { loadPeers, parseHeaders, parseRefresh } from "./config.ts";
import { PeerHub } from "./hub.ts";
import type { AppView } from "../panel/view.ts";
import type { WidgetView } from "../panel/widgets.ts";
import { dropSameLink, dropSameUrl, peerRoute } from "./merge.ts";
import { createPeerServeRoutes } from "./serve.ts";
import { PeerStore } from "./store.ts";
import { terminalWebSocket } from "../terminal/api.ts";

// Two spaces in one process: a peer (its panel behind /api/peer/*) and a hub that merges it.

const FAKE_CLI = `
const args = process.argv.slice(2);
const msg = await new Response(Bun.stdin.stream()).text();
const out = (o) => console.log(JSON.stringify(o));
out({ type: "system", subtype: "init", session_id: "cafe0001-0000-4000-8000-000000000000", model: "fake", cwd: process.cwd() });
out({ type: "assistant", message: { content: [{ type: "text", text: "echo " + msg + " | cwd=" + process.cwd() }] } });
out({ type: "result", session_id: "cafe0001-0000-4000-8000-000000000000", is_error: false });
`;

const fakeLoopback = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/healthz")) return new Response("ok");
  if (url.includes("/api/latest")) return Response.json({ ok: true, items: [{ text: "Clip one", url: "https://media.example.com/1", time: "2026-09-05T08:00:00Z" }] });
  if (url.includes("/board?theme=")) return new Response(`<html>board ${url.split("theme=")[1]}</html>`, { headers: { "content-type": "text/html" } });
  return new Response("<html><head><meta name=\"theme-color\" content=\"#abcdef\"></head></html>", { headers: { "content-type": "text/html" } });
}) as typeof fetch;

// The media app's own socket on the peer: echoes text upper-cased and binary frames as they came,
// says which path and query it was opened with, and closes with 4100 on "bye".
const appSocket = Bun.serve<{ opened: string; auth: string | null }>({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req, server) => {
    const u = new URL(req.url);
    if (u.pathname !== "/api/live") return new Response("not found", { status: 404 });
    return server.upgrade(req, { data: { opened: u.pathname + u.search, auth: req.headers.get("authorization") } }) ? undefined : new Response("expected a socket", { status: 400 });
  },
  websocket: {
    open: (ws) => void ws.send(JSON.stringify(ws.data)),
    message: (ws, m) => {
      if (m === "bye") ws.close(4100, "done here");
      else ws.send(typeof m === "string" ? m.toUpperCase() : m);
    },
  },
});

let peerServer: ReturnType<typeof Bun.serve>;
let hubServer: ReturnType<typeof Bun.serve>;
let peerBase = "";
let hub = "";
let mediaDir = "";
let peerHomeDir = "";
let hubHome = "";
let clock = 1_000_000;
let outage = false;
let lastHeaders: Record<string, string> = {};
const hubDb = new Database(":memory:");
const hubRegistry = new AppRegistry();
let peers: PeerHub;
// The bus on both sides: the peer's media app provides `clip` and publishes `clip.added`; the hub mirrors and forwards.
/** The Space's own cards on the peer (work's, and made widgets). */
let peerOwnWidgets: WidgetView[] = [];
let peerEvents: Store;
let hubIcons: IconPacks;
let hubEvents: Store;
// The peer's app-model routes, stubbed: what reached them, after the token check.
const peerOverrides: { app: string; body: unknown }[] = [];
const peerAppModels = {
  "/api/peer/model/apps": {
    GET: () => Response.json({ ok: true, apps: [{ app: "media", rows: [{ tag: null, model: "codex/basic", source: "default" }] }, { app: "secret", rows: [] }], options: [{ value: "codex/basic", runtime: "codex", tier: "basic", model: "gpt-mini" }] }),
  },
  "/api/peer/apps/:app/model": {
    PATCH: async (req: Request & { params: Record<string, string> }) => {
      peerOverrides.push({ app: req.params.app!, body: await req.json() });
      return Response.json({ ok: true, app: req.params.app, rows: [] });
    },
  },
};
// The peer's task routes, stubbed the same way.
const peerTaskModels: { id: string; body: unknown }[] = [];
const peerTaskList = [{ id: "media.sync", app: "media", name: "sync" }, { id: "secret.sweep", app: "secret", name: "sweep" }];
const peerTasks = {
  "/api/peer/tasks": { GET: () => Response.json({ ok: true, tasks: peerTaskList }) },
  "/api/peer/tasks/models": { GET: () => Response.json({ ok: true, models: [{ value: "codex/basic" }] }) },
  "/api/peer/tasks/:id": {
    GET: (req: Request & { params: Record<string, string> }) => {
      const task = peerTaskList.find((t) => t.id === req.params.id);
      return task ? Response.json({ ok: true, task }) : Response.json({ ok: false, error: "unknown task" }, { status: 404 });
    },
  },
  "/api/peer/tasks/:id/runs": { GET: (req: Request & { params: Record<string, string> }) => Response.json({ ok: true, runs: [{ id: 1, taskId: req.params.id, limit: new URL(req.url).searchParams.get("limit") }] }) },
  "/api/peer/tasks/:id/model": {
    PATCH: async (req: Request & { params: Record<string, string> }) => {
      peerTaskModels.push({ id: req.params.id!, body: await req.json() });
      return Response.json({ ok: true, task: peerTaskList.find((t) => t.id === req.params.id) });
    },
  },
};
const mirrored: { peer: string; app: string; name: string }[] = [];

// The hub's fetch: the real one towards the peer, with a switch that simulates the peer being unreachable.
const hubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (outage) throw new Error("connect ECONNREFUSED");
  lastHeaders = Object.fromEntries(new Headers(init?.headers).entries());
  return fetch(input, init);
}) as typeof fetch;

beforeAll(async () => {
  // ---- the peer: one app with a page, a service, an agent, two widgets
  const peerHome = await realpath(await mkdtemp(join(tmpdir(), "space-peer-")));
  peerHomeDir = peerHome;
  const pws = workspacePaths(peerHome);
  mediaDir = join(pws.apps, "media");
  await mkdir(join(mediaDir, "agents", ".git"), { recursive: true });
  await mkdir(join(mediaDir, ".git"), { recursive: true });
  await writeFile(
    join(mediaDir, "space.yaml"),
    `name: media
title: Media
description: Clips and streams.
icon: icon.svg
url: https://media.example.com
service: { command: bun src/index.ts, port: 8731, health: /healthz }
agents:
  - { name: helper, title: Helper, prompt: agents/helper.md, tools: [Read] }
widgets:
  - { name: latest, title: Media · Latest, source: /api/latest, link: /#latest }
  - { name: board, kind: embed, source: /board }
`,
  );
  await writeFile(join(mediaDir, "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  await writeFile(join(mediaDir, "agents", "helper.md"), "You help with media.");
  await mkdir(join(pws.apps, "secret"), { recursive: true });
  await writeFile(join(pws.apps, "secret", "space.yaml"), "name: secret\nurl: https://secret.example.com\n");
  await writeFile(join(peerHome, "fake-claude.js"), FAKE_CLI);
  const runtimes = claudeOnly(["bun", join(peerHome, "fake-claude.js")]);
  const peerRegistry = new AppRegistry();
  for (const n of ["media", "secret"]) await peerRegistry.set(await loadManifest(join(pws.apps, n)));
  const peerDb = new Database(":memory:");
  const peerLayout = new LayoutStore(peerDb);
  peerLayout.hide("secret", true); // hidden on the peer: never reaches the hub
  // The peer's own panel has an icon pack; its snapshot must still carry the manifest icons.
  const peerIcons = new IconPacks(peerHome, peerDb);
  await peerIcons.write("mine", "app", "media", "image/svg+xml", new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"));
  await peerIcons.write("mine", "agent", "media/helper", "image/svg+xml", new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"));
  await peerIcons.setActive("mine");
  const peerPanel = createPanelRoutes({ ws: pws, registry: peerRegistry, layout: peerLayout, widgets: new WidgetFeed(peerRegistry, { fetch: fakeLoopback }), health: new HealthProbe({ fetch: fakeLoopback }), onCreate: async () => {}, onRemove: async () => {}, fetch: fakeLoopback, icons: peerIcons, ownWidgets: async () => peerOwnWidgets });
  const peerAgents = createAgentRoutes({ ws: pws, registry: peerRegistry, layout: peerLayout, sessions: new SessionStore(peerDb), runtimes, defaultModel: "sonnet", home: peerHome, icons: peerIcons });
  peerEvents = new Store(":memory:");
  // The port is fixed here: an earlier test uninstalls media from the peer's registry, the bus keeps its manifest until re-sync.
  const peerBus = new Bus({
    store: new BusStore(":memory:"),
    events: peerEvents,
    servicePort: (app) => (app === "media" ? 8731 : undefined),
    // A binary body is answered with the bytes that arrived, so a test can tell whether they survived the way here.
    fetch: async (url, init) => {
      const headers = new Headers(init.headers);
      const bytes = headers.get("content-type") === "application/octet-stream" && init.body instanceof ArrayBuffer ? [...new Uint8Array(init.body)] : undefined;
      return Response.json({ echo: headers.get("x-space-caller"), url, ...(bytes ? { bytes } : {}) });
    },
    log: () => {},
  });
  peerBus.syncApp("media", { events: { publishes: [{ name: "clip.added" }], consumes: [] }, provides: [{ name: "clip", method: "POST", path: "/api/clip", timeoutMs: 5000 }] });
  // The peer routes may upgrade a socket (the terminal's), so the server declares a websocket handler.
  peerServer = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: { ...peerPanel, ...peerAgents, ...createPeerServeRoutes({ token: "s3cret", name: "peer-box", id: "peer-space-id", panel: peerPanel, agents: peerAgents, servicePort: (app) => peerRegistry.get(app)?.manifest.service?.port && appSocket.port, fetch: fakeLoopback, bus: peerBus, events: peerEvents, appModels: peerAppModels, tasks: peerTasks, ledger: { "/api/peer/model/usage": { GET: () => Response.json({ ok: true, name: "peer-box" }) }, "/api/peer/model/calls": { GET: () => Response.json({ ok: true, name: "peer-box", calls: [] }) } }, allowApp: (app) => app !== "secret", inventory: () => ({ machine: "", via: "local", clis: [{ cli: "claude", kind: "claude-code", installed: true, signedIn: true, version: "2.1.3", configured: true, runtimes: ["claude"] }, { cli: "codex", kind: "codex-cli", installed: true, signedIn: false, configured: false, runtimes: [] }, { cli: "dsh", kind: "deepseek-harness", installed: false, configured: false, runtimes: [] }] }) }) }, websocket: terminalWebSocket });
  peerBase = `http://127.0.0.1:${peerServer.port}`;

  // ---- the hub: a local app, a link app that duplicates the peer's app, and the peer
  hubHome = await realpath(await mkdtemp(join(tmpdir(), "space-hub-")));
  const hws = workspacePaths(hubHome);
  await mkdir(join(hws.apps, "notes", ".git"), { recursive: true });
  await writeFile(join(hws.apps, "notes", "space.yaml"), "name: notes\ntitle: Notes\nicon: '📝'\nurl: https://notes.example.com\nagents:\n  - { name: librarian }\n");
  await mkdir(join(hws.apps, "media-link"), { recursive: true });
  await writeFile(join(hws.apps, "media-link", "space.yaml"), "name: media-link\ntitle: Media (link)\nicon: '🎬'\nurl: https://media.example.com\n");
  for (const n of ["notes", "media-link"]) await hubRegistry.set(await loadManifest(join(hws.apps, n)));
  const layout = new LayoutStore(hubDb);
  hubEvents = new Store(":memory:");
  peers = new PeerHub([{ name: "david", url: peerBase, token: "s3cret", headers: { "X-Access": "svc" }, refreshMs: 10_000 }], {
    store: new PeerStore(hubDb),
    fetch: hubFetch,
    now: () => clock,
    onEvents: (peer, list) => {
      for (const e of list) {
        hubEvents.addEvent(e, e.at ?? clock);
        mirrored.push({ peer, app: e.app, name: e.name });
      }
    },
  });
  const hubBus = new Bus({ store: new BusStore(":memory:"), events: hubEvents, servicePort: () => undefined, log: () => {} });
  const hubBusRoutes = createBusRoutes({ bus: hubBus, store: new BusStore(":memory:"), events: hubEvents, remote: { name: "hub-box", capabilities: () => peers.capabilities(), providerOf: (a, c) => peers.providerOf(a, c), get: (n) => peers.get(n) } });
  hubIcons = new IconPacks(hubHome, hubDb);
  const hubPanel = createPanelRoutes({ ws: hws, registry: hubRegistry, layout, widgets: new WidgetFeed(hubRegistry, { fetch: fakeLoopback }), health: new HealthProbe({ fetch: fakeLoopback }), onCreate: async () => {}, onRemove: async () => {}, fetch: fakeLoopback, peers, icons: hubIcons });
  const hubAgents = createAgentRoutes({ ws: hws, registry: hubRegistry, layout, sessions: new SessionStore(hubDb), runtimes, defaultModel: "sonnet", home: hubHome, peers, icons: hubIcons });
  // The hub also serves as a peer (a hub of hubs), to check its snapshot carries only its own entries.
  hubServer = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: { ...hubPanel, ...hubAgents, ...hubBusRoutes, ...createPeerRoutes({ hub: peers, layout, registry: hubRegistry }), ...createPeerServeRoutes({ token: "hubtok", name: "hub-box", panel: hubPanel, agents: hubAgents, events: hubEvents }) }, websocket: terminalWebSocket });
  hub = `http://127.0.0.1:${hubServer.port}`;
});

afterAll(() => {
  peers.stop();
  peerServer.stop(true);
  hubServer.stop(true);
  appSocket.stop(true);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;
const get = (base: string, path: string, init?: RequestInit) => fetch(base + path, init).then(async (r) => ({ status: r.status, body: (await r.json()) as Body }));
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
// Each event is an `id:` line (run events) and a `data:` line; comments are skipped.
const events = async (r: Response) =>
  (await r.text())
    .split("\n\n")
    .map((chunk) => chunk.split("\n").find((l) => l.startsWith("data: ")))
    .filter((l): l is string => !!l)
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);

describe("peer config", () => {
  test("reads SPACE_PEER_* with companions; malformed peers are reported, not thrown", () => {
    const { peers, errors } = loadPeers({
      SPACE_PEER_DAVID: "https://space-david.example.com/",
      SPACE_PEER_DAVID_TOKEN: " tok ",
      SPACE_PEER_DAVID_HEADERS: "CF-Access-Client-Id: id; CF-Access-Client-Secret: sec",
      SPACE_PEER_DAVID_REFRESH: "1m",
      SPACE_PEER_MY_LAPTOP: "http://127.0.0.1:8701",
      SPACE_PEER_BAD: "ftp://x",
      SPACE_PEER_ORPHAN_TOKEN: "t",
      SPACE_PEER_TOO_FAST_REFRESH: "1s",
      SPACE_PEER_TOO_FAST: "http://h",
      SPACE_HUB_TOKEN: "mine",
      SPACE_API_TOKEN: "x",
      // This space's own offer (docs/model-machines.md), not a peer called "model".
      SPACE_PEER_MODEL: "codex,claude",
    });
    expect(peers).toEqual([
      { name: "david", url: "https://space-david.example.com", token: "tok", headers: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "sec" }, refreshMs: 60_000 },
      { name: "my-laptop", url: "http://127.0.0.1:8701", token: "", headers: {}, refreshMs: 30_000 },
      { name: "too-fast", url: "http://h", token: "", headers: {}, refreshMs: 10_000 },
    ]);
    expect([...errors.keys()].sort()).toEqual(["bad", "orphan"]);
    expect(errors.get("bad")).toContain("http");
    expect(parseRefresh(undefined)).toBe(30_000);
    expect(parseRefresh("500ms")).toBe(10_000);
    expect(() => parseHeaders("nonsense")).toThrow();
    expect(peerRoute("david", "/api/apps/media/icon")).toBe("/api/peers/david/apps/media/icon");
    expect(peerRoute("david", "🎬")).toBe("🎬");
    expect(peerRoute("david", "https://x/icon.png")).toBe("https://x/icon.png");
  });
});

describe("peer side", () => {
  test("the ledger routes need the bearer token too", async () => {
    expect((await get(peerBase, "/api/peer/model/usage?window=24h")).status).toBe(401);
    expect((await get(peerBase, "/api/peer/model/calls", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await get(peerBase, "/api/peer/model/usage?window=24h", { headers: { authorization: "Bearer s3cret" } })).body).toEqual({ ok: true, name: "peer-box" });
  });

  test("/api/peer/* needs the bearer token; the snapshot bundles the visible lists, the space agent included", async () => {
    expect((await get(peerBase, "/api/peer/snapshot")).status).toBe(401);
    expect((await get(peerBase, "/api/peer/snapshot", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    const r = await get(peerBase, "/api/peer/snapshot", { headers: { authorization: "Bearer s3cret" } });
    expect(r.status).toBe(200);
    expect(r.body.name).toBe("peer-box");
    // The stable id (`/api/space`): a hub follows the peer by it through a rename.
    expect(r.body.id).toBe("peer-space-id");
    // It keeps the ids of messages itself, so the hub need not (sent.ts).
    expect(r.body.requestIds).toBe(true);
    expect(r.body.apps.map((a: Body) => a.name)).toEqual(["media"]);
    expect(r.body.agents.map((a: Body) => a.id)).toEqual(["media/helper", "space/assistant", "space/director", "space/engineer", "space/operator", "space/page-editor", "space/platform-engineer", "space/ui-fixer"]);
    // The CLIs on the peer go with the snapshot, whatever it offers other spaces.
    expect(r.body.inventory.clis.map((c: Body) => c.cli)).toEqual(["claude", "codex", "dsh"]);
    expect(r.body.widgets.map((w: Body) => w.id)).toEqual(["media/board", "media/latest"]);
    expect(r.body.services).toEqual([{ app: "media", title: "Media", icon: "/api/apps/media/icon", port: 8731, health: "ok", status: "active", hidden: false }]);
    expect(typeof r.body.asOf).toBe("string");
    // Gzipped for a hub that takes it, which Bun's fetch does and unpacks; plain for one that does not.
    const packed = await fetch(`${peerBase}/api/peer/snapshot`, { headers: { authorization: "Bearer s3cret", "accept-encoding": "gzip" }, decompress: false });
    expect(packed.headers.get("content-encoding")).toBe("gzip");
    expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await packed.arrayBuffer())))).name).toBe("peer-box");
    const plain = await fetch(`${peerBase}/api/peer/snapshot`, { headers: { authorization: "Bearer s3cret", "accept-encoding": "identity" }, decompress: false });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(((await plain.json()) as Body).name).toBe("peer-box");
    expect((await fetch(`${peerBase}/api/peer/apps/media/icon`)).status).toBe(401);
  });

  test("the snapshot carries the widgets agents made, not the Space's own card", async () => {
    const own = (name: string): WidgetView => ({ id: `space/${name}`, app: "space", name, title: name, icon: "x", link: "", kind: "items", size: "1x1", refreshMs: 60_000, ok: true, items: [] });
    peerOwnWidgets = [own("work"), own("made-ab12cd34")];
    try {
      const r = await get(peerBase, "/api/peer/snapshot", { headers: { authorization: "Bearer s3cret" } });
      expect(r.body.widgets.map((w: Body) => w.id)).toEqual(["media/board", "media/latest", "space/made-ab12cd34"]);
      // It is read there and nothing else: no route of a peer makes, changes or ticks one.
      for (const path of ["/api/made-widgets", "/api/peer/made-widgets", "/api/peer/widgets/space/made-ab12cd34/action"]) expect((await get(peerBase, path, { method: "POST", headers: { authorization: "Bearer s3cret" } })).status).toBe(404);
    } finally {
      peerOwnWidgets = [];
    }
  });
});

describe("hub", () => {
  test("before the first snapshot the panel is local only and the peer reads down", async () => {
    expect((await get(hub, "/api/apps")).body.apps.map((a: Body) => a.id)).toEqual(["media-link", "notes"]);
    const p = (await get(hub, "/api/peers")).body.peers[0];
    expect(p).toMatchObject({ name: "david", health: "down", stale: true, apps: 0, duplicates: [] });
    expect(p).not.toHaveProperty("asOf");
  });

  test("merges the peer's apps, agents, widgets and services under its name, local entries first", async () => {
    await peers.refreshAll();
    expect(lastHeaders).toMatchObject({ authorization: "Bearer s3cret", "x-access": "svc" });
    const apps = (await get(hub, "/api/apps")).body.apps;
    expect(apps.map((a: Body) => a.id)).toEqual(["media-link", "notes", "david/media"]);
    const media = apps[2];
    expect(media).toMatchObject({ id: "david/media", name: "media", peer: "david", stale: false, title: "Media", icon: "/api/peers/david/apps/media/icon", url: "https://media.example.com", manifestOnly: false, hidden: false, service: { port: 8731, health: "ok" } });
    expect(media.agents[0]).toMatchObject({ id: "david/media/helper", app: "media", name: "helper", peer: "david", avatar: "/api/peers/david/apps/media/icon" });
    expect(media.widgets.map((w: Body) => w.id)).toEqual(["david/media/latest", "david/media/board"]);

    const agents = (await get(hub, "/api/agents")).body.agents;
    // The space agent of each machine: the panel groups them and the chat picks the machine.
    expect(agents.map((a: Body) => a.id)).toEqual(["notes/librarian", "space/assistant", "space/director", "space/engineer", "space/operator", "space/page-editor", "space/platform-engineer", "space/ui-fixer", "david/media/helper", "david/space/assistant", "david/space/director", "david/space/engineer", "david/space/operator", "david/space/page-editor", "david/space/platform-engineer", "david/space/ui-fixer"]);
    expect(agents[9]).toMatchObject({ app: "space", name: "assistant", peer: "david", stale: false });
    // The hub keeps the peer's CLI row with the snapshot, for the Models page and the chat's machine menu.
    expect(peers.get("david")!.snapshot!.inventory!.clis.map((c) => [c.cli, c.installed, c.signedIn])).toEqual([["claude", true, true], ["codex", true, false], ["dsh", false, undefined]]);

    const widgets = (await get(hub, "/api/widgets")).body.widgets;
    expect(widgets.map((w: Body) => w.id)).toEqual(["david/media/board", "david/media/latest"]);
    expect(widgets[1]).toMatchObject({ peer: "david", app: "media", name: "latest", stale: false, ok: true, items: [{ text: "Clip one" }], icon: "/api/peers/david/apps/media/icon" });

    const services = await get(hub, "/api/services");
    expect(services.body.services).toEqual([{ app: "media", peer: "david", title: "Media", icon: "/api/peers/david/apps/media/icon", port: 8731, health: "ok", status: "active", hidden: false }]);
    expect(services.body.peers[0]).toMatchObject({ name: "david", health: "ok", stale: false, apps: 1, agents: 8, widgets: 2, services: 1 });

    const p = (await get(hub, "/api/peers")).body.peers[0];
    expect(p).toMatchObject({ name: "david", id: "peer-space-id", url: peerBase, health: "ok", duplicates: ["media-link"] });
    expect(typeof p.asOf).toBe("string");

    // Served as a peer itself, the hub hands out only what lives on it: david's entries stay out.
    const own = await get(hub, "/api/peer/snapshot", { headers: { authorization: "Bearer hubtok" } });
    expect(own.body.apps.map((a: Body) => a.id)).toEqual(["media-link", "notes"]);
    expect(own.body.agents.map((a: Body) => a.id)).toEqual(["notes/librarian", "space/assistant", "space/director", "space/engineer", "space/operator", "space/page-editor", "space/platform-engineer", "space/ui-fixer"]);
    expect(own.body.widgets).toEqual([]);
    expect(own.body.services).toEqual([]);
  });

  test("a peer's icon pack stays on the peer; the hub's own pack covers the peer's tiles", async () => {
    const auth = { headers: { authorization: "Bearer s3cret" } };
    const snap = (await get(peerBase, "/api/peer/snapshot", auth)).body;
    expect(snap.apps[0].icon).toBe("/api/apps/media/icon");
    expect(snap.agents[0]).toMatchObject({ avatar: "/api/apps/media/icon", appIcon: "/api/apps/media/icon" });
    expect(snap.services[0].icon).toBe("/api/apps/media/icon");
    // The peer's own panel does show its pack.
    expect((await get(peerBase, "/api/apps")).body.apps[0].icon).toStartWith("/api/panel/icons/mine/app?id=media&v=");

    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
    const app = await hubIcons.write("hub", "app", "david/media", "image/svg+xml", svg);
    const agent = await hubIcons.write("hub", "agent", "david/media/helper", "image/svg+xml", svg);
    expect((await get(hub, "/api/agents")).body.agents.find((a: Body) => a.id === "david/media/helper")).toMatchObject({ avatar: "/api/peers/david/apps/media/icon" });
    await hubIcons.setActive("hub");
    expect(app.url).toStartWith("/api/panel/icons/hub/app?id=david%2Fmedia&v=");
    expect((await get(hub, "/api/agents")).body.agents.find((a: Body) => a.id === "david/media/helper")).toMatchObject({ avatar: agent.url, appIcon: app.url });
    expect((await get(hub, "/api/services")).body.services[0].icon).toBe(app.url);
    expect((await get(hub, "/api/services?icons=manifest")).body.services[0].icon).toBe("/api/peers/david/apps/media/icon");
    expect((await fetch(`${hub}${app.url}`)).headers.get("content-type")).toBe("image/svg+xml");
    await hubIcons.setActive(null);
  });

  test("forwards icons, embed pages, chat and sessions to the peer; nothing else", async () => {
    const icon = await fetch(`${hub}/api/peers/david/apps/media/icon`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toContain("svg");
    expect((await fetch(`${hub}/api/peers/david/agents/media/helper/avatar`)).status).toBe(200);
    const embed = await fetch(`${hub}/api/peers/david/widgets/media/board/embed?theme=dark`);
    expect(await embed.text()).toBe("<html>board dark</html>");
    expect(embed.headers.get("content-security-policy")).toBe("sandbox allow-scripts");

    const chat = await fetch(`${hub}/api/peers/david/agents/media/helper/chat`, jsonInit("POST", { message: "hello" }));
    expect(chat.headers.get("content-type")).toContain("text/event-stream");
    const ev = await events(chat);
    expect(ev[0]).toMatchObject({ type: "system", session_id: "cafe0001-0000-4000-8000-000000000000" });
    expect(String((ev[1] as { message: { content: { text: string }[] } }).message.content[0]!.text)).toContain(`cwd=${mediaDir}`);
    expect(ev.at(-1)).toEqual({ type: "done" });
    // The turn is a background run on the peer: listed, replayed and stopped through the hub.
    const runId = chat.headers.get("x-run-id")!;
    expect((await get(hub, "/api/peers/david/agents/runs")).body.runs[0]).toMatchObject({ id: runId, agent: "media/helper", status: "done" });
    expect((await get(hub, "/api/peers/david/agents/media/helper/runs")).body.runs[0]).toMatchObject({ id: runId });
    expect((await get(hub, `/api/peers/david/agents/media/helper/runs/${runId}`)).body.run).toMatchObject({ id: runId, status: "done" });
    expect((await events(await fetch(`${hub}/api/peers/david/agents/media/helper/runs/${runId}/events`))).map((e) => e.type)).toEqual(ev.map((e) => e.type));
    // Only its newest events, and then what was left out (docs/panel.md#following-over-a-poor-network).
    const part = async (q: string) => (await events(await fetch(`${hub}/api/peers/david/agents/media/helper/runs/${runId}/events?${q}`))) as { type: string; to?: number }[];
    const tail = await part("after=0&tail=1");
    expect(tail[0]).toMatchObject({ type: "earlier" });
    expect(tail.length).toBeLessThan(ev.length + 1);
    expect((await part(`after=0&to=${tail[0]!.to}`)).at(-1)).toEqual({ type: "done" });
    expect((await get(hub, `/api/peers/david/agents/media/helper/runs/${runId}/stop`, { method: "POST" })).body).toMatchObject({ ok: true, stopped: false });
    expect((await get(hub, "/api/peers/david/agents/media/helper/sessions")).body.sessions).toMatchObject([{ sid: "cafe0001-0000-4000-8000-000000000000", title: "hello" }]);
    expect((await get(hub, "/api/peers/david/agents/media/nobody/sessions")).status).toBe(404);
    // A peer agent's chat cards go to the peer's card routes; an app legacy peers do not share is refused there.
    const card = { v: 1, kind: "receipt", items: [{ id: "1", title: "Clip" }], state: "card-state" };
    expect((await get(hub, "/api/peers/david/agents/cards/state", jsonInit("POST", { agent: "media/helper", card }))).body).toEqual({ ok: false, error: "cards cannot reach apps on this space" });
    expect((await get(hub, "/api/peers/david/agents/cards/state", jsonInit("POST", { agent: "secret/x", card }))).status).toBe(403);
    expect((await get(hub, "/api/peers/david/agents/cards/action", jsonInit("POST", { token: "gone", card: 0, action: "undo" }))).body).toMatchObject({ readOnly: true });

    // A peer app's own API, read by an app on the hub: only GET, only /api/, only apps with a service.
    const proxied = await get(hub, "/api/peers/david/apps/media/proxy/api/latest?since=1");
    expect(proxied.status).toBe(200);
    expect(proxied.body.items[0].text).toBe("Clip one");
    expect((await fetch(`${hub}/api/peers/david/apps/notes-link/proxy/api/latest`)).status).toBe(404);
    expect((await fetch(`${hub}/api/peers/david/apps/media/proxy/board`)).status).toBe(404);
    expect((await fetch(`${hub}/api/peers/david/apps/media/proxy/api/latest`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${peerBase}/api/peer/apps/media/proxy/api/latest`)).status).toBe(401);

    expect((await fetch(`${hub}/api/peers/nope/apps/media/icon`)).status).toBe(404);
    expect((await fetch(`${hub}/api/peers/david/apps/media`)).status).toBe(404);
    expect((await fetch(`${hub}/api/peers/david/panel/layout`)).status).toBe(404);
    expect((await fetch(`${hub}/api/peers/david/apps`, jsonInit("POST", { name: "x" }))).status).toBe(404);
  });

  test("a peer agent's chat, steer and session carry the page context and an attachment as they came", async () => {
    const context = { summary: "Clips, newest first", items: [{ kind: "clip", id: 1, title: "Clip one", body: "dropped" }] };
    const chat = await fetch(`${hub}/api/peers/david/agents/media/helper/chat`, jsonInit("POST", { message: "which one?", context, attach: { selection: "Clip one" } }));
    const ev = await events(chat);
    const text = String((ev[1] as { message: { content: { text: string }[] } }).message.content[0]!.text);
    // Cleaned on the peer, where the agent runs: once each, before the message.
    expect(text.split("<space-context>").length - 1).toBe(1);
    expect(text).toContain('{"summary":"Clips, newest first","items":[{"kind":"clip","id":1,"title":"Clip one"}]}');
    expect(text).toContain('<space-attached>\n{"selection":"Clip one"}');
    expect(text).not.toContain("dropped");
    // Steer takes an attachment there too: a malformed one is the peer's 400, a good one reaches the ended turn's 409.
    const runId = chat.headers.get("x-run-id")!;
    expect((await get(hub, `/api/peers/david/agents/media/helper/runs/${runId}/steer`, jsonInit("POST", { message: "x", attach: "junk" }))).body).toMatchObject({ ok: false, error: expect.stringContaining("attach must be an object") });
    expect((await get(hub, `/api/peers/david/agents/media/helper/runs/${runId}/steer`, jsonInit("POST", { message: "x", attach: { selection: "y" } }))).status).toBe(409);
    // The session as the hub reads it: the person's words, and the context it began with.
    const sid = "cafe0001-0000-4000-8000-000000000000";
    const anchor = { summary: "Clips, newest first", items: [{ kind: "clip", id: 1, title: "Clip one" }] };
    const file = claudeTranscriptPath(mediaDir, sid, peerHomeDir);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, [JSON.stringify({ type: "user", message: { content: `${dataBlock("context", anchor)}\n\n${dataBlock("attached", { selection: "Clip one" })}\n\nwhich one?` } }), JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "that one" }] } })].join("\n"));
    const session = await get(hub, `/api/peers/david/agents/media/helper/sessions/${sid}`);
    expect(session.body.context).toEqual(anchor);
    expect(session.body.messages[0]).toEqual({ role: "user", text: "which one?", attached: { selection: "Clip one" } });
  });

  test("a socket of the peer app is bridged through the hub in both directions", async () => {
    const ws = new WebSocket(`${hub.replace("http", "ws")}/api/peers/david/apps/media/proxy/api/live?room=7`);
    ws.binaryType = "arraybuffer";
    const got: (string | number[])[] = [];
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.onclose = (e) => resolve({ code: e.code, reason: e.reason });
    });
    const next = (n: number) =>
      new Promise<void>((resolve) => {
        const check = () => (got.length >= n ? resolve() : setTimeout(check, 5));
        check();
      });
    ws.onmessage = (e) => void got.push(typeof e.data === "string" ? e.data : [...new Uint8Array(e.data as ArrayBuffer)]);
    // Sent before the far end is open: queued by the bridge, not lost.
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));
    ws.send("hello");
    ws.send(new Uint8Array([1, 2, 250]));
    await next(3);
    // The app saw its own path and query, and none of the hub's credentials.
    expect(JSON.parse(got[0] as string)).toEqual({ opened: "/api/live?room=7", auth: null });
    expect(got.slice(1)).toEqual(["HELLO", [1, 2, 250]]);
    ws.send("bye");
    expect(await closed).toEqual({ code: 4100, reason: "done here" });
  });

  test("the socket proxy keeps the rules of the GET proxy and refuses other sites", async () => {
    const open = (url: string, headers: Record<string, string> = {}) =>
      new Promise<{ opened: boolean; code: number; reason: string }>((resolve) => {
        const ws = new WebSocket(url, { headers } as unknown as string[]);
        let opened = false;
        ws.onopen = () => (opened = true);
        ws.onclose = (e) => resolve({ opened, code: e.code, reason: e.reason });
      });
    const hubWs = hub.replace("http", "ws");
    // Refused before any upgrade: another site's page, an unknown peer, a path outside /api/.
    expect((await open(`${hubWs}/api/peers/david/apps/media/proxy/api/live`, { origin: "https://evil.example" })).opened).toBe(false);
    expect((await open(`${hubWs}/api/peers/nope/apps/media/proxy/api/live`)).opened).toBe(false);
    expect((await open(`${hubWs}/api/peers/david/apps/media/proxy/board`)).opened).toBe(false);
    // The peer side still wants the hub's token.
    expect((await open(`${peerBase.replace("http", "ws")}/api/peer/apps/media/proxy/api/live`)).opened).toBe(false);
    // Upgraded on the hub, then closed with the reason when the far end refuses: no such app, no such socket.
    const noApp = await open(`${hubWs}/api/peers/david/apps/notes-link/proxy/api/live`);
    expect(noApp).toMatchObject({ code: 4002 });
    // With the HTTP answer the far end gave instead of the upgrade, whichever way this Bun reports it.
    expect(noApp.reason).toMatch(/^peer david refused the socket \(Expected 101 status code/);
    const noSocket = await open(`${hubWs}/api/peers/david/apps/media/proxy/api/nothing`);
    expect(noSocket).toMatchObject({ code: 4002 });
    expect(noSocket.reason).toContain("app media refused the socket");
  });

  test("hides a peer app on the hub only; its agents and widgets follow", async () => {
    const hide = await get(hub, "/api/peers/david/apps/media", jsonInit("PATCH", { hidden: true }));
    expect(hide.status).toBe(200);
    expect(hide.body.app).toMatchObject({ id: "david/media", hidden: true });
    expect((await get(hub, "/api/apps")).body.apps.map((a: Body) => a.id)).toEqual(["media-link", "notes"]);
    expect((await get(hub, "/api/apps?all=1")).body.apps.map((a: Body) => a.id)).toEqual(["media-link", "notes", "david/media"]);
    expect((await get(hub, "/api/agents")).body.agents.map((a: Body) => a.id)).toEqual(["notes/librarian", "space/assistant", "space/director", "space/engineer", "space/operator", "space/page-editor", "space/platform-engineer", "space/ui-fixer", "david/space/assistant", "david/space/director", "david/space/engineer", "david/space/operator", "david/space/page-editor", "david/space/platform-engineer", "david/space/ui-fixer"]);
    expect((await get(hub, "/api/widgets")).body.widgets).toEqual([]);
    expect((await get(hub, "/api/services")).body.services[0]).toMatchObject({ app: "media", peer: "david", hidden: true });
    // The peer itself is untouched.
    expect((await get(peerBase, "/api/apps")).body.apps.map((a: Body) => a.name)).toEqual(["media"]);
    expect((await get(hub, "/api/peers/david/apps/media", jsonInit("PATCH", { hidden: "x" }))).status).toBe(400);
    expect((await get(hub, "/api/peers/david/apps/ghost", jsonInit("PATCH", { hidden: true }))).status).toBe(404);
    expect((await get(hub, "/api/peers/david/apps/media", jsonInit("PATCH", { hidden: false }))).body.app.hidden).toBe(false);
  });

  test("layout order applies to peer entries by their prefixed id", async () => {
    await get(hub, "/api/panel/layout", jsonInit("PUT", { order: { apps: ["david/media", "notes"] } }));
    expect((await get(hub, "/api/apps")).body.apps.map((a: Body) => a.id)).toEqual(["david/media", "notes", "media-link"]);
    await get(hub, "/api/panel/layout", jsonInit("PUT", { order: { apps: [] } }));
  });

  test("a peer that stops answering keeps its last snapshot, muted and without health claims", async () => {
    outage = true;
    clock += 25_000; // beyond two refresh periods
    await peers.refreshAll();
    const p = (await get(hub, "/api/peers")).body.peers[0];
    expect(p).toMatchObject({ name: "david", health: "down", stale: true, error: expect.stringContaining("ECONNREFUSED"), apps: 1 });
    const media = (await get(hub, "/api/apps")).body.apps.find((a: Body) => a.id === "david/media");
    expect(media).toMatchObject({ stale: true, service: { port: 8731, health: "unknown" } });
    expect((await get(hub, "/api/widgets")).body.widgets[1]).toMatchObject({ id: "david/media/latest", stale: true, ok: true });
    expect((await get(hub, "/api/services")).body.services[0]).toMatchObject({ peer: "david", health: "unknown" });
    // Its agents stay listed, marked stale: the chat's machine menu shows that machine offline.
    expect((await get(hub, "/api/agents")).body.agents.filter((a: Body) => a.peer === "david").map((a: Body) => [a.id, a.stale])).toEqual([["david/media/helper", true], ["david/space/assistant", true], ["david/space/director", true], ["david/space/engineer", true], ["david/space/operator", true], ["david/space/page-editor", true], ["david/space/platform-engineer", true], ["david/space/ui-fixer", true]]);
    const r = await get(hub, "/api/peers/david/apps/media/icon");
    expect(r.status).toBe(502);
    expect(r.body.error).toContain("david unreachable");

    outage = false;
    await peers.refreshAll();
    expect((await get(hub, "/api/peers")).body.peers[0]).toMatchObject({ health: "ok", stale: false });
    expect((await get(hub, "/api/peers")).body.peers[0]).not.toHaveProperty("error");
  });

  test("a token the peer rejects is reported as such", async () => {
    const bad = new PeerHub([{ name: "x", url: peerBase, token: "wrong", headers: {}, refreshMs: 10_000 }], { fetch: hubFetch });
    await bad.refreshAll();
    expect(bad.status()[0]).toMatchObject({ health: "down", error: "token rejected", apps: 0 });
  });

  test("the last snapshot survives a hub restart and is listed as stale until refreshed", async () => {
    const again = new PeerHub([{ name: "david", url: peerBase, token: "s3cret", headers: {}, refreshMs: 10_000 }], { store: new PeerStore(hubDb), fetch: hubFetch, now: () => clock });
    expect(again.status()[0]).toMatchObject({ health: "down", stale: true, apps: 1 });
    expect(again.apps(new Set())[0]).toMatchObject({ id: "david/media", stale: true, service: { health: "unknown" } });
    await again.refreshAll();
    expect(again.status()[0]).toMatchObject({ health: "ok", stale: false });
    // A peer dropped from the configuration loses its stored snapshot.
    new PeerHub([], { store: new PeerStore(hubDb) });
    expect(new PeerStore(hubDb).get("david")).toBeUndefined();
  });

  test("uninstalls a peer app through the hub; the merged lists drop it at once", async () => {
    await peers.refreshAll();
    expect((await get(hub, "/api/peers/david/apps/ghost", { method: "DELETE" })).status).toBe(404);
    const del = await get(hub, "/api/peers/david/apps/media", { method: "DELETE" });
    expect(del.status).toBe(200);
    // The peer has no stop command configured: the directory still leaves its workspace.
    expect(del.body).toMatchObject({ ok: true, app: "media", stopped: "unconfigured", dir: { kind: "moved" } });
    expect((await get(peerBase, "/api/apps")).body.apps).toEqual([]);
    expect((await get(hub, "/api/apps?all=1")).body.apps.map((a: Body) => a.id)).toEqual(["media-link", "notes"]);
    expect((await get(hub, "/api/services")).body.services).toEqual([]);
    expect((await get(hub, "/api/peers/david/apps/media", { method: "DELETE" })).status).toBe(404);
  });
});

describe("bus over peers", () => {
  const auth = { headers: { authorization: "Bearer s3cret" } };

  test("the peer exports the events published there (not mirrored ones) after an id, and its snapshot lists capabilities", async () => {
    const a = peerEvents.addEvent({ app: "media", name: "clip.added", data: { id: "c1" } }, 5_000);
    peerEvents.addEvent({ app: "other", name: "x", peer: "elsewhere" }, 6_000);
    expect((await get(peerBase, "/api/peer/events")).status).toBe(401);
    const r = await get(peerBase, "/api/peer/events?since=0", auth);
    expect(r.body.events).toEqual([{ id: a.id, name: "media/clip.added", app: "media", at: new Date(5_000).toISOString(), data: { id: "c1" } }]);
    expect(r.body.latestId).toBe(a.id + 1);
    expect((await get(peerBase, `/api/peer/events?since=${a.id}`, auth)).body.events).toEqual([]);
    const snap = await get(peerBase, "/api/peer/snapshot", auth);
    expect(snap.body.capabilities).toEqual([{ app: "media", provides: [{ name: "clip", method: "POST", path: "/api/clip", timeoutMs: 5000 }], publishes: [{ name: "clip.added" }], consumes: [] }]);
  });

  test("the hub mirrors the peer's events on refresh, each once, and keeps the cursor in its store", async () => {
    outage = false;
    await peers.refreshAll();
    expect(mirrored).toEqual([{ peer: "david", app: "media", name: "clip.added" }]);
    expect(hubEvents.listEvents({ app: "media" })[0]).toMatchObject({ name: "media/clip.added", app: "media", peer: "david", at: 5_000, data: { id: "c1" } });
    await peers.refreshAll();
    expect(mirrored).toHaveLength(1);
    const b = peerEvents.addEvent({ app: "media", name: "clip.added", data: { id: "c2" } }, 7_000);
    await peers.refreshAll();
    expect(mirrored).toHaveLength(2);
    expect(new PeerStore(hubDb).cursor("david")).toBe(b.id);
    // The hub, serving as a peer itself, does not pass mirrored events on.
    expect((await get(hub, "/api/peer/events?since=0", { headers: { authorization: "Bearer hubtok" } })).body.events).toEqual([]);
  });

  test("a page filled with a hidden app's events still moves the hub's cursor on", async () => {
    const start = new PeerStore(hubDb).cursor("david");
    const hidden = Array.from({ length: 201 }, (_, i) => peerEvents.addEvent({ app: "secret", name: "tick", data: { i } }, 8_000 + i));
    const page = await get(peerBase, `/api/peer/events?since=${start}&limit=2`, auth);
    expect(page.body).toMatchObject({ events: [], next: hidden[1]!.id });
    const seen = mirrored.length;
    await peers.refreshAll(); // 200 hidden events: nothing mirrored, but the cursor moves past them
    expect(new PeerStore(hubDb).cursor("david")).toBe(hidden[199]!.id);
    const c = peerEvents.addEvent({ app: "media", name: "clip.added", data: { id: "c3" } }, 9_000);
    await peers.refreshAll();
    expect(mirrored.slice(seen)).toEqual([{ peer: "david", app: "media", name: "clip.added" }]);
    expect(new PeerStore(hubDb).cursor("david")).toBe(c.id);
  });

  test("a call to an app only the peer provides is forwarded there as <hub>/<caller>, and the catalogue merges the peer's", async () => {
    const r = await fetch(`${hub}/api/call/media/clip`, jsonInit("POST", { n: 1 }));
    expect(r.status).toBe(200);
    expect(r.headers.get("x-space-call-peer")).toBe("david");
    expect(await r.json()).toEqual({ echo: "hub-box/space", url: "http://127.0.0.1:8731/api/clip" });
    expect((await fetch(`${hub}/api/call/david/media/clip`, { method: "POST" })).status).toBe(200);
    // A body that is not text (a recording, an image) reaches the peer's app byte for byte.
    const bytes = [0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28];
    const binary = await fetch(`${hub}/api/call/media/clip`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(bytes) });
    expect(((await binary.json()) as Body).bytes).toEqual(bytes);
    expect((await get(hub, "/api/call/nowhere/media/clip", { method: "POST" })).status).toBe(404);
    expect((await get(hub, "/api/call/media/nope", { method: "POST" })).status).toBe(404);
    expect((await get(peerBase, "/api/peer/call/media/clip", { method: "POST", headers: { authorization: "Bearer s3cret" } })).status).toBe(400);
    const cat = await get(hub, "/api/capabilities");
    expect(cat.body.apps.map((a: Body) => a.app)).toContain("david/media");
    expect(cat.body.apps.find((a: Body) => a.app === "david/media")).toMatchObject({ peer: "david", provides: [{ name: "clip" }] });
    expect((await get(hub, "/api/calls?app=david/media")).body.calls[0]).toMatchObject({ caller: "space", app: "david/media", capability: "clip", status: 200, ok: true });
  });

  test("the catalogue carries each peer's health and snapshot time; a call to a peer that is down is refused at once", async () => {
    await peers.refreshAll();
    const asOf = peers.get("david")!.snapshot!.asOf;
    expect(peers.capabilities().find((a) => a.app === "david/media")).toMatchObject({ peer: "david", health: "ok", asOf });
    expect((await get(hub, "/api/capabilities")).body.apps.find((a: Body) => a.app === "david/media")).toMatchObject({ peer: "david", health: "ok", asOf });

    outage = true;
    clock += 25_000; // beyond two refresh periods
    await peers.refreshAll();
    // One lost snapshot: the catalogue says down, a call is still tried (and fails as unreachable).
    expect(peers.get("david")!.knownDown()).toBe(false);
    expect((await get(hub, "/api/call/david/media/clip", { method: "POST" })).status).toBe(502);
    await peers.refreshAll();
    expect((await get(hub, "/api/capabilities")).body.apps.find((a: Body) => a.app === "david/media")).toMatchObject({ peer: "david", health: "down", asOf });
    // Forwarding would have failed with 502 "unreachable"; the hub does not try.
    for (const path of ["/api/call/david/media/clip", "/api/call/media/clip"]) {
      const r = await get(hub, path, { method: "POST" });
      expect(r.status).toBe(503);
      expect(r.body.error).toMatch(/^peer david is down \(snapshot \d+ min old\)$/);
    }
    expect((await get(hub, "/api/calls?app=david/media")).body.calls[0]).toMatchObject({ caller: "space", app: "david/media", capability: "clip", status: 0, ok: false, error: expect.stringContaining("is down") });

    outage = false;
    await peers.refreshAll();
    expect((await fetch(`${hub}/api/call/david/media/clip`, { method: "POST" })).status).toBe(200);
  });

  test("a peer is known to be down only after two failed refreshes in a row: just after boot a call still goes through", async () => {
    const fresh = new PeerHub([{ name: "x", url: peerBase, token: "wrong", headers: {}, refreshMs: 10_000 }], { fetch: hubFetch });
    const x = fresh.get("x")!;
    expect(x.health()).toBe("down");
    expect(x.knownDown()).toBe(false);
    await fresh.refreshAll();
    expect(x.knownDown()).toBe(false);
    await fresh.refreshAll();
    expect(x.knownDown()).toBe(true);
  });
});

describe("one tile per url", () => {
  const app = (id: string, url: string | undefined, extra: Partial<AppView> = {}): AppView =>
    ({ id, name: id.split("/").at(-1)!, title: id, icon: "x", status: "active", manifestOnly: false, hidden: false, agents: [], widgets: [], ...(url ? { url } : {}), ...extra }) as AppView;
  test("a peer app with a local real app's url, or an earlier peer's, is dropped; link apps and url-less entries do not count", () => {
    const local = [app("usage", "https://usage.example.com/?lang={lang}"), app("media-link", "https://media.example.com", { manifestOnly: true }), app("agent-only", undefined)];
    const remote = [app("a/usage", "https://usage.example.com/?lang={lang}"), app("a/media", "https://media.example.com"), app("a/tool", "https://tool.example.com"), app("b/usage", "https://usage.example.com/?lang={lang}"), app("b/tool", "https://tool.example.com"), app("b/silent", undefined)];
    expect(dropSameUrl(local, remote).map((a) => a.id)).toEqual(["a/media", "a/tool", "b/silent"]);
  });
  test("widget cards follow the same rule by link", () => {
    const w = (id: string, link: string) => ({ id, app: id.split("/").at(-1)!, name: "n", title: "t", kind: "items", size: "1x1", link, icon: "x", items: [] }) as unknown as WidgetView;
    expect(dropSameLink([w("usage/usage", "https://usage.example.com/")], [w("a/usage/usage", "https://usage.example.com/"), w("a/media/latest", "https://media.example.com/#latest"), w("b/media/latest", "https://media.example.com/#latest")]).map((x) => x.id)).toEqual(["a/media/latest"]);
  });
});

describe("tasks over peers", () => {
  const auth = { authorization: "Bearer s3cret" };

  test("the peer lists its tasks, runs and task models only with the token, minus apps it does not share", async () => {
    expect((await get(peerBase, "/api/peer/tasks")).status).toBe(401);
    expect((await get(peerBase, "/api/peer/tasks", { headers: auth })).body.tasks.map((t: Body) => t.id)).toEqual(["media.sync"]);
    expect((await get(peerBase, "/api/peer/tasks/models", { headers: auth })).body.models[0].value).toBe("codex/basic");
    expect((await get(peerBase, "/api/peer/tasks/media.sync/runs")).status).toBe(401);
    expect((await get(peerBase, "/api/peer/tasks/media.sync/runs?limit=5", { headers: auth })).body.runs).toEqual([{ id: 1, taskId: "media.sync", limit: "5" }]);
    expect((await get(peerBase, "/api/peer/tasks/secret.sweep/runs", { headers: auth })).status).toBe(403);
    expect((await get(peerBase, "/api/peer/tasks/ghost/runs", { headers: auth })).status).toBe(404);
    expect((await fetch(`${peerBase}/api/peer/tasks/secret.sweep/model`, { ...jsonInit("PATCH", { model: null }), headers: { "content-type": "application/json", ...auth } })).status).toBe(403);
    // The list is the only way to read a task: the route by id stays inside the peer.
    expect((await get(peerBase, "/api/peer/tasks/media.sync", { headers: auth })).status).toBe(404);
  });

  test("the hub forwards the list and the runs, and a same-origin model change", async () => {
    peerTaskModels.length = 0;
    expect((await get(hub, "/api/peers/david/tasks")).body.tasks.map((t: Body) => t.id)).toEqual(["media.sync"]);
    expect((await get(hub, "/api/peers/david/tasks/models")).body.models.length).toBe(1);
    expect((await get(hub, "/api/peers/david/tasks/media.sync/runs?limit=20")).body.runs[0].limit).toBe("20");
    expect((await get(hub, "/api/peers/ghost/tasks")).status).toBe(404);
    const body = { model: "codex/basic" };
    expect((await fetch(`${hub}/api/peers/david/tasks/media.sync/model`, jsonInit("PATCH", body))).status).toBe(403);
    const ok = await fetch(`${hub}/api/peers/david/tasks/media.sync/model`, { ...jsonInit("PATCH", body), headers: { "content-type": "application/json", origin: hub } });
    expect(ok.status).toBe(200);
    expect(peerTaskModels).toEqual([{ id: "media.sync", body }]);
  });
});

describe("app models over peers", () => {
  test("the peer lists its app models and takes an override only with the token, minus apps it does not share", async () => {
    expect((await get(peerBase, "/api/peer/model/apps")).status).toBe(401);
    const r = await get(peerBase, "/api/peer/model/apps", { headers: { authorization: "Bearer s3cret" } });
    expect(r.body.apps.map((a: Body) => a.app)).toEqual(["media"]);
    expect(r.body.options[0].value).toBe("codex/basic");
    expect((await fetch(`${peerBase}/api/peer/apps/media/model`, jsonInit("PATCH", { model: "codex/basic" }))).status).toBe(401);
    expect((await fetch(`${peerBase}/api/peer/apps/secret/model`, { ...jsonInit("PATCH", { model: "codex/basic" }), headers: { "content-type": "application/json", authorization: "Bearer s3cret" } })).status).toBe(403);
  });

  test("the hub forwards the list, and a same-origin change, to the peer", async () => {
    peerOverrides.length = 0;
    const list = await get(hub, "/api/peers/david/model/apps");
    expect(list.status).toBe(200);
    expect(list.body.apps.map((a: Body) => a.app)).toEqual(["media"]);
    expect((await get(hub, "/api/peers/ghost/model/apps")).status).toBe(404);
    const body = { tag: "curate", model: "codex/basic" };
    expect((await fetch(`${hub}/api/peers/david/apps/media/model`, jsonInit("PATCH", body))).status).toBe(403);
    const ok = await fetch(`${hub}/api/peers/david/apps/media/model`, { ...jsonInit("PATCH", body), headers: { "content-type": "application/json", origin: hub } });
    expect(ok.status).toBe(200);
    expect(peerOverrides).toEqual([{ app: "media", body }]);
  });
});
