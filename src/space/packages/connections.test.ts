import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { terminalWebSocket } from "../terminal/api.ts";
import { rejection } from "../testing.ts";
import { Connections } from "./connections.ts";
import { CHANNEL_PROTOCOL } from "./channel.ts";
import { PackageLinks, createConnectionRoutes } from "./links.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); });
function store() { const db = new Database(":memory:"); cleanups.push(() => db.close()); return new Connections(db, crypto.randomUUID()); }

test("local grants default closed, credentials bind remote identity and patches are atomic", () => {
  const hub = store(), peer = store();
  const { connection, token } = hub.create({ remoteSpaceId: peer.spaceId, direction: "incoming", apps: ["notes"] });
  expect(hub.authenticate(token!, peer.spaceId)?.id).toBe(connection.id);
  expect(hub.authenticate(token!, crypto.randomUUID())).toBeUndefined();
  const reverse = peer.create({ remoteSpaceId: hub.spaceId, direction: "outgoing", url: "https://hub.example", tokenEnv: "HUB_ACCESS" }).connection;
  expect(peer.allows(reverse.id, "notes")).toBe(false);
  peer.update(reverse.id, { apps: ["notes"] });
  expect(peer.allows(reverse.id, "notes")).toBe(true);
  expect(() => peer.update(reverse.id, { apps: ["secret"], enabled: "yes" })).toThrow();
  expect(peer.allows(reverse.id, "notes")).toBe(true);
  expect(() => peer.update(reverse.id, { apps: ["other-peer/notes"] })).toThrow();
  const next = hub.rotate(connection.id);
  expect(hub.authenticate(token!, peer.spaceId)).toBeUndefined();
  expect(hub.authenticate(next, peer.spaceId)?.id).toBe(connection.id);
  expect(JSON.stringify(hub.list())).not.toContain(next);
  expect(() => peer.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "http://public.example", tokenEnv: "TOKEN" })).toThrow(/HTTPS/);
});

test("a removed connection loses its credential and grants and can be created again", () => {
  const hub = store(), peer = store();
  const first = hub.create({ remoteSpaceId: peer.spaceId, direction: "incoming", apps: ["notes"] });
  expect(() => hub.create({ remoteSpaceId: peer.spaceId, direction: "incoming" })).toThrow();
  const seen: string[] = []; hub.onChange((id) => seen.push(id));
  expect(hub.remove(first.connection.id).id).toBe(first.connection.id);
  expect(seen).toEqual([first.connection.id]);
  expect(hub.authenticate(first.token!, peer.spaceId)).toBeUndefined();
  expect(hub.allows(first.connection.id, "notes")).toBe(false);
  expect(() => hub.remove(first.connection.id)).toThrow(/not found/);
  const second = hub.create({ remoteSpaceId: peer.spaceId, direction: "incoming" });
  expect(second.connection.apps).toEqual([]);
  expect(hub.authenticate(second.token!, peer.spaceId)?.id).toBe(second.connection.id);
});

