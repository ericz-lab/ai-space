import { existsSync } from "node:fs";

/**
 * What the local mesh client (a Tailscale client, logged in to the space's Headscale or any other control
 * server) says about the private network (docs/mesh.md#knowing-the-network-srcspacemesh). Read-only: ai-space
 * never changes the client's state, and being on the network grants nothing (docs/mesh.md#shape).
 */

/**
 * How traffic to a peer travels now, as far as `tailscale status --json` tells:
 *
 * - `direct`: the client has a current direct UDP path to the peer (`CurAddr` set).
 * - `relay`: the peer is online and a WireGuard session is live (a handshake within `LIVE_HANDSHAKE_MS`)
 *   but there is no direct path, so packets go through a relay (DERP).
 * - `idle`: no live session (no recent handshake), or the peer is offline: nothing is flowing, and the
 *   next connection decides whether it goes direct or relayed. It is not a fault.
 */
export type MeshPath = "direct" | "relay" | "idle";

export type MeshNode = {
  /** The DNS name's first label, else the client's host name. */
  name: string;
  /** The full MagicDNS name, without the trailing dot ("" when the client reports none). */
  dnsName: string;
  /** Tailnet addresses, IPv4 and IPv6, as the client lists them. */
  addresses: string[];
  online: boolean;
  os?: string;
  tags: string[];
  /** Peers only (docs above). */
  path?: MeshPath;
  /** The node's home relay region (`Relay`), which a relayed path would use; not a claim that it is relayed. */
  relay?: string;
  /** When the control server last saw the node, when it reports one. */
  lastSeen?: string;
};

export type MeshStatus = {
  available: boolean;
  /** Why the mesh is not available: no client, a stopped client, output that does not parse. */
  reason?: string;
  /** The MagicDNS suffix (`ts.internal`). */
  suffix?: string;
  /** This node. */
  self?: MeshNode;
  /** The other nodes this client sees. */
  nodes: MeshNode[];
};

/**
 * WireGuard renews a live session's keys every two minutes, so a session that carries traffic has a
 * handshake younger than that; three minutes leaves room for one late renewal.
 */
export const LIVE_HANDSHAKE_MS = 3 * 60_000;

