import { join, resolve, sep } from "node:path";
import { builtinAvatar } from "../agents/builtin-avatars.ts";
import { agentOf } from "../agents/implicit.ts";
import type { PeerHub } from "../peers/hub.ts";
import { dropSameLink, dropSameUrl } from "../peers/merge.ts";
import { SPACE_APP } from "../space-app.ts";
import type { Workspace } from "../workspace.ts";
import type { HealthProbe } from "./health.ts";
import { ICON_HEADERS, type IconPacks, MAX_ICON_BYTES, type Overrides, NotFound as IconNotFound, applyToApp, applyToService, applyToWidget, builtinIcons, isIconKind, pictureCache } from "./icons.ts";
import { type LayoutStore, orderBy, withLayout } from "./layout.ts";
import { createLinkApp, parseLinkApp } from "./links.ts";
import type { AppRegistry, RegisteredApp } from "./registry.ts";
import { type AppView, type ServiceView, appView, serviceView } from "./view.ts";
import type { ManifestCheck } from "../checks/spec.ts";
import { error, json, type Handler } from "../http.ts";

/** A check as GET /api/checks lists it; `i18n` carries the app's translated title and the check's text. */
export type CheckView = ManifestCheck & { id: string; app: string; appTitle: string; url: string; i18n?: Record<string, { appTitle?: string; title?: string; description?: string }> };
import { retireAppDir } from "./uninstall.ts";
import { EMBED_HEADERS, type WidgetActResult, type WidgetFeed, sourceUrl } from "./widgets.ts";
import { NoPet, type PetFeed } from "./pets.ts";
import type { SpaceMood } from "./mood.ts";
import { bodyFields } from "../decode.ts";


/**
 * HTTP surface for the panel, shaped as a Bun.serve `routes` table.
 *
 *   GET    /api/apps                     apps with a url, with agents and widgets (?all=1: every app), and the built-in tiles' icons
 *   POST   /api/apps                     { link } or identity fields: create a manifest-only app
 *   GET    /api/apps/:app
 *   PATCH  /api/apps/:app                { hidden }
 *   DELETE /api/apps/:app[?force=1]      uninstall: stop the service, take the directory out, forget it
 *   GET    /api/apps/:app/icon
 *   GET    /api/agents/:app/:agent/avatar
 *   GET    /api/services                 every app that declares a service, with its health and who supervises it; peers with theirs
 *   GET    /api/checks                   every active app's declared checks (docs/app-spec.md#checks), with the URL to read; this space only
 *   GET    /api/widgets                  every widget's latest payload
 *   GET    /api/widgets/:app/:name/embed the page of a `kind: embed` widget, proxied from its source
 *   POST   /api/widgets/:app/:name/action   { action, value? }: forwards a declared action to the widget's source, answers the fresh card
 *   POST   /api/widgets/:app/:name/refresh  drops the widget's cache and answers the fresh card (local widgets only)
 *   GET    /api/pets                     the desk pets apps declare (docs/app-spec.md#pets)
 *   GET    /api/pets/mood                the Space's mood for the panel's own pet and the clients' (docs/app-spec.md#space-mood)
 *   GET    /api/pets/:app/:name/sheet    a pet's sprite sheet, proxied from its source
 *   GET    /api/pets/:app/:name/mood     what the pet does now, from its mood source
 *   GET    /api/panel/layout             order + hidden
 *   PUT    /api/panel/layout             { order?: { apps?, agents?, widgets? }, hidden?, sizes?, hiddenWidgets?, screens?, frames?, widgetAlign? }
 *   GET    /api/panel/appcolor?app=      <meta name="theme-color"> of the app's entry page
 *   GET    /api/panel/icons              { active, packs: [{ name, icons }] } (docs/panel.md#icon-packs)
 *   PUT    /api/panel/icons              { active: "<pack>" | null }
 *   GET    /api/panel/icons/:pack/:kind?id=   one icon file (kind: app | agent)
 *   PUT    /api/panel/icons/:pack/:kind?id=   the image as the body (SVG, PNG or WebP); creates the pack
 *   DELETE /api/panel/icons/:pack/:kind?id=   one icon
 *   DELETE /api/panel/icons/:pack             the whole pack
 *
 * The lists (apps, services, widgets) show the active icon pack's icons over
 * the manifests'; `?icons=manifest` returns the manifests' own.
 *
 * The two widget writes are operator routes like the layout write: the `owner` table in
 * src/index.ts, so an app's token never reaches them (docs/auth.md#access-policy).
 *
 * These routes are what the browser calls. They carry no bearer token: the
 * panel is reached through the operator's tunnel and access layer, and on the
 * machine itself through loopback. See docs/panel.md.
 *
 * With peers configured, the four lists (apps, services, widgets, agents)
 * append the peers' entries after the local ones; see docs/peers.md.
 */

