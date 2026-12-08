import { expect, test } from "bun:test";
import { parseStatus } from "../space/mesh/status.ts";
import { fixture, NOW } from "../space/mesh/testing.ts";
import { runCli } from "./testing.ts";

const body = {
  ok: true, ...parseStatus(fixture(), NOW),
  connections: [
    { id: "c1", name: "thinkbook", host: "100.64.0.2", onMesh: true, node: "thinkbook", path: "direct" },
    { id: "c2", name: "hub", host: "space.example.com", onMesh: false },
  ],
};

test("mesh status prints the nodes and the connections that ride the mesh", async () => {
  const r = await runCli(["mesh", "status"], (t) => t.scripted.reply({ status: 200, body }));
  expect(r.code).toBe(0);
  expect(r.calls[0]).toMatchObject({ method: "GET", url: expect.stringMatching(/\/api\/mesh$/) });
  expect(r.out[0]).toMatch(/^NAME +ADDRESS +ONLINE +PATH +RELAY +OS +TAGS$/);
  expect(r.out[1]).toMatch(/^macbook \(this machine\) +100\.64\.0\.3 +yes +- +mesh +macOS +-$/);
  expect(r.out.find((l) => l.startsWith("seoul "))).toMatch(/100\.64\.0\.1 +yes +relay +mesh +linux +tag:space/);
  expect(r.out.find((l) => l.startsWith("thinkbook "))).toMatch(/100\.64\.0\.2 +yes +direct/);
  expect(r.out.find((l) => l.startsWith("c1 "))).toMatch(/thinkbook +100\.64\.0\.2 +thinkbook +direct/);
  expect(r.out.some((l) => l.startsWith("c2 "))).toBe(false);
  // The default verb, and JSON as the route gave it.
  const json = await runCli(["mesh", "--json"], (t) => t.scripted.reply({ status: 200, body }));
  expect(json.code).toBe(0);
  expect(JSON.parse(json.out.join("\n"))).toMatchObject({ available: true, connections: [{ id: "c1" }, { id: "c2" }] });
});

test("mesh status says in one line when there is no mesh client, and when nothing rides the mesh", async () => {
  const off = await runCli(["mesh", "status"], (t) => t.scripted.reply({ status: 200, body: { ok: true, available: false, reason: "no mesh client: the tailscale CLI was not found (set SPACE_MESH_CLI)", nodes: [], connections: [] } }));
  expect(off.code).toBe(1);
  expect(off.out).toEqual(["mesh: not available on this machine (no mesh client: the tailscale CLI was not found (set SPACE_MESH_CLI))"]);
  const idle = await runCli(["mesh", "status"], (t) => t.scripted.reply({ status: 200, body: { ...body, connections: [] } }));
  expect(idle.out.at(-1)).toBe("no connection rides the mesh");
  expect((await runCli(["mesh", "status", "extra"])).code).toBe(2);
});