test("one outbound peer connection carries both directions; reverse grants are enforced and revocable", async () => {
  const hubStore = store(), peerStore = store();
  const incoming = hubStore.create({ remoteSpaceId: peerStore.spaceId, direction: "incoming", apps: ["hub-app"] });
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => [{ app: "hub-app", title: "Hub", version: "1.0.0" }], handle: async () => new Response("hub content") });
  cleanups.push(() => hub.close());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: hub, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => server.stop(true));
  const outgoing = peerStore.create({ remoteSpaceId: hubStore.spaceId, direction: "outgoing", url: server.url.origin, tokenEnv: "HUB_ACCESS" }).connection;
  let streamAborted = false;
  let otherAborted = false;
  // A stream that keeps delivering: a chunk every 10 ms until it is cancelled.
  const ticking = (signal: AbortSignal, onAbort: () => void) => {
    signal.addEventListener("abort", onAbort);
    let timer: ReturnType<typeof setInterval>;
    return new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("event")); timer = setInterval(() => { try { c.enqueue(new TextEncoder().encode(".")); } catch { clearInterval(timer); } }, 10); },
      cancel() { clearInterval(timer); },
    }));
  };
  const peer = new PackageLinks(peerStore, { env: { HUB_ACCESS: incoming.token }, apps: () => [{ app: "peer-app", title: "Peer", version: "1.0.0" }, { app: "peer-other", title: "Other", version: "1.0.0" }], handle: async (_c, meta, _body, signal) => {
    if ((meta as { path: string }).path === "/stream") return ticking(signal, () => { if ((meta as { app: string }).app === "peer-app") streamAborted = true; else otherAborted = true; });
    return new Response("peer content");
  } });
  cleanups.push(() => peer.close());
  peer.refresh();
  const connected = async () => {
    for (let i = 0; i < 100; i++) { if (peer.status()[0]?.connected && hub.status()[0]?.connected) return; await Bun.sleep(10); }
    throw new Error("connection did not establish");
  };
  await connected();
  expect(await (await peer.request(outgoing.id, { operation: "fetch", app: "hub-app", path: "/" })).text()).toBe("hub content");
  expect((await hub.request(incoming.connection.id, { operation: "fetch", app: "peer-app", path: "/" })).status).toBe(403);
  expect((await (await hub.request(incoming.connection.id, { operation: "catalogue" })).json() as { apps: unknown[] }).apps).toEqual([]);
  peerStore.update(outgoing.id, { apps: ["peer-app"] });
  await connected();
  expect(await (await hub.request(incoming.connection.id, { operation: "fetch", app: "peer-app", path: "/" })).text()).toBe("peer content");
  expect((await peer.request(outgoing.id, { operation: "install", app: "hub-app" })).status).toBe(403);
  // Adding an app closes nothing: the stream opened before keeps flowing on the same channel.
  const streaming = await hub.request(incoming.connection.id, { operation: "fetch", app: "peer-app", path: "/stream" });
  const reader = streaming.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("event");
  const channel = (peer as unknown as { live: Map<string, { channel?: unknown }> }).live.get(outgoing.id)!.channel;
  peerStore.update(outgoing.id, { apps: ["peer-app", "peer-other"] });
  expect((await reader.read()).value).toBeDefined();
  const other = (await hub.request(incoming.connection.id, { operation: "fetch", app: "peer-other", path: "/stream" })).body!.getReader();
  expect(new TextDecoder().decode((await other.read()).value)).toBe("event");
  // Removing one app ends only its streams; the channel and the other app's stream stay up.
  // (`rejection`, not `expect().rejects`: this code runs inside the hub socket's callback; testing.ts says why.)
  peerStore.update(outgoing.id, { apps: ["peer-other"] });
  const drained = async () => { for (;;) { const r = await reader.read(); if (r.done) return "ended"; } };
  expect((await rejection(drained()))?.message).toMatch(/cancelled/);
  expect(streamAborted).toBe(true);
  expect(otherAborted).toBe(false);
  expect((await other.read()).done).toBe(false);
  expect((peer as unknown as { live: Map<string, { channel?: unknown }> }).live.get(outgoing.id)!.channel).toBe(channel);
  expect(peer.status()[0]?.connected).toBe(true);
  // New requests to the revoked app are refused at once, without a reconnect.
  expect((await hub.request(incoming.connection.id, { operation: "fetch", app: "peer-app", path: "/" })).status).toBe(403);
  expect((await hub.request(incoming.connection.id, { operation: "fetch", app: "peer-other", path: "/" })).status).toBe(200);
  await other.cancel();
  for (let i = 0; i < 100 && !otherAborted; i++) await Bun.sleep(5);
  otherAborted = false;
  // Disabling still closes the whole channel and every stream on it.
  const last = (await hub.request(incoming.connection.id, { operation: "fetch", app: "peer-other", path: "/stream" })).body!.getReader();
  await last.read();
  peerStore.update(outgoing.id, { enabled: false });
  const rest = async () => { for (;;) { const r = await last.read(); if (r.done) return "ended"; } };
  expect(await rejection(rest())).toBeInstanceOf(Error);
  expect(otherAborted).toBe(true);
  expect(peer.status()[0]?.connected).toBe(false);
});

