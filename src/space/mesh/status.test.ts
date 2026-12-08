import { expect, test } from "bun:test";
import { fixture, NOW, ago } from "./testing.ts";
import { findCli, isMeshHost, isOwnMeshHost, KNOWN_CLIS, LIVE_HANDSHAKE_MS, MeshReader, meshNode, parseStatus, type MeshRunner } from "./status.ts";

test("the client's status becomes this node and its peers, with each peer's path", () => {
  const s = parseStatus(fixture(), NOW);
  expect(s).toMatchObject({ available: true, suffix: "ts.internal", self: { name: "macbook", dnsName: "macbook.ts.internal", addresses: ["100.64.0.3", "fd7a:115c:a1e0::3"], online: true, os: "macOS", tags: [] } });
  expect(s.self?.path).toBeUndefined();
  expect(s.self?.lastSeen).toBeUndefined();
  expect(s.nodes).toEqual([
    { name: "seoul", dnsName: "seoul.ts.internal", addresses: ["100.64.0.1", "fd7a:115c:a1e0::1"], online: true, os: "linux", tags: ["tag:space"], relay: "mesh", path: "relay" },
    // The name is the DNS name's first label, not the host name.
    { name: "thinkbook", dnsName: "thinkbook.ts.internal", addresses: ["100.64.0.2", "fd7a:115c:a1e0::2"], online: true, os: "linux", tags: ["tag:space"], relay: "mesh", lastSeen: "2026-12-07T09:00:00.000Z", path: "direct" },
  ]);
});

test("a peer with no live session is idle, whether online or not; no DNS name falls back to the host name", () => {
  const stale = parseStatus(fixture({ seoul: { LastHandshake: ago(LIVE_HANDSHAKE_MS + 1000) } }), NOW);
  expect(stale.nodes[0]?.path).toBe("idle");
  const never = parseStatus(fixture({ seoul: { LastHandshake: "0001-01-01T00:00:00Z" } }), NOW);
  expect(never.nodes[0]?.path).toBe("idle");
  const offline = parseStatus(fixture({ seoul: { Online: false } }), NOW);
  expect(offline.nodes[0]).toMatchObject({ online: false, path: "idle" });
  const nameless = parseStatus(fixture({ seoul: { DNSName: "" } }), NOW);
  expect(nameless.nodes.find((n) => n.name === "seoul")).toMatchObject({ dnsName: "" });
});

test("a stopped client, a logged-out one and output that is not a status are unavailable with a reason", () => {
  expect(parseStatus({ ...fixture(), BackendState: "Stopped" })).toEqual({ available: false, reason: "the mesh client is not running (state: Stopped)", nodes: [] });
  expect(parseStatus({ BackendState: "NeedsLogin" }).reason).toContain("NeedsLogin");
  expect(parseStatus(null).available).toBe(false);
  expect(parseStatus([1, 2]).available).toBe(false);
  expect(parseStatus({ BackendState: "Running" }).reason).toContain("no node");
});

test("a mesh host is an address or a full name the client reports for another node, nothing wider", () => {
  const s = parseStatus(fixture(), NOW);
  for (const h of ["100.64.0.2", "thinkbook.ts.internal", "THINKBOOK.ts.internal.", "[fd7a:115c:a1e0::2]", "fd7a:115c:a1e0::2", "[fd7a:115c:a1e0:0:0:0:0:2]"]) expect(isMeshHost(s, h)).toBe(true);
  expect(meshNode(s, "100.64.0.1")?.name).toBe("seoul");
  // An address in 100.64.0.0/10 that no node has, a short name, this node itself and other hosts are not.
  for (const h of ["100.64.0.9", "100.100.100.100", "thinkbook", "100.64.0.3", "macbook.ts.internal", "[fd7a:115c:a1e0::9]", "example.com", "127.0.0.1", "", "[]"]) expect(isMeshHost(s, h)).toBe(false);
  // Nothing is a mesh host without a running client.
  expect(isMeshHost(parseStatus({ BackendState: "Stopped" }), "100.64.0.2")).toBe(false);
  expect(isMeshHost(undefined, "100.64.0.2")).toBe(false);
  // This node's own names, for the host check.
  for (const h of ["100.64.0.3", "macbook.ts.internal", "[fd7a:115c:a1e0::3]"]) expect(isOwnMeshHost(s, h)).toBe(true);
  for (const h of ["100.64.0.2", "macbook", "100.64.0.30"]) expect(isOwnMeshHost(s, h)).toBe(false);
});

test("the CLI is SPACE_MESH_CLI, else on the path, else a known location", () => {
  const none = { which: () => null, exists: () => false };
  expect(findCli({ SPACE_MESH_CLI: " /opt/ts " }, none)).toBe("/opt/ts");
  expect(findCli({}, { which: () => "/usr/bin/tailscale", exists: () => true })).toBe("/usr/bin/tailscale");
  expect(findCli({}, { which: () => null, exists: (p) => p === KNOWN_CLIS[0] })).toBe("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  expect(findCli({}, none)).toBeUndefined();
});

test("the reader runs the CLI with the socket, caches its answer and never throws", async () => {
  let now = NOW;
  const calls: string[][] = [];
  let answer: Awaited<ReturnType<MeshRunner>> = { code: 0, stdout: JSON.stringify(fixture()), stderr: "" };
  const run: MeshRunner = async (argv, timeoutMs) => { calls.push([...argv, String(timeoutMs)]); return answer; };
  const reader = new MeshReader({ env: { SPACE_MESH_SOCKET: "/home/u/.local/share/tailscale-mesh/tailscaled.sock" }, run, findCli: () => "/usr/bin/tailscale", now: () => now });
  expect(reader.cached()).toBeUndefined();
  const [a, b] = await Promise.all([reader.status(), reader.status()]);
  expect(a).toBe(b);
  expect(calls).toEqual([["/usr/bin/tailscale", "--socket=/home/u/.local/share/tailscale-mesh/tailscaled.sock", "status", "--json", "3000"]]);
  expect(a.nodes).toHaveLength(2);
  now += 5_000;
  await reader.status();
  expect(calls).toHaveLength(1);
  now += 6_000;
  answer = { code: 1, stdout: "", stderr: "failed to connect to local tailscaled; it doesn't appear to be running\n" };
  expect(await reader.status()).toEqual({ available: false, reason: "the mesh client failed: failed to connect to local tailscaled; it doesn't appear to be running", nodes: [] });
  expect(reader.cached()?.available).toBe(false);
  now += 11_000;
  answer = { code: 0, stdout: "not json", stderr: "" };
  expect((await reader.status()).reason).toContain("did not parse");
  now += 11_000;
  answer = { code: -1, stdout: "", stderr: "" };
  expect((await reader.status()).reason).toContain("did not answer within 3 s");
  const throwing = new MeshReader({ env: {}, run: async () => { throw new Error("ENOENT"); }, findCli: () => "/nope" });
  expect((await throwing.status()).reason).toContain("ENOENT");
  const missing = new MeshReader({ env: {}, findCli: () => undefined });
  expect((await missing.status()).reason).toContain("SPACE_MESH_CLI");
});

test.skipIf(process.platform === "win32")("the real spawn runner reports a CLI that exits with an error", async () => {
  const reader = new MeshReader({ env: { SPACE_MESH_CLI: "/bin/sh" } });
  // `/bin/sh status --json` fails: there is no script named status.
  const s = await reader.status();
  expect(s.available).toBe(false);
  expect(s.reason).toMatch(/failed|parse/);
});
