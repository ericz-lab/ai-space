import type { Server } from "bun";
import { bearer, isOperator } from "../auth/caller.ts";
import { parseHeaders } from "../peers/config.ts";
import { peerRouteOf } from "../peers/scopes.ts";
import type { WsAttachment, WsData } from "../terminal/service.ts";
import { CHANNEL_PROTOCOL, PackageChannel, type RequestOptions } from "./channel.ts";
import { meshNode, type MeshPath, type MeshStatus } from "../mesh/status.ts";
import { Connections, grantedScopes, loopbackHost, type Connection, type OutgoingConnection } from "./connections.ts";
import { decode, mapping, object, unknown } from "../decode.ts";
import { fetchConfigured, openSocket } from "../proxy-env.ts";
import type { ViewI18n } from "../panel/view.ts";
import { clientAddress, sameNetwork } from "../router/near.ts";

/**
 * `icon` is a short text icon (an emoji); `iconFile` says the `icon` operation returns an image. `counterparts`: the app
 * declares `counterparts` and its package is signed, by the key `publisher` (docs/cross-machine.md#apps-that-find-themselves).
 * `i18n`: its title and description in other languages, by language tag; an older Space sends none.
 */
export type SharedApp = { app: string; title: string; i18n?: ViewI18n; version: string; page?: boolean; icon?: string; iconFile?: boolean; counterparts?: AppCounterparts };
/** What a catalogue says of an app open to its copies elsewhere: its `counterparts.protocol` and its publisher's key id. */
export type AppCounterparts = { protocol: number; publisher: string };
/** The owning side of service tokens (service.ts `ServiceTokens`): the `service` operation, and a request that carries a token. */
export type ServiceHandler = {
  issue(connection: Connection, meta: Record<string, unknown>): Response | Promise<Response>;
  request(connection: Connection, meta: Record<string, unknown>, body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<Response>;
};
export type LinkHandler = (connection: Connection, meta: unknown, body: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<Response>;
/** Which of an outgoing connection's endpoints its channel is on: its `url`, or its `fallback` (docs/mesh.md#connections-over-the-mesh). */
export type ConnectionVia = "endpoint" | "fallback";
/**
 * One dial and, once `hello` came, its channel. On the fallback: `probedAt`, when the endpoint was last tried;
 * `back`, the endpoint answered while the channel was busy, so it moves back once idle or at the next probe.
 */
type Live = { channel?: PackageChannel; close: () => void; via?: ConnectionVia; probedAt?: number; probing?: boolean; back?: boolean; heard?: number; address?: string };
/** How a connection's channel rides the private network: the node its endpoint names and, when known, the path. */
export type ConnectionMesh = { node: string; path?: MeshPath };
/** What a link needs of the mesh: the local client's status, read (cached) or as last read. */
export type MeshSource = { status(): Promise<MeshStatus>; cached(): MeshStatus | undefined };
/** Said on a connection whose plain-HTTP endpoint the local mesh client does not report now. */
export const NOT_ON_MESH = "the endpoint is not on the mesh (the local mesh client does not report it); plain HTTP is dialed only to loopback or a mesh node";
/** Bun's client WebSocket: control-frame pings and a close without the closing handshake. */
type DialSocket = WebSocket & { ping(data?: string): void; terminate(): void };
/**
 * The error a request over a connection fails with when the other Space cannot be reached on it: the channel is
 * down, it went quiet past `deadMs` (a sleeping or vanished Space), or it had heard nothing for two heartbeats when
 * the request gave up. `; last heard <ISO time>` follows when this Space has heard from the other since it started.
 * Callers match the prefix (`isOffline`); docs/app-packages.md#connected-space-api.
 */
export const OFFLINE = "remote Space is offline";
/** What a connection's state says after its channel went quiet (a dialer then dials again). */
export const STOPPED_ANSWERING = "remote Space stopped answering";
export function offlineError(lastHeard?: number): Error {
  return new Error(lastHeard === undefined ? OFFLINE : `${OFFLINE}; last heard ${new Date(lastHeard).toISOString()}`);
}
export function isOffline(e: unknown): boolean { return e instanceof Error && e.message.startsWith(OFFLINE); }
/** The header a dialing Space names its channel protocol in (channel.ts `CHANNEL_PROTOCOL`). */
export const PROTOCOL_HEADER = "x-space-channel-protocol";
/** The acceptor's first text frame. Its fields stay unchecked here: the dialer compares them and names a mismatch. */
const helloFrame = object({ kind: unknown, spaceId: unknown, protocol: unknown });
/** What a dialing Space says itself; a connection's extra headers cannot replace these. */
const OWN_HEADERS = new Set(["authorization", "x-space-id", PROTOCOL_HEADER, "host", "upgrade", "connection"]);
/**
 * How a dialer watches its socket: `handshakeMs` to upgrade and say `hello`; then a ping every `heartbeatMs`,
 * and a channel nothing (a pong, a frame) has come back on for `deadMs` is dropped and dialed again. A channel
 * on its fallback endpoint tries the endpoint again every `endpointRetryMs`. The accepting side checks its
 * channel every `heartbeatMs` too (the dialer's pings, the pongs to the server's own pings and every frame count)
 * and drops one quiet for `deadMs`, so a dialer that slept or lost its network shows down there as well.
 */
export const DIAL_TIMING = { handshakeMs: 10_000, heartbeatMs: 15_000, deadMs: 45_000, endpointRetryMs: 5 * 60_000 };
/**
 * A WebSocket that got an HTTP answer other than the upgrade before it opened was refused: an answer, so the
 * fallback is not dialed after it. Bun 1.3 closes such a socket with 1002 "Expected 101 status code"; Bun 1.4
 * closes it with 1006 and no reason, as it does a failed connect, and names the answer only in the `error`
 * event's message ("... failed: Expected 101 status code: 401"). Every other socket that ends before the
 * upgrade ("Failed to connect", a TLS failure) is a failed connect.
 */
const ANSWERED_CLOSE = 1002;
const ANSWERED_ERROR = /Expected 101 status code/;
/**
 * How many bytes a channel's socket may hold unsent before a send fails (and the channel closes). The channel
 * bounds body bytes in flight toward one side to 10 MiB (channel.ts `STREAM_LIMITS`: 256 streams' first credits
 * and the pool); this leaves room for the JSON frames beside them, and stays under Bun's server-side
 * `backpressureLimit` (16 MiB by default).
 */
const SOCKET_BUFFER_LIMIT = 12 * 1024 ** 2;

/**
 * Who a stream belongs to, for the channel's per-kind cap and for ending the streams of a revoked grant:
 * an app operation is its app's, a `peer` operation its route's scope (peers/scopes.ts). A request under a service
 * token is `service:<app>`, apart from the app's grant: its tokens end it (service.ts), not a change of the app list.
 */
export function streamKind(meta: unknown): string | undefined {
  const m = meta as { operation?: unknown; app?: unknown; method?: unknown; path?: unknown; service?: unknown } | null;
  if (!m || typeof m !== "object") return undefined;
  if (m.operation === "peer") {
    const route = typeof m.path === "string" ? peerRouteOf(typeof m.method === "string" ? m.method : "GET", m.path.split("?")[0]!) : undefined;
    return route ? `scope:${route.scope}` : undefined;
  }
  if (typeof m.app !== "string") return undefined;
  return m.service !== undefined || m.operation === "service" ? `service:${m.app}` : `app:${m.app}`;
}

/**
 * `talk:<app>` for a `peer` operation with an app's agent. It is the `agents` scope's as every other; with a package's agent
 * it also needs the app grant (peers/serve.ts `talksWith`), so a package taken off the list ends these streams too.
 */
export function talkKind(meta: unknown): string | undefined {
  const m = meta as { operation?: unknown; method?: unknown; path?: unknown } | null;
  if (!m || typeof m !== "object" || m.operation !== "peer" || typeof m.path !== "string") return undefined;
  const route = peerRouteOf(typeof m.method === "string" ? m.method : "GET", m.path.split("?")[0]!);
  return route?.scope === "agents" && route.params.app ? `talk:${route.params.app}` : undefined;
}

/** Peer-initiated channels carry requests in both directions; each owner checks its own grant. */
export class PackageLinks {
  private readonly live = new Map<string, Live>();
  private readonly errors = new Map<string, string>();
  /** When something last came in on each connection's channel, kept after the channel ends (the offline error, the list). */
  private readonly lastHeard = new Map<string, number>();
  /** Connections waiting for the mesh status before their dial. */
  private readonly pending = new Set<string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;
  private closed = false;
  /**
   * Answers a `peer` operation: one request into this Space's `/api/peer/*` handlers, checked against the
   * connection's scopes (peers/connection-serve.ts). Unset, the operation is 404.
   */
  peer?: LinkHandler;
  /** How a connection shows as a peer on this Space (peers/connection-peers.ts `status`), for the connection list; unset, nothing. */
  peerState?: (id: string) => unknown;
  /** Service tokens (service.ts): the `service` operation and requests that carry a token. Unset, both are refused as an older version does. */
  service?: ServiceHandler;
  constructor(readonly connections: Connections, private readonly options: {
    env: Record<string, string | undefined>;
    apps: () => SharedApp[];
    /** Whether `apps` lists this app, answered without building the list: every proxied request asks. Unset, the list is searched. */
    owns?: (app: string) => boolean;
    /** Whether the app is an installed package, whose agents a connection reaches by its app grant. Unset, none is. */
    isPackage?: (app: string) => boolean;
    /** This Space's name (`SPACE_NAME`), sent with the catalogue as the label of its tiles elsewhere. */
    name?: string;
    /** The icon image of a locally owned app, for the tile a connected Space shows. */
    icon?: (app: string) => Promise<Response | undefined>;
    handle?: LinkHandler;
    /**
     * Answers an `open` operation (a direct open, gateway.ts `openFor`) for a granted, locally owned app: `{ url }`, a
     * ticket on this Space's own gateway bound to the connection. Unset, the operation is refused as an older version does.
     */
    open?: (connection: Connection, meta: Record<string, unknown>) => Promise<Response>;
    /**
     * This Space's mesh origin (`https://<SPACE_MESH_DOMAIN>:<port>`, docs/router.md#the-mesh-origin) while its site is up,
     * sent with the catalogue as `meshOrigin` so a connected Space's panel can probe it; unset or undefined, none is sent.
     */
    meshOrigin?: () => string | undefined;
    /**
     * This Space's direct origin (`https://<SPACE_DIRECT_DOMAIN>:<port>`, docs/router.md#the-direct-origin) when the package
     * gateway has one, sent with the catalogue as `directOrigin` so a connected Space's panel can probe it; unset or undefined, none is sent.
     */
    directOrigin?: () => string | undefined;
    /** Tests shorten these. */
    timing?: Partial<typeof DIAL_TIMING>;
    /** The local mesh client (mesh/status.ts `MeshReader`); unset, no endpoint is on the mesh. */
    mesh?: MeshSource;
    /** One line each time a channel comes up or goes down, with why; unset, nothing. */
    log?: (line: string) => void;
  }) {
    this.unsubscribe = connections.onChange((id, change) => {
      // A changed app list or scope set keeps the channel: only the streams that needed what was taken away
      // end, and every new request is checked against the grant as it arrives (`handle`). A new name changes nothing here.
      if (change.kind === "label") return;
      // A new or cleared fallback moves only a channel on the old one: it reconnects, the endpoint first.
      if (change.kind === "fallback") {
        if (this.live.get(id)?.via === "fallback") { this.disconnect(id); this.refresh(); }
        return;
      }
      if (change.kind === "grants") {
        const talks = change.revoked.filter((a) => this.options.isPackage?.(a)).map((a) => `talk:${a}`);
        const kinds = [...change.revoked.map((a) => `app:${a}`), ...talks, ...change.revokedScopes.map((s) => `scope:${s}`)];
        if (kinds.length) this.live.get(id)?.channel?.cancelKinds(kinds);
        return;
      }
      this.disconnect(id); // Disable, removal and rotation close in-flight work, including streaming responses.
      if (!connections.get(id)) { this.errors.delete(id); this.lastHeard.delete(id); }
      this.refresh();
    });
    this.timer = setInterval(() => this.refresh(), 5000); this.timer.unref();
  }

  /** This Space's apps a grant can name: installed packages and spec-1 apps with a service port. */
  shareable(): SharedApp[] { return this.options.apps(); }

  status() {
    return this.connections.list().map((c) => {
      const peer = this.peerState?.(c.id);
      const via = this.viaOf(c.id);
      // A channel on its fallback does not ride the mesh, whatever the endpoint is.
      const mesh = via === "fallback" ? undefined : this.meshOf(c);
      const heard = this.heardOf(c.id);
      return { ...c, connected: !!this.live.get(c.id)?.channel, error: this.errors.get(c.id), ...(heard !== undefined ? { lastHeard: new Date(heard).toISOString() } : {}), ...(via ? { via } : {}), ...(peer ? { peer } : {}), ...(mesh ? { mesh } : {}) };
    });
  }

  /** The local mesh client's status (read again when its cache is old); undefined without a mesh source. */
  async meshStatus(): Promise<MeshStatus | undefined> { return this.options.mesh?.status(); }

  /**
   * An outgoing connection whose endpoint names a node of the mesh, by the status last read: its channel rides
   * the mesh. An incoming one is not known here (the far end's address is not recorded), so it has none.
   */
  meshOf(c: Pick<Connection, "direction" | "url">): ConnectionMesh | undefined {
    if (c.direction !== "outgoing" || !c.url) return undefined;
    const node = meshNode(this.options.mesh?.cached(), new URL(c.url).hostname);
    return node ? { node: node.name, ...(node.path ? { path: node.path } : {}) } : undefined;
  }

  /** Whether the connection's channel is up now. */
  connected(id: string): boolean { return !!this.live.get(id)?.channel; }

  /** Which endpoint an outgoing connection's channel is on while it is up; undefined while down, or for an incoming one. */
  viaOf(id: string): ConnectionVia | undefined {
    const live = this.live.get(id);
    return live?.channel ? live.via : undefined;
  }

  /**
   * One request over the connection's channel. A connection that is down fails at once with `OFFLINE`; so does a
   * request that gave up (its caller's signal, the response deadline) on a channel that had heard nothing for two
   * heartbeats: a Space gone quiet before `deadMs` ends its channel, not a slow answer.
   */
  async request(id: string, meta: unknown, body: ReadableStream<Uint8Array> | null = null, signal?: AbortSignal, opts?: RequestOptions): Promise<Response> {
    const connection = this.connections.get(id);
    const live = this.live.get(id), channel = live?.channel;
    if (!connection?.enabled || !live || !channel) throw offlineError(this.heardOf(id));
    try { return await channel.request(meta, body, signal, opts); }
    catch (e) {
      const quietMs = 2 * { ...DIAL_TIMING, ...this.options.timing }.heartbeatMs;
      if (!isOffline(e) && live.heard !== undefined && Date.now() - live.heard > quietMs) throw offlineError(live.heard);
      throw e;
    }
  }

  /** When something last came in on the connection's channel: the live one's, else the last one's. */
  private heardOf(id: string): number | undefined { return this.live.get(id)?.heard ?? this.lastHeard.get(id); }

  refresh(): void {
    if (this.closed) return;
    for (const c of this.connections.list()) if (c.direction === "outgoing" && c.enabled && !this.live.has(c.id) && !this.pending.has(c.id)) this.connect(c);
    for (const [id, live] of [...this.live]) if (live.via === "fallback" && live.channel && !live.probing) this.retryEndpoint(id, live);
  }

  /** A dialing Space whose channel protocol is not this one's: refused before the upgrade, and said on the connection. */
  refuseProtocol(c: Connection, got: string | null): Response {
    const error = got ? `the connecting Space speaks channel protocol ${got}, this one ${CHANNEL_PROTOCOL}: upgrade both Spaces to the same ai-space version` : `the connecting Space runs an older ai-space (channel protocol 1, this one ${CHANNEL_PROTOCOL}): upgrade it`;
    this.errors.set(c.id, error);
    return Response.json({ ok: false, error }, { status: 426 });
  }

  /**
   * The Spaces whose live incoming channel came from the same network as `address` (router/near.ts `sameNetwork`), by the address
   * the upgrade request had (`accept`). Held in memory with the channel only, never stored or answered.
   */
  near(address: string): string[] {
    const out = new Set<string>();
    for (const [id, live] of this.live) {
      const c = this.connections.get(id);
      if (live.channel && live.address && c?.direction === "incoming" && c.enabled && sameNetwork(live.address, address)) out.add(c.remoteSpaceId);
    }
    return [...out];
  }

  /** `address`: where the upgrade request came from (router/near.ts `clientAddress`), kept with the channel for `near`. */
  accept(c: Connection, authorized: () => boolean = () => true, address?: string): WsAttachment {
    let live: Live | undefined;
    let watch: ReturnType<typeof setInterval> | undefined;
    const heard = () => { if (live) live.heard = Date.now(); };
    const ended = (why: string) => {
      clearInterval(watch);
      if (!live || this.live.get(c.id) !== live) return;
      this.live.delete(c.id);
      if (live.heard !== undefined) this.lastHeard.set(c.id, live.heard);
      this.options.log?.(`[connections] ${c.id} down: ${why}`);
    };
    return {
      open: (ws) => {
        // Recheck after upgrade: a grant may have been revoked between authentication and open.
        if (!this.connections.get(c.id)?.enabled || !authorized()) { ws.close(4003, "connection revoked"); return; }
        this.disconnect(c.id);
        const channel = new PackageChannel((data) => { if (ws.getBufferedAmount() > SOCKET_BUFFER_LIMIT) throw new Error("connection backpressure limit"); ws.send(data); }, (meta, body, signal) => this.handle(c.id, meta, body, signal), "b", () => ws.close(4002, "channel closed"), { classify: streamKind, restsOn: talkKind });
        const own: Live = { channel, close: () => { channel.close(); ws.close(1000, "connection changed"); }, heard: Date.now(), ...(address ? { address } : {}) };
        live = own;
        this.live.set(c.id, own); this.errors.delete(c.id);
        this.options.log?.(`[connections] ${c.id} up (incoming)`);
        ws.send(JSON.stringify({ kind: "hello", spaceId: this.connections.spaceId, protocol: CHANNEL_PROTOCOL }));
        // A dialer that sleeps or loses its network sends no close: its socket stays open here (behind a tunnel the
        // local leg always does) until Bun's idle cut, minutes later. Nothing heard for `deadMs` ends the channel now,
        // so the connection shows down and requests over it fail with `OFFLINE` instead of waiting out their deadline.
        const { heartbeatMs, deadMs } = { ...DIAL_TIMING, ...this.options.timing };
        watch = setInterval(() => {
          // Replaced by a new dial, or closed: that side's close ends the old socket.
          if (this.live.get(c.id) !== own) { clearInterval(watch); return; }
          const at = own.heard ?? 0;
          if (Date.now() - at <= deadMs) return;
          this.errors.set(c.id, STOPPED_ANSWERING);
          ended(STOPPED_ANSWERING);
          channel.close(offlineError(at).message);
          try { ws.terminate(); } catch { /* already gone */ }
        }, heartbeatMs);
        watch.unref?.();
      },
      // Text frames are JSON, binary ones body chunks (channel.ts); the channel exists from `open`, before `hello` goes out.
      message: (_ws, data) => { heard(); live?.channel?.receive(data); },
      // The dialer's heartbeat pings, and the pongs to the server's own pings (terminal/api.ts `terminalWebSocket`).
      alive: heard,
      close: (_ws, code, reason) => { live?.channel?.close(); ended(`socket closed (${code}${reason ? ` ${reason}` : ""})`); },
    };
  }

  close(): void {
    this.closed = true; clearInterval(this.timer); this.unsubscribe();
    for (const id of [...this.live.keys()]) this.disconnect(id);
  }

  /**
   * A plain-HTTP endpoint beyond loopback is dialed only while the local mesh client reports its host as a node,
   * checked now and not only at creation: the client may have stopped, or the node left the network, and plain
   * HTTP must then not go out over whatever else routes that address. Otherwise the connection says why and
   * `refresh` tries again on its schedule. HTTPS and loopback are dialed as before.
   *
   * The endpoint is always dialed first. When it fails to connect (not on the mesh, a network failure, a
   * timeout before the upgrade) and the connection has a fallback, the fallback is dialed next; a refused
   * handshake is an answer and is not followed by the fallback.
   */
  private connect(c: OutgoingConnection): void {
    const failed = c.fallback ? () => this.onward(c) : undefined;
    // Both reasons of the last round: `onward` would take them for the endpoint's own and nest them, round after round.
    if (c.fallback) this.errors.delete(c.id);
    const host = new URL(c.url).hostname;
    if (!c.url.startsWith("http:") || loopbackHost(host)) { this.dial(c, "endpoint", failed); return; }
    this.pending.add(c.id);
    void (this.options.mesh?.status() ?? Promise.resolve(undefined)).then((status) => {
      this.pending.delete(c.id);
      const now = this.connections.get(c.id);
      if (this.closed || this.live.has(c.id) || now?.direction !== "outgoing" || !now.enabled || now.url !== c.url) return;
      if (!meshNode(status, host)) { this.errors.set(c.id, NOT_ON_MESH); failed?.(); return; }
      this.dial(now, "endpoint", failed);
    });
  }

  /**
   * After the endpoint failed to connect: the fallback, while the connection is still the same one and nothing
   * else dialed meanwhile. A fallback that fails too says both reasons.
   */
  private onward(c: OutgoingConnection): void {
    const now = this.connections.get(c.id);
    if (this.closed || this.live.has(c.id) || this.pending.has(c.id) || now?.direction !== "outgoing" || !now.enabled || now.url !== c.url || !now.fallback) return;
    const first = this.errors.get(c.id);
    this.errors.delete(c.id);
    this.dial(now, "fallback", () => { this.errors.set(c.id, `fallback: ${this.errors.get(c.id) ?? "connection failed"}; endpoint: ${first ?? "connection failed"}`); });
  }

  /**
   * A channel on its fallback tries the endpoint again at most every `endpointRetryMs` (and on each reconnect,
   * `connect`). The probe is `GET /healthz` on the endpoint, not a second channel: the other Space keeps one
   * channel per connection and would close the fallback's when another opens. When the endpoint answers, the
   * channel moves back by a clean reconnect (endpoint first), at once when it carries no streams, else once it
   * is idle or at the next probe that finds the endpoint up, so a long stream is not cut on the first answer.
   */
  private retryEndpoint(id: string, live: Live): void {
    const { endpointRetryMs } = { ...DIAL_TIMING, ...this.options.timing };
    const counts = live.channel!.counts();
    const idle = counts.opened + counts.accepted === 0;
    if (live.back && idle) { this.moveBack(id); return; }
    if (Date.now() - (live.probedAt ?? 0) < endpointRetryMs) return;
    const c = this.connections.get(id);
    if (c?.direction !== "outgoing" || !c.enabled) return;
    live.probing = true; live.probedAt = Date.now();
    void this.endpointAnswers(c).then((ok) => {
      live.probing = false;
      if (this.closed || this.live.get(id) !== live || !live.channel) return;
      if (!ok) { live.back = false; return; }
      const now = live.channel.counts();
      if (live.back || now.opened + now.accepted === 0) this.moveBack(id);
      else live.back = true;
    });
  }

  private moveBack(id: string): void {
    this.disconnect(id);
    const c = this.connections.get(id);
    if (c?.direction === "outgoing" && c.enabled && !this.closed) this.connect(c);
  }

  /** Whether the endpoint answers `/healthz` now: on the mesh when it is plain HTTP beyond loopback, with the connection's headers. */
  private async endpointAnswers(c: OutgoingConnection): Promise<boolean> {
    const url = c.url, host = new URL(url).hostname;
    if (url.startsWith("http:") && !loopbackHost(host) && !meshNode(await this.options.mesh?.status(), host)) return false;
    const headers = this.extraHeaders(c);
    if (typeof headers === "string") return false;
    try {
      const res = await fetchConfigured(`${url}/healthz`, { headers, redirect: "manual", signal: AbortSignal.timeout({ ...DIAL_TIMING, ...this.options.timing }.handshakeMs) });
      await res.body?.cancel();
      return res.ok;
    } catch { return false; }
  }

  /** An access layer's credentials in front of the other Space (Cloudflare Access's service token), never ours to override; a string says what is wrong. */
  private extraHeaders(c: OutgoingConnection): Record<string, string> | string {
    if (!c.headersEnv) return {};
    const raw = this.options.env[c.headersEnv];
    if (!raw?.trim()) return `connection headers ${c.headersEnv} are not configured`;
    let extra: Record<string, string>;
    try { extra = parseHeaders(raw); } catch (e) { return `connection headers ${c.headersEnv}: ${(e as Error).message}`; }
    for (const name of Object.keys(extra)) if (OWN_HEADERS.has(name.toLowerCase())) delete extra[name];
    return extra;
  }

  /** Dial one of a connection's endpoints; `failed` runs after a failed connect (never after a refused handshake). */
  private dial(c: OutgoingConnection, via: ConnectionVia = "endpoint", failed?: () => void): void {
    const url = via === "fallback" ? c.fallback : c.url;
    if (!url) { this.errors.set(c.id, "the connection has no fallback endpoint"); failed?.(); return; }
    const token = this.options.env[c.tokenEnv];
    if (!token) { this.errors.set(c.id, "connection credential is not configured"); return; }
    // The same headers go to either endpoint: the fallback is usually the one behind the access layer.
    const extra = this.extraHeaders(c);
    if (typeof extra === "string") { this.errors.set(c.id, extra); return; }
    const timing = { ...DIAL_TIMING, ...this.options.timing };
    let socket: DialSocket;
    try { socket = openSocket(url.replace(/^http/, "ws") + "/api/connections/channel", { headers: { ...extra, authorization: `Bearer ${token}`, "x-space-id": this.connections.spaceId, [PROTOCOL_HEADER]: String(CHANNEL_PROTOCOL) } }) as DialSocket; }
    catch { this.errors.set(c.id, "could not open connection"); return; }
    let channel: PackageChannel | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let heard = Date.now(), ended = false, opened = false, answered = false;
    // Every way this socket ends comes through here. Bun fires no `close` event for a socket closed before its
    // upgrade finished, so a handshake that hangs (the other Space restarting behind its proxy) would otherwise
    // keep its entry in `live` for good and `refresh` would never dial again.
    // `unreached`: the socket never opened and no HTTP answer came (a failed connect), which `failed` follows.
    // `why`: what the requests still in flight on the channel fail with (the channel's own default when unset).
    const drop = (code: number, reason: string, unreached = false, why?: string) => {
      if (ended) return;
      ended = true;
      clearTimeout(timeout); clearInterval(heartbeat); channel?.close(why);
      const ours = this.live.get(c.id) === live;
      if (ours) this.live.delete(c.id);
      if (ours && channel) { this.lastHeard.set(c.id, heard); this.options.log?.(`[connections] ${c.id} down: ${this.errors.get(c.id) ?? reason}`); }
      try { if (socket.readyState === WebSocket.OPEN) socket.close(code, reason); else socket.terminate(); } catch { /* already gone */ }
      if (unreached && ours && !this.closed) failed?.();
    };
    const live: Live = { via, close: () => drop(1000, "connection changed"), ...(via === "fallback" ? { probedAt: Date.now() } : {}) };
    this.live.set(c.id, live);
    const timeout = setTimeout(() => { if (!this.errors.has(c.id)) this.errors.set(c.id, "identity handshake timed out"); drop(4002, "identity handshake timed out", !opened); }, timing.handshakeMs);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => { opened = true; });
    socket.addEventListener("pong", () => { heard = Date.now(); live.heard = heard; });
    socket.onmessage = (e) => {
      heard = Date.now(); live.heard = heard;
      // Body chunks come as binary frames once the channel exists; before `hello`, only text is valid.
      if (typeof e.data !== "string" && (!channel || !(e.data instanceof ArrayBuffer))) { drop(4002, "invalid channel data"); return; }
      if (!channel) {
        try {
          const hello = decode(e.data as string, helloFrame, "remote Space hello");
          if (hello.kind !== "hello" || hello.spaceId !== c.remoteSpaceId) throw new Error("remote Space identity mismatch");
          if (hello.protocol !== CHANNEL_PROTOCOL) throw new Error(`remote Space speaks channel protocol ${String(hello.protocol).slice(0, 8)}, this one ${CHANNEL_PROTOCOL}: upgrade both Spaces to the same ai-space version`);
          clearTimeout(timeout);
          channel = new PackageChannel((data) => { if (socket.bufferedAmount > SOCKET_BUFFER_LIMIT) throw new Error("connection backpressure limit"); socket.send(data); }, (meta, body, signal) => this.handle(c.id, meta, body, signal), "a", () => drop(4002, "channel closed"), { classify: streamKind, restsOn: talkKind });
          live.channel = channel; this.errors.delete(c.id);
          this.options.log?.(`[connections] ${c.id} up (${via})`);
          // A channel can die without a close reaching this end (the other Space restarted behind a proxy that
          // keeps our leg open, a sleep, a dropped route): ping it, and one that stops answering is dropped and redialed.
          heartbeat = setInterval(() => {
            if (Date.now() - heard > timing.deadMs) { this.errors.set(c.id, STOPPED_ANSWERING); drop(4002, "heartbeat timed out", false, offlineError(heard).message); return; }
            try { socket.ping(); } catch { drop(4002, "heartbeat failed"); }
          }, timing.heartbeatMs);
          heartbeat.unref?.();
        } catch (err) { this.errors.set(c.id, (err as Error).message); drop(4003, "handshake refused"); }
      } else channel.receive(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
    };
    socket.onclose = (e) => drop(1000, "closed", !opened && !answered && e.code !== ANSWERED_CLOSE);
    // A refused upgrade (an acceptor of another protocol answers 426) reaches a WebSocket only as an error, before its close.
    socket.onerror = (e) => {
      if (!opened && ANSWERED_ERROR.test(String((e as ErrorEvent).message ?? ""))) answered = true;
      if (!this.errors.has(c.id)) this.errors.set(c.id, "connection failed (an unreachable Space, a revoked credential, or one running another ai-space version)");
    };
  }

  private async handle(id: string, meta: unknown, body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<Response> {
    const c = this.connections.get(id);
    if (!c?.enabled) return Response.json({ error: "connection revoked" }, { status: 403 });
    // `local`: an `open` for a viewer whose browser runs on this machine; `road`: one whose browser reaches it by another road,
    // of which only `mesh` means anything (gateway.ts `openFor`); `frame`: the panel origin an `open`'s page is embedded in. An older Space refuses these keys.
    // `caller`, `protocol`, `publisher`: a `service` operation's; `service`: the token a request under one carries (service.ts).
    // An older Space refuses these keys too.
    const m = mapping(meta, "request", ["operation", "app", "path", "method", "headers", "socket", "local", "road", "frame", "caller", "protocol", "publisher", "service"]);
    // What this Space shares with the other: its apps, what it lets the other do through `peer` (none, some scopes, or full
    // trust), its mesh origin while it has one, its direct origin, and, with the same-app switch on, the apps open to their copies there that
    // are not on the grant (`counterparts`: listed for those copies only, never as a tile).
    if (m.operation === "catalogue") {
      const meshOrigin = this.options.meshOrigin?.(), directOrigin = this.options.directOrigin?.();
      const all = this.options.apps(), granted = new Set(c.apps);
      const counterparts = c.sameApp ? all.filter((a) => a.counterparts && !granted.has(a.app)).map((a) => ({ app: a.app, version: a.version, ...a.counterparts })) : [];
      return Response.json({ spaceId: this.connections.spaceId, ...(this.options.name ? { name: this.options.name } : {}), apps: all.filter((a) => granted.has(a.app)), peer: { scopes: grantedScopes(c), fullTrust: c.fullTrust }, ...(meshOrigin ? { meshOrigin } : {}), ...(directOrigin ? { directOrigin } : {}), ...(counterparts.length ? { counterparts } : {}) });
    }
    if (m.operation === "peer") return this.peer ? this.peer(c, m, body, signal) : Response.json({ ok: false, error: "peer API not available" }, { status: 404 });
    // A service token is asked for and used apart from the app grant: the token handler checks the switch or the grant itself.
    if (m.operation === "service" || m.service !== undefined) {
      if (!this.service) return Response.json({ error: "operation not allowed" }, { status: 403 });
      if (m.operation === "service") return this.service.issue(c, m);
      if (m.operation !== "fetch" && m.operation !== "socket") return Response.json({ error: "operation not allowed" }, { status: 403 });
      return this.service.request(c, m, body, signal);
    }
    if (typeof m.app !== "string" || !c.apps.includes(m.app)) return Response.json({ error: "application access denied" }, { status: 403 });
    if (m.operation !== "icon" && m.operation !== "fetch" && m.operation !== "socket" && !(m.operation === "open" && this.options.open)) return Response.json({ error: "operation not allowed" }, { status: 403 });
    // Only locally owned apps are dispatched. No forwarding to another connection or admin API.
    const { app } = m;
    const owned = this.options.owns ? this.options.owns(app) : this.options.apps().some((a) => a.app === app);
    if (m.operation === "icon") return (owned && await this.options.icon?.(app)) || Response.json({ error: "application has no icon" }, { status: 404 });
    if (!owned) return Response.json({ error: "application not found" }, { status: 404 });
    if (m.operation === "open") return this.options.open!(c, m);
    if (!this.options.handle) return Response.json({ error: "application gateway not available" }, { status: 503 });
    return this.options.handle(c, m, body, signal);
  }

  private disconnect(id: string): void { const live = this.live.get(id); this.live.delete(id); live?.close(); }
}

type Req = Request & { params: Record<string, string> };
type Handler = (req: Req, server: Server<WsData>) => Response | undefined | Promise<Response | undefined>;

export function createConnectionRoutes(opts: { links: PackageLinks; token: string }): Record<string, Record<string, Handler>> {
  const guard = (fn: (req: Req) => unknown): Handler => (req) => {
    if (!isOperator(req, opts.token)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    return Promise.resolve().then(() => fn(req)).then((value) => Response.json({ ok: true, ...value as object }), (e) => Response.json({ ok: false, error: (e as Error).message }, { status: 400 }));
  };
  return {
    "/api/connections": {
      // The mesh status is read first (cached, at most 3 s), so each row says whether its channel rides the mesh.
      GET: guard(async () => { await opts.links.meshStatus(); return { spaceId: opts.links.connections.spaceId, connections: opts.links.status() }; }),
      POST: guard(async (req) => {
        const body = await req.json();
        const mesh = await opts.links.meshStatus();
        return opts.links.connections.create(body, { meshHost: (host) => meshNode(mesh, host) !== undefined });
      }),
    },
    "/api/connections/:id": {
      PATCH: guard(async (req) => ({ connection: opts.links.connections.update(req.params.id!, await req.json()) })),
      DELETE: guard((req) => ({ connection: opts.links.connections.remove(req.params.id!) })),
    },
    "/api/connections/:id/rotate": { POST: guard((req) => ({ token: opts.links.connections.rotate(req.params.id!) })) },
    "/api/connections/channel": {
      GET: (req, server) => {
        const c = opts.links.connections.authenticate(bearer(req), req.headers.get("x-space-id") ?? "");
        if (!c) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        const protocol = req.headers.get(PROTOCOL_HEADER);
        if (protocol !== String(CHANNEL_PROTOCOL)) return opts.links.refuseProtocol(c, protocol);
        const authorized = () => opts.links.connections.authenticate(bearer(req), req.headers.get("x-space-id") ?? "")?.id === c.id;
        if (server.upgrade(req, { data: { attachment: opts.links.accept(c, authorized, clientAddress(req, server)) } })) return undefined;
        return Response.json({ ok: false, error: "websocket upgrade failed" }, { status: 400 });
      },
    },
  };
}
