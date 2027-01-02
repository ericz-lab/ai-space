import type { Server } from "bun";
import { randomBytes } from "node:crypto";
import { isOperator } from "../auth/caller.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import type { WsData } from "../terminal/service.ts";
import { array, boolean, decodeValue, type Fields, fieldsOrNull, lenient, mapping, object, string, text } from "../decode.ts";
import { installationKey, type SpaceId, spaceId } from "./contract.ts";
import { frameCookie, frameCookies, frameOrigin, framedEndedPage, framedHeaders, framedPage, framedTicketPage, fromOwnPage, isFrameCookie } from "./frame.ts";
import { FRAME_PATH } from "./frame-protocol.ts";
import { isOffline, type PackageLinks } from "./links.ts";
import { sha256 } from "./pack.ts";
import { isRemote } from "../remote/through.ts";
import type { PackageRuntime } from "./runtime.ts";
import { processSocket, safeCloseCode, socketFrames, socketMessage, socketQueue } from "./socket.ts";
import { USAGE_PATH, USAGE_SCRIPT } from "../usage/script.ts";
import { TALK_SCRIPT } from "../talks/types.ts";
import { BAR_PATH } from "../app-bar.ts";

/** Whether a cookie, as either side writes it, is one of the gateway's own. */
const gatewayCookie = (raw: string) => { const name = raw.split("=", 1)[0]!.trim(); return name === COOKIE || name === HOST_COOKIE || isFrameCookie(name); };
/** What `open` reads of another Space's catalogue: whether the app is shared there, and with a page. Read leniently: an entry of another shape matches nothing. */
const sharedApps = object({ spaceId: lenient(string), apps: lenient(array(object({ app: lenient(string), page: lenient(boolean) }))) });

type Target = { app: string; spaceId: SpaceId; connectionId?: string };
type Entry = Target & { label: string; origin: string };
/**
 * `via` binds a ticket, and the session it becomes, to the connection a direct open came over (`openFor`):
 * it gets what that connection's grant gives, checked on every request, and ends with the grant.
 * `frame`: the panel origin it may be embedded in (frame.ts). Such a session lives in a cookie of its own and never stands
 * for an ordinary one, nor the other way round.
 */
type Session = { entry: Entry; expires: number; path?: string; via?: string; frame?: string };
/** `frame`: the panel origin that embeds the page (frame.ts `embedderOf`). */
type OpenOptions = { local?: boolean; atOwner?: boolean; mesh?: boolean; /** Asked through the remote entry (docs/remote.md): the page opens under that name. */ remote?: boolean; frame?: string };
/** A spec-1 app's service as a lease that holds nothing. */
type SourceService = { port: number; release: () => void; reconnects?: undefined };
/** In-flight work of a `via` session: aborted when its connection or its app grant goes. */
type Work = { via: string; app: string; controller: AbortController };
const COOKIE = "__space_package_session";
/** Under the remote entry other Spaces are the same site and could set the plain name for all of it; this one only its own host can. */
const HOST_COOKIE = `__Host-${COOKIE.slice(2)}`;
const TICKET_PATH = "/_space/package-session";
const SESSION_MS = 12 * 3600_000;
const signIn = () => new Response("Open this application from Space", { status: 401 });
/** An `originLabel`: a name part of up to 40 characters, then `-` and 16 hex digits. */
const ORIGIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?-[0-9a-f]{16}$/;
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
/** How long a hub skips the direct open of a connection whose owner cannot do it (older, or no public gateway). */
export const NO_DIRECT_MS = 5 * 60_000;
const PRIVATE_HEADERS = new Set(["host", "origin", "connection", "upgrade", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "content-length", "forwarded"]);

