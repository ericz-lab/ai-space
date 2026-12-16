import { randomBytes } from "node:crypto";
import type { Server } from "bun";
import { SPACE_APP } from "../space-app.ts";
import type { WsData } from "../terminal/service.ts";
import { fieldsOrNull, mapping, text } from "../decode.ts";
import type { Counterpart, RemoteCatalogue } from "./catalogue.ts";
import { peerLabel, type Connection, type Connections } from "./connections.ts";
import { holdResponse, upgradeToChannelSocket } from "./gateway.ts";
import type { AppCounterparts, PackageLinks } from "./links.ts";
import type { Counterparts } from "./manifest.ts";

/**
 * How long a forwarded service request waits for the other Space's answer to begin. A program's call may be a
 * model call or a long job on the other machine (a bus capability allows up to 15 minutes), so this is not the
 * channel's 30 s default for a page; the caller ending its own request (its timeout) cancels the wait sooner.
 */
const SERVICE_ANSWER_MS = 15 * 60_000;

/**
 * Service tokens and counterparts (docs/cross-machine.md#service-tokens, #apps-that-find-themselves): how a program on
 * one Space calls an app of another with every method. The asking Space (`ServiceClient`) asks the owner over the
 * connection with a `service` operation, the owner (`ServiceTokens`) mints the token, and the asking app's requests go
 * to its own Space, which forwards them over the channel as `fetch` and `socket` operations carrying the token. The
 * road is always the channel for now.
 */

/** How long a token lasts. */
export const SERVICE_TOKEN_MS = 10 * 60_000;
/** The header an app sends its token in, to its own Space. */
export const SERVICE_HEADER = "x-space-service";
/** Headers the owner sets on a request under a token, after removing any the request brought. */
export const CALLER_HEADERS = { space: "x-space-caller-space", app: "x-space-caller-app", name: "x-space-caller-name" } as const;
const NOT_SUPPORTED = "the other Space does not support service tokens";
/** At most this many live tokens per side; the oldest go first. */
const MAX_TOKENS = 4096;
const APP_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KEY_ID = /^[0-9a-f]{64}$/;

/** A local package's counterparts: its manifest's section and, when it was installed from a verified signature, its publisher. */
export type LocalCounterparts = Counterparts & { publisher?: string };
/**
 * One token, as both sides keep it: the connection, the app it reaches, the app that asked (`space` for the operator), what
 * the asking side said of its own copy (`protocol`, `publisher`) and when it ends.
 */
type Grant = { connection: string; app: string; caller: string; protocol?: number; publisher?: string; expires: number };

const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The `AppCounterparts` a catalogue and the counterpart list compare: none for an unsigned package. */
export function signedCounterparts(local: LocalCounterparts | undefined): AppCounterparts | undefined {
  return local?.publisher ? { protocol: local.protocol, publisher: local.publisher } : undefined;
}

/** Whether `pathname` is one of `paths`: an exact path, or `/x/*` for `/x` and everything under `/x/`. */
export function pathAllowed(paths: readonly string[], pathname: string): boolean {
  return paths.some((p) => p.endsWith("/*") ? pathname === p.slice(0, -2) || pathname.startsWith(p.slice(0, -1)) : pathname === p);
}

/**
 * The owning side: answers the `service` operation with a token, and checks a request that carries one. A token is
 * allowed while the connection is enabled, the app still declares `counterparts`, and either the app is on the
 * connection's grant or the same-app switch is on, the caller is the app of the same name, and its protocol and
 * publisher are this copy's. That is checked again on every request; a change of the connection drops the tokens it
 * no longer allows and ends their requests in flight.
 */
export class ServiceTokens {
  private readonly tokens = new Map<string, Grant>();
  private readonly work = new Set<{ token: string; controller: AbortController }>();
  private readonly unsubscribe: () => void;
  constructor(private readonly opts: {
    connections: Connections;
    /** A locally installed package's counterparts; undefined for any other app. */
    local: (app: string) => LocalCounterparts | undefined;
    /** The app's process through the gateway's local path (gateway.ts `local`), with the platform's headers set after the filtering. */
    forward: (meta: Record<string, unknown>, body: ReadableStream<Uint8Array>, signal: AbortSignal, extra: [string, string][]) => Promise<Response>;
    now?: () => number;
  }) {
    this.unsubscribe = opts.connections.onChange((id, change) => {
      if (change.kind === "label" || change.kind === "fallback") return;
      for (const [token, g] of this.tokens) if (g.connection === id && (change.kind === "reset" || this.refusal(g))) this.drop(token);
    });
  }

  private now(): number { return this.opts.now?.() ?? Date.now(); }

