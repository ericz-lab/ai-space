import { LOOPBACK } from "../app-bar.ts";
import { tokenEquals } from "../auth/caller.ts";
import { APP_HEADER, ROUTER_KEY_HEADER, routerApp } from "../usage/api.ts";
import { ROAD_HEADER } from "./caddyfile.ts";

/**
 * `GET /_space/direct`: the probe of the direct origin (docs/router.md#the-direct-origin). A panel
 * page on another Space fetches it on an app's direct name to learn whether that name reaches, from
 * this browser, the Space that owns the app: it answers this Space's id, and the page compares.
 *
 * Only through the router: an app's direct site (its key with `X-Space-App`), or the direct domain's wildcard
 * site, which answers every other name there, a package's among them (its key with `X-Space-Road: direct` and no
 * `X-Space-App`). A request to ai-space's own port is not one of the router's sites. CORS headers go only to an allowed `Origin` (`allowed`): the hubs this Space dials,
 * its own panel host and `SPACE_DIRECT_ORIGINS`; they come with the private network grant and the
 * preflight is answered the same way. This is the one route that answers a preflight; everything else
 * keeps refusing a cross-site write (auth.ts `crossSiteWrite`). The answer is the Space's id, which
 * `/api/space` already gives anyone; what it lets another site learn is that this browser reaches here.
 *
 * `GET /_space/mesh` is the same probe for the mesh origin (docs/router.md#the-mesh-origin), with the same answer and the same
 * allowed origins, on any name under the mesh domain, and one more: a page on loopback, the panel of a Space on the viewer's own
 * machine, as the desktop client opens it, which no Space can name by its address. It answers only what came through the router's mesh site: the router's
 * key with `X-Space-Road: mesh` and no `X-Space-App`. Every app site sets `X-Space-App` with the key, and the mesh site drops
 * a client's, so no other site and no client of ai-space's own port can pass for it.
 */

const DIRECT_PATH = "/_space/direct";
const MESH_PATH = "/_space/mesh";

/** True for a request the router's site for `road` sent on with no app named: the mesh site, or the direct domain's wildcard site (caddyfile.ts). */
function throughRoadSite(req: Request, key: string, road: "direct" | "mesh"): boolean {
  return tokenEquals(req.headers.get(ROUTER_KEY_HEADER) ?? "", key) && req.headers.get(ROAD_HEADER) === road && !req.headers.has(APP_HEADER);
}

/** True for the origin of a page on the viewer's own machine. */
const onLoopback = (origin: string): boolean => URL.canParse(origin) && LOOPBACK.test(new URL(origin).hostname);

export type DirectProbeOptions = {
  /** This Space's id (`/api/space`). */
  spaceId: string;
  /** The router's per-boot key (usage/api.ts `routerApp`). */
  routerKey: string;
  /** True for a panel origin allowed to read the answer from another site. */
  allowed: (origin: string) => boolean;
};

type Handler = (req: Request) => Response;

export function createDirectProbeRoutes(opts: DirectProbeOptions): Record<string, Partial<Record<"GET" | "OPTIONS", Handler>>> {
  const cors = (req: Request, allowed: (origin: string) => boolean): Record<string, string> => {
    const origin = req.headers.get("origin");
    if (!origin || !allowed(origin)) return {};
    return { "access-control-allow-origin": origin, "access-control-allow-private-network": "true", vary: "Origin" };
  };
  const answer = (req: Request, preflight: boolean, through: (req: Request) => boolean, allowed: (origin: string) => boolean): Response => {
    if (!through(req)) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    const allow = cors(req, allowed);
    const headers = { "cache-control": "no-store", ...allow };
    if (preflight) return new Response(null, { status: 204, headers: { ...headers, ...(allow["access-control-allow-origin"] ? { "access-control-allow-methods": "GET", "access-control-max-age": "600" } : {}) } });
    return Response.json({ ok: true, spaceId: opts.spaceId }, { headers });
  };
  const probe = (through: (req: Request) => boolean, allowed = opts.allowed) => ({ GET: (req: Request) => answer(req, false, through, allowed), OPTIONS: (req: Request) => answer(req, true, through, allowed) });
  return {
    [DIRECT_PATH]: probe((req) => !!routerApp(req, opts.routerKey) || throughRoadSite(req, opts.routerKey, "direct")),
    [MESH_PATH]: probe((req) => throughRoadSite(req, opts.routerKey, "mesh"), (origin) => onLoopback(origin) || opts.allowed(origin)),
  };
}

/**
 * The origins allowed to probe: each outgoing connection's url (the hubs this Space dials), the panel host
 * as https, and `extra` (`SPACE_DIRECT_ORIGINS`). Read at each request, so a new connection counts at once.
 */
export function directOriginRule(opts: { connections: () => { direction: string; url: string | null; enabled: boolean }[]; panelHost?: string; extra?: string[] }): (origin: string) => boolean {
  return (origin) => {
    if (opts.extra?.includes(origin)) return true;
    if (opts.panelHost && origin === `https://${opts.panelHost}`) return true;
    return opts.connections().some((c) => c.direction === "outgoing" && c.enabled && c.url === origin);
  };
}