/** An app-only virtual-host server, deliberately separate from the operator panel's routes. */
export class PackageGateway {
  private server?: Server<WsData>;
  private readonly tickets = new Map<string, Session>();
  private readonly sessions = new Map<string, Session>();
  private readonly entries = new Map<string, Entry>();
  private readonly work = new Set<Work>();
  /** Connections whose owner answered that it cannot open directly, until when (`NO_DIRECT_MS`). */
  private readonly noDirect = new Map<string, number>();
  /** `http://localhost:<port>`, set once the server listens: a viewer at this machine opens a local app here. */
  private loopback?: URL;
  /** The public HTTPS origin (`SPACE_PACKAGE_BASE_URL`), if any: every other viewer's, and the only one handed to another Space. */
  private publicBase?: URL;
  /**
   * The direct origin (`https://<SPACE_DIRECT_DOMAIN>:<SPACE_DIRECT_PORT>`, docs/router.md#the-direct-origin), if any: for a
   * viewer whose browser runs on this machine but whose panel is another Space's (`atOwner`). The router sends its names here.
   */
  private directBase?: URL;
  /**
   * The mesh origin (`https://<SPACE_MESH_DOMAIN>:<SPACE_MESH_PORT>`, docs/router.md#the-mesh-origin), while the router's mesh
   * site is rendered (`setMeshBase`): for a viewer whose browser reaches this machine over the mesh (the panel's `?mesh=1`).
   */
  private meshBase?: URL;
  /** This Space's own name at the relay (docs/remote.md#app-pages), while the remote entry is open: for a paired device only. */
  private remoteBase?: URL;
  private readonly unsubscribe: () => void;
  /** Records a local app's usage heartbeat; set once the usage service exists. Unset, the paths are 404. */
  usageBeat?: (app: string, tab: unknown) => void;
  /** Answers a local app's `/_space/feedback*` (docs/feedback.md) as the router does for source apps; unset, they are 404. */
  feedback?: (app: string, req: Request) => Response | Promise<Response>;
  /** Answers a local app's `/_space/assistant*` (docs/assistant.md#routes) as the router does for source apps; unset, they are 404. */
  assistant?: (app: string, req: Request, server: Server<WsData>) => Response | undefined | Promise<Response | undefined>;
  /** Answers `/_space/talk.js` and `/_space/talks` (docs/talks.md#on-the-page) for `app`, null for one from a connection, framed by `embedder`; unset, they are 404. */
  talks?: (app: string | null, req: Request, embedder?: string) => Response | Promise<Response>;
  /** Answers `/_space/ui.css`, the built-in apps' stylesheet (docs/ui-kit.md): static, so a remote app gets this Space's too; unset, it is 404. */
  uiKit?: (req: Request) => Response | Promise<Response>;
  /** Answers `/_space/bar.js`, the system bar's script (docs/app-spec.md#the-system-bar), for the panel a framed session was made for. */
  barScript?: (req: Request, embedder: string) => Response | Promise<Response>;
  /**
   * The loopback port of a local spec-1 app's service (`service.port`), for a connection that shares it;
   * unset or undefined, the app is not served. Only its `/api/` paths: a spec-1 page is not built to run
   * on an isolated origin (docs/app-packages.md#source-apps-over-a-connection).
   */
  servicePort?: (app: string) => number | undefined;
  constructor(readonly runtime: PackageRuntime, readonly links: PackageLinks, readonly spaceId: SpaceId) {
    // A session opened directly over a connection ends with it, as the channel's streams do (links.ts). A new
    // fallback endpoint keeps the connection and its grants; a channel it moves ends its streams by itself.
    this.unsubscribe = links.connections.onChange((id, change) => {
      if (change.kind === "label" || change.kind === "fallback") return;
      if (change.kind === "reset") for (const key of this.noDirect.keys()) if (key.split(" ")[0] === id) this.noDirect.delete(key);
      const gone = change.kind === "grants" ? (app: string) => change.revoked.includes(app) : () => true;
      for (const w of this.work) if (w.via === id && gone(w.app)) { this.work.delete(w); w.controller.abort(); }
      for (const map of [this.tickets, this.sessions]) for (const [key, s] of map) if (s.via === id && gone(s.entry.app)) map.delete(key);
    });
  }

