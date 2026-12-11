import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { guardBrowserWrites } from "../auth/caller.ts";
import { composeRoutes, gateRoutes } from "../auth/gate.ts";
import { AuthService } from "../auth/service.ts";
import { AuthStore } from "../auth/store.ts";
import { guardHosts, hostRules } from "../auth/hosts.ts";
import { parseStatus, type MeshStatus } from "../mesh/status.ts";
import { fixture, NOW } from "../mesh/testing.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import { CHANNEL_PROTOCOL } from "./channel.ts";
import { connectionUrl, Connections } from "./connections.ts";
import { createConnectionRoutes, NOT_ON_MESH, PackageLinks, PROTOCOL_HEADER, type MeshSource } from "./links.ts";

// Connections over the private network (docs/mesh.md#connections-over-the-mesh): plain HTTP only to a node the
// local mesh client reports, checked at creation and at every dial, and how a list row says it rides the mesh.

const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); });
function store() { const db = new Database(":memory:"); cleanups.push(() => db.close()); return new Connections(db, crypto.randomUUID()); }
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error(`timed out waiting for ${what}`);
}
/** A mesh source whose status the test sets. */
function meshSource(initial: MeshStatus): MeshSource & { set(s: MeshStatus): void } {
  let current = initial;
  return { status: async () => current, cached: () => current, set: (s) => { current = s; } };
}

const mesh = parseStatus(fixture(), NOW);

test("an endpoint may be plain HTTP on loopback or to a node the mesh client reports, nothing else", () => {
  const onMesh = (h: string) => h === "100.64.0.2" || h === "thinkbook.ts.internal" || h === "[fd7a:115c:a1e0::2]";
  expect(connectionUrl("http://100.64.0.2:8700", onMesh)).toBe("http://100.64.0.2:8700");
  expect(connectionUrl("http://thinkbook.ts.internal:8700/", onMesh)).toBe("http://thinkbook.ts.internal:8700");
  expect(connectionUrl("http://[fd7a:115c:a1e0::2]:8700", onMesh)).toBe("http://[fd7a:115c:a1e0::2]:8700");
  expect(connectionUrl("https://hub.example")).toBe("https://hub.example");
  expect(connectionUrl("http://127.0.0.1:8700")).toBe("http://127.0.0.1:8700");
  // Without the mesh, or for a host it does not report (an address in its range included), plain HTTP is refused.
  for (const [url, pred] of [["http://100.64.0.2:8700", undefined], ["http://100.64.0.9:8700", onMesh], ["http://public.example", onMesh]] as const) {
    expect(() => connectionUrl(url, pred)).toThrow("connections require HTTPS; plain HTTP is accepted only on loopback or to a node of the mesh the local client reports");
  }
  expect(() => connectionUrl("ftp://100.64.0.2", onMesh)).toThrow(/HTTPS/);
});

