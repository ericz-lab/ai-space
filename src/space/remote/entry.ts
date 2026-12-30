import type { Server, WebSocketHandler } from "bun";
import { bearer, crossSiteWrite, markOwner } from "../auth/caller.ts";
import { cookieValue } from "../auth/gate.ts";
import { hostName } from "../auth/hosts.ts";
import type { Device } from "../auth/store.ts";
import { bodyFields } from "../decode.ts";
import { error, json } from "../http.ts";
import { OVERLAY_PATH } from "../pages/overlay.ts";
import { OPEN_BASE } from "../pages/preview.ts";
import { deviceFromAgent, type PairingBook } from "./pairing.ts";
import { PAIR_PATH, pairPage } from "./page.ts";
import { markRemote } from "./through.ts";

/**
 * The remote entry (docs/remote.md#the-remote-entry): the only door what comes from the relay goes through. The Space's
 * own port takes a request without a token for the owner's, which is right for this machine and would be fatal here. So
 * this is a listener of its own, and every request, whatever its route's policy, needs a paired device first. Without one
 * there is the pairing page and nothing else.
 */

export const DEVICE_COOKIE = "__Host-space_device";
/** Browsers keep a cookie 400 days at most; it is set again as the device comes back. */
const COOKIE_S = 400 * 86_400;

/** Never through this entry: other machines' and apps' own roads, the model gateway, a screen, and what manages this entry itself. */
const CLOSED = /^\/api\/(?:peer|connections|model-gateway|desktop|peers\/[^/]+\/(?:desktop|migrate|rename)|consumers|service-tokens)(?:\/|$)/;
/**
 * Read only through this entry: the machines this Space is joined to, the models' providers and keys, whose packages are
 * trusted, and what lets the outside start work here (webhooks, chat apps). And no new task or package file: a task of kind `command` is a terminal by another name, one of kind `http`
 * asks this machine's own port as this machine, and a file is somebody's code.
 */
const READ_ONLY = /^\/api\/(?:peers|tasks|(?:panel\/)?packages|(?:panel\/connections|model\/gateway|app-catalog\/publishers|hooks|messengers)(?:\/.*)?)$/;
const TERMINAL = /^\/api\/(?:peers\/[^/]+\/)?terminal(?:\/|$)/;
const MANAGE = /^\/api\/remote(?:\/|$)/;
/**
 * A W-Page's preview runs as a document of no origin, whose requests carry no cookie: the signature in its address, given
 * to a paired device only, is the permission for that one version (pages/preview.ts). The overlay is a fixed script.
 */
const SIGNED = new Set([`${OPEN_BASE}/*`, OVERLAY_PATH]);
const SIGN_IN = /^\/api\/auth(?:\/|$)/;

/** What a proxy or another Space may say of a request; from here it would be the visitor's own word. */
const CLAIMS = /^(?:x-forwarded-.*|forwarded|x-real-ip|true-client-ip|cf-.*|x-space-(?:app|router|caller.*|service|user|road|id|machine|channel.*|event.*|delivery.*|trigger|capability|call.*|gateway.*))$/;

export type EntryOptions = {
  /** The Space's name at the relay and the port visitors use. */
  host: string;
  port: number;
  verifyDevice: (token: string) => Device | undefined;
  pairings: PairingBook;
  /** Whether a paired device may use the terminal. */
  terminal: () => boolean;
};

type AnyHandler = (req: Request, server: Server<any>) => unknown;

export class RemoteDoor {
  private readonly hosts: Set<string>;
  constructor(private readonly o: EntryOptions) {
    this.hosts = new Set([`${o.host}:${o.port}`, ...(o.port === 443 ? [o.host] : [])]);
  }

  get origin(): string { return `https://${this.o.host}${this.o.port === 443 ? "" : `:${this.o.port}`}`; }