test("bodies of several MiB cross a real socket intact in both directions as binary frames", async () => {
  const hubStore = store(), peerStore = store();
  const incoming = hubStore.create({ remoteSpaceId: peerStore.spaceId, direction: "incoming", apps: ["hub-app"] });
  // Every byte value, so a text or encoding mistake shows; each app echoes the body it is sent.
  const big = new Uint8Array(5 * 1024 ** 2 + 123).map((_, i) => (i * 7 + (i >> 11)) & 0xff);
  const echo = async (_c: unknown, _meta: unknown, body: ReadableStream<Uint8Array>) => new Response(new Uint8Array(await new Response(body).arrayBuffer()));
  // A proxied request asks whether the app is this Space's own; it does not build the list of shared apps.
  let listed = 0;
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => { listed++; return []; }, owns: (app) => app === "hub-app", handle: echo });
  cleanups.push(() => hub.close());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: hub, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => server.stop(true));
  const outgoing = peerStore.create({ remoteSpaceId: hubStore.spaceId, direction: "outgoing", url: server.url.origin, tokenEnv: "HUB_ACCESS", apps: ["peer-app"] }).connection;
  const peer = new PackageLinks(peerStore, { env: { HUB_ACCESS: incoming.token }, apps: () => [{ app: "peer-app", title: "Peer", version: "1.0.0" }], handle: echo });
  cleanups.push(() => peer.close());
  peer.refresh();
  for (let i = 0; i < 100 && !(peer.status()[0]?.connected && hub.status()[0]?.connected); i++) await Bun.sleep(10);
  const [up, down] = await Promise.all([
    peer.request(outgoing.id, { operation: "fetch", app: "hub-app", path: "/" }, new Response(big).body),
    hub.request(incoming.connection.id, { operation: "fetch", app: "peer-app", path: "/" }, new Response(big).body),
  ]);
  const [a, b] = await Promise.all([up.arrayBuffer(), down.arrayBuffer()]);
  expect(listed).toBe(0);
  expect(Buffer.from(a).equals(Buffer.from(big))).toBe(true);
  expect(Buffer.from(b).equals(Buffer.from(big))).toBe(true);
  expect(peer.status()[0]?.connected).toBe(true);
});

test("a grant change reports which apps it took away; enabling and disabling reset", () => {
  const hub = store(), peer = store();
  const { connection } = hub.create({ remoteSpaceId: peer.spaceId, direction: "incoming", apps: ["a", "b"] });
  const seen: unknown[] = []; hub.onChange((_id, change) => seen.push(change));
  hub.update(connection.id, { apps: ["a", "b", "c"] });
  hub.update(connection.id, { apps: ["c"] });
  hub.update(connection.id, { enabled: false });
  hub.update(connection.id, { enabled: false, apps: [] });
  hub.rotate(connection.id);
  hub.remove(connection.id);
  expect(seen).toEqual([{ kind: "grants", revoked: [], revokedScopes: [] }, { kind: "grants", revoked: ["a", "b"], revokedScopes: [] }, { kind: "reset" }, { kind: "grants", revoked: ["c"], revokedScopes: [] }, { kind: "reset" }, { kind: "reset" }]);
});

test("Spaces of different channel protocols refuse each other with an error naming the upgrade", async () => {
  // A Space of this version accepting a dialer that sends no protocol (an older ai-space): 426, said on the connection.
  const hubStore = store(), oldPeer = crypto.randomUUID();
  const incoming = hubStore.create({ remoteSpaceId: oldPeer, direction: "incoming" });
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => [] });
  cleanups.push(() => hub.close());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: hub, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => server.stop(true));
  const refused = await fetch(`${server.url.origin}/api/connections/channel`, { headers: { authorization: `Bearer ${incoming.token}`, "x-space-id": oldPeer, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
  expect(refused.status).toBe(426);
  expect((await refused.json() as { error: string }).error).toMatch(/older ai-space.*upgrade it/);
  expect(hub.status()[0]?.error).toMatch(/older ai-space/);
  expect(hub.status()[0]?.connected).toBe(false);

  // A Space of this version dialing one whose hello says the previous protocol: no channel, and the reason on the connection.
  const oldHub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })), websocket: { open: (ws) => void ws.send(JSON.stringify({ kind: "hello", spaceId: hubStore.spaceId, protocol: CHANNEL_PROTOCOL - 1 })), message: () => {} } });
  cleanups.push(() => oldHub.stop(true));
  const peerStore = store();
  peerStore.create({ remoteSpaceId: hubStore.spaceId, direction: "outgoing", url: oldHub.url.origin, tokenEnv: "HUB_ACCESS" });
  const peer = new PackageLinks(peerStore, { env: { HUB_ACCESS: "token" }, apps: () => [] });
  cleanups.push(() => peer.close());
  peer.refresh();
  for (let i = 0; i < 100 && !peer.status()[0]?.error; i++) await Bun.sleep(10);
  expect(peer.status()[0]?.error).toContain(`channel protocol ${CHANNEL_PROTOCOL - 1}, this one ${CHANNEL_PROTOCOL}: upgrade both Spaces`);
  expect(peer.status()[0]?.connected).toBe(false);
});