test("the connection routes check a new endpoint against the mesh status and list which channels ride the mesh", async () => {
  const own = store();
  const source = meshSource(mesh);
  const links = new PackageLinks(own, { env: {}, apps: () => [], mesh: source });
  cleanups.push(() => links.close());
  const routes = createConnectionRoutes({ links, token: "op" });
  const post = (body: unknown) => (routes["/api/connections"]!.POST as (r: Request) => Promise<Response>)(new Request("http://127.0.0.1/api/connections", { method: "POST", headers: { authorization: "Bearer op" }, body: JSON.stringify(body) }));
  const list = async () => (await (await (routes["/api/connections"]!.GET as (r: Request) => Promise<Response>)(new Request("http://127.0.0.1/api/connections", { headers: { authorization: "Bearer op" } }))).json()) as { connections: { remoteSpaceId: string; mesh?: unknown }[] };
  const thinkbook = crypto.randomUUID(), seoul = crypto.randomUUID(), hub = crypto.randomUUID(), stray = crypto.randomUUID();
  expect((await post({ remoteSpaceId: thinkbook, direction: "outgoing", url: "http://100.64.0.2:8700", tokenEnv: "T" })).status).toBe(200);
  expect((await post({ remoteSpaceId: seoul, direction: "outgoing", url: "http://seoul.ts.internal:8700", tokenEnv: "T" })).status).toBe(200);
  expect((await post({ remoteSpaceId: hub, direction: "outgoing", url: "https://hub.example", tokenEnv: "T" })).status).toBe(200);
  const refused = await post({ remoteSpaceId: stray, direction: "outgoing", url: "http://100.64.0.9:8700", tokenEnv: "T" });
  expect(refused.status).toBe(400);
  expect((await refused.json() as { error: string }).error).toContain("plain HTTP is accepted only on loopback or to a node of the mesh");
  const rows = (await list()).connections;
  expect(rows.find((r) => r.remoteSpaceId === thinkbook)?.mesh).toEqual({ node: "thinkbook", path: "direct" });
  expect(rows.find((r) => r.remoteSpaceId === seoul)?.mesh).toEqual({ node: "seoul", path: "relay" });
  expect(rows.find((r) => r.remoteSpaceId === hub)?.mesh).toBeUndefined();
  // The client gone: nothing rides the mesh, and a new plain-HTTP endpoint is refused.
  source.set(parseStatus({ BackendState: "Stopped" }));
  expect((await list()).connections.every((r) => r.mesh === undefined)).toBe(true);
  expect((await post({ remoteSpaceId: stray, direction: "outgoing", url: "http://100.64.0.2:8700", tokenEnv: "T" })).status).toBe(400);
});

// Not on Windows: its sockets do not carry the IPv4-mapped form of loopback to a listener bound to 127.0.0.1,
// which is the stand-in for a mesh address here; the rule itself has nothing per system.
test.skipIf(process.platform === "win32")("a plain-HTTP endpoint is dialed while the mesh reports it, and refused with the reason when it does not", async () => {
  const hubStore = store(), peerStore = store();
  const incoming = hubStore.create({ remoteSpaceId: peerStore.spaceId, direction: "incoming" });
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => [] });
  cleanups.push(() => hub.close());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: hub, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => server.stop(true));
  // A node whose address is the IPv4-mapped form of loopback: not a loopback name to `connectionUrl`, so the
  // endpoint goes through the mesh rule, yet it reaches the test server.
  const node = { ...fixture() };
  (node.Peer["nodekey:b"] as { TailscaleIPs: string[] }).TailscaleIPs = ["::ffff:7f00:1"];
  const source = meshSource(parseStatus(node, NOW));
  const url = `http://[::ffff:127.0.0.1]:${server.port}`;
  const outgoing = peerStore.create({ remoteSpaceId: hubStore.spaceId, direction: "outgoing", url, tokenEnv: "HUB_ACCESS" }, { meshHost: (h) => h === "[::ffff:7f00:1]" }).connection;
  expect(outgoing.url).toBe(`http://[::ffff:7f00:1]:${server.port}`);
  const peer = new PackageLinks(peerStore, { env: { HUB_ACCESS: incoming.token }, apps: () => [], mesh: source });
  cleanups.push(() => peer.close());
  peer.refresh();
  await until(() => peer.status()[0]!.connected && hub.status()[0]!.connected, "the channel over the mesh");
  expect(peer.status()[0]!.mesh).toEqual({ node: "thinkbook", path: "direct" });
  // The node leaves the network: the next dial is refused and the connection says why, on every retry.
  source.set(parseStatus(fixture(), NOW));
  peerStore.update(outgoing.id, { enabled: false });
  peerStore.update(outgoing.id, { enabled: true });
  await until(() => peer.status()[0]!.error === NOT_ON_MESH, "the refusal");
  expect(peer.status()[0]!.connected).toBe(false);
  expect(peer.status()[0]!.mesh).toBeUndefined();
  peer.refresh();
  await Bun.sleep(20);
  expect(peer.status()[0]).toMatchObject({ connected: false, error: NOT_ON_MESH });
  // It comes back: the next scheduled retry dials.
  source.set(parseStatus(node, NOW));
  peer.refresh();
  await until(() => peer.status()[0]!.connected, "the redial");
  expect(peer.status()[0]!.error).toBeUndefined();
});