type RawNode = {
  HostName?: unknown; DNSName?: unknown; TailscaleIPs?: unknown; Online?: unknown; OS?: unknown; Tags?: unknown;
  Relay?: unknown; CurAddr?: unknown; LastSeen?: unknown; LastHandshake?: unknown;
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** A time the client reports, or undefined for its zero time ("0001-01-01T00:00:00Z") and anything unreadable. */
function timeOf(v: unknown): number | undefined {
  const t = Date.parse(str(v));
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

function nodeOf(raw: RawNode, peer: boolean, now: number): MeshNode {
  const dnsName = str(raw.DNSName).replace(/\.$/, "").toLowerCase();
  const name = dnsName.split(".")[0] || str(raw.HostName);
  const online = raw.Online === true;
  const node: MeshNode = {
    name, dnsName,
    addresses: Array.isArray(raw.TailscaleIPs) ? raw.TailscaleIPs.filter((a): a is string => typeof a === "string") : [],
    online,
    tags: Array.isArray(raw.Tags) ? raw.Tags.filter((t): t is string => typeof t === "string") : [],
  };
  if (str(raw.OS)) node.os = str(raw.OS);
  if (str(raw.Relay)) node.relay = str(raw.Relay);
  const seen = timeOf(raw.LastSeen);
  if (seen !== undefined) node.lastSeen = new Date(seen).toISOString();
  if (peer) {
    const handshake = timeOf(raw.LastHandshake);
    node.path = str(raw.CurAddr) ? "direct" : online && handshake !== undefined && now - handshake <= LIVE_HANDSHAKE_MS ? "relay" : "idle";
  }
  return node;
}

/** `tailscale status --json` as a `MeshStatus`; never throws. */
export function parseStatus(json: unknown, now = Date.now()): MeshStatus {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { available: false, reason: "the mesh client's status did not parse", nodes: [] };
  const j = json as { BackendState?: unknown; MagicDNSSuffix?: unknown; Self?: unknown; Peer?: unknown };
  const state = str(j.BackendState);
  if (state !== "Running") return { available: false, reason: `the mesh client is not running (state: ${state || "unknown"})`, nodes: [] };
  if (!j.Self || typeof j.Self !== "object") return { available: false, reason: "the mesh client reports no node of its own", nodes: [] };
  const self = nodeOf(j.Self as RawNode, false, now);
  if ((j.Self as RawNode).Online === undefined) self.online = true; // A running client is online to itself.
  const peers = j.Peer && typeof j.Peer === "object" ? Object.values(j.Peer as Record<string, unknown>).filter((p): p is RawNode => !!p && typeof p === "object") : [];
  const nodes = peers.map((p) => nodeOf(p, true, now)).sort((a, b) => a.name.localeCompare(b.name));
  const suffix = str(j.MagicDNSSuffix).replace(/\.$/, "");
  return { available: true, ...(suffix ? { suffix } : {}), self, nodes };
}

/** A hostname as a URL or a `Host` header gives it: lowercased, without IPv6 brackets or a trailing dot. */
function bare(hostname: string): string {
  const h = hostname.trim().toLowerCase().replace(/\.$/, "");
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
}
/** Two spellings of one IPv6 address compare equal (`fd7a:115c:a1e0::3` and its long form). */
function sameAddress(a: string, b: string): boolean {
  if (a === b) return true;
  if (!a.includes(":") || !b.includes(":")) return false;
  try { return new URL(`http://[${a}]/`).hostname === new URL(`http://[${b}]/`).hostname; } catch { return false; }
}

/**
 * The node `hostname` names, other than this one: one of its addresses (IPv4 or IPv6, brackets or not) or its
 * full MagicDNS name. Nothing wider: an address in 100.64.0.0/10 the client does not report is not a node,
 * and neither is a short name.
 */
export function meshNode(status: MeshStatus | undefined, hostname: string): MeshNode | undefined {
  if (!status?.available || !hostname) return undefined;
  const h = bare(hostname);
  if (!h) return undefined;
  return status.nodes.find((n) => (n.dnsName !== "" && n.dnsName === h) || n.addresses.some((a) => sameAddress(a.toLowerCase(), h)));
}

/** Whether `hostname` is another node of the mesh the local client reports (`meshNode`). */
export function isMeshHost(status: MeshStatus | undefined, hostname: string): boolean { return meshNode(status, hostname) !== undefined; }

/** Whether `hostname` is this node's own mesh address or MagicDNS name. */
export function isOwnMeshHost(status: MeshStatus | undefined, hostname: string): boolean {
  const self = status?.available ? status.self : undefined;
  if (!self || !hostname) return false;
  const h = bare(hostname);
  return (self.dnsName !== "" && self.dnsName === h) || self.addresses.some((a) => sameAddress(a.toLowerCase(), h));
}

/** Where the Tailscale CLI is when it is not on the search path: the macOS app's, Homebrew's, the Linux packages'. */
export const KNOWN_CLIS = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/usr/bin/tailscale", "/usr/sbin/tailscale"];

type Env = Record<string, string | undefined>;

/** The mesh client's CLI: `SPACE_MESH_CLI`, else `tailscale` on the search path, else a known location. */
export function findCli(env: Env, probe: { which: (name: string, PATH?: string) => string | null; exists: (path: string) => boolean } = { which: (n, PATH) => Bun.which(n, PATH === undefined ? {} : { PATH }), exists: existsSync }): string | undefined {
  const chosen = env.SPACE_MESH_CLI?.trim();
  if (chosen) return chosen;
  return probe.which("tailscale", env.PATH) ?? KNOWN_CLIS.find((p) => probe.exists(p));
}

export type MeshRunner = (argv: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>;

const spawnRunner: MeshRunner = async (argv, timeoutMs) => {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs, killSignal: "SIGKILL" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code: proc.signalCode ? -1 : code, stdout, stderr };
};

/** How long one `status --json` may take, and how long its answer is reused. */
export const MESH_TIMING = { timeoutMs: 3_000, ttlMs: 10_000 };

/**
 * Reads the local client's status: `<cli> [--socket=<SPACE_MESH_SOCKET>] status --json`, at most once per
 * `ttlMs` (concurrent callers share one run). Never throws: a missing CLI, a stopped client, a timeout or
 * unreadable output is `available: false` with the reason.
 */
export class MeshReader {
  private last?: { at: number; status: MeshStatus };
  private running?: Promise<MeshStatus>;
  constructor(private readonly opts: { env: Env; run?: MeshRunner; findCli?: (env: Env) => string | undefined; now?: () => number; timing?: Partial<typeof MESH_TIMING> } = { env: {} }) {}

  /** The last status read, however old, without reading again; undefined before the first read. */
  cached(): MeshStatus | undefined { return this.last?.status; }

  async status(): Promise<MeshStatus> {
    const now = this.opts.now?.() ?? Date.now();
    const { ttlMs } = { ...MESH_TIMING, ...this.opts.timing };
    if (this.last && now - this.last.at < ttlMs) return this.last.status;
    this.running ??= this.read().then((status) => { this.last = { at: this.opts.now?.() ?? Date.now(), status }; return status; }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async read(): Promise<MeshStatus> {
    const { timeoutMs } = { ...MESH_TIMING, ...this.opts.timing };
    const cli = (this.opts.findCli ?? findCli)(this.opts.env);
    if (!cli) return { available: false, reason: "no mesh client: the tailscale CLI was not found (set SPACE_MESH_CLI)", nodes: [] };
    const socket = this.opts.env.SPACE_MESH_SOCKET?.trim();
    const argv = [cli, ...(socket ? [`--socket=${socket}`] : []), "status", "--json"];
    try {
      const r = await (this.opts.run ?? spawnRunner)(argv, timeoutMs);
      if (r.code !== 0 && !r.stdout.trim()) {
        const said = r.stderr.trim().split("\n")[0]?.slice(0, 200);
        return { available: false, reason: r.code === -1 ? `the mesh client did not answer within ${timeoutMs / 1000} s` : `the mesh client failed${said ? `: ${said}` : ` (exit ${r.code})`}`, nodes: [] };
      }
      let json: unknown;
      try { json = JSON.parse(r.stdout); } catch { return { available: false, reason: "the mesh client's status did not parse", nodes: [] }; }
      return parseStatus(json, this.opts.now?.() ?? Date.now());
    } catch (e) {
      return { available: false, reason: `the mesh client could not be run: ${(e as Error).message}`, nodes: [] };
    }
  }
}
