import { isRemote } from "../remote/through.ts";
import { array, decodeValue, fields, object } from "../decode.ts";
import { createPackageRoutes } from "./api.ts";
import { embedderOf } from "./frame.ts";
import type { PackageGateway } from "./gateway.ts";
import { createConnectionRoutes, type PackageLinks } from "./links.ts";
import type { PackageRuntime } from "./runtime.ts";

/** A connected Space's catalogue as the panel lists it: its apps passed on as they came, each with this Space's URL added. */
const remoteCatalogue = object({ apps: array(fields) });

/**
 * The query of a package's entry in the panel (`/_space/apps/<app>`, `/_space/connections/<id>/apps/<app>`): the
 * placeholders the panel and the clients fill when they open a tile (docs/i18n.md#apps), as a spec-1 `url` declares them.
 */
export const ENTRY_HINTS = "lang={lang}&accent={accent}";

/** A language tag (`zh`, `en`, `zh-Hant`, `pt-BR`), short; the panel's `{lang}`. */
const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;
/** The panel's accent, `<light>.<dark>` (docs/ui-kit.md#accent); the panel's `{accent}`. */
const ACCENT = /^[0-9a-f]{6}\.[0-9a-f]{6}$/i;

/**
 * `path` with the panel's hints from the entry's query: `lang` and `accent`, each only when its value has the shape the
 * panel fills it with (an unfilled placeholder, an empty value or anything else is left out), and only when `path` does
 * not set it already. Nothing else of the query reaches the app. They ride in the ticket's path, so the page the ticket
 * redirects to sees them, on every origin and over a connection (docs/i18n.md#apps).
 */
export function withPanelHints(asked: string, query: URLSearchParams): string {
  // A place inside the page (`/#today`) comes after the query.
  const hash = asked.indexOf("#"), path = hash < 0 ? asked : asked.slice(0, hash), place = hash < 0 ? "" : asked.slice(hash);
  const q = path.indexOf("?");
  const params = new URLSearchParams(q < 0 ? "" : path.slice(q + 1));
  let added = false;
  for (const [name, re] of [["lang", LANG], ["accent", ACCENT]] as const) {
    const value = query.get(name);
    if (value && value.length <= 20 && re.test(value) && !params.has(name)) { params.set(name, value); added = true; }
  }
  return added ? `${q < 0 ? path : path.slice(0, q)}?${params}${place}` : asked;
}

/** Same trust boundary as the existing operator panel; never served on app origins. */
/** `localViewer` (hosts.ts): a viewer at this machine opens a local app on the gateway's loopback origin. */
export function createPackagePanelRoutes(opts: Parameters<typeof createPackageRoutes>[0] & { gateway: PackageGateway; links: PackageLinks; runtime: PackageRuntime; localViewer?: (req: Request, server: unknown) => boolean }) {
  const packages = createPackageRoutes({ ...opts, token: "" });
  const connections = createConnectionRoutes({ links: opts.links, token: "" });
  type RequestWithParams = Request & { params: Record<string, string> };
  const entry = async (req: RequestWithParams, server?: unknown) => {
    if (req.headers.get("sec-fetch-site") === "cross-site") return new Response("Open from Space", { status: 403 });
    // `frame=1`: the shell embeds the page (docs/app-packages.md#in-a-frame). Only a frame of the panel's own page may ask,
    // not an app beside it on the domain, since the ticket lets the asking origin embed the app.
    const framed = new URL(req.url).searchParams.get("frame") === "1", frame = framed ? embedderOf(req) : undefined;
    if (framed && !frame) return new Response("Only Space's own page can show an application in a frame", { status: 403 });
    try {
      const connectionId = req.params.connection;
      const spaceId = connectionId ? opts.links.connections.get(connectionId)?.remoteSpaceId : opts.installer.store.spaceId;
      if (!spaceId) throw new Error("unknown Space connection");
      // `local=1`: the panel found the browser on the machine of the app's Space (docs/router.md#the-direct-origin);
      // `mesh=1`: it found that the browser reaches that Space over the mesh (docs/router.md#the-mesh-origin).
      // `lang` and `accent`: the panel's language and accent, passed on to the page (withPanelHints).
      const query = new URL(req.url).searchParams;
      const result = await opts.gateway.open({ app: req.params.app!, spaceId, ...(connectionId ? { connectionId } : {}) }, withPanelHints(query.get("path") ?? "/", query), { local: opts.localViewer?.(req, server) === true, atOwner: query.get("local") === "1", mesh: query.get("mesh") === "1", remote: isRemote(req), ...(frame ? { frame } : {}) });
      return new Response(null, { status: 303, headers: { location: result.url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    } catch (e) { return new Response((e as Error).message, { status: 503 }); }
  };
  return {
    ...Object.fromEntries(Object.entries(packages).map(([path, value]) => [path.replace("/api/packages", "/api/panel/packages"), value])),
    ...Object.fromEntries(Object.entries(connections).filter(([path]) => path !== "/api/connections/channel").map(([path, value]) => [path.replace("/api/connections", "/api/panel/connections"), value])),
    "/_space/apps/:app": { GET: entry },
    "/api/panel/packages/apps/:app/checks/:check": { GET: async (req: RequestWithParams) => {
      const check = opts.runtime.get(req.params.app!)?.manifest.checks?.find((c) => c.name === req.params.check);
      if (!check) return Response.json({ ok: false, error: "check not found" }, { status: 404 });
      try {
        const response = await opts.gateway.request(req.params.app!, check.path, { signal: AbortSignal.timeout(10_000) });
        return Response.json(await response.json(), { status: response.status });
      } catch { return Response.json({ ok: false, error: "check unavailable" }, { status: 502 }); }
    } },
    "/_space/connections/:connection/apps/:app": { GET: entry },
    "/api/panel/package-catalogue": { GET: async () => {
      const apps = opts.installer.store.installed().map((o) => {
        const installed = opts.runtime.get(o.app);
        return { app: o.app, title: installed?.manifest.title ?? o.app, version: o.version, operationId: o.id,
          page: !!installed?.manifest.launch, state: opts.runtime.status(o.app)?.state ?? "unavailable", runtime: opts.runtime.status(o.app),
          offline: installed?.manifest.offline, sourceIncluded: installed?.index.sourceIncluded,
          url: `/_space/apps/${encodeURIComponent(o.app)}` };
      });
      const remotes = await Promise.all(opts.links.status().map(async (c) => {
        try {
          const response = await opts.links.request(c.id, { operation: "catalogue" }, null, AbortSignal.timeout(3000));
          if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error("catalogue unavailable"); }
          const data = decodeValue(await response.json(), remoteCatalogue, "catalogue");
          return { connectionId: c.id, spaceId: c.remoteSpaceId, available: true, apps: data.apps.map((a) => ({ ...a, url: `/_space/connections/${c.id}/apps/${encodeURIComponent(String(a.app))}` })) };
        } catch { return { connectionId: c.id, spaceId: c.remoteSpaceId, available: false, apps: [] }; }
      }));
      // What a grant can name here, spec-1 apps included; `page: false` ones are shared API-only.
      const shareable = opts.links.shareable().map((a) => ({ app: a.app, title: a.title, page: a.page !== false }));
      return Response.json({ ok: true, spaceId: opts.installer.store.spaceId, apps, shareable, remotes });
    } },
  };
}
