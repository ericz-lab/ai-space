import { randomBytes } from "node:crypto";
import { isOwner } from "../auth/caller.ts";
import type { Manifest } from "../manifest/manifest.ts";
import type { RegisteredApp } from "../panel/registry.ts";
import { openUrl } from "../panel/view.ts";

/**
 * Signing in on the direct origin (docs/assistant.md#signing-in-on-the-direct-origin). A direct site has no access layer,
 * and the panel's session cookie is the panel host's alone, so the owner's browser carries nothing there the assistant
 * could count as a person. The panel hands one over instead, as the package gateway does for its apps:
 *
 *   GET /_space/open/:app?path=<path>            on the panel (owner): a single-use ticket bound to the app and its direct
 *                                                origin, then 303 to that origin's session route; without a direct origin
 *                                                there, the app's loopback (a viewer at this machine) or public address
 *   GET /_space/assistant/session?ticket&next    on the direct origin, through the router (app-routes.ts): the ticket for a
 *                                                session cookie, then a page that goes on to `next`
 *
 * The session lets the assistant routes of that app on that origin through; nothing else reads it. It lives in memory: a
 * restart forgets it, signing out of the panel ends every one, and one whose panel session ended stops counting.
 */

/** The direct origin's session cookie: `__Secure-` (https only), host-only, and only on the assistant's own paths. */
export const ASSISTANT_COOKIE = "__Secure-space-assistant";
export const ASSISTANT_COOKIE_PATH = "/_space/assistant/";
export const SESSION_ROUTE = "/_space/assistant/session";
export const TICKET_MS = 30_000;
export const SESSION_MS = 12 * 3600_000;
const MAX_TICKETS = 64;
const MAX_SESSIONS = 512;

/** An origin as a browser names it: lowercase, the default port dropped (`https://x:443` is `https://x`). */
const originOf = (o: string): string => {
  try {
    return new URL(o).origin;
  } catch {
    return o.toLowerCase();
  }
};

/** `issuer`: the panel session (auth_sessions id) the ticket was asked with; the session counts only while that one is live. */
type Grant = { app: string; origin: string; issuer: number; expires: number };

export class AssistantSessions {
  private readonly tickets = new Map<string, Grant>();
  private readonly sessions = new Map<string, Grant>();
  private readonly now: () => number;

  constructor(private readonly opts: { live: (issuer: number) => boolean; now?: () => number }) {
    this.now = opts.now ?? Date.now;
  }

  /** A ticket for `app` on `origin` (its direct origin), good once within `TICKET_MS`. The oldest goes when too many wait. */
  issue(app: string, origin: string, issuer: number): string {
    this.prune();
    while (this.tickets.size >= MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value!);
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticket, { app, origin: originOf(origin), issuer, expires: this.now() + TICKET_MS });
    return ticket;
  }

  /**
   * The session a ticket becomes, when it is live and for this app on this origin; the ticket is spent whatever the
   * answer. `current`: the browser's cookie, kept when it is already a live session of the same app and origin.
   */
  redeem(ticket: string, app: string, origin: string, current?: string): string | undefined {
    const t = ticket ? this.tickets.get(ticket) : undefined;
    if (ticket) this.tickets.delete(ticket);
    const at = originOf(origin);
    if (!t || t.expires <= this.now() || t.app !== app || t.origin !== at || !this.opts.live(t.issuer)) return undefined;
    if (current && this.valid(current, app, at)) return current;
    this.prune();
    while (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    const session = randomBytes(32).toString("base64url");
    this.sessions.set(session, { app, origin: at, issuer: t.issuer, expires: this.now() + SESSION_MS });
    return session;
  }

  /** True for a live session of `app` on `origin` whose panel session is still signed in. */
  valid(session: string, app: string, origin: string): boolean {
    const s = session ? this.sessions.get(session) : undefined;
    if (!s) return false;
    if (s.expires <= this.now() || !this.opts.live(s.issuer)) {
      this.sessions.delete(session);
      return false;
    }
    return s.app === app && s.origin === originOf(origin);
  }

  /** Signing out of the panel: every ticket and session ends. */
  endAll(): void {
    this.tickets.clear();
    this.sessions.clear();
  }

  /** How many wait and live (tests). */
  get size(): { tickets: number; sessions: number } {
    return { tickets: this.tickets.size, sessions: this.sessions.size };
  }

  private prune(): void {
    const now = this.now();
    for (const map of [this.tickets, this.sessions]) for (const [k, v] of map) if (v.expires <= now) map.delete(k);
  }
}

/**
 * A path on the same origin to go on to, or undefined: one leading `/` and not two (`//host` is another origin), no
 * backslash (read as `/` by browsers), no scheme, no control character or space (a tab is dropped by the URL parser,
 * which would turn `/\t/host` into `//host`), at most 2048 characters.
 */