test("a link without a mesh source never dials plain HTTP beyond loopback; HTTPS and loopback are unchanged", async () => {
  const own = store();
  const c = own.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "http://100.64.0.2:8700", tokenEnv: "T" }, { meshHost: () => true }).connection;
  const links = new PackageLinks(own, { env: { T: "x" }, apps: () => [] });
  cleanups.push(() => links.close());
  links.refresh();
  await until(() => links.status()[0]!.error !== undefined, "the refusal");
  expect(links.status().find((s) => s.id === c.id)?.error).toBe(NOT_ON_MESH);
});

/** One raw WebSocket upgrade to the channel with a chosen `Host`, as a userspace tailscaled delivers it to loopback. */
async function upgrade(port: number, host: string, headers: Record<string, string>): Promise<string> {
  let got = "";
  const done = Promise.withResolvers<string>();
  const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
    data(_s, data) { got += data.toString("latin1"); if (/^HTTP\/1\.1 (?!101)/.test(got) || got.includes("\"hello\"")) done.resolve(got); },
    close() { done.resolve(got); }, error() { done.resolve(got); },
  } });
  const lines = [`GET /api/connections/channel HTTP/1.1`, `Host: ${host}`, "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
  socket.write(lines.join("\r\n") + "\r\n\r\n");
  const timer = setTimeout(() => done.resolve(got), 2000);
  const answer = await done.promise;
  clearTimeout(timer); socket.end();
  return answer;
}

test("the channel accepts a request that came through a userspace mesh client: from loopback, for a mesh Host", async () => {
  const hubStore = store(), peerId = crypto.randomUUID();
  const incoming = hubStore.create({ remoteSpaceId: peerId, direction: "incoming" });
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => [] });
  cleanups.push(() => hub.close());
  // The route table as src/index.ts builds it: the connection routes under `owner`, the channel `self`, under
  // built-in sign-in, the write guard and the host check with no extra names.
  const { routes, policies } = composeRoutes([["owner", createConnectionRoutes({ links: hub, token: "op" })]], { "/api/connections/channel": "self" });
  const auth = new AuthService(new AuthStore(new Database(":memory:")), { hashCost: { memoryCost: 1024, timeCost: 1 } });
  const table = guardHosts(guardBrowserWrites(gateRoutes(routes, policies, { mode: "builtin", auth, operatorToken: "op", isAppCredential: async () => false })), policies, { rules: hostRules({}), hasCredential: async () => false });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: table as never, websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => server.stop(true));
  const creds = { Authorization: `Bearer ${incoming.token}`, "X-Space-Id": peerId, [PROTOCOL_HEADER]: String(CHANNEL_PROTOCOL) };
  for (const host of ["100.64.0.2:8700", "[fd7a:115c:a1e0::2]:8700", "thinkbook.ts.internal:8700"]) {
    const answer = await upgrade(server.port!, host, creds);
    expect(answer).toStartWith("HTTP/1.1 101");
    expect(answer).toContain(`"spaceId":"${hubStore.spaceId}"`);
    await until(() => hub.status()[0]!.connected, "the channel");
  }
  // The connection's own token and Space ID still decide: a wrong token is refused whatever the Host.
  expect(await upgrade(server.port!, "100.64.0.2:8700", { ...creds, Authorization: "Bearer wrong" })).toStartWith("HTTP/1.1 401");
  // Nothing else became reachable under those names: an owner route still wants a sign-in, an unknown name a 421.
  const owner = (host: string) => fetch(`${server.url.origin}/api/connections`, { headers: { host } });
  expect((await owner("100.64.0.2:8700")).status).toBe(401);
  expect((await owner("thinkbook.ts.internal:8700")).status).toBe(421);
});
