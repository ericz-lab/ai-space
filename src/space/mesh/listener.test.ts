import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { composeRoutes } from "../auth/gate.ts";
import { Connections } from "../packages/connections.ts";
import { createConnectionRoutes, PackageLinks } from "../packages/links.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import { MeshListener, ownAddress, type MeshRoutes } from "./listener.ts";
import { parseStatus, type MeshStatus } from "./status.ts";
import { fixture, NOW } from "./testing.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); });
function store() { const db = new Database(":memory:"); cleanups.push(() => db.close()); return new Connections(db, crypto.randomUUID()); }

/** A status whose own node has the given addresses. */
function withSelf(addresses: string[]): MeshStatus {
  const s = parseStatus(fixture(), NOW);
  return { ...s, self: { ...s.self!, addresses } };
}

test("this node's mesh address is its IPv4 one while the client runs", () => {
  expect(ownAddress(parseStatus(fixture(), NOW))).toBe("100.64.0.3");
  expect(ownAddress(withSelf(["fd7a:115c:a1e0::3"]))).toBeUndefined();
  expect(ownAddress({ available: false, nodes: [] })).toBeUndefined();
});

test("the second listener serves only /healthz and the channel, follows the address, and logs a failed bind once", async () => {
  const hubStore = store(), peerStore = store();
  const incoming = hubStore.create({ remoteSpaceId: peerStore.spaceId, direction: "incoming" });
  const hub = new PackageLinks(hubStore, { env: {}, apps: () => [] });
  cleanups.push(() => hub.close());
  // The table the main listener serves, with routes of every other kind beside the two (an owner route, the
  // legacy peer API, the task routes), to show the second listener takes only its two.
  const ok = () => Response.json({ ok: true, reached: true });
  const { routes } = composeRoutes([
    ["owner", { ...createConnectionRoutes({ links: hub, token: "op" }), "/": ok, "/api/mesh": { GET: ok } }],
    ["self", { "/api/peer/snapshot": { GET: ok } }],
    ["app", { "/api/tasks": { GET: ok }, "/healthz": () => Response.json({ ok: true }) }],
  ], { "/api/connections/channel": "self", "/healthz": "public" });
  expect(Object.keys(routes)).toContain("/api/connections");
  let status = withSelf(["127.0.0.1", "fd7a:115c:a1e0::3"]);
  const logs: string[] = [];
  const listener = new MeshListener({ mesh: { status: async () => status }, port: 0, routes: routes as MeshRoutes, websocket: terminalWebSocket, log: (l) => logs.push(l), pollMs: 60_000 });
  cleanups.push(() => listener.stop());
  await listener.start();
  expect(listener.address()).toBe("127.0.0.1");
  const origin = `http://127.0.0.1:${listener.port()}`;
  expect(await (await fetch(`${origin}/healthz`)).json()).toEqual({ ok: true });
  for (const path of ["/", "/api/connections", "/api/peer/snapshot", "/api/tasks", "/api/mesh", "/healthz/", "/index.html", "/api/connections/channel/x"]) {
    const res = await fetch(`${origin}${path}`, { headers: { authorization: "Bearer op" } });
    expect([path, res.status]).toEqual([path, 404]);
  }
  expect((await fetch(`${origin}/api/connections`, { method: "POST", headers: { authorization: "Bearer op" }, body: "{}" })).status).toBe(404);
  // The channel handshake works through it, with the connection's own token.
  peerStore.create({ remoteSpaceId: hubStore.spaceId, direction: "outgoing", url: origin, tokenEnv: "HUB_ACCESS" });
  const peer = new PackageLinks(peerStore, { env: { HUB_ACCESS: incoming.token }, apps: () => [] });
  cleanups.push(() => peer.close());
  peer.refresh();
  for (let i = 0; i < 200 && !(peer.status()[0]?.connected && hub.status()[0]?.connected); i++) await Bun.sleep(10);
  expect(peer.status()[0]?.connected).toBe(true);
  // A wrong token is refused there as on loopback.
  const refused = await fetch(`${origin}/api/connections/channel`, { headers: { authorization: "Bearer wrong", "x-space-id": peerStore.spaceId, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
  expect(refused.status).toBe(401);

  // The node leaves the mesh: closed. An address no interface has (a userspace client): not opened, said once.
  status = { available: false, reason: "stopped", nodes: [] };
  await listener.sync();
  expect(listener.address()).toBeUndefined();
  expect(await fetch(`${origin}/healthz`).then(() => "open", () => "closed")).toBe("closed");
  status = withSelf(["192.0.2.1"]);
  await listener.sync();
  await listener.sync();
  expect(listener.address()).toBeUndefined();
  expect(logs.filter((l) => l.includes("cannot listen on 192.0.2.1"))).toHaveLength(1);
  expect(logs.find((l) => l.includes("cannot listen"))).toContain("userspace mesh client delivers to loopback already");
  // It comes back: reopened.
  status = withSelf(["127.0.0.1"]);
  await listener.sync();
  expect(listener.address()).toBe("127.0.0.1");
  expect((await fetch(`http://127.0.0.1:${listener.port()}/healthz`)).status).toBe(200);
  listener.stop();
  expect(listener.address()).toBeUndefined();
});