  /** Why a grant is not allowed now, or undefined when it is. */
  private refusal(g: Grant): { status: number; error: string } | undefined {
    const c = this.opts.connections.get(g.connection);
    if (!c?.enabled) return { status: 403, error: "connection revoked" };
    const local = this.opts.local(g.app);
    if (!local) return { status: 404, error: "application has no counterparts" };
    if (this.opts.connections.allows(c.id, g.app)) return undefined;
    if (c.sameApp && g.caller === g.app && local.publisher && g.publisher === local.publisher && g.protocol === local.protocol) return undefined;
    return { status: 403, error: "application access denied" };
  }

  /** The `service` operation: `{ app, caller, protocol?, publisher? }`, answered `{ token, expiresAt }`. */
  issue(c: Connection, m: Record<string, unknown>): Response {
    const app = typeof m.app === "string" && APP_NAME.test(m.app) ? m.app : undefined;
    const caller = typeof m.caller === "string" && APP_NAME.test(m.caller) ? m.caller : undefined;
    if (!app || !caller) return json(400, { error: "a service token needs an app and a caller" });
    const protocol = Number.isSafeInteger(m.protocol) && (m.protocol as number) >= 1 ? m.protocol as number : undefined;
    const publisher = typeof m.publisher === "string" && KEY_ID.test(m.publisher) ? m.publisher : undefined;
    const grant: Grant = { connection: c.id, app, caller, ...(protocol ? { protocol } : {}), ...(publisher ? { publisher } : {}), expires: this.now() + SERVICE_TOKEN_MS };
    const refused = this.refusal(grant);
    if (refused) return json(refused.status, { error: refused.error });
    const token = randomBytes(32).toString("base64url");
    keep(this.tokens, token, grant, this.now());
    return json(200, { token, expiresAt: new Date(grant.expires).toISOString() });
  }

  /**
   * A `fetch` or `socket` operation with `service: <token>`: the token checked again, the path against the app's
   * `counterparts.paths`, the caller's credentials and every `X-Space-*` header dropped, then `X-Space-Caller-*` set.
   */
  async request(c: Connection, m: Record<string, unknown>, body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<Response> {
    const token = typeof m.service === "string" ? m.service : "";
    const g = this.tokens.get(token);
    if (!g || g.connection !== c.id || g.app !== m.app) return json(401, { ok: false, error: "invalid service token" });
    if (g.expires <= this.now()) { this.drop(token); return json(401, { ok: false, error: "service token expired" }); }
    const refused = this.refusal(g);
    if (refused) { this.drop(token); return json(401, { ok: false, error: `service token revoked: ${refused.error}` }); }
    const path = typeof m.path === "string" ? m.path : "";
    const pathname = path.split("?")[0]!;
    if (!pathname.startsWith("/") || pathname.includes("//") || /%2e|%2f|%5c|\\/i.test(pathname) || pathname.split("/").some((s) => s === "." || s === "..")) {
      return json(400, { ok: false, error: "application path must be local" });
    }
    if (!pathAllowed(this.opts.local(g.app)!.paths, pathname)) return json(403, { ok: false, error: "the path is not open to counterparts" });
    const headers = Array.isArray(m.headers) ? (m.headers as unknown[]).filter((h): h is [string, string] => Array.isArray(h) && h.length === 2 && typeof h[0] === "string" && typeof h[1] === "string" && !["cookie", "authorization"].includes(h[0].toLowerCase())) : [];
    const extra: [string, string][] = [[CALLER_HEADERS.space, c.remoteSpaceId], [CALLER_HEADERS.app, g.caller], [CALLER_HEADERS.name, peerLabel(c)]];
    const w = { token, controller: new AbortController() };
    this.work.add(w);
    const cut = AbortSignal.any([signal, w.controller.signal]);
    try {
      const response = await this.opts.forward({ operation: m.operation, app: g.app, path, method: m.method ?? "GET", headers }, body, cut, extra);
      return holdResponse(response, new Headers(response.headers), () => { this.work.delete(w); }, cut);
    } catch (e) { this.work.delete(w); throw e; }
  }

  close(): void { this.unsubscribe(); for (const token of [...this.tokens.keys()]) this.drop(token); }

  private drop(token: string): void {
    this.tokens.delete(token);
    for (const w of this.work) if (w.token === token) { this.work.delete(w); w.controller.abort(new Error("service token revoked")); }
  }
}

/**
 * The asking side: lists an app's counterparts, asks the owner for a token, and forwards the app's requests under it over
 * the connection. It keeps each token it handed out, so a request names a token this Space got for that connection and app.
 */
export class ServiceClient {
  private readonly tokens = new Map<string, Grant>();
  private readonly unsubscribe: () => void;
  constructor(private readonly opts: {
    links: PackageLinks;
    catalogue: Pick<RemoteCatalogue, "counterparts">;
    local: (app: string) => LocalCounterparts | undefined;
    /** This Space's API as its apps reach it (`SPACE_API_URL`); a token's `url` is under it. */
    apiUrl: string;
    now?: () => number;
  }) {
    // The owner drops its tokens with the connection's trust; so does this side, so a request does not cross for nothing.
    this.unsubscribe = opts.links.connections.onChange((id, change) => {
      if (change.kind !== "reset") return;
      for (const [token, g] of this.tokens) if (g.connection === id) this.tokens.delete(token);
    });
  }

