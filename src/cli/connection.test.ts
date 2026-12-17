import { expect, test } from "bun:test";
import { PEER_SCOPES } from "../space/peers/scopes.ts";
import { connectionNoun } from "./connection.ts";
import { runCli } from "./testing.ts";

const row = (over: Record<string, unknown>) => ({ id: "c1", remoteSpaceId: "0d8c0000-0000-4000-8000-000000000000", direction: "outgoing", enabled: true, connected: true, apps: [], scopes: [], fullTrust: false, alias: null, remoteName: null, ...over });

test("connection ls says which channels ride the mesh, and how", async () => {
  const connections = [
    row({ id: "c1", remoteName: "thinkbook", mesh: { node: "thinkbook", path: "direct" } }),
    row({ id: "c2", remoteName: "seoul", mesh: { node: "seoul", path: "relay" } }),
    row({ id: "c3", remoteName: "box", mesh: { node: "box", path: "idle" } }),
    row({ id: "c4", remoteName: "hub", connected: false, error: "the endpoint is not on the mesh" }),
    row({ id: "c5", remoteName: "laptop", direction: "incoming", connected: false, error: "remote Space stopped answering", lastHeard: "2026-12-15T08:00:00.000Z" }),
    row({ id: "c6", remoteName: "box", lastHeard: "2026-12-15T08:00:00.000Z" }),
  ];
  const r = await runCli(["connection", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, spaceId: "s", connections } }));
  expect(r.code).toBe(0);
  expect(r.out.find((l) => l.startsWith("ID "))).toContain(" VIA ");
  expect(r.out.find((l) => l.startsWith("c1 "))).toContain("mesh (direct)");
  expect(r.out.find((l) => l.startsWith("c2 "))).toContain("mesh (relay)");
  expect(r.out.find((l) => l.startsWith("c3 "))).toMatch(/ mesh /);
  expect(r.out.find((l) => l.startsWith("c4 "))).toContain("down: the endpoint is not on the mesh");
  expect(r.out.find((l) => l.startsWith("c4 "))).not.toContain("mesh (");
  // A channel that went quiet says when the other Space was last heard; an up one does not.
  expect(r.out.find((l) => l.startsWith("c5 "))).toContain("down: remote Space stopped answering (last heard 2026-12-15T08:00:00.000Z)");
  expect(r.out.find((l) => l.startsWith("c6 "))).not.toContain("last heard");
});

test("connection ls says when a channel is on its fallback; create and fallback set it", async () => {
  const connections = [
    row({ id: "c1", remoteName: "hub", fallback: "https://space.example.com", via: "fallback", mesh: undefined }),
    row({ id: "c2", remoteName: "seoul", fallback: "https://space.example.com", via: "endpoint", mesh: { node: "seoul", path: "direct" } }),
  ];
  const r = await runCli(["connection", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, spaceId: "s", connections } }));
  expect(r.out.find((l) => l.startsWith("c1 "))).toContain("fallback (space.example.com)");
  expect(r.out.find((l) => l.startsWith("c2 "))).toContain("mesh (direct)");
  const made = await runCli(["connection", "create", "outgoing", "0d8c0000-0000-4000-8000-000000000000", "--endpoint", "http://hub.ts.internal:8700", "--fallback", "https://space.example.com", "--token-env", "HUB_ACCESS"]);
  expect(made.code).toBe(0);
  expect(made.calls[0]?.body).toMatchObject({ direction: "outgoing", url: "http://hub.ts.internal:8700", fallback: "https://space.example.com", tokenEnv: "HUB_ACCESS" });
  const set = await runCli(["connection", "fallback", "c1", "https://space.example.com"]);
  expect(set.calls[0]).toMatchObject({ method: "PATCH", url: expect.stringMatching(/\/api\/connections\/c1$/), body: { fallback: "https://space.example.com" } });
  expect(set.out).toContain("connection c1 falls back to https://space.example.com");
  const cleared = await runCli(["connection", "fallback", "c1", "--clear"]);
  expect(cleared.calls[0]?.body).toEqual({ fallback: null });
  expect((await runCli(["connection", "fallback", "c1"])).code).not.toBe(0);
});

test("connection scopes' usage lists every peer scope", () => {
  expect(connectionNoun.verbs.scopes!.usage).toContain(`--scopes ${PEER_SCOPES.join(",")}]`);
});
