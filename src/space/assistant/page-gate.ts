import { sameOrigin } from "../auth/caller.ts";
import { cookieValue } from "../auth/gate.ts";
import { hostName } from "../auth/hosts.ts";
import { error } from "../http.ts";
import { routerApp } from "../usage/api.ts";
import { APP_PATTERN } from "../usage/types.ts";
import { ASSISTANT_COOKIE, type AssistantSessions } from "./direct-session.ts";

/**
 * Who stands behind a request to `/_space/*` on an app's own origin (docs/assistant.md#trust): the app as the
 * router or the package gateway names it, the app's own page, and a person the access layer signed in. Shared
 * by the assistant (app-routes.ts) and the conversations a page starts (talks/page.ts).
 */

/** The access layer's signed-in login, as Cloudflare Access adds it and the router passes it on. */
export const ACCESS_USER_HEADER = "cf-access-authenticated-user-email";

export type PageGateOptions = {
  /** The key the router sends with `X-Space-App` (`routerApp`). */
  routerKey: string;
  /**
   * `directDomain` (SPACE_DIRECT_DOMAIN): its sites have no access layer and are reached from this machine only.
   * `directTrusted`: whether such a request may act for the person, true only where a request on loopback without a
   * credential is already the operator (SPACE_AUTH=external and no SPACE_API_TOKEN).
   */
  trust: { directDomain?: string; directTrusted: boolean };
  /** The sessions the panel hands over to a direct site (direct-session.ts); absent, a direct site has none. */
  sessions?: AssistantSessions | undefined;
  /** What the refusals call the caller of this. */
  what: string;
};

export function createPageGate(opts: PageGateOptions) {
  /** Requests the package gateway took for one of its own apps, its session checked (packages/gateway.ts). */
  const fromGateway = new WeakMap<Request, string>();

  /** The router's (or the gateway's) word for the app, never the page's. */
  const appOf = (req: Request): string | Response => {
    const app = fromGateway.get(req) ?? routerApp(req, opts.routerKey);
    if (!app) return error(400, `no X-Space-App from the router: requests of ${opts.what} arrive through the router`);
    if (!APP_PATTERN.test(app)) return error(404, "unknown app");
    return app;
  };

  /** The origin of a request on a direct site (a name under `SPACE_DIRECT_DOMAIN`), else undefined. */
  const directOrigin = (req: Request): string | undefined => {
    const direct = opts.trust.directDomain?.toLowerCase();
    const raw = (req.headers.get("host") ?? "").toLowerCase();
    const host = hostName(raw);
    return direct && (host === direct || host.endsWith(`.${direct}`)) ? `https://${raw}` : undefined;
  };

  /** Why no signed-in person stands behind this request for `app`, or undefined when one does. */
  const noPerson = (req: Request, app: string): string | undefined => {
    if (fromGateway.has(req)) return undefined;
    const direct = directOrigin(req);
    if (direct) {
      if (opts.trust.directTrusted) return undefined;
      // The panel's handover: a session of this app on this very origin, its panel session still signed in.
      if (opts.sessions?.valid(cookieValue(req, ASSISTANT_COOKIE), app, direct)) return undefined;
      return "the direct origin has no access layer: open the app from Space's panel, which signs this browser in here";
    }
    if (req.headers.get(ACCESS_USER_HEADER)?.trim()) return undefined;
    return `sign-in required: ${opts.what} answers only behind the access layer of app hostnames (Cloudflare Access)`;
  };

  return { fromGateway, appOf, directOrigin, noPerson };
}

/**
 * A request from the app's own page. Never one with a bearer: the page holds none, and a request with an
 * `Authorization` header is let past the browser-write check. `write` (a write or a socket): its `Origin` is
 * this origin, or without one `Sec-Fetch-Site` says same-origin; a request that says neither is refused. A read:
 * no other origin and no other site.
 */
export function fromPage(req: Request, write: boolean): boolean {
  if (req.headers.has("authorization")) return false;
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (write) return origin === null ? site === "same-origin" : sameOrigin(req);
  if (origin !== null && !sameOrigin(req)) return false;
  return site === null || site === "same-origin" || site === "none";
}
