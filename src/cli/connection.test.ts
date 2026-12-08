import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";

const row = (over: Record<string, unknown>) => ({ id: "c1", remoteSpaceId: "0d8c0000-0000-4000-8000-000000000000", direction: "outgoing", enabled: true, connected: true, apps: [], scopes: [], fullTrust: false, alias: null, remoteName: null, ...over });

test("connection ls says which channels ride the mesh, and how", async () => {
  const connections = [
    row({ id: "c1", remoteName: "thinkbook", mesh: { node: "thinkbook", path: "direct" } }),
    row({ id: "c2", remoteName: "seoul", mesh: { node: "seoul", path: "relay" } }),
    row({ id: "c3", remoteName: "box", mesh: { node: "box", path: "idle" } }),
    row({ id: "c4", remoteName: "hub", connected: false, error: "the endpoint is not on the mesh" }),
  ];
  const r = await runCli(["connection", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, spaceId: "s", connections } }));
  expect(r.code).toBe(0);
  expect(r.out.find((l) => l.startsWith("ID "))).toContain(" VIA ");
  expect(r.out.find((l) => l.startsWith("c1 "))).toContain("mesh (direct)");
  expect(r.out.find((l) => l.startsWith("c2 "))).toContain("mesh (relay)");
  expect(r.out.find((l) => l.startsWith("c3 "))).toMatch(/ mesh /);
  expect(r.out.find((l) => l.startsWith("c4 "))).toContain("down: the endpoint is not on the mesh");
  expect(r.out.find((l) => l.startsWith("c4 "))).not.toContain("mesh (");
});