  start(port: number, publicBase?: string, directBase?: string): number {
    const base = httpsOrigin(publicBase, "public");
    const direct = httpsOrigin(directBase, "direct");
    if (this.server) throw new Error("package gateway already started");
    this.server = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 255, websocket: terminalWebSocket, fetch: (req, server) => this.fetch(req, server) });
    this.loopback = new URL(`http://localhost:${this.server.port}`);
    this.publicBase = base;
    this.directBase = direct;
    return this.server.port!;
  }

  /** Follow the router's mesh site: its base while it is rendered, undefined while it is not. */
  setMeshBase(raw: string | undefined): void { this.meshBase = httpsOrigin(raw, "mesh"); }

  /** Follow the remote entry: its origin while it is open. What was opened under another one ends. */
  setRemoteBase(raw: string | undefined): void {
    const next = httpsOrigin(raw, "remote");
    if (next?.origin !== this.remoteBase?.origin) this.endRemote();
    this.remoteBase = next;
  }

  /** Ends every ticket and session given out through the remote entry; the devices still paired open their apps again. */
  endRemote(): void {
    const base = this.remoteBase;
    if (!base) return;
    for (const map of [this.tickets, this.sessions]) for (const [key, s] of map) if (new URL(s.entry.origin).host.endsWith(`.${base.host}`)) map.delete(key);
  }

  /** Answers a request the remote entry was asked for one of its app origins. */
  remote(req: Request, server: Server<WsData>): Promise<Response | undefined> { return this.fetch(req, server); }

  /** The mesh origin's base while there is one (`https://<domain>:<port>`), as connected Spaces are told in the catalogue. */
  meshOrigin(): string | undefined { return this.meshBase?.origin; }

  /** The direct origin's base when there is one (`https://<domain>:<port>`), as connected Spaces are told in the catalogue. */
  directOrigin(): string | undefined { return this.directBase?.origin; }

  /** A local app's own origin on the direct origin, `https://<origin label>.<domain>:<port>`, where a panel may probe `/_space/direct`; undefined without one. */
  directSite(app: string): string | undefined {
    if (!this.directBase) return undefined;
    const origin = new URL(this.directBase); origin.hostname = `${originLabel(this.spaceId, app)}.${origin.hostname}`;
    return origin.origin;
  }

  /** A local app's own origin on the mesh, `https://<origin label>.<domain>:<port>`, where the panel probes `/_space/mesh`; undefined without a mesh base. */
  meshSite(app: string): string | undefined {
    if (!this.meshBase) return undefined;
    const origin = new URL(this.meshBase); origin.hostname = `${originLabel(this.spaceId, app)}.${origin.hostname}`;
    return origin.origin;
  }

  close(): void {
    this.unsubscribe(); this.server?.stop(true);
    for (const w of this.work) w.controller.abort();
    this.work.clear(); this.tickets.clear(); this.sessions.clear(); this.entries.clear(); this.noDirect.clear();
  }

  /**
   * A ticket URL that opens the app's page. `local`: the viewer is at this machine (hosts.ts `localViewer`), and a
   * local app opens on its loopback origin even with a public one (docs/app-packages.md); an app over a connection
   * does not change. `atOwner`: the panel found that the browser runs on the machine of the app's Space (the panel's
   * `?local=1`, docs/router.md#the-direct-origin): a local app opens on the direct origin when there is one, and a
   * connection's owner is asked for a ticket on its own. `mesh`: the panel found that the browser reaches the app's Space over
   * the mesh (the panel's `?mesh=1`, docs/router.md#the-mesh-origin): a local app opens on the mesh origin when there is one,
   * and a connection's owner is asked for a ticket there (`road: "mesh"`). Every origin of one app works, each with its own sessions.
   * `frame`: the ticket opens the page inside that panel only, on the same origins.
   */
  async open(asked: Omit<Target, "spaceId"> & { spaceId: string }, path = "/", opts: OpenOptions = {}): Promise<{ url: string; spaceId: string; app: string; direct?: true }> {
    pagePath(path);
    if (!this.loopback) throw new Error("application gateway is disabled; configure SPACE_PACKAGE_PORT");
    const target: Target = { ...asked, spaceId: spaceId(asked.spaceId, "spaceId") };
    installationKey(target.spaceId, target.app);
    const { frame } = opts;
    if (target.spaceId === this.spaceId) {
      if (target.connectionId || !this.runtime.get(target.app)?.manifest.launch) throw new Error("local application has no page");
      if (opts.remote && this.remoteBase) return { url: this.ticket(target, path, this.remoteBase, { frame }), spaceId: target.spaceId, app: target.app };
      if (opts.local) return { url: this.ticket(target, path, this.loopback, { frame }), spaceId: target.spaceId, app: target.app };
      if (opts.atOwner && this.directBase) return { url: this.ticket(target, path, this.directBase, { frame }), spaceId: target.spaceId, app: target.app };
      if (opts.mesh && this.meshBase) return { url: this.ticket(target, path, this.meshBase, { frame }), spaceId: target.spaceId, app: target.app };
    } else {
      const c = target.connectionId ? this.links.connections.get(target.connectionId) : undefined;
      if (!c || c.remoteSpaceId !== target.spaceId) throw new Error("application connection does not match Space identity");
      // First ask the owner for a ticket on its own gateway: one round trip, then the browser talks to it directly.
      // Not for a device of the remote entry: a session at the owner would outlive its removal (docs/remote.md#pairing).
      const direct = opts.remote ? undefined : (opts.atOwner ? await this.direct(c.id, target, path, frame, "local") : undefined)
        ?? (opts.mesh ? await this.direct(c.id, target, path, frame, "mesh") : undefined)
        ?? await this.direct(c.id, target, path, frame);
      if (direct) return { url: direct, spaceId: target.spaceId, app: target.app, direct: true };
      const response = await this.links.request(c.id, { operation: "catalogue" });
      const catalogue = decodeValue(await response.json(), sharedApps, "catalogue");
      const shared = catalogue.spaceId === target.spaceId ? catalogue.apps?.find((a) => a.app === target.app) : undefined;
      if (!shared) throw new Error("remote application is not shared");
      if (shared.page === false) throw new Error("remote application has no page");
    }
    return { url: this.ticket(target, path, (opts.remote ? this.remoteBase : undefined) ?? this.publicBase ?? this.loopback, { frame }), spaceId: target.spaceId, app: target.app };
  }

  /**
   * A direct open asked over connection `via` (links.ts `open` operation, after its grant was checked): a ticket on
   * this Space's own origin of the local app, bound to that connection, as `{ url }`. Only an installed package's page
   * on a public gateway: the loopback default means nothing to another Space, and a spec-1 page is not shared.
   * `local`: the viewer's browser runs on this machine (the operation's `local: true`), and the direct origin, if
   * there is one, comes before the public one. `road: "mesh"`: the viewer's browser reaches this machine over the mesh, and
   * the mesh origin, if there is one, comes before the public one; `local` wins when both are given.
   * `frame`: the other Space's panel origin, which embeds the page.
   */
  async openFor(via: string, app: string, path: unknown = "/", opts: { local?: boolean; road?: "mesh"; frame?: unknown } = {}): Promise<Response> {
    const base = (opts.local && this.directBase) || (opts.road === "mesh" && this.meshBase) || this.publicBase;
    if (!base) return Response.json({ error: "direct open not available" }, { status: 404 });
    if (!this.runtime.get(app)?.manifest.launch) return Response.json({ error: "application has no page" }, { status: 404 });
    const frame = frameOrigin(opts.frame);
    if (opts.frame !== undefined && !frame) return Response.json({ error: "frame must be the origin of a panel" }, { status: 400 });
    try { return Response.json({ url: this.ticket({ app, spaceId: this.spaceId }, pagePath(path), base, { via, frame }) }); }
    catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }); }
  }

  /** A single-use ticket on `base` (the loopback, direct, mesh or public origin); the app's entry there is keyed by its host. */
  private ticket(target: Target, path: string, base: URL, { via, frame }: { via?: string; frame?: string } = {}): string {
    this.prune();
    if (this.tickets.size + this.sessions.size >= 1024) throw new Error("application session limit reached");
    const label = originLabel(target.spaceId, target.app);
    const origin = new URL(base); origin.hostname = `${label}.${origin.hostname}`;
    const entry = { ...target, label, origin: origin.origin };
    this.entries.set(origin.host, entry);
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticket, { entry, path, expires: Date.now() + 30_000, ...(via ? { via } : {}), ...(frame ? { frame } : {}) });
    return `${origin.origin}${TICKET_PATH}?ticket=${ticket}`;
  }

  /**
   * The owner's ticket URL for a direct open, or undefined to proxy as before: an owner that is older (403), has no public
   * gateway (404) or is slow, or an answer that is not a ticket on that app's origin of that Space. Only an offline Space throws.
   * `road` asks for the owner's direct origin (`local`, the operation's `local: true`) or its mesh origin (`mesh`, its
   * `road: "mesh"`, `openFor`); an owner that cannot do that one (older ones refuse the key) is not asked for it again for a
   * while, and the caller asks without it. An owner skipped for the plain open is skipped for `local` and a frame too; not for `mesh`,
   * since an owner with a mesh origin and no public one refuses only the plain open. `frame` (a panel origin) is one more key
   * an older owner refuses, remembered apart: the app still opens directly in a tab, and its frame goes through this Space.
   */
  private async direct(id: string, target: Target, path: string, frame?: string, road?: "local" | "mesh"): Promise<string | undefined> {
    const skip = [id, ...(road ? [road] : []), ...(frame ? ["frame"] : [])].join(" ");
    if ((this.noDirect.get(skip) ?? 0) > Date.now() || road !== "mesh" && (this.noDirect.get(id) ?? 0) > Date.now()) return undefined;
    const key = { ...(road === "local" ? { local: true } : road === "mesh" ? { road: "mesh" } : {}), ...(frame ? { frame } : {}) };
    let response: Response;
    try { response = await this.links.request(id, { operation: "open", app: target.app, path, ...key }, null, AbortSignal.timeout(5000)); }
    catch (e) {
      if (isOffline(e)) throw e;
      // An older owner fails the whole request on the unknown key (the channel cancels it), as does a slow one: not again for a while.
      if (road || frame) this.noDirect.set(skip, Date.now() + NO_DIRECT_MS);
      return undefined;
    }
    let answer: Fields | null | undefined;
    try { answer = fieldsOrNull(await response.json()); } catch { await response.body?.cancel().catch(() => {}); }
    // Not this owner at all, for any app: skip it for a while. A refusal of one app is not cached.
    if (response.status === 403 && answer?.error === "operation not allowed" || response.status === 404 && answer?.error === "direct open not available") {
      this.noDirect.set(skip, Date.now() + NO_DIRECT_MS); return undefined;
    }
    const url = response.status === 200 && typeof answer?.url === "string" ? directUrl(answer.url, originLabel(target.spaceId, target.app)) : undefined;
    if ((road || frame) && !url && response.status !== 403) this.noDirect.set(skip, Date.now() + NO_DIRECT_MS);
    return url;
  }

  /**
   * The owning Space calls this only after its connection's local app grant (or a service token, service.ts) was checked.
   * `extra`: headers the platform sets after the request's own were filtered (a service token's `X-Space-Caller-*`).
   */
  async local(meta: unknown, body: ReadableStream<Uint8Array> | null, signal: AbortSignal, trustedHeaders = false, extra: [string, string][] = []): Promise<Response> {
    const m = mapping(meta, "app request", ["operation", "app", "path", "method", "headers"]);
    const app = text(m.app, "app", 64);
    const path = requestPath(m.path);
    const method = text(m.method ?? "GET", "method", 10);
    if (!METHODS.includes(method)) return new Response("Method not allowed", { status: 405 });
    const service = this.sourceService(app, path);
    if (service instanceof Response) return service;
    if (m.operation === "socket") return this.localSocket(app, path, m.headers, body, signal, service, extra);
    if (m.operation !== "fetch") return new Response("Unknown operation", { status: 400 });
    const installed = this.runtime.get(app);
    if (!installed?.manifest.launch && !service) return new Response("Application not found", { status: 404 });
    if (installed?.manifest.launch?.kind === "static") {
      if (method !== "GET" && method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      const response = await this.runtime.staticResponse(app, new URL(path, "http://local").pathname);
      return method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
    }
    // A spec-1 app's service runs on its own (or under the supervisor): no lease, no activation.
    const lease = service ?? await this.runtime.acquire(app);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const release = () => { signal.removeEventListener("abort", abort); controller.abort(); lease.release(); };
    try {
      const origin = `http://127.0.0.1:${lease.port}`;
      const headers = trustedHeaders ? new Headers(m.headers as HeadersInit) : appHeaders(m.headers);
      for (const [name, value] of extra) headers.set(name, value);
      headers.set("origin", origin);
      const response = await fetch(origin + path, { method, headers, body: method === "GET" || method === "HEAD" ? null : body, redirect: "manual", signal: controller.signal, decompress: false });
      const output = new Headers(response.headers);
      // Relative redirects remain relative to the viewer's app origin. Internal absolute redirects do too.
      const location = output.get("location");
      if (location) {
        const target = new URL(location, origin);
        if (target.origin === origin) output.set("location", target.pathname + target.search + target.hash);
      }
      output.delete("transfer-encoding"); output.delete("connection");
      // An event stream opened by a page (EventSource is always a GET) is opened again by it after a version change.
      const reopened = method === "GET" && output.get("content-type")?.startsWith("text/event-stream");
      return holdResponse(response, output, release, signal, reopened ? lease.reconnects : undefined);
    } catch (e) { release(); throw e; }
  }

  /** Host-owned calls keep bus/task headers; this entry point is not exposed through peer metadata. */
  request(app: string, path: string, init: RequestInit = {}): Promise<Response> {
    const req = new Request("http://local" + requestPath(path), init);
    return this.local({ operation: "fetch", app, path, method: req.method, headers: [...req.headers] }, req.body, req.signal, true);
  }

  /**
   * A spec-1 app served through `servicePort`: its port with a no-op release, a 404 for a path outside
   * its `/api/`, or undefined for an installed package (or an app with no service), which keeps its own path.
   */
  private sourceService(app: string, path: string): SourceService | Response | undefined {
    if (this.runtime.get(app)) return undefined;
    const port = this.servicePort?.(app);
    if (!port) return undefined;
    if (!new URL(path, "http://local").pathname.startsWith("/api/")) return new Response("Only the application's /api/ paths are shared", { status: 404 });
    return { port, release: () => {} };
  }

  private async localSocket(app: string, path: string, rawHeaders: unknown, body: ReadableStream<Uint8Array> | null, signal: AbortSignal, service?: SourceService, extra: [string, string][] = []): Promise<Response> {
    if (!service && this.runtime.get(app)?.manifest.launch?.kind !== "process") return new Response("Application has no socket service", { status: 404 });
    const lease = service ?? await this.runtime.acquire(app);
    const headers = appHeaders(rawHeaders);
    for (const [name, value] of extra) headers.set(name, value);
    headers.set("origin", `http://127.0.0.1:${lease.port}`);
    return processSocket(`ws://127.0.0.1:${lease.port}${path}`, headers, body, signal, lease.release, lease.reconnects);
  }

  private async fetch(req: Request, server: Server<WsData>): Promise<Response | undefined> {
    const url = new URL(req.url);
    const host = req.headers.get("host") ?? url.host;
    const entry = this.entries.get(host);
    // Entries live in memory, filled in as tickets are issued: after a restart a page's old session names an origin not
    // known yet. Any name shaped like an app origin of this gateway gets the 401 that asks for a new open, existing app or not.
    if (!entry) return this.originShaped(host) ? this.signedOut(req) : new Response("Unknown application origin", { status: 404 });
    if (url.pathname === TICKET_PATH) {
      const token = url.searchParams.get("ticket") ?? "";
      const ticket = this.tickets.get(token); this.tickets.delete(token);
      if (req.method !== "GET" || !ticket || ticket.expires <= Date.now() || ticket.entry.origin !== entry.origin) return new Response("Invalid or expired application ticket", { status: 403 });
      if (ticket.frame) return this.framedTicket(req, ticket, ticket.frame);
      const session = randomBytes(32).toString("base64url");
      this.sessions.set(session, { entry, expires: Date.now() + SESSION_MS, ...(ticket.via ? { via: ticket.via } : {}) });
      // Commit a document on the app origin before navigating: Strict cookies are omitted in
      // a cross-site HTTP redirect chain, including a freshly issued cookie on its final hop.
      const path = (ticket.path ?? "/").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
      return new Response(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${path}"><title>Opening application</title><a href="${path}">Open application</a>`, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'", "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": `${this.cookieOf(entry)}=${session}; HttpOnly; SameSite=Strict; Path=/${entry.origin.startsWith("https:") ? "; Secure" : ""}` } });
    }
    const cookie = this.cookieOf(entry);
    const values = (req.headers.get("cookie") ?? "").split(";").map((p) => p.trim()).filter((p) => p.startsWith(`${cookie}=`)).map((p) => p.slice(cookie.length + 1));
    const ordinary = values.length === 1 ? this.live(values[0]!, entry) : undefined;
    // A page in a frame opens with the frame's session, so that it carries the frame's policy; elsewhere an ordinary one comes first.
    const framed = fromOwnPage(req, entry.origin) ? frameCookies(req).flatMap(({ token, embedder }) => this.live(token, entry, embedder) ?? []) : [];
    const session = framedPage(req) ? framed[0] ?? ordinary : ordinary ?? framed[0];
    if (url.pathname === FRAME_PATH) return new Response(null, { status: framed.length ? 204 : 401, headers: { "cache-control": "no-store" } });
    if (!session) return this.signedOut(req);
    const response = await this.answer(req, server, url, entry, session);
    if (!session.frame || !response) return response;
    const headers = new Headers(response.headers);
    framedHeaders(headers, [...new Set(framed.map((s) => s.frame!))]);
    return new Response(response.body, { status: response.status, headers });
  }

  private cookieOf(entry: Entry): string { return this.remoteBase && new URL(entry.origin).hostname.endsWith(`.${this.remoteBase.hostname}`) ? HOST_COOKIE : COOKIE; }

  /** The session a cookie names, when it is live, on this origin and of this kind: `frame`'s embedder, or none for an ordinary one. */
  private live(token: string, entry: Entry, frame?: string): Session | undefined {
    const session = this.sessions.get(token);
    if (!session || session.expires <= Date.now() || session.entry.origin !== entry.origin || session.frame !== frame) return undefined;
    // A direct open gets what its connection's grant gives now, no more.
    if (session.via && !this.links.connections.allows(session.via, entry.app)) { this.sessions.delete(token); return undefined; }
    return session;
  }

  /**
   * The 401 that asks for a new open. In a frame whose session is over the page tells the panel around it, and an event
   * stream is ended rather than refused: a browser opens an ended one again, and by then the shell has renewed the session.
   */
  private signedOut(req: Request): Response {
    const embedders = [...new Set(frameCookies(req).map((c) => c.embedder))];
    if (embedders.length && framedPage(req)) return framedEndedPage(embedders);
    if (embedders.length && req.method === "GET" && req.headers.get("sec-fetch-site") === "same-origin" && req.headers.get("accept") === "text/event-stream") return new Response("retry: 2000\n\n", { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
    return signIn();
  }

  /**
   * A framed ticket for its session, only in a frame's own navigation: in a tab it is refused, and spent. The browser says
   * whether the frame is on the panel's site. A frame opened again keeps the session it has, for another full term.
   */
  private framedTicket(req: Request, ticket: Session, embedder: string): Response {
    const { entry, via } = ticket, site = req.headers.get("sec-fetch-site");
    if (!framedPage(req) || !site || site === "none") return new Response("This ticket opens the application inside Space only", { status: 403 });
    const held = frameCookies(req).find((c) => { const s = this.live(c.token, entry, embedder); return s && s.via === via && s.entry.connectionId === entry.connectionId; });
    const token = held?.token ?? randomBytes(32).toString("base64url");
    this.sessions.set(token, { entry, expires: Date.now() + SESSION_MS, frame: embedder, ...(via ? { via } : {}) });
    return framedTicketPage(ticket.path ?? "/", embedder, frameCookie(token, new URL(entry.origin).host, embedder, site !== "cross-site"));
  }

  private async answer(req: Request, server: Server<WsData>, url: URL, entry: Entry, session: Session): Promise<Response | undefined> {
    const remote = !!(entry.connectionId || session.via);
    const origin = req.headers.get("origin");
    const site = req.headers.get("sec-fetch-site");
    if (origin && origin !== entry.origin || !origin && site && site !== "same-origin" && site !== "none" && req.headers.get("sec-fetch-mode") !== "navigate") return new Response("Cross-origin application request refused", { status: 403 });
    if (!origin && !["GET", "HEAD"].includes(req.method) && site !== "same-origin") return new Response("Application write requires same origin", { status: 403 });
    if (url.pathname === "/_space/ui.css") return this.uiKit ? this.uiKit(req) : new Response("Not found", { status: 404 });
    if (url.pathname === BAR_PATH) return this.barScript && session.frame ? this.barScript(req, session.frame) : new Response("Not found", { status: 404 });
    if (url.pathname === TALK_SCRIPT || url.pathname === "/_space/talks") return this.talks ? this.talks(remote ? null : entry.app, req, session.frame) : new Response("Not found", { status: 404 });
    const usage = this.usageResponse(req, entry, url.pathname, remote);
    if (usage) return usage;
    if (url.pathname === "/_space/feedback.js" || url.pathname === "/_space/feedback" || url.pathname.startsWith("/_space/feedback/")) {
      // The app is the session's, never the page's; a remote app's feedback belongs to its own Space, and
      // another Space's operator opening this one's app directly does not file it here either.
      return remote || !this.feedback ? new Response("Not found", { status: 404 }) : this.feedback(entry.app, req);
    }
    if (url.pathname === "/_space/assistant.js" || url.pathname.startsWith("/_space/assistant/")) {
      // The same: the session's app, this Space's agent; a remote app's assistant is its own Space's, and another
      // Space's operator opening this one's app directly does not run this Space's agent.
      return remote || !this.assistant ? new Response("Not found", { status: 404 }) : this.assistant(entry.app, req, server);
    }
    const headers = appHeaders([...req.headers]);
    const cookie = (headers.get("cookie") ?? "").split(";").filter((p) => !gatewayCookie(p)).join(";");
    if (cookie) headers.set("cookie", cookie); else headers.delete("cookie");
    const meta = { operation: "fetch", app: entry.app, path: url.pathname + url.search, method: req.method, headers: [...headers] };
    try {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") return await this.browserSocket(req, server, entry, { ...meta, operation: "socket" }, session.via);
      const work = session.via ? this.track(session.via, entry.app) : undefined;
      let upstream: Response;
      try { upstream = await this.dispatch(entry, meta, req.body, work ? AbortSignal.any([req.signal, work.signal]) : req.signal); }
      catch (e) { work?.done(); throw e; }
      const output = new Headers(upstream.headers);
      output.delete("set-cookie");
      for (const cookie of upstream.headers.getSetCookie()) {
        if (gatewayCookie(cookie)) continue;
        // Apps cannot set the gateway's credential or broaden a server-set cookie to sibling origins.
        output.append("set-cookie", cookie.replace(/;\s*domain=[^;]*/ig, ""));
      }
      output.set("referrer-policy", "no-referrer"); output.set("origin-agent-cluster", "?1");
      output.set("x-content-type-options", "nosniff");
      const response = new Response(req.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers: output });
      if (!work) return response;
      // Bun 1.3.0's response sink reads ahead without backpressure and keeps sending what it took after the body errors:
      // an abort while this body is still read from the app drops the client's connection too (at Bun's idle check, about 5 s).
      const drop = () => server.timeout(req, 1);
      work.signal.addEventListener("abort", drop, { once: true });
      return holdResponse(response, output, () => { work.signal.removeEventListener("abort", drop); work.done(); }, work.signal);
    } catch { return new Response("Application is unavailable", { status: 502 }); }
  }

  /** Whether `host` is `<origin label>.<base>` for one of this gateway's bases (loopback, public, direct, mesh, remote): the form `ticket` gives. */
  private originShaped(host: string): boolean {
    const dot = host.indexOf(".");
    if (dot <= 0 || !ORIGIN_LABEL.test(host.slice(0, dot).toLowerCase())) return false;
    const rest = host.slice(dot + 1);
    return [this.loopback, this.publicBase, this.directBase, this.meshBase, this.remoteBase].some((base) => {
      if (!base) return false;
      try { return new URL(`${base.protocol}//${rest}`).host === base.host; } catch { return false; }
    });
  }

  private browserSocket(req: Request, server: Server<WsData>, entry: Entry, meta: unknown, via?: string): Promise<Response | undefined> {
    if (req.headers.get("origin") !== entry.origin) return Promise.resolve(new Response("Socket origin refused", { status: 403 }));
    return upgradeToChannelSocket(req, server, (input, signal) => {
      if (!via) return this.dispatch(entry, meta, input, signal);
      const work = this.track(via, entry.app);
      signal.addEventListener("abort", work.done, { once: true });
      return this.dispatch(entry, meta, input, AbortSignal.any([signal, work.signal])).catch((e) => { work.done(); throw e; });
    });
  }

  /** One in-flight request or socket of a `via` session: `signal` aborts when the grant goes; `done` forgets it. */
  private track(via: string, app: string): { signal: AbortSignal; done: () => void } {
    const w = { via, app, controller: new AbortController() };
    this.work.add(w);
    return { signal: w.controller.signal, done: () => { this.work.delete(w); } };
  }

  /**
   * The usage heartbeat (docs/usage.md) on a local app's origin, as the router does for source apps.
   * The app is the session's, never the page's. A remote app's beat belongs to its own Space.
   */
  private usageResponse(req: Request, entry: Entry, path: string, remote: boolean): Response | Promise<Response> | undefined {
    if (path !== "/_space/usage.js" && path !== USAGE_PATH) return undefined;
    if (remote || !this.usageBeat) return new Response("Not found", { status: 404 });
    if (path === "/_space/usage.js") {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      return new Response(req.method === "HEAD" ? null : USAGE_SCRIPT, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" } });
    }
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const beat = this.usageBeat;
    return (async () => {
      let body: unknown;
      try { body = JSON.parse((await req.text()).slice(0, 4096)); } catch { return new Response("body must be JSON", { status: 400 }); }
      if (!body || typeof body !== "object") return new Response("body must be a JSON object", { status: 400 });
      try { beat(entry.app, (body as { tab?: unknown }).tab); } catch (e) { return new Response((e as Error).message, { status: 400 }); }
      return new Response(null, { status: 204 });
    })();
  }

  private dispatch(entry: Entry, meta: unknown, body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<Response> {
    return entry.connectionId ? this.links.request(entry.connectionId, meta, body, signal) : this.local(meta, body, signal);
  }
  private prune(): void {
    for (const map of [this.tickets, this.sessions]) for (const [key, value] of map) if (value.expires <= Date.now()) map.delete(key);
  }
}

/**
 * The host label of an installation's origin: the app's name, so the address bar says which app
 * it is, then 16 hex digits of the installation key's hash, which keep the same app of two Spaces
 * (and two names that read alike) on separate origins. One DNS label: an app id's `.` and `_`
 * become `-`, runs of `-` collapse (no `xn--`), and the name part is cut to 40 characters.
 */
export function originLabel(space: SpaceId, app: string): string {
  const hash = sha256(new TextEncoder().encode(installationKey(space, app))).slice(0, 16);
  const name = app.replace(/[._-]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "");
  return `${name}-${hash}`;
}

/**
 * A direct open's ticket URL as the owner answered it, if it is one: HTTPS without credentials, exactly the ticket path
 * with only a ticket, on a host whose first label is `label`, the origin of that app of that Space. Else undefined.
 */
function directUrl(raw: string, label: string): string | undefined {
  let u: URL;
  try { u = new URL(raw); } catch { return undefined; }
  if (u.protocol !== "https:" || u.username || u.password || u.hash || u.pathname !== TICKET_PATH || !u.hostname.startsWith(`${label}.`)) return undefined;
  if ([...u.searchParams.keys()].join() !== "ticket" || !u.searchParams.get("ticket")) return undefined;
  return u.href;
}

/**
 * Upgrade `req` to a WebSocket whose frames travel as a `socket` operation's framed duplex stream
 * (socket.ts): `dispatch` sends the operation and returns the owning side's answer. An answer that is
 * not a stream (a refusal, a 404) is returned as it is and nothing is upgraded. A dispatch failure throws.
 */
export async function upgradeToChannelSocket(req: Request, server: Server<WsData>, dispatch: (input: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<Response>): Promise<Response | undefined> {
  const input = socketQueue();
  const controller = new AbortController();
  const abort = () => { input.end(); controller.abort(); };
  req.signal.addEventListener("abort", abort, { once: true });
  let response: Response;
  try { response = await dispatch(input.stream, controller.signal); }
  catch (e) { abort(); req.signal.removeEventListener("abort", abort); throw e; }
  if (!response.ok || !response.body) { abort(); req.signal.removeEventListener("abort", abort); return response; }
  const stream = response.body;
  const protocol = response.headers.get("x-space-socket-protocol");
  // Bun negotiates from the request; an explicit response header duplicates its automatic header.
  if (protocol) req.headers.set("sec-websocket-protocol", protocol);
  else req.headers.delete("sec-websocket-protocol");
  const upgraded = server.upgrade(req, { data: { attachment: {
    open(ws) {
      req.signal.removeEventListener("abort", abort);
      void (async () => {
        try {
          for await (const frame of socketFrames(stream)) {
            if (frame.kind === "close") { ws.close(safeCloseCode(frame.code), frame.reason.slice(0, 30)); return; }
            if (ws.getBufferedAmount() > 1024 * 1024) throw new Error("socket backpressure limit");
            const bytes = Buffer.from(frame.data, "base64"); ws.send(frame.binary ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes));
          }
          ws.close(1000, "application socket ended");
        } catch { ws.close(4002, "application socket failed"); }
        finally { abort(); }
      })();
    },
    message(ws, message) { try { input.push(socketMessage(message)); } catch { abort(); ws.close(4002, "socket input limit"); } },
    close() { abort(); },
  } } });
  if (!upgraded) { abort(); req.signal.removeEventListener("abort", abort); return new Response("Socket upgrade failed", { status: 400 }); }
  return undefined;
}

/** A base origin setting: an HTTPS origin with nothing after it, or undefined when unset. */
function httpsOrigin(raw: string | undefined, what: string): URL | undefined {
  const base = raw ? new URL(raw) : undefined;
  if (base && (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash)) throw new Error(`package ${what} base must be an HTTPS origin`);
  return base;
}

function appHeaders(raw: unknown): Headers {
  const input = new Headers(raw as HeadersInit | undefined);
  const headers = new Headers();
  const nominated = new Set((input.get("connection") ?? "").toLowerCase().split(",").map((v) => v.trim()));
  for (const [key, value] of input) {
    if (PRIVATE_HEADERS.has(key) || nominated.has(key) || key.startsWith("x-forwarded-") || key.startsWith("x-space-") || key.startsWith("sec-") && key !== "sec-websocket-protocol") continue;
    headers.set(key, value);
  }
  return headers;
}
function requestPath(raw: unknown): string {
  const path = text(raw, "path", 8192);
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || path.includes("#") || /[\x00-\x20\x7f]/.test(path)) throw new Error("application path must be local");
  return path;
}
/** The page a ticket opens: a request's path, and the place in the page (`/#today`), which only the browser reads. */
function pagePath(raw: unknown): string {
  const path = text(raw, "path", 8192), hash = path.indexOf("#");
  requestPath(hash < 0 ? path : path.slice(0, hash));
  if (hash >= 0 && /[\x00-\x20\x7f]/.test(path.slice(hash))) throw new Error("application path must be local");
  return path;
}
/**
 * `response` with `headers`, its body read from upstream only as its reader asks (no chunk read ahead), and `release`
 * called once when the body ends, fails, is cancelled by its reader or is cut by `signal`. `signal` ends the body at
 * once: Bun's fetch keeps delivering what it already buffered after its own signal aborts, so a body read through it
 * would otherwise run on past a revocation. The upstream reader is cancelled and the body errors.
 * `ending` is given the way to end the body in order, as if upstream had finished.
 */
export function holdResponse(response: Response, headers: Headers, release: () => void, signal?: AbortSignal, ending?: (end: () => void) => void): Response {
  let released = false;
  const done = () => { if (released) return; released = true; signal?.removeEventListener("abort", cut); release(); };
  let cut = () => {};
  if (!response.body) { done(); return new Response(null, { status: response.status, headers }); }
  const reader = response.body.getReader();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      cut = () => { if (released) return; controller.error(signal!.reason); void reader.cancel(signal!.reason).catch(() => {}); done(); };
      if (signal?.aborted) cut(); else signal?.addEventListener("abort", cut, { once: true });
      ending?.(() => { if (released) return; controller.close(); void reader.cancel().catch(() => {}); done(); });
    },
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (released) return;
        if (end) { controller.close(); done(); } else controller.enqueue(value);
      } catch (e) { if (!released) { controller.error(e); done(); } }
    },
    async cancel(reason) { try { await reader.cancel(reason); } finally { done(); } },
  }, { highWaterMark: 0 }), { status: response.status, headers });
}