  private now(): number { return this.opts.now?.() ?? Date.now(); }

  /** `GET /api/app/counterparts`: the copies of `app` on connected Spaces. */
  counterparts(app: string): Counterpart[] { return this.opts.catalogue.counterparts(app, signedCounterparts(this.opts.local(app))); }

  /** The enabled connection to `space`: its Space id, else the label it goes by here. */
  private connectionTo(space: string): Connection | undefined {
    const all = this.opts.links.connections.list().filter((c) => c.enabled);
    return all.find((c) => c.remoteSpaceId === space) ?? all.find((c) => peerLabel(c) === space);
  }

  /** `POST /api/service-tokens` once the caller was checked: ask the owner, and answer `{ url, token, expiresAt, road }`. */
  async issue(space: string, app: string, caller: string): Promise<Response> {
    const c = this.connectionTo(space);
    if (!c) return json(404, { ok: false, error: `no enabled connection to ${space}` });
    const local = signedCounterparts(this.opts.local(app));
    // `caller` always goes, so an older owner refuses the unknown key rather than answering as for another operation.
    const meta = { operation: "service", app, caller, ...(local ?? {}) };
    let response: Response;
    try { response = await this.opts.links.request(c.id, meta, null, AbortSignal.timeout(10_000)); }
    catch (e) {
      const offline = (e as Error).message === "remote Space is offline";
      return json(502, { ok: false, error: offline ? "the other Space is offline" : NOT_SUPPORTED });
    }
    let answer: Record<string, unknown> | null = null;
    try { answer = fieldsOrNull(await response.json()); } catch { await response.body?.cancel().catch(() => {}); }
    if (response.status === 403 && answer?.error === "operation not allowed") return json(502, { ok: false, error: NOT_SUPPORTED });
    if (!response.ok) return json(response.status >= 400 && response.status < 500 ? response.status : 502, { ok: false, error: typeof answer?.error === "string" ? answer.error.slice(0, 300) : "the other Space refused the service token" });
    const token = typeof answer?.token === "string" && answer.token.length >= 16 && answer.token.length <= 256 ? answer.token : undefined;
    const ends = typeof answer?.expiresAt === "string" ? Date.parse(answer.expiresAt) : Number.NaN;
    if (!token || !Number.isFinite(ends)) return json(502, { ok: false, error: "the other Space answered no service token" });
    const expires = Math.min(ends, this.now() + SERVICE_TOKEN_MS);
    keep(this.tokens, token, { connection: c.id, app, caller, expires }, this.now());
    return json(200, { ok: true, url: `${this.opts.apiUrl}/api/service/${c.id}/${encodeURIComponent(app)}`, token, expiresAt: new Date(expires).toISOString(), road: "channel" });
  }

  /**
   * `/api/service/:connection/:app/*`: the token in `X-Space-Service` must be one this Space got for that connection
   * and app. It, `Authorization`, cookies and every `X-Space-*` header stay here; the rest of the request goes over
   * the channel, the answer comes back as it is. A WebSocket upgrade becomes a `socket` operation.
   */
  async forward(req: Request, server: Server<WsData>, connection: string, app: string): Promise<Response | undefined> {
    const token = req.headers.get(SERVICE_HEADER) ?? "";
    const g = this.tokens.get(token);
    if (!g || g.connection !== connection || g.app !== app) return json(401, { ok: false, error: "invalid service token" });
    if (g.expires <= this.now()) { this.tokens.delete(token); return json(401, { ok: false, error: "service token expired" }); }
    const u = new URL(req.url);
    const path = (u.pathname.replace(/^\/api\/service\/[^/]+\/[^/]+/, "") || "/") + u.search;
    const headers = [...req.headers].filter(([name]) => !["cookie", "authorization", "host", "content-length"].includes(name) && !name.startsWith("x-space-"));
    const meta = { operation: "fetch", app, path, method: req.method, headers, service: token };
    const unreachable = (e: unknown) => json(502, { ok: false, error: `the other Space is unreachable: ${String((e as Error).message ?? e).slice(0, 200)}` });
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      try { return await upgradeToChannelSocket(req, server, (input, signal) => this.opts.links.request(connection, { ...meta, operation: "socket", method: "GET" }, input, signal)); }
      catch (e) { return unreachable(e); }
    }
    try {
      const up = await this.opts.links.request(connection, meta, req.method === "GET" || req.method === "HEAD" ? null : req.body, req.signal, { responseTimeoutMs: SERVICE_ANSWER_MS });
      return new Response(req.method === "HEAD" ? null : up.body, { status: up.status, headers: up.headers });
    } catch (e) { return unreachable(e); }
  }

