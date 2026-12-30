import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { parseStatus, type MeshStatus } from "../mesh/status.ts";
import { fixture, NOW } from "../mesh/testing.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import { Connections, type ConnectionChange } from "./connections.ts";
import { createConnectionRoutes, PackageLinks, type MeshSource } from "./links.ts";

// An outgoing connection's fallback endpoint (docs/mesh.md#connections-over-the-mesh): the endpoint first, the
// fallback after a failed connect but never after a refused handshake, and back to the endpoint once it answers.

const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); });
function store() { const db = new Database(":memory:"); cleanups.push(() => db.close()); return { db, connections: new Connections(db, crypto.randomUUID()) }; }
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error(`timed out waiting for ${what}`);
}
function meshSource(initial: MeshStatus | undefined): MeshSource {
  return { status: async () => initial!, cached: () => initial };
}
/** A port nothing listens on now: one a server held a moment ago. */
function closedPort(): number {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port!; s.stop(true); return port;
}

/**
 * A hub with an incoming connection for a peer, served on one port or more (`serve`), and the peer's store. The
 * fallback is set straight in the table: the store takes HTTPS only, which a test server on loopback is not.
 */
function pair() {
  const hub = store(), peer = store();
  const incoming = hub.connections.create({ remoteSpaceId: peer.connections.spaceId, direction: "incoming" });
  const hubLinks = new PackageLinks(hub.connections, { env: {}, apps: () => [] });
  cleanups.push(() => hubLinks.close());
  const serve = (port = 0) => {
    const server = Bun.serve({ hostname: "127.0.0.1", port, routes: { ...createConnectionRoutes({ links: hubLinks, token: "operator" }), "/healthz": () => new Response("ok") } as never, websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
    cleanups.push(() => server.stop(true));
    return server;
  };
  const outgoing = (url: string, fallback: string, opts: { meshHost?: (h: string) => boolean } = {}) => {
    const c = peer.connections.create({ remoteSpaceId: hub.connections.spaceId, direction: "outgoing", url, fallback: "https://hub.example", tokenEnv: "HUB_ACCESS" }, opts).connection;
    peer.db.query("UPDATE package_connections SET fallback=? WHERE id=?").run(fallback, c.id);
    return c;
  };
  const links = (opts: { mesh?: MeshSource; timing?: Record<string, number> } = {}) => {
    const l = new PackageLinks(peer.connections, { env: { HUB_ACCESS: incoming.token }, apps: () => [], ...opts });
    cleanups.push(() => l.close());
    return l;
  };
  return { hub: hubLinks, serve, outgoing, links };
}

test("a fallback is HTTPS, kept with the connection, and a table from before gets none", () => {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  // The table as an older version left it, with one outgoing row.
  db.exec(`CREATE TABLE package_connections (id TEXT PRIMARY KEY, remoteSpaceId TEXT NOT NULL UNIQUE, direction TEXT NOT NULL, url TEXT, tokenEnv TEXT, token_hash TEXT, apps TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1, scopes TEXT NOT NULL DEFAULT '[]', fullTrust INTEGER NOT NULL DEFAULT 0, alias TEXT, remoteName TEXT, headersEnv TEXT)`);
  const old = crypto.randomUUID();
  db.query("INSERT INTO package_connections(id,remoteSpaceId,direction,url,tokenEnv) VALUES('c-old',?,'outgoing','https://hub.example','T')").run(old);
  const connections = new Connections(db, crypto.randomUUID());
  expect(connections.get("c-old")).toMatchObject({ url: "https://hub.example", fallback: null });
  const changes: ConnectionChange[] = [];
  connections.onChange((_id, change) => changes.push(change));
  const made = connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "http://100.64.0.2:8700", fallback: "https://space.example.com/", tokenEnv: "T" }, { meshHost: () => true }).connection;
  expect(made.fallback).toBe("https://space.example.com");
  expect(connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "https://hub2.example", tokenEnv: "T" }).connection.fallback).toBeNull();
  // HTTPS only, an origin, not the endpoint itself, and only on an outgoing connection.
  const outgoing = (fallback: unknown) => () => connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "https://a.example", fallback, tokenEnv: "T" }, { meshHost: () => true });
  expect(outgoing("http://100.64.0.2:8700")).toThrow("a fallback endpoint must be an HTTPS origin");
  expect(outgoing("http://127.0.0.1:8700")).toThrow("a fallback endpoint must be an HTTPS origin");
  expect(outgoing("https://a.example")).toThrow("must differ from the endpoint");
  expect(outgoing("https://b.example/path")).toThrow("origin without credentials");
  expect(() => connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "incoming", fallback: "https://b.example" })).toThrow(/do not take url, fallback/);
  // Set and cleared on an existing connection: a change of its own kind, not of the grants.
  changes.length = 0;
  expect(connections.update("c-old", { fallback: "https://space.example.com" }).fallback).toBe("https://space.example.com");
  expect(connections.update("c-old", { fallback: null }).fallback).toBeNull();
  expect(changes).toEqual([{ kind: "fallback" }, { kind: "fallback" }]);
  expect(() => connections.update("c-old", { fallback: "http://space.example.com" })).toThrow(/HTTPS/);
  const incoming = connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "incoming" }).connection;
  expect(() => connections.update(incoming.id, { fallback: "https://space.example.com" })).toThrow("only an outgoing connection takes a fallback endpoint");
});

