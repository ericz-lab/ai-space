/** For tests only: a mesh client's status as the real tailnet gives it. */

export const NOW = Date.parse("2026-12-07T10:00:00Z");
export const ago = (ms: number) => new Date(NOW - ms).toISOString();

/** `tailscale status --json` of the Mac on the real tailnet, trimmed to the fields that matter. */
export function fixture(overrides: { thinkbook?: Record<string, unknown>; seoul?: Record<string, unknown> } = {}) {
  return {
    BackendState: "Running",
    MagicDNSSuffix: "ts.internal",
    Self: { HostName: "macbook", DNSName: "macbook.ts.internal.", TailscaleIPs: ["100.64.0.3", "fd7a:115c:a1e0::3"], Online: true, OS: "macOS", Relay: "mesh", CurAddr: "", LastSeen: "0001-01-01T00:00:00Z", LastHandshake: "0001-01-01T00:00:00Z" },
    Peer: {
      "nodekey:a": { HostName: "seoul", DNSName: "seoul.ts.internal.", TailscaleIPs: ["100.64.0.1", "fd7a:115c:a1e0::1"], Online: true, OS: "linux", Tags: ["tag:space"], Relay: "mesh", CurAddr: "", LastSeen: "0001-01-01T00:00:00Z", LastHandshake: ago(20_000), ...overrides.seoul },
      "nodekey:b": { HostName: "thinkbook-host", DNSName: "thinkbook.ts.internal.", TailscaleIPs: ["100.64.0.2", "fd7a:115c:a1e0::2"], Online: true, OS: "linux", Tags: ["tag:space"], Relay: "mesh", CurAddr: "192.168.4.149:37529", LastSeen: "2026-12-07T09:00:00Z", LastHandshake: ago(5_000), ...overrides.thinkbook },
    },
  };
}