test("scopes, full trust and the alias default to nothing, are validated strictly and say what a change took away", () => {
  const hub = store(), peer = store();
  const { connection } = hub.create({ remoteSpaceId: peer.spaceId, direction: "incoming" });
  expect(connection).toMatchObject({ scopes: [], fullTrust: false, alias: null, remoteName: null });
  expect(hub.allowsScope(connection.id, "panel")).toBe(false);
  for (const bad of [{ scopes: ["admin"] }, { scopes: "panel" }, { scopes: ["panel", "panel"] }, { fullTrust: "yes" }, { alias: "Bad Name" }, { alias: "a/b" }, { alias: "" }]) expect(() => hub.update(connection.id, bad)).toThrow();
  expect(() => hub.create({ remoteSpaceId: crypto.randomUUID(), direction: "incoming", scopes: ["root"] })).toThrow(/unknown scope/);
  const seen: unknown[] = []; hub.onChange((_id, c) => seen.push(c));
  hub.update(connection.id, { scopes: ["terminal", "panel", "agents"] });
  expect(hub.get(connection.id)!.scopes).toEqual(["panel", "agents", "terminal"]);
  hub.update(connection.id, { scopes: ["panel"] });
  hub.update(connection.id, { fullTrust: true });
  expect(hub.allowsScope(connection.id, "manage")).toBe(true);
  hub.update(connection.id, { fullTrust: false });
  hub.update(connection.id, { alias: "office" });
  hub.update(connection.id, { alias: null });
  hub.setRemoteName(connection.id, "Box");
  hub.setRemoteName(connection.id, "box"); // the same name: no change
  expect(hub.get(connection.id)!.remoteName).toBe("box");
  expect(seen).toEqual([
    { kind: "grants", revoked: [], revokedScopes: [] },
    { kind: "grants", revoked: [], revokedScopes: ["agents", "terminal"] },
    { kind: "grants", revoked: [], revokedScopes: [] },
    { kind: "grants", revoked: [], revokedScopes: ["agents", "events", "model", "tasks", "terminal", "desktop", "browser", "apps", "memory", "pages", "manage"] },
    { kind: "label" }, { kind: "label" }, { kind: "label" },
  ]);
  // A disabled connection grants no scope, whatever it holds.
  hub.update(connection.id, { fullTrust: true, enabled: false });
  expect(hub.allowsScope(connection.id, "panel")).toBe(false);
});

test("a connection table from before scopes gets them with nothing granted", () => {
  const db = new Database(":memory:"); cleanups.push(() => db.close());
  db.exec("CREATE TABLE package_connections (id TEXT PRIMARY KEY, remoteSpaceId TEXT NOT NULL UNIQUE, direction TEXT NOT NULL, url TEXT, tokenEnv TEXT, token_hash TEXT, apps TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1)");
  db.query("INSERT INTO package_connections(id, remoteSpaceId, direction, apps) VALUES (?, ?, 'incoming', '[\"notes\"]')").run("c1", crypto.randomUUID());
  const c = new Connections(db, crypto.randomUUID());
  expect(c.get("c1")).toMatchObject({ apps: ["notes"], scopes: [], fullTrust: false, alias: null, remoteName: null });
  expect(new Connections(db, crypto.randomUUID()).list()).toHaveLength(1);
});