  close(): void { this.unsubscribe(); this.tokens.clear(); }
}

/** Keep a token, first dropping the expired ones and, past `MAX_TOKENS`, the oldest. */
function keep(tokens: Map<string, Grant>, token: string, grant: Grant, now: number): void {
  for (const [t, g] of tokens) if (g.expires <= now) tokens.delete(t);
  while (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value!);
  tokens.set(token, grant);
}

/** What changed for one app: the copies listed, without `asOf`, which moves every round. */
function fingerprint(list: Counterpart[]): string { return JSON.stringify(list.map(({ asOf: _asOf, ...c }) => c)); }

/**
 * Publishes `space/counterparts.changed` with `{ app }` whenever the list `GET /api/app/counterparts` gives `app` changes
 * (a catalogue round, a connection change). `apps` names the local packages that declare counterparts. The first look
 * only records what is there.
 */
export function watchCounterparts(opts: { catalogue: Pick<RemoteCatalogue, "onUpdate">; client: Pick<ServiceClient, "counterparts">; apps: () => string[]; publish: (data: { app: string }) => void }): () => void {
  const last = new Map<string, string>();
  let first = true;
  const look = () => {
    const now = new Set(opts.apps());
    for (const app of now) {
      const seen = fingerprint(opts.client.counterparts(app));
      const before = last.get(app);
      last.set(app, seen);
      if (!first && before !== seen && (before !== undefined || seen !== "[]")) opts.publish({ app });
    }
    for (const app of [...last.keys()]) if (!now.has(app)) last.delete(app);
    first = false;
  };
  look();
  return opts.catalogue.onUpdate(look);
}

type Req = Request & { params: Record<string, string> };
const ALL_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

/**
 * The app-facing routes, behind an app's token or the operator's. `callerApp` (agents/api.ts `callerAppOf`): `null` for
 * the operator, an app's name for its `SPACE_APP_TOKEN`, `""` for an unknown token.
 *
 *   GET  /api/app/counterparts                 the caller's copies on connected Spaces (the operator names `?app=`)
 *   POST /api/service-tokens                   { space, app? }: a token for that app there; an app asks only for its own name
 */
export function createCounterpartRoutes(opts: { client: ServiceClient; callerApp: (req: Request) => Promise<string | null> }) {
  return {
    "/api/app/counterparts": {
      GET: async (req: Req) => {
        const caller = await opts.callerApp(req);
        if (caller === "") return json(401, { ok: false, error: "unauthorized" });
        const app = caller ?? new URL(req.url).searchParams.get("app") ?? "";
        if (!APP_NAME.test(app)) return json(400, { ok: false, error: "an app's own token, or ?app= for the operator, is required" });
        return json(200, { ok: true, counterparts: opts.client.counterparts(app) });
      },
    },
    "/api/service-tokens": {
      POST: async (req: Req) => {
        const caller = await opts.callerApp(req);
        if (caller === "") return json(401, { ok: false, error: "unauthorized" });
        let space: string, app: string;
        try {
          const d = mapping(await req.json(), "service token request", ["space", "app"]);
          space = text(d.space, "space", 100);
          app = d.app === undefined ? caller ?? "" : text(d.app, "app", 64);
        } catch (e) { return json(400, { ok: false, error: (e as Error).message }); }
        if (!APP_NAME.test(app)) return json(400, { ok: false, error: "app must name an application" });
        if (caller !== null && app !== caller) return json(403, { ok: false, error: "an app may ask only for the app of its own name" });
        return opts.client.issue(space, app, caller ?? SPACE_APP);
      },
    },
  };
}

/**
 * `* /api/service/:connection/:app/*`: a request under a token (`X-Space-Service`), forwarded over the connection. It
 * carries no bearer: the token is its credential, checked by `ServiceClient.forward`.
 */
export function createServiceForwardRoutes(client: ServiceClient) {
  const forward = (req: Req, server: Server<WsData>) => client.forward(req, server, req.params.connection ?? "", req.params.app ?? "");
  return { "/api/service/:connection/:app/*": Object.fromEntries(ALL_METHODS.map((m) => [m, forward])) };
}