export type PanelApiOptions = {
  packageCheckUrl?: (app: string, check: string) => string;
  /** Package apps that connected Spaces share with this one, from a local cache (docs/app-packages.md). */
  sharedApps?: (hidden: Set<string>) => AppView[];
  /** The icon image of one such app, as last fetched over its connection. */
  sharedIcon?: (connection: string, app: string) => { type: string; bytes: Uint8Array } | undefined;
  ws: Workspace;
  registry: AppRegistry;
  layout: LayoutStore;
  widgets: WidgetFeed;
  /** Desk pets apps declare; absent = none are offered. */
  pets?: PetFeed;
  /** The Space's own mood (agent turns, approvals, inbox, feedback); absent = always idle. */
  mood?: SpaceMood;
  health: HealthProbe;
  /** Sync a newly created app directory into the space (provision, schedule, register). */
  onCreate: (dir: string) => Promise<void>;
  /** Forget an app the panel removed. */
  onRemove: (app: string) => Promise<void>;
  /** Tasks of the app with a run in flight; an uninstall refuses unless it is forced. */
  runningTasks?: (app: string) => string[];
  /** Who runs the services (SPACE_SUPERVISOR) and the supervisor's last outcome per app, for the Services list. */
  supervision?: { mode: "space" | "operator"; lastOf: (app: string) => { action: string; error?: string; health?: string } | undefined };
  /** Stop an app's service before it is uninstalled (the supervisor's unit, or SPACE_SERVICE_STOP); undefined = nothing stops it. */
  stopService?: (app: string) => Promise<{ ok: boolean; error?: string }>;
  /** Turn a link into identity fields (index.ts asks a runtime); without it an app is added by its fields only. */
  resolveLink?: (link: string) => Promise<Record<string, unknown>>;
  fetch?: typeof fetch;
  /** Other machines whose panels this one merges. */
  peers?: PeerHub;
  /**
   * True for a request from a viewer at this machine (hosts.ts `localViewer`): the answers built for it
   * give a local app's loopback url (docs/router.md#a-viewer-on-this-machine). Absent = never.
   */
  localViewer?: (req: Request, server: unknown) => boolean;
  /** The panel's icon packs; absent = the manifests' icons only. */
  icons?: IconPacks;
  /**
   * The direct origin (docs/router.md#the-direct-origin): each app's direct site by app (router.ts `directOrigins`)
   * and this Space's id, for the `direct` of a local app's view. Absent = no app has one.
   */
  direct?: {
    origins: () => Map<string, string>;
    space: string;
    /** The panel's open entry of an app that signs a browser in on its direct origin (docs/assistant.md#signing-in-on-the-direct-origin), if it has one. */
    open?: (app: string) => string | undefined;
    /**
     * A package's own origin on the direct origin (gateway.ts `directSite`), given as its `direct` only while no app of this
     * Space has a direct site: then the panel has one url of this Space to probe `/_space/direct` on.
     */
    site?: (app: string) => string | undefined;
  };
  /**
   * The mesh origin (docs/router.md#the-mesh-origin): a package's origin there (gateway.ts `meshSite`), undefined for an app
   * that has none or while the mesh site is off, and this Space's id, for the `mesh` of a local app's view. Absent = none.
   */
  mesh?: { site: (app: string) => string | undefined; space: string };
};

type Routes = Record<string, Handler | Partial<Record<"GET" | "POST" | "PATCH" | "PUT" | "DELETE", Handler>>>;

const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;