test("an outgoing connection sends an access layer's headers from its variable, and cannot replace its own", async () => {
  const hubStore = store(), peerStore = store();
  const incoming = hubStore.create({ remoteSpaceId: peerStore.spaceId, direction: "incoming" });
  expect(() => hubStore.create({ remoteSpaceId: crypto.randomUUID(), direction: "incoming", headersEnv: "X" })).toThrow(/headersEnv/);
  expect(() => peerStore.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "https://hub.example", tokenEnv: "T", headersEnv: "lower" })).toThrow(/environment variable/);
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => [] });
  cleanups.push(() => hub.close());
  const routes = createConnectionRoutes({ links: hub, token: "operator" });
  const seen: Record<string, string | null>[] = [];
  // An access layer in front of the hub: the channel's upgrade only with its service token.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }), routes: {
    "/api/connections/channel": (req: Request, srv: unknown) => {
      seen.push({ id: req.headers.get("cf-access-client-id"), secret: req.headers.get("cf-access-client-secret"), space: req.headers.get("x-space-id") });
      if (req.headers.get("cf-access-client-secret") !== "s3cret") return new Response("forbidden by the access layer", { status: 403 });
      return (routes["/api/connections/channel"]!.GET as (r: Request, s: unknown) => Response | undefined)(req, srv);
    },
  } as never });
  cleanups.push(() => server.stop(true));
  const env: Record<string, string | undefined> = { HUB_ACCESS: incoming.token, HUB_HEADERS: "CF-Access-Client-Id: abc.access; CF-Access-Client-Secret: s3cret; X-Space-Id: forged" };
  const outgoing = peerStore.create({ remoteSpaceId: hubStore.spaceId, direction: "outgoing", url: server.url.origin, tokenEnv: "HUB_ACCESS", headersEnv: "HUB_HEADERS" }).connection;
  expect(outgoing.headersEnv).toBe("HUB_HEADERS");
  const peer = new PackageLinks(peerStore, { env, apps: () => [] });
  cleanups.push(() => peer.close());
  for (let i = 0; i < 200 && !hub.status()[0]?.connected; i++) { peer.refresh(); await Bun.sleep(10); }
  expect(hub.status()[0]?.connected).toBe(true);
  expect(seen[0]).toEqual({ id: "abc.access", secret: "s3cret", space: peerStore.spaceId });
  // Without the variable the connection says so instead of dialing.
  const other = store();
  const lone = other.create({ remoteSpaceId: hubStore.spaceId, direction: "outgoing", url: server.url.origin, tokenEnv: "HUB_ACCESS", headersEnv: "MISSING" }).connection;
  const links = new PackageLinks(other, { env: { HUB_ACCESS: "x" }, apps: () => [] });
  cleanups.push(() => links.close());
  links.refresh();
  expect(links.status().find((s) => s.id === lone.id)?.error).toContain("MISSING");
});

// A dialer whose socket goes quiet must notice and dial again: Bun fires no `close` for a socket closed before
// its upgrade finished, and a proxy in front of a restarted Space can keep an upgraded leg open without answering.
function dialer(url: string, timing = { handshakeMs: 100, heartbeatMs: 50, deadMs: 150 }) {
  const own = store(), remoteSpaceId = crypto.randomUUID();
  const outgoing = own.create({ remoteSpaceId, direction: "outgoing", url, tokenEnv: "HUB_ACCESS" }).connection;
  const links = new PackageLinks(own, { env: { HUB_ACCESS: "token" }, apps: () => [], timing });
  cleanups.push(() => links.close());
  return { links, remoteSpaceId, status: () => links.status().find((c) => c.id === outgoing.id)! };
}
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error(`timed out waiting for ${what}`);
}

test("a dialed socket whose upgrade never answers is dropped and dialed again", async () => {
  let accepted = 0;
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() { accepted++; }, data() {} } });
  cleanups.push(() => silent.stop(true));
  const { links, status } = dialer(`http://127.0.0.1:${silent.port}`);
  links.refresh();
  await until(() => accepted === 1, "the first dial");
  await until(() => status().error === "identity handshake timed out", "the handshake timeout");
  links.refresh();
  await until(() => accepted === 2, "a second dial");
});

