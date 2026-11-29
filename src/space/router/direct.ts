import { routerApp } from "../usage/api.ts";

/**
 * `GET /_space/direct`: the probe of the direct origin (docs/router.md#the-direct-origin). A panel
 * page on another Space fetches it on an app's direct name to learn whether that name reaches, from
 * this browser, the Space that owns the app: it answers this Space's id, and the page compares.
 *
 * Only through the router (its key with `X-Space-App`): a request to ai-space's own port is not one of
 * the router's sites. CORS headers go only to an allowed `Origin` (`allowed`): the hubs this Space dials,
 * its own panel host and `SPACE_DIRECT_ORIGINS`; they come with the private network grant and the
 * preflight is answered the same way. This is the one route that answers a preflight; everything else
 * keeps refusing a cross-site write (auth.ts `crossSiteWrite`). The answer is the Space's id, which
 * `/api/space` already gives anyone; what it lets another site learn is that this browser reaches here.
 */

export const DIRECT_PATH = "/_space/direct";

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
  const cors = (req: Request): Record<string, string> => {
    const origin = req.headers.get("origin");
    if (!origin || !opts.allowed(origin)) return {};
    return { "access-control-allow-origin": origin, "access-control-allow-private-network": "true", vary: "Origin" };
  };
  const answer = (req: Request, preflight: boolean): Response => {
    if (!routerApp(req, opts.routerKey)) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    const allow = cors(req);
    const headers = { "cache-control": "no-store", ...allow };
    if (preflight) return new Response(null, { status: 204, headers: { ...headers, ...(allow["access-control-allow-origin"] ? { "access-control-allow-methods": "GET", "access-control-max-age": "600" } : {}) } });
    return Response.json({ ok: true, spaceId: opts.spaceId }, { headers });
  };
  return { [DIRECT_PATH]: { GET: (req) => answer(req, false), OPTIONS: (req) => answer(req, true) } };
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