export function safeNext(raw: string | null | undefined): string | undefined {
  const p = raw ?? "/";
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\") || p.length > 2048 || /[\x00-\x20\x7f]/.test(p)) return undefined;
  try {
    const base = "https://app.invalid";
    return new URL(p, base).origin === base ? p : undefined;
  } catch {
    return undefined;
  }
}

/** The page that takes a browser on to `next` once the cookie is set: a document on the app's origin, never a redirect (docs above). */
export function handoffPage(next: string, cookie: string): Response {
  const href = next.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  return new Response(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}"><title>Opening application</title><a href="${href}">Open application</a>`, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "set-cookie": cookie,
    },
  });
}

/** The session cookie as the session route sets it. */
export function sessionCookie(session: string): string {
  return `${ASSISTANT_COOKIE}=${session}; Path=${ASSISTANT_COOKIE_PATH}; Max-Age=${Math.floor(SESSION_MS / 1000)}; HttpOnly; Secure; SameSite=Strict`;
}

/**
 * `mode`: `ticket` (SPACE_AUTH=builtin): a ticket for the owner's panel session; `trusted` (external without an operator
 * token, where loopback without a credential is the operator and the direct origin needs no sign-in): straight there.
 */
export type OpenOptions = {
  mode: "ticket" | "trusted";
  /** An app of this Space, as the registry has it. */
  app: (name: string) => RegisteredApp | undefined;
  /** Each app's direct origin (router.ts `directOrigins`). */
  origins: () => Map<string, string>;
  sessions: AssistantSessions;
  /** The live panel session behind the request's cookie (auth.ts `verify`), by id. */
  panelSession: (req: Request) => number | undefined;
  /** A viewer at this machine (hosts.ts `localViewer`): without a direct origin it goes to the loopback address. */
  localViewer?: (req: Request, server: unknown) => boolean;
};

/** An app whose page may be opened signed in on its direct origin: a source app (not a package) that declares an assistant. */
export function opensSignedIn(m: Manifest | undefined): boolean {
  return !!m && m.spec !== 2 && m.status !== "archived" && !!m.assistant;
}

/**
 * What a viewer at this machine is given for an app instead of its loopback `localUrl` (registry.ts `localOpen`): the
 * panel's open entry for the same path, for an app that opens signed in, on a Space that can sign it in there
 * (`handoff`); undefined (the loopback address, as before) otherwise.
 */
export function localOpenFor(m: Manifest, localUrl: string | undefined, handoff: OpenOptions["mode"] | undefined): string | undefined {
  return handoff && localUrl && opensSignedIn(m) ? openUrl(m.app, localUrl.replace(/^https?:\/\/[^/?#]*/, "") || "/") : undefined;
}

const answer = (status: number, text: string) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
const goTo = (location: string) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

export function createAssistantOpenRoutes(opts: OpenOptions) {
  type Req = Request & { params: Record<string, string> };
  return {
    "/_space/open/:app": {
      GET: (req: Req, server?: unknown) => {
        // A navigation the panel (or the address bar) started: another site cannot have a ticket issued for this browser.
        const site = req.headers.get("sec-fetch-site");
        if (site === "cross-site" || site === "same-site") return answer(403, "Open the app from Space");
        // Never a bearer: not the operator token (scripts, agent runs), not an app's, not a device's own call.
        if (req.headers.has("authorization")) return answer(403, "Open the app from Space's panel in a browser");
        const name = req.params.app ?? "";
        const entry = opts.app(name);
        if (!entry || !opensSignedIn(entry.manifest)) return answer(404, "No such app with an assistant");
        const next = safeNext(new URL(req.url).searchParams.get("path"));
        if (!next) return answer(400, "path must be a path on the app's own origin");
        const origin = opts.origins().get(name);
        if (!origin) {
          // No direct site for it now (an explicit route, a conflict): where it opened before.
          const base = opts.localViewer?.(req, server) === true && entry.localUrl ? entry.localUrl : entry.manifest.url;
          return base && /^https?:\/\//.test(base) ? goTo(new URL(next, base).href) : answer(404, "The app has no address");
        }
        if (opts.mode === "trusted") return goTo(origin + next);
        const issuer = isOwner(req) ? opts.panelSession(req) : undefined;
        if (issuer === undefined) return answer(403, "Sign in to Space's panel to open the app with its assistant");
        const ticket = opts.sessions.issue(name, origin, issuer);
        return goTo(`${origin}${SESSION_ROUTE}?ticket=${ticket}&next=${encodeURIComponent(next)}`);
      },
    },
  };
}