test("an open channel that stops answering pings is dropped and dialed again", async () => {
  let accepted = 0;
  let remoteSpaceId = "";
  // A WebSocket acceptor that says hello and then answers nothing, pings included (Bun.serve always answers them).
  const mute = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() { accepted++; }, data(socket, data) {
    const key = /sec-websocket-key: *(\S+)/i.exec(data.toString())?.[1];
    if (!key) return;
    const accept = new Bun.CryptoHasher("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    const hello = Buffer.from(JSON.stringify({ kind: "hello", spaceId: remoteSpaceId, protocol: CHANNEL_PROTOCOL }));
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
  } } });
  cleanups.push(() => mute.stop(true));
  const { links, status, remoteSpaceId: id } = dialer(`http://127.0.0.1:${mute.port}`);
  remoteSpaceId = id;
  links.refresh();
  await until(() => status().connected, "the channel to open");
  // A request waiting on the channel when it is dropped fails as offline, not at its own deadline.
  const waiting = rejection(links.request(status().id, { operation: "catalogue" }, null, undefined, { responseTimeoutMs: 60_000 }));
  await until(() => !status().connected && status().error === "remote Space stopped answering", "the heartbeat to give up");
  expect((await waiting)?.message).toMatch(/^remote Space is offline; last heard \d{4}-\d\d-\d\dT/);
  expect(status().lastHeard).toBeDefined();
  links.refresh();
  await until(() => accepted === 2, "a second dial");
});

test("a request that gives up on a channel quiet for two heartbeats fails as offline", async () => {
  let remoteSpaceId = "";
  const mute = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket, data) {
    const key = /sec-websocket-key: *(\S+)/i.exec(data.toString())?.[1];
    if (!key) return;
    const accept = new Bun.CryptoHasher("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    const hello = Buffer.from(JSON.stringify({ kind: "hello", spaceId: remoteSpaceId, protocol: CHANNEL_PROTOCOL }));
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
  } } });
  cleanups.push(() => mute.stop(true));
  // Dropped only after 5 s; the request gives up long before, once two heartbeats (100 ms) went unanswered.
  const { links, status, remoteSpaceId: id } = dialer(`http://127.0.0.1:${mute.port}`, { handshakeMs: 100, heartbeatMs: 50, deadMs: 5000 });
  remoteSpaceId = id;
  links.refresh();
  await until(() => status().connected, "the channel to open");
  const e = await rejection(links.request(status().id, { operation: "catalogue" }, null, AbortSignal.timeout(250)));
  expect(e?.message).toMatch(/^remote Space is offline; last heard /);
  expect(status().connected).toBe(true);
});

/**
 * The accepting side of a channel whose dialer went to sleep: a raw socket that upgrades, then sends nothing and
 * answers no ping, as a laptop's leg behind a tunnel looks. Bun's own idle cut would end it only after minutes.
 */
async function sleepingDialer(timing: { handshakeMs: number; heartbeatMs: number; deadMs: number }) {
  const hubStore = store(), peerSpace = crypto.randomUUID();
  const incoming = hubStore.create({ remoteSpaceId: peerSpace, direction: "incoming" });
  const lines: string[] = [];
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => [], timing, log: (l) => lines.push(l) });
  cleanups.push(() => hub.close());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: hub, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => server.stop(true));
  let upgraded = false;
  const socket = await Bun.connect({ hostname: "127.0.0.1", port: server.port!, socket: { data(_s, data) { if (data.toString("latin1").startsWith("HTTP/1.1 101")) upgraded = true; } } });
  cleanups.push(() => socket.end());
  socket.write([
    "GET /api/connections/channel HTTP/1.1", `Host: 127.0.0.1:${server.port}`, "Upgrade: websocket", "Connection: Upgrade",
    `Sec-WebSocket-Key: ${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64")}`, "Sec-WebSocket-Version: 13",
    `Authorization: Bearer ${incoming.token}`, `X-Space-Id: ${peerSpace}`, `X-Space-Channel-Protocol: ${CHANNEL_PROTOCOL}`, "", "",
  ].join("\r\n"));
  await until(() => upgraded, "the upgrade");
  const id = incoming.connection.id;
  return { hub, id, lines, status: () => hub.status().find((c) => c.id === id)! };
}

