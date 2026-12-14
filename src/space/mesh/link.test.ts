import { expect, test } from "bun:test";
import { createLinkOf, linkOf, type LinkDeps } from "./link.ts";
import { parseStatus } from "./status.ts";
import { ago, fixture, NOW } from "./testing.ts";

const connections: Record<string, { direction: "incoming" | "outgoing"; url: string | null; enabled: boolean }> = {
  direct: { direction: "outgoing", url: "http://100.64.0.2:8700", enabled: true },
  relayed: { direction: "outgoing", url: "http://seoul.ts.internal:8700", enabled: true },
  public: { direction: "outgoing", url: "https://space.example.com", enabled: true },
  incoming: { direction: "incoming", url: null, enabled: true },
  off: { direction: "outgoing", url: "http://100.64.0.2:8700", enabled: false },
};
const peers: Record<string, { connection?: string; url?: string }> = {
  thinkbook: { connection: "direct" }, seoul: { connection: "relayed" }, hub: { connection: "public" }, laptop: { connection: "incoming" },
  disabled: { connection: "off" }, gone: { connection: "missing" },
  legacy: { url: "https://space-david.example.com" }, "legacy-mesh": { url: "http://100.64.0.2:8700" }, forwarded: { url: "http://127.0.0.1:18700" },
};
const deps = (mesh = parseStatus(fixture(), NOW)): LinkDeps => ({ peer: (n) => peers[n], connection: (id) => connections[id], mesh: () => mesh });

test("a peer's link is the mesh path when its endpoint is a mesh node, hub over a public origin, unknown otherwise", () => {
  const of = createLinkOf(deps());
  expect(of("thinkbook")).toBe("mesh-direct");
  expect(of("seoul")).toBe("mesh-relay");
  expect(of("hub")).toBe("hub");
  expect(of("legacy")).toBe("hub");
  expect(of("legacy-mesh")).toBe("mesh-direct");
  // What is not known here is not claimed: an incoming connection's far end, an SSH forward, a disabled or missing connection, an unknown peer.
  for (const name of ["laptop", "forwarded", "disabled", "gone", "nobody"]) expect(of(name)).toBeUndefined();
});

test("an idle or offline node, or no mesh client, claims nothing about the mesh", () => {
  const idle = parseStatus(fixture({ seoul: { LastHandshake: ago(10 * 60_000) }, thinkbook: { CurAddr: "", Online: false } }), NOW);
  expect(linkOf("seoul", deps(idle))).toBeUndefined();
  expect(linkOf("thinkbook", deps(idle))).toBeUndefined();
  // Without a client a plain-HTTP mesh endpoint is not dialed at all: neither the mesh nor the hub. HTTPS is unchanged.
  const none = { ...deps(), mesh: () => undefined };
  expect(linkOf("thinkbook", none)).toBeUndefined();
  expect(linkOf("hub", none)).toBe("hub");
});

test("a connection whose channel is on its fallback goes through the hub, not the mesh", () => {
  const onFallback = { ...deps(), via: (id: string) => (id === "direct" ? "fallback" as const : "endpoint" as const) };
  expect(linkOf("thinkbook", onFallback)).toBe("hub");
  expect(linkOf("seoul", onFallback)).toBe("mesh-relay");
  // Down (no channel): what the endpoint is, as before.
  expect(linkOf("thinkbook", { ...deps(), via: () => undefined })).toBe("mesh-direct");
});
