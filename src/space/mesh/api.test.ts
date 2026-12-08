import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Connections } from "../packages/connections.ts";
import { createMeshRoutes } from "./api.ts";
import { parseStatus, type MeshStatus } from "./status.ts";
import { fixture, NOW } from "./testing.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); });

function setup(status: MeshStatus) {
  const db = new Database(":memory:"); cleanups.push(() => db.close());
  const connections = new Connections(db, crypto.randomUUID());
  const onMesh = (h: string) => parseStatus(fixture(), NOW).nodes.some((n) => n.addresses.includes(h));
  const thinkbook = connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "http://100.64.0.2:8700", tokenEnv: "T", alias: "thinkbook" }, { meshHost: onMesh }).connection;
  const hub = connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "https://space.example.com", tokenEnv: "T", alias: "hub" }).connection;
  connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "incoming" });
  const routes = createMeshRoutes({ mesh: { status: async () => status }, connections: () => connections.list(), token: "op" });
  const get = (token?: string) => routes["/api/mesh"].GET(new Request("http://127.0.0.1/api/mesh", { headers: token ? { authorization: `Bearer ${token}` } : {} }));
  return { get, thinkbook, hub };
}

test("GET /api/mesh gives the nodes and which outgoing connections ride the mesh, to the operator only", async () => {
  const { get, thinkbook, hub } = setup(parseStatus(fixture(), NOW));
  expect((await get()).status).toBe(401);
  expect((await get("wrong")).status).toBe(401);
  const body = await (await get("op")).json() as Record<string, unknown>;
  expect(body).toMatchObject({ ok: true, available: true, suffix: "ts.internal", self: { name: "macbook" } });
  expect((body.nodes as { name: string; path: string }[]).map((n) => [n.name, n.path])).toEqual([["seoul", "relay"], ["thinkbook", "direct"]]);
  // Incoming connections are left out: the far end's address is not known here.
  expect(body.connections).toEqual([
    { id: thinkbook.id, name: "thinkbook", host: "100.64.0.2", onMesh: true, node: "thinkbook", path: "direct" },
    { id: hub.id, name: "hub", host: "space.example.com", onMesh: false },
  ].sort((a, b) => a.id.localeCompare(b.id)));
});

test("GET /api/mesh without a client says why, and no connection is on the mesh", async () => {
  const { get } = setup({ available: false, reason: "the mesh client is not running (state: Stopped)", nodes: [] });
  const body = await (await get("op")).json() as { available: boolean; reason: string; connections: { onMesh: boolean }[] };
  expect(body).toMatchObject({ ok: true, available: false, reason: "the mesh client is not running (state: Stopped)", nodes: [] });
  expect(body.connections.every((c) => !c.onMesh)).toBe(true);
});