/** The declared checks of an active app with a service, each with the loopback URL it reads. */
export function checkViews(entry: RegisteredApp, packageUrl?: (app: string, check: string) => string): CheckView[] {
  const m = entry.manifest;
  if (m.status !== "active" || (!m.service && !(m.spec === 2 && packageUrl)) || !m.checks?.length) return [];
  const i18n = (c: { name: string }) => {
    const out: Record<string, { title?: string; description?: string }> = {};
    for (const [lang, text] of Object.entries(m.i18n ?? {})) {
      const t = text.checks?.[c.name];
      if (t || text.title) out[lang] = { ...(text.title ? { appTitle: text.title } : {}), ...t };
    }
    return Object.keys(out).length ? { i18n: out } : {};
  };
  return m.checks.map((c) => ({
    id: `${m.app}/${c.name}`,
    app: m.app,
    appTitle: m.title ?? m.app,
    ...c,
    url: m.spec === 2 && packageUrl ? packageUrl(m.app, c.name) : `http://127.0.0.1:${m.service!.port}${c.path}`,
    ...i18n(c),
  }));
}

export function createPanelRoutes(opts: PanelApiOptions): Routes {
  const { registry, layout, widgets, health, peers, icons } = opts;
  const NONE: Overrides = { app: new Map(), agent: new Map() };
  const overridesFor = async (req: Request): Promise<Overrides> => (icons && new URL(req.url).searchParams.get("icons") !== "manifest" ? icons.overrides() : NONE);
  const tier = (v: { peer?: string }) => (v.peer ? 1 : 0);
  const colorCache = new Map<string, { at: number; color: string }>();

  const wrap =
    (h: Handler): Handler =>
    async (req, server) => {
      try {
        return await h(req, server);
      } catch (e) {
        return e instanceof NotFound || e instanceof IconNotFound || e instanceof NoPet ? error(404, e.message) : error(400, (e as Error).message ?? String(e));
      }
    };

  const entryOf = (name: string) => {
    const entry = registry.get(name);
    if (!entry) throw new NotFound(`unknown app: ${name}`);
    return entry;
  };

  // App views take the health the cache has (a fresh probe runs behind them); the Services list
  // waits for the probe, since it is opened to look at the dots.
  const probeOf = (entry: RegisteredApp) => {
    const s = entry.manifest.service;
    return s?.health && entry.manifest.status === "active" ? { port: s.port, path: s.health } : undefined;
  };
  const healthOf = async (entry: RegisteredApp) => {
    const p = probeOf(entry);
    return p ? await health.check(p.port, p.path) : undefined;
  };
  const lastHealthOf = (entry: RegisteredApp) => {
    const p = probeOf(entry);
    return p ? health.peek(p.port, p.path) : undefined;
  };

  const isLocal = (req: Request, server: unknown) => opts.localViewer?.(req, server) === true;
  const viewOf = (name: string, hidden: Set<string>, local = false, origins = opts.direct?.origins()): AppView => {
    const entry = entryOf(name);
    const origin = origins?.get(name);
    const open = origin ? opts.direct?.open?.(name) : undefined;
    const mesh = opts.mesh?.site(name);
    return appView(entry, { hidden: hidden.has(name), health: lastHealthOf(entry), local, ...(origin && opts.direct ? { direct: { origin, space: opts.direct.space, ...(open ? { open } : {}) } } : {}), ...(mesh && opts.mesh ? { mesh: { url: mesh, space: opts.mesh.space } } : {}) });
  };

  // Without an app's direct site, this Space's packages carry theirs, so the panel can still probe this Space (docs/router.md#the-direct-origin).
  const withPackageDirect = (views: AppView[]): AppView[] => {
    const d = opts.direct;
    if (!d?.site || views.some((v) => v.direct)) return views;
    return views.map((v) => {
      const url = v.direct ? undefined : d.site!(v.name);
      return url ? { ...v, direct: { url, space: d.space } } : v;
    });
  };

  // The grid holds what a person can open: apps with a `url`, not archived, not hidden by the
  // operator. Whether an app runs a service is a separate axis (the Services list). Agents and
  // widgets of an app without a url still show in their sections; only the tile is absent.
  // `local`: the viewer is at this machine; a local app then opens on loopback. Peer and shared apps never change,
  // and the same-url merge compares the public urls, which are what the peers' snapshots carry.
  const listApps = async (all: boolean, local = false): Promise<AppView[]> => {
    const lay = layout.read();
    const hidden = new Set(lay.hidden);
    const entries = registry.list().filter((e) => all || (e.manifest.url && !hidden.has(e.manifest.app) && e.manifest.status !== "archived"));
    const origins = opts.direct?.origins();
    const views = entries.map((e) => viewOf(e.manifest.app, hidden, false, origins));
    // Peer snapshots already exclude what the peer hides or archived; the hub's own hidden set applies on top,
    // and a peer app that opens the same url as one already listed is the same page: one tile (merge.ts).
    const remote = dropSameUrl(
      views,
      peers?.apps(hidden).filter((v) => all || (v.url && !v.hidden)) ?? [],
    );
    const taken = new Set([...views, ...remote].map((v) => v.id));
    const shared = (opts.sharedApps?.(hidden) ?? []).filter((v) => !taken.has(v.id) && (all || (v.url && !v.hidden)));
    const own = withPackageDirect(local ? entries.map((e) => viewOf(e.manifest.app, hidden, true, origins)) : views);
    return orderBy([...own, ...remote, ...shared], lay.order.apps, (v) => v.id, tier);
  };

  // A card the panel replaces in place: the operator's size and frame and the active icon pack apply as in GET /api/widgets.
  const widgetAnswer = async (req: Request, r: WidgetActResult): Promise<Response> => {
    if (!r.ok) return error(r.status, r.error);
    const o = await overridesFor(req);
    const w = applyToWidget(o, withLayout(layout.read(), r.widget));
    return json({ ok: true, widget: w, ...(r.message !== undefined ? { message: r.message } : {}) });
  };

  const listServices = async (): Promise<ServiceView[]> => {
    const hidden = new Set(layout.read().hidden);
    const sup = opts.supervision;
    const rows = await Promise.all(
      registry.list().map(async (e) => {
        const last = sup?.lastOf(e.manifest.app);
        const { action, error, health: h } = last ?? { action: "" };
        return serviceView(e, {
          hidden: hidden.has(e.manifest.app),
          health: await healthOf(e),
          ...(sup ? { supervisor: sup.mode } : {}),
          ...(last ? { supervision: { action, ...(error ? { error } : {}), ...(h ? { health: h } : {}) } } : {}),
        });
      }),
    );
    return [...rows.filter((r): r is ServiceView => r !== undefined), ...(peers?.services(hidden) ?? [])];
  };

  return {
    "/api/apps": {
      GET: wrap(async (req, server) => {
        const all = new URL(req.url).searchParams.get("all") === "1";
        const o = await overridesFor(req);
        return json({ ok: true, apps: (await listApps(all, isLocal(req, server))).map((v) => applyToApp(o, v)), builtins: builtinIcons(o), asOf: new Date().toISOString() });
      }),
      POST: wrap(async (req, server) => {
        let body = (await bodyFields(req)) ?? {};
        if (typeof body.link === "string" && body.link.trim() && !body.name) {
          const link = body.link.trim();
          if (!/^https?:\/\//.test(link)) return error(400, "link must start with http:// or https://");
          if (!opts.resolveLink) return error(503, "this Space cannot read links");
          let resolved: Record<string, unknown>;
          try {
            resolved = await opts.resolveLink(link);
          } catch (e) {
            return error(502, `could not resolve the link: ${String((e as Error).message ?? e).slice(0, 200)}`);
          }
          body = { ...resolved, ...(resolved.url ? {} : { url: link }) };
        }
        const app = parseLinkApp(body);
        if (registry.get(app.name)) return error(409, `app "${app.name}" already exists`);
        const dir = await createLinkApp(opts.ws, app);
        await opts.onCreate(dir);
        return json({ ok: true, app: viewOf(app.name, new Set(layout.read().hidden), isLocal(req, server)) }, 201);
      }),
    },

    "/api/apps/:app": {
      GET: wrap(async (req, server) => json({ ok: true, app: viewOf(name(req.params.app), new Set(layout.read().hidden), isLocal(req, server)) })),
      PATCH: wrap(async (req, server) => {
        const n = name(req.params.app);
        entryOf(n);
        const body = (await bodyFields(req)) ?? {};
        if (typeof body.hidden !== "boolean") return error(400, "hidden must be a boolean");
        const lay = layout.hide(n, body.hidden);
        return json({ ok: true, app: viewOf(n, new Set(lay.hidden), isLocal(req, server)) });
      }),
      // Uninstall: a run of the app in flight blocks it (?force=1 goes ahead anyway), because
      // stopping the service and moving the directory pulls the ground from under that run. Then
      // the service is stopped (a stop that fails aborts, the app stays), the directory leaves the
      // workspace (see uninstall.ts: code is never deleted) and the app is forgotten. Data is kept.
      DELETE: wrap(async (req) => {
        const n = name(req.params.app);
        const entry = entryOf(n);
        if (entry.manifest.spec === 2) return error(409, "use the package lifecycle API to uninstall this application");
        const running = opts.runningTasks?.(n) ?? [];
        if (running.length && new URL(req.url).searchParams.get("force") !== "1") {
          return error(409, `"${n}" has ${running.length} task run(s) in flight (${running.join(", ")}); wait for them to finish, or uninstall with force`);
        }
        let stopped: "ok" | "none" | "unconfigured" = "none";
        if (entry.manifest.service) {
          if (!opts.stopService) stopped = "unconfigured";
          else {
            const r = await opts.stopService(n);
            if (!r.ok) return error(502, `stopping the service of "${n}" failed: ${r.error ?? "unknown error"}`);
            stopped = "ok";
          }
        }
        const dir = await retireAppDir(opts.ws, n, entry.manifest.dir, entry.manifestOnly);
        registry.remove(n);
        await opts.onRemove(n);
        return json({ ok: true, app: n, stopped, dir, data: join(opts.ws.data, n) });
      }),
    },

    "/api/panel/shared-apps/:connection/:app/icon": {
      GET: wrap(async (req) => {
        const icon = opts.sharedIcon?.(req.params.connection ?? "", req.params.app ?? "");
        if (!icon) throw new NotFound("app has no icon");
        // The image comes from another Space: the same headers as an uploaded pack icon.
        return new Response(icon.bytes as BodyInit, { headers: { "content-type": icon.type, ...ICON_HEADERS, ...pictureCache(req) } });
      }),
    },

    "/api/apps/:app/icon": {
      GET: wrap(async (req) => {
        const m = entryOf(name(req.params.app)).manifest;
        if (!m.icon) throw new NotFound("app has no icon");
        return serveFile(req, m.dir, m.icon);
      }),
    },

    "/api/agents/:app/:agent/avatar": {
      GET: wrap(async (req) => {
        const own = req.params.app === SPACE_APP ? builtinAvatar(req.params.agent ?? "") : undefined;
        if (own) return new Response(own, { headers: { "content-type": "image/svg+xml", ...ICON_HEADERS, ...pictureCache(req) } });
        const m = entryOf(name(req.params.app)).manifest;
        const a = agentOf(m, req.params.agent ?? "");
        if (!a) throw new NotFound(`unknown agent: ${req.params.app}/${req.params.agent}`);
        return serveFile(req, m.dir, a.avatar ?? m.icon ?? "");
      }),
    },

    "/api/services": {
      GET: wrap(async (req) => {
        const o = await overridesFor(req);
        return json({ ok: true, services: (await listServices()).map((v) => applyToService(o, v)), peers: peers?.status() ?? [], ...(opts.supervision ? { supervisor: opts.supervision.mode } : {}), asOf: new Date().toISOString() });
      }),
    },

    // Local only: each space's inspection page reads its own apps and shows its peers' through their snapshots.
    "/api/checks": {
      GET: wrap(async () => json({ ok: true, checks: registry.list().flatMap((entry) => checkViews(entry, opts.packageCheckUrl)), asOf: new Date().toISOString() })),
    },

    "/api/widgets": {
      GET: wrap(async (req, server) => {
        const o = await overridesFor(req);
        const lay = layout.read();
        const hidden = new Set(lay.hidden);
        const local = (await widgets.all()).filter((w) => !hidden.has(w.app));
        // The same-link merge compares the public links, as GET /api/apps does; a viewer at this machine then gets the loopback ones.
        const own = isLocal(req, server) ? (await widgets.all(true)).filter((w) => !hidden.has(w.app)) : local;
        const removed = new Set(lay.hiddenWidgets);
        const all = [...own, ...dropSameLink(local, peers?.widgets(hidden) ?? [])]
          .filter((w) => !removed.has(w.id))
          .map((w) => withLayout(lay, w));
        // `hidden` lists the widgets removed from the panel, so the settings can show them again.
        return json({ ok: true, widgets: orderBy(all, lay.order.widgets, (w) => w.id, tier).map((w) => applyToWidget(o, w)), hidden: lay.hiddenWidgets, asOf: new Date().toISOString() });
      }),
    },

    "/api/widgets/:app/:name/action": {
      POST: wrap(async (req, server) => {
        const body = await bodyFields(req);
        if (!body || typeof body !== "object") return error(400, "body must be { action, value? }");
        return widgetAnswer(req, await widgets.act(name(req.params.app), name(req.params.name), body, isLocal(req, server)));
      }),
    },

    "/api/widgets/:app/:name/refresh": {
      POST: wrap(async (req, server) => widgetAnswer(req, await widgets.refresh(name(req.params.app), name(req.params.name), isLocal(req, server)))),
    },

    "/api/widgets/:app/:name/embed": {
      GET: wrap(async (req) => {
        const m = entryOf(name(req.params.app)).manifest;
        const w = m.widgets.find((x) => x.name === req.params.name && x.kind === "embed");
        if (!w) throw new NotFound(`unknown embed widget: ${req.params.app}/${req.params.name}`);
        const url = sourceUrl(m, w);
        if (!url) return error(502, "source is a path but the app declares no service");
        // The viewer's theme and language travel to the page as query parameters (app-spec.md); the
        // language is passed only when it looks like a language tag, so the page sees nothing else.
        const q = new URL(req.url).searchParams;
        const theme = q.get("theme") === "dark" ? "dark" : "light";
        const lang = q.get("lang");
        const target = new URL(url);
        target.searchParams.set("theme", theme);
        if (lang && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang)) target.searchParams.set("lang", lang);
        let upstream: Response;
        try {
          upstream = await (opts.fetch ?? fetch)(target, { signal: AbortSignal.timeout(8_000) });
        } catch (e) {
          return error(502, `widget page unavailable: ${String((e as Error).message ?? e).slice(0, 200)}`);
        }
        return new Response(upstream.body, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "text/html; charset=utf-8", "cache-control": "no-store", ...EMBED_HEADERS } });
      }),
    },

    "/api/pets": {
      GET: wrap(async () => json({ ok: true, pets: opts.pets?.list(new Set(layout.read().hidden)) ?? [] })),
    },

    "/api/pets/mood": {
      GET: wrap(async () => json(opts.mood?.read() ?? { ok: true, state: "idle", move: "roam", counts: { running: 0, waiting: 0, failed: 0, unread: 0, alerts: 0, feedback: 0, problems: 0 }, agents: {}, asOf: new Date().toISOString() })),
    },

    "/api/pets/:app/:name/sheet": {
      GET: wrap(async (req) => {
        if (!opts.pets) throw new NotFound("no pets");
        let sheet: { type: string; bytes: Uint8Array };
        try {
          sheet = await opts.pets.sheet(name(req.params.app), name(req.params.name));
        } catch (e) {
          if (e instanceof NoPet) throw e;
          return error(502, String((e as Error).message ?? e).slice(0, 200));
        }
        return new Response(sheet.bytes as BodyInit, { headers: { "content-type": sheet.type, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" } });
      }),
    },

    "/api/pets/:app/:name/mood": {
      GET: wrap(async (req, server) => {
        if (!opts.pets) throw new NotFound("no pets");
        return json(await opts.pets.mood(name(req.params.app), name(req.params.name), isLocal(req, server)));
      }),
    },

    "/api/panel/layout": {
      GET: () => json({ ok: true, layout: layout.read() }),
      PUT: wrap(async (req) => {
        const body = await bodyFields(req);
        if (!body || typeof body !== "object") return error(400, "body must be a JSON object");
        return json({ ok: true, layout: layout.update(body) });
      }),
    },

    ...(icons ? iconRoutes(icons, wrap) : {}),

    "/api/panel/appcolor": {
      GET: wrap(async (req) => {
        const n = name(new URL(req.url).searchParams.get("app") ?? "");
        const m = entryOf(n).manifest;
        if (!m.url) throw new NotFound("app has no url");
        const hit = colorCache.get(n);
        if (hit && Date.now() - hit.at < 3_600_000) return json({ ok: true, color: hit.color });
        // The public entry may sit behind an access layer; a local service is probed on loopback instead.
        const probe = m.service ? `http://127.0.0.1:${m.service.port}/` : m.url;
        let color = "";
        try {
          const r = await (opts.fetch ?? fetch)(probe, { signal: AbortSignal.timeout(5_000) });
          const html = (await r.text()).slice(0, 65_536);
          const mm = html.match(/<meta[^>]+name=["']theme-color["'][^>]*content=["']([^"']+)["']/i) ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*name=["']theme-color["']/i);
          if (mm?.[1]) color = mm[1].trim().slice(0, 32);
        } catch {
          /* unreachable: report no color rather than a guess */
        }
        colorCache.set(n, { at: Date.now(), color });
        return json({ ok: true, color });
      }),
    },
  };
}

// ---------------------------------------------------------------- icon packs

function iconRoutes(icons: IconPacks, wrap: (h: Handler) => Handler): Routes {
  const target = (req: Request & { params: Record<string, string> }) => {
    const kind = req.params.kind ?? "";
    if (!isIconKind(kind)) throw new NotFound(`unknown icon kind: ${kind} (app or agent)`);
    return { pack: req.params.pack ?? "", kind, id: new URL(req.url).searchParams.get("id") ?? "" };
  };
  return {
    "/api/panel/icons": {
      GET: wrap(async () => json({ ok: true, active: icons.active(), packs: await icons.packs() })),
      PUT: wrap(async (req) => {
        const body = await bodyFields(req);
        if (!body || (body.active !== null && typeof body.active !== "string")) return error(400, "body must be { active: <pack> | null }");
        await icons.setActive(body.active || null);
        return json({ ok: true, active: icons.active() });
      }),
    },
    "/api/panel/icons/:pack": {
      DELETE: wrap(async (req) => {
        if (!(await icons.removePack(req.params.pack ?? ""))) throw new NotFound(`unknown icon pack: ${req.params.pack}`);
        return json({ ok: true, active: icons.active() });
      }),
    },
    "/api/panel/icons/:pack/:kind": {
      GET: wrap(async (req) => {
        const t = target(req);
        const f = await icons.file(t.pack, t.kind, t.id);
        if (!f) throw new NotFound("icon not found");
        return new Response(Bun.file(f.path), { headers: { "content-type": f.type, ...ICON_HEADERS, ...pictureCache(req) } });
      }),
      PUT: wrap(async (req) => {
        const t = target(req);
        const len = Number(req.headers.get("content-length") ?? 0);
        if (len > MAX_ICON_BYTES) return error(413, `the icon is larger than ${MAX_ICON_BYTES / 1024} KB`);
        const bytes = new Uint8Array(await req.arrayBuffer());
        const icon = await icons.write(t.pack, t.kind, t.id, req.headers.get("content-type") ?? "", bytes);
        return json({ ok: true, icon });
      }),
      DELETE: wrap(async (req) => {
        const t = target(req);
        if (!(await icons.remove(t.pack, t.kind, t.id))) throw new NotFound("icon not found");
        return json({ ok: true });
      }),
    },
  };
}

// ---------------------------------------------------------------- helpers

class NotFound extends Error {}

function name(v: string | undefined): string {
  const n = (v ?? "").trim();
  if (!NAME_RE.test(n)) throw new Error("invalid app name");
  return n;
}

/** Serve a file from inside an app directory; paths that escape it are 404. */
async function serveFile(req: Request, dir: string, rel: string): Promise<Response> {
  const root = resolve(dir);
  const path = resolve(root, rel);
  if (!rel || (path !== root && !path.startsWith(root + sep))) throw new NotFound("file not found");
  const file = Bun.file(path);
  if (!(await file.exists())) throw new NotFound("file not found");
  return new Response(file, { headers: { ...pictureCache(req), "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff" } });
}