  /** Which site of this Space a request names: its panel, an app's own origin, or neither. */
  site(req: Request): "panel" | "app" | undefined {
    const host = (req.headers.get("host") ?? "").toLowerCase();
    if (this.hosts.has(host)) return "panel";
    const name = hostName(host), rest = name.slice(name.indexOf(".") + 1);
    return name.includes(".") && rest === this.o.host && (host.slice(name.length) || ":443") === `:${this.o.port}` ? "app" : undefined;
  }

  /**
   * The answer that keeps a request out, or undefined for one of a paired device's that may go on as the owner's.
   * `route` is the key of the route that will answer, none for what no route takes.
   */
  async check(req: Request, route?: string): Promise<Response | undefined> {
    for (const name of [...req.headers.keys()]) if (CLAIMS.test(name)) req.headers.delete(name);
    if (this.site(req) !== "panel") return error(421, "not a name of this space");
    const path = new URL(req.url).pathname;
    // Bun picks the route by the path as it was sent, and `req.url` has its `..` and `\` resolved: one that reads
    // as another route's path than its own's would be judged as that one.
    if (route !== undefined && !fits(route, path)) return error(400, "not a plain path");
    if (route !== undefined && SIGNED.has(route) && (req.method === "GET" || req.method === "HEAD")) {
      req.headers.delete("cookie"); req.headers.delete("authorization");
      markRemote(req);
      return undefined;
    }
    // Another Space's page on this relay is the same site to a browser, so its cookie rules alone do not keep it out.
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== this.origin) return error(403, "cross-origin request refused");
    const from = req.headers.get("sec-fetch-site");
    const visit = req.headers.get("sec-fetch-mode") === "navigate" && req.headers.get("sec-fetch-dest") === "document" && req.method === "GET";
    if (from && from !== "same-origin" && from !== "none" && !visit) return error(403, "cross-origin request refused");
    if (crossSiteWrite(req)) return error(403, "cross-origin request refused");
    if (path === PAIR_PATH || path.startsWith(`${PAIR_PATH}/`)) return this.pair(req, path);
    const presented = bearer(req);
    // Any other bearer (the operator's, an app's, a hub's) has no business here, also a right one.
    const device = this.o.verifyDevice(presented || cookieValue(req, DEVICE_COOKIE));
    if (!device || (req.headers.has("authorization") && !presented)) return this.stranger(visit || (!from && req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html")));
    if (CLOSED.test(path) || (READ_ONLY.test(path) && req.method !== "GET") || (MANAGE.test(path) && !(path === "/api/remote" && req.method === "GET"))) return error(403, "not over remote access: do this on the computer");
    if (TERMINAL.test(path) && !this.o.terminal()) return error(403, "the terminal is off over remote access");
    if (SIGN_IN.test(path)) return path === "/api/auth/session" && req.method === "GET" ? json({ ok: true, mode: "external", remote: true }) : error(404, "not found");
    this.hideCookie(req);
    markOwner(req);
    markRemote(req);
    return undefined;
  }

  /** A request for an app's own origin: the package gateway checks its ticket and session, given out to a paired device only. */
  appRequest(req: Request): void {
    for (const name of [...req.headers.keys()]) if (CLAIMS.test(name)) req.headers.delete(name);
    markRemote(req);
  }

  private stranger(visit: boolean): Response {
    if (visit) return new Response(null, { status: 302, headers: { location: PAIR_PATH, "cache-control": "no-store" } });
    return json({ ok: false, error: "this device is not paired", auth: "unpaired" }, 401);
  }

  /** The credential is this entry's alone: no route and no app behind it sees it. */
  private hideCookie(req: Request): void {
    const kept = (req.headers.get("cookie") ?? "").split(";").filter((p) => p.trim() && !p.trim().startsWith(`${DEVICE_COOKIE}=`)).join(";").trim();
    if (kept) req.headers.set("cookie", kept); else req.headers.delete("cookie");
  }

  private async pair(req: Request, path: string): Promise<Response> {
    if (path === PAIR_PATH && req.method === "GET") return pairPage();
    if (req.method !== "POST") return error(404, "not found");
    const length = Number(req.headers.get("content-length"));
    if (!(length > 0 && length <= 1000)) return error(413, "too long");
    const body = await bodyFields(req);
    if (path === `${PAIR_PATH}/claim`) {
      const taken = typeof body?.code === "string" && body.code.length < 100 && typeof body.claim === "string" ? this.o.pairings.claim(body.code, body.claim, deviceFromAgent(req.headers.get("user-agent") ?? "")) : undefined;
      return taken ? json({ ok: true, ...taken }) : error(410, "this code is over");
    }
    if (path === `${PAIR_PATH}/wait`) {
      const r = typeof body?.claim === "string" && body.claim.length < 100 ? this.o.pairings.outcome(body.claim) : { state: "expired" as const };
      if (r.state !== "approved") return json({ ok: true, state: r.state });
      return json({ ok: true, state: "approved" }, { headers: { "set-cookie": deviceCookie(r.token) } });
    }
    return error(404, "not found");
  }

  /** The device's cookie again for a page it opens, so one in use does not run out. */
  renewal(req: Request): string | undefined {
    const token = cookieValue(req, DEVICE_COOKIE);
    return token && req.headers.get("sec-fetch-dest") === "document" ? deviceCookie(token) : undefined;
  }
}

const patterns = new Map<string, RegExp>();
/** Whether a resolved path is one of `route`'s own (`/a/:x/*`). */
function fits(route: string, path: string): boolean {
  let pattern = patterns.get(route);
  if (!pattern) {
    const source = route.split("/").map((s) => (s === "*" ? ".*" : s.startsWith(":") ? "[^/]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/");
    patterns.set(route, (pattern = new RegExp(`^${source}$`)));
  }
  return pattern.test(path);
}

const deviceCookie = (token: string) => `${DEVICE_COOKIE}=${token}; Path=/; Max-Age=${COOKIE_S}; HttpOnly; Secure; SameSite=Lax`;

/**
 * The Space's route table behind the door: every handler, of any policy, runs only for a request `check` let through. A
 * static value has nothing to put the check in, so it is not served.
 */
export function remoteRoutes(routes: Record<string, unknown>, door: RemoteDoor, app: AnyHandler): { routes: Record<string, unknown>; rest: AnyHandler } {
  const guard = (route: string | undefined, h: AnyHandler): AnyHandler => async (req, server) => {
    if (door.site(req) === "app") { door.appRequest(req); return app(req, server); }
    const cookie = door.renewal(req);
    const refused = await door.check(req, route);
    if (refused) return refused;
    const answer = await h(req, server);
    if (!cookie || !(answer instanceof Response)) return answer;
    const headers = new Headers(answer.headers);
    headers.append("set-cookie", cookie);
    return new Response(answer.body, { status: answer.status, headers });
  };
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(routes)) {
    if (typeof value === "function") out[path] = guard(path, value as AnyHandler);
    else if (value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).every((k) => /^[A-Z]+$/.test(k))) {
      out[path] = Object.fromEntries(Object.entries(value).map(([m, h]) => [m, guard(path, typeof h === "function" ? (h as AnyHandler) : () => error(404, "not found"))]));
    } else out[path] = guard(path, () => error(404, "not over remote access"));
  }
  return { routes: out, rest: guard(undefined, () => error(404, "not found")) };
}

/**
 * The entry's listener, on a socket file of this machine: no port, and no address that could pass for this machine's own.
 * On Windows too: Bun listens on, and `node:net` dials, the AF_UNIX of the system (docs/remote.md#the-remote-entry).
 */
export function serveEntry(o: { path: string; tls: { key: string; cert: string }; door: RemoteDoor; routes: Record<string, unknown>; app: AnyHandler; websocket: WebSocketHandler<any> }): Server<any> {
  const { routes, rest } = remoteRoutes(o.routes, o.door, o.app);
  return Bun.serve({
    unix: o.path,
    tls: o.tls,
    idleTimeout: 255,
    routes,
    websocket: o.websocket,
    fetch: rest,
    // Never Bun's own error page, which shows the source.
    development: false,
    error: () => error(500, "that went wrong"),
  } as never);
}