test("an incoming channel whose dialer went silent shows down, and requests fail at once as offline", async () => {
  const { hub, id, lines, status } = await sleepingDialer({ handshakeMs: 100, heartbeatMs: 50, deadMs: 150 });
  await until(() => status().connected, "the channel to open");
  // Asked while the channel still looks up: it fails as offline when the channel is dropped, not at 60 s.
  const waiting = rejection(hub.request(id, { operation: "catalogue" }, null, undefined, { responseTimeoutMs: 60_000 }));
  await until(() => !status().connected, "the silent channel to be dropped");
  expect(status().error).toBe("remote Space stopped answering");
  expect(status().lastHeard).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect((await waiting)?.message).toBe(`remote Space is offline; last heard ${status().lastHeard}`);
  const started = Date.now();
  expect((await rejection(hub.request(id, { operation: "catalogue" })))?.message).toBe(`remote Space is offline; last heard ${status().lastHeard}`);
  expect(Date.now() - started).toBeLessThan(50);
  expect(lines).toEqual([`[connections] ${id} up (incoming)`, `[connections] ${id} down: remote Space stopped answering`]);
});

test("a channel whose two ends answer stays up past the dead time on both sides", async () => {
  const timing = { handshakeMs: 200, heartbeatMs: 50, deadMs: 150 };
  const hubStore = store(), peerStore = store();
  const incoming = hubStore.create({ remoteSpaceId: peerStore.spaceId, direction: "incoming" });
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => [], timing });
  cleanups.push(() => hub.close());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: hub, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => server.stop(true));
  const outgoing = peerStore.create({ remoteSpaceId: hubStore.spaceId, direction: "outgoing", url: server.url.origin, tokenEnv: "HUB_ACCESS" }).connection;
  let dials = 0;
  const peer = new PackageLinks(peerStore, { env: { HUB_ACCESS: incoming.token }, apps: () => [], timing, log: (l) => { if (l.endsWith("up (endpoint)")) dials++; } });
  cleanups.push(() => peer.close());
  peer.refresh();
  await until(() => peer.connected(outgoing.id) && hub.connected(incoming.connection.id), "the channel to open");
  // Nothing but heartbeats for four dead times: the dialer's pings keep the accepting side's watch fed, and Bun still answers them.
  await Bun.sleep(600);
  expect(hub.connected(incoming.connection.id)).toBe(true);
  expect(peer.connected(outgoing.id)).toBe(true);
  expect(dials).toBe(1);
  // A request the caller gives up on over a live channel keeps its own error.
  expect((await rejection(hub.request(incoming.connection.id, { operation: "catalogue" }, null, AbortSignal.abort())))?.message).toBe("request aborted");
});

test("a connection is incoming with no endpoint, or outgoing with one; a Space id is a UUID", () => {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  const hub = new Connections(db, crypto.randomUUID());
  expect(() => new Connections(db, "seoul")).toThrow("this Space's id must be a lowercase UUID v4");
  expect(() => hub.create({ remoteSpaceId: "seoul", direction: "incoming" })).toThrow("remoteSpaceId must be a lowercase UUID v4");
  const incoming = hub.create({ remoteSpaceId: crypto.randomUUID(), direction: "incoming" }).connection;
  expect(incoming).toMatchObject({ direction: "incoming", url: null, tokenEnv: null, headersEnv: null, fallback: null });
  const outgoing = hub.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "https://peer.example", tokenEnv: "PEER_TOKEN" }).connection;
  expect(outgoing).toMatchObject({ direction: "outgoing", url: "https://peer.example", tokenEnv: "PEER_TOKEN" });
  // A row that is neither, written by hand or by a bug, is refused when read rather than dialed as half of one.
  db.query("UPDATE package_connections SET url=NULL WHERE id=?").run(outgoing.id);
  expect(() => hub.get(outgoing.id)).toThrow(`connection ${outgoing.id} is stored without its direction, endpoint or token variable`);
});