type RequestWithParams = Request & { params: Record<string, string> };
/** `localViewer`: a caller at this machine (`space app open` there) gets the loopback entry of a local app. */
export function createPackageOpenRoutes(gateway: PackageGateway, token: string, localViewer?: (req: Request, server: unknown) => boolean) {
  return {
    "/api/packages/open": { POST: async (req: RequestWithParams, server?: unknown) => {
      if (!isOperator(req, token)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
      try {
        const d = mapping(await req.json(), "application target", ["app", "spaceId", "connectionId", "road"]);
        const target = { app: text(d.app, "app", 64), spaceId: text(d.spaceId, "spaceId", 36), ...(d.connectionId === undefined ? {} : { connectionId: text(d.connectionId, "connectionId", 36) }) };
        // `road: "mesh"`: the viewer's browser reaches the app's Space over the mesh, as the panel routes' `?mesh=1`.
        if (d.road !== undefined && d.road !== "mesh") throw new Error('road must be "mesh"');
        return Response.json({ ok: true, ...await gateway.open(target, "/", { local: localViewer?.(req, server) === true, mesh: d.road === "mesh", remote: isRemote(req) }) });
      } catch (e) { return Response.json({ ok: false, error: (e as Error).message }, { status: 400 }); }
    } },
  };
}