// Not on Windows: its sockets do not carry the IPv4-mapped form of loopback, the stand-in for a mesh address here.
test.skipIf(process.platform === "win32")("an endpoint that fails to connect is followed by the fallback, and the list says so", async () => {
  const { hub, serve, outgoing, links } = pair();
  const fallback = serve();
  // The endpoint is a mesh node the client reports as direct, but nothing listens there.
  const node = fixture();
  (node.Peer["nodekey:b"] as { TailscaleIPs: string[] }).TailscaleIPs = ["::ffff:7f00:1"];
  const port = closedPort();
  const c = outgoing(`http://[::ffff:127.0.0.1]:${port}`, fallback.url.origin, { meshHost: (h) => h === "[::ffff:7f00:1]" });
  const peer = links({ mesh: meshSource(parseStatus(node, NOW)) });
  expect(peer.meshOf(c)).toEqual({ node: "thinkbook", path: "direct" });
  peer.refresh();
  await until(() => peer.status()[0]!.connected && hub.status()[0]!.connected, "the channel over the fallback");
  // On the fallback, the channel does not ride the mesh, whatever the endpoint is.
  expect(peer.status()[0]).toMatchObject({ via: "fallback", fallback: fallback.url.origin });
  expect(peer.status()[0]!.mesh).toBeUndefined();
  expect(peer.status()[0]!.error).toBeUndefined();
  expect(peer.viaOf(c.id)).toBe("fallback");
  // The API row says the same.
  const routes = createConnectionRoutes({ links: peer, token: "op" });
  const listed = await (await (routes["/api/connections"]!.GET as (r: Request) => Promise<Response>)(new Request("http://127.0.0.1/api/connections", { headers: { authorization: "Bearer op" } }))).json() as { connections: Record<string, unknown>[] };
  expect(listed.connections[0]).toMatchObject({ via: "fallback", fallback: fallback.url.origin, connected: true });
  expect(listed.connections[0]!.mesh).toBeUndefined();
});

test("an endpoint not on the mesh is followed by the fallback", async () => {
  const { serve, outgoing, links } = pair();
  const fallback = serve();
  outgoing("http://100.64.0.9:8700", fallback.url.origin, { meshHost: () => true });
  const peer = links({ mesh: meshSource(parseStatus(fixture(), NOW)) });
  peer.refresh();
  await until(() => peer.status()[0]!.connected, "the channel over the fallback");
  expect(peer.status()[0]!.via).toBe("fallback");
});

test("a refused handshake is an answer: the fallback is not dialed after it", async () => {
  const { serve, outgoing, links } = pair();
  const fallback = serve();
  let dialedFallback = 0;
  const counting = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => { dialedFallback++; return fetch(new URL(new URL(req.url).pathname, fallback.url), req); } });
  cleanups.push(() => counting.stop(true));
  // The endpoint answers, and refuses the credential.
  const refusing = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: false, error: "unauthorized" }, { status: 401 }) });
  cleanups.push(() => refusing.stop(true));
  outgoing(refusing.url.origin, counting.url.origin);
  const peer = links();
  peer.refresh();
  await until(() => peer.status()[0]!.error !== undefined, "the refusal");
  await Bun.sleep(100);
  peer.refresh();
  await Bun.sleep(100);
  expect(peer.status()[0]).toMatchObject({ connected: false });
  expect(peer.status()[0]!.via).toBeUndefined();
  expect(dialedFallback).toBe(0);
});

test("both endpoints failing to connect say both reasons", async () => {
  const { outgoing, links } = pair();
  outgoing(`http://127.0.0.1:${closedPort()}`, `http://127.0.0.1:${closedPort()}`);
  const peer = links();
  peer.refresh();
  await until(() => /^fallback: .+; endpoint: .+/.test(peer.status()[0]!.error ?? ""), "both failures");
  // The next round says the same, not the last round's words inside its own.
  const first = peer.status()[0]!.error;
  peer.refresh();
  await until(() => peer.status()[0]!.error === undefined, "the next round");
  await until(() => /^fallback: /.test(peer.status()[0]!.error ?? ""), "both failures again");
  expect(peer.status()[0]!.error).toBe(first);
  expect(peer.status()[0]!.connected).toBe(false);
});

test("a channel on the fallback moves back to the endpoint once it answers", async () => {
  const { hub, serve, outgoing, links } = pair();
  const fallback = serve();
  const port = closedPort();
  const c = outgoing(`http://127.0.0.1:${port}`, fallback.url.origin);
  const peer = links({ timing: { endpointRetryMs: 50 } });
  peer.refresh();
  await until(() => peer.status()[0]!.via === "fallback", "the fallback");
  // The endpoint is still down: a probe finds nothing and the channel stays.
  await Bun.sleep(80); peer.refresh(); await Bun.sleep(50);
  expect(peer.status()[0]).toMatchObject({ connected: true, via: "fallback" });
  // It comes up: the next probe answers and the channel moves back by a reconnect, endpoint first.
  serve(port);
  await until(() => { peer.refresh(); return peer.status()[0]!.via === "endpoint"; }, "the move back");
  await until(() => hub.status()[0]!.connected, "the hub's side");
  expect(peer.status()[0]!.error).toBeUndefined();
  // A changed fallback leaves a channel on the endpoint alone.
  peer.connections.update(c.id, { fallback: "https://other.example" });
  expect(peer.status()[0]).toMatchObject({ connected: true, via: "endpoint" });
});

test("a channel on a fallback that is changed reconnects, the endpoint first", async () => {
  const { serve, outgoing, links } = pair();
  const fallback = serve();
  const port = closedPort();
  const c = outgoing(`http://127.0.0.1:${port}`, fallback.url.origin);
  const peer = links();
  peer.refresh();
  await until(() => peer.status()[0]!.via === "fallback", "the fallback");
  serve(port);
  peer.connections.update(c.id, { fallback: null });
  await until(() => peer.status()[0]!.via === "endpoint", "the endpoint");
});
