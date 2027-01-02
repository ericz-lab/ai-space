import { awayOf } from "../agents/away.ts";
import { type Bus, CallError } from "../bus/bus.ts";
import { array, decodeValue, fieldsOrNull, number, object, string } from "../decode.ts";
import { MAX_CALL_BODY_BYTES } from "../bus/types.ts";
import { eventPayload } from "../scheduler/events.ts";
import type { Store } from "../scheduler/store.ts";
import { bearer, requestConnection, tokenEquals } from "../auth/caller.ts";
import { bridge, wantsWebSocket } from "../terminal/api.ts";
import { DESKTOP_PATH_HEADER } from "../desktop/api.ts";
import type { MachineInventory } from "../model/inventory.ts";
import type { Readiness } from "../model/readiness.ts";
import type { PeerModelInfo } from "./client.ts";
import { gzipped } from "../compress.ts";
import { json } from "../http.ts";
import type { OpsView } from "../ops/types.ts";
import { madeIdOf } from "../made-widgets/types.ts";
import { SPACE_APP } from "../space-app.ts";

/**
 * The peer side: `/api/peer/*`. Over HTTPS (`createPeerServeRoutes`) the routes are present only when
 * `SPACE_HUB_TOKEN` is set and every one requires that bearer token; over a package connection
 * (`createPeerServeHandlers` behind peers/connection-serve.ts) the same handlers answer a `peer`
 * operation, each route under the scope peers/scopes.ts gives it. Every route mirrors a panel or agent route
 * the browser already uses, with the same handler behind the check, plus one
 * snapshot that bundles the four lists a hub merges. What changes the peer is
 * what its own panel could change: an uninstall, an app's model override.
 *
 *   GET  /api/peer/snapshot                        { ok, name, id, apps, services, widgets, agents (the space agent too), inventory, readiness, asOf }
 *   GET  /api/peer/apps/:app/icon                  = /api/apps/:app/icon
 *   POST /api/peer/model/readiness                 look for the agent CLIs and their sign-ins again (model/readiness.ts)
 *   GET  /api/peer/permissions/resolve?agent&project  the level a conversation begins with here (permissions/api.ts)
 *   GET  /api/peer/model/apps                      = /api/model/apps: every app's model rows and this space's choices ┐ when the
 *   PATCH /api/peer/apps/:app/model                = /api/panel/apps/:app/model {tag?, model}                         ┘ routes are given
 *   GET  /api/peer/tasks                           = /api/tasks: this space's scheduled tasks                        ┐ when the
 *   GET  /api/peer/tasks/models                    = /api/tasks/models: the models a task can run on here            │ routes are
 *   GET  /api/peer/tasks/:id/runs?limit            = /api/tasks/:id/runs                                             │ given
 *   PATCH /api/peer/tasks/:id/model                = /api/panel/tasks/:id/model {model}                              ┘
 *   GET  /api/peer/feedback/settings               ┐ this space's feedback settings and rows, without its peers, so a hub
 *   PUT  /api/peer/feedback/settings               │ shows and sets the switches of the apps that run here
 *   GET  /api/peer/feedback?limit                  │ (feedback/api.ts `createFeedbackPeerServeRoutes`, docs/feedback.md)
 *   POST /api/peer/feedback/fix                    ┘
 *   GET  /api/peer/memory                          ┐ the workspace memory's facts with their hashes, one fact read,
 *   GET  /api/peer/memory/:file                    │ written or deleted while unchanged since the hub read it: the
 *   PUT  /api/peer/memory/:file {text, base}       │ hub's memory sync (agents/memory-sync.ts, docs/app-spec.md#memory)
 *   DELETE /api/peer/memory/:file?base             ┘
 *   GET  /api/peer/pages/sites[/:name/(versions|chat|view|live)]   = /api/pages/sites…: this space's pages, read only
 *   GET  /api/peer/pages/preview/*                 a page's files for a hub's viewer (pages/peers.ts)
 *   GET  /api/peer/agents/:app/:agent/avatar       = /api/agents/:app/:agent/avatar
 *   GET  /api/peer/widgets/:app/:name/embed        = /api/widgets/:app/:name/embed
 *   GET  /api/peer/apps/:app/proxy/api/*           GET http://127.0.0.1:<service.port>/api/* on the app itself (a WebSocket
 *                                                  upgrade is bridged to the app's socket at that path): an app on the
 *                                                  hub reading a peer app's API (an app without a service, or a path outside
 *                                                  /api/, is 404; only GET, so nothing is changed from afar)
 *   POST /api/peer/agents/:app/:agent/chat         = /api/agents/:app/:agent/chat
 *   POST /api/peer/agents/:app/:agent/warm         = /api/agents/:app/:agent/warm
 *   GET  /api/peer/agents/:app/:agent/sessions[/:sid[/image|/file]]
 *   GET  /api/peer/agents/runs                     = /api/agents/runs
 *   GET  /api/peer/agents/:app/:agent/runs[/:id[/events]]  = /api/agents/:app/:agent/runs…
 *   POST /api/peer/agents/:app/:agent/runs/:id/stop = /api/agents/:app/:agent/runs/:id/stop
 *   POST /api/peer/agents/:app/:agent/runs/:id/steer = /api/agents/:app/:agent/runs/:id/steer
 *   POST /api/peer/agents/:app/:agent/runs/:id/approvals/:rid = /api/agents/:app/:agent/runs/:id/approvals/:rid
 *   GET  /api/peer/agents/:app/:agent/watch        = /api/agents/:app/:agent/watch
 *   GET  /api/peer/agents/:app/:agent/brief        what an app here tells its agent that runs on the hub, and
 *   POST /api/peer/agents/:app/:agent/exec         one command of the app, run here for it (agents/away-serve.ts);
 *                                                  the snapshot says so with `appCommands: true`
 *   POST /api/peer/agents/cards/state              = /api/agents/cards/state
 *   POST /api/peer/agents/cards/action             = /api/agents/cards/action
 *   GET  /api/peer/conversations                   this machine's conversations (conversations/api.ts), those of the apps this
 *   PATCH /api/peer/conversations/:id              channel does not share left out; pin, archive, rename or read one
 *   GET  /api/peer/conversations/:id/asks          all that one asks the person, and an answer to it, taken only while what waits
 *   POST /api/peer/conversations/:id/answer        is what was shown (work/api.ts, docs/work.md)
 *   GET  /api/peer/develop/projects                = /api/develop/projects    ┐ where a Developer's chat works here: the
 *   POST /api/peer/develop/projects                = /api/develop/projects    │ projects, a folder to add or make one in, and
 *   GET  /api/peer/develop/dirs?path               = /api/develop/dirs        │ the session its first turn names; the rest of
 *   POST /api/peer/develop/sessions                = /api/develop/sessions    ┘ Develop stays local (docs/develop.md#from-another-machine)
 *   GET  /api/peer/terminal                       = /api/terminal            ┐ only when the terminal is
 *   POST /api/peer/terminal/sessions               = /api/terminal/sessions   │ enabled here; the snapshot
 *   POST /api/peer/terminal/sessions/:id/resume    = /api/terminal/sessions/:id/resume │
 *   DELETE /api/peer/terminal/sessions/:id         = /api/terminal/sessions/:id │ says so with `terminal: true`
 *   GET  /api/peer/terminal/ws                     = /api/terminal/ws         ┘ (docs/terminal.md)
 *   GET  /api/peer/desktop[/sessions[/:id]|/ws]    = /api/desktop…, the same way under `desktop: true`; a session asked for
 *                                                  here is marked as on the channel path (docs/desktop.md)
 *   GET  /api/peer/events?since&limit              events published here (not mirrored ones) after an id, oldest first,
 *                                                  with `latestId`; the hub mirrors them (docs/events.md)
 *   POST /api/peer/call/:app/:capability           a call from the hub: forwarded to the local bus as the caller named in
 *                                                  `x-space-caller` (the hub writes `<hub name>/<app>`)
 *   GET  /api/peer/model/usage?window&skip         ┐ this machine's own ledger, for a hub's usage page; `skip` names the
 *   GET  /api/peer/model/calls?limit&skip          ┘ reading space, whose calls run here its own rows count (docs/model-machines.md#ledger)
 *   POST /api/peer/model/run                       ┐ only when SPACE_PEER_MODEL names runtimes: an answer or pictures run
 *   POST /api/peer/model/image                     │ here for `<space>/<app>` in `x-space-caller` (docs/model-machines.md);
 *                                                  │ the snapshot's `model` says which runtimes. A run with a `ref` survives
 *   POST /api/peer/model/runs/:ref/cancel          ┘ a dropped link and is attached to again; the caller cancels it here
 *   POST /api/peer/connections/adopt               over HTTPS only (adopt.ts): the hub asks this Space to open a package
 *                                                  connection back to it, `space peer migrate` (docs/peers.md)
 *
 * Either side of a link may serve these routes: two spaces that list each other as peers call each
 * other's runtimes both ways.
 */

// The server argument only matters to the terminal's socket route, which upgrades the request.
type Handler = (req: Request & { params: Record<string, string> }, server: Bun.Server<unknown>) => Response | undefined | Promise<Response | undefined>;
type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export type PeerRoutes = Record<string, Handler | Partial<Record<Method, Handler>>>;
type Routes = PeerRoutes;

export type PeerServeOptions = {
  /** `SPACE_HUB_TOKEN`: the bearer every HTTPS request must carry; empty = no HTTPS peer routes. */
  token: string;
  /** What this space calls itself (`SPACE_NAME`). */
  name: string;
  /** This space's stable id (`/api/space`): a hub follows the peer by it through a rename on either side. */
  id?: string;
  /** Package grants use a separate channel; legacy credentials must not inherit their access. */
  allowApp?: (app: string) => boolean;
  /**
   * Whether the package connection `connection` may talk with the agents of `app`, one `allowApp` keeps out: its owner
   * shares the app with that Space and lets it run agents here. Asked at each request; the legacy channel never is.
   */
  talksWith?: (connection: string, app: string) => boolean;
  /** Whether an app is still here. The conversations a removed one left are the owner's alone: it may have been a package, which `allowApp` can no longer tell. */
  hasApp?: (app: string) => boolean;
  panel: Routes;
  agents: Routes;
  /** What an app's agent needs of this Space while it runs on the hub (agents/away-serve.ts), made here alone. */
  away?: Routes;
  /** The conversation list for a hub (conversations/api.ts `createPeerConversationRoutes`), made with `allowApp` and `hasApp`. */
  conversations?: Routes;
  /** What a conversation asks and its answer (work/api.ts `createPeerWorkRoutes`), made with the same `allowApp`. */
  work?: Routes;
  /** The Develop routes (develop/api.ts `createDevelopRoutes`), of which a hub reaches four. */
  develop?: Routes;
  /** The terminal routes, when the terminal is enabled on this machine; absent = no terminal for the hub. */
  terminal?: Routes;
  /** The desktop routes, when the desktop is enabled on this machine; absent = no screen for the hub. */
  desktop?: Routes;
  /** The routes a person takes over an agent's page with (browser/api.ts `createPeerBrowserRoutes`), when the browser is enabled here. */
  browser?: Routes;
  /** The loopback port of an app's service, for the app API proxy; undefined = no service, 404. */
  servicePort?: (app: string) => number | undefined;
  /** Loopback fetch for the proxy (tests substitute one). */
  fetch?: typeof fetch;
  /** How long a proxied app call may take; an export of months of rows is not instant. */
  proxyTimeoutMs?: number;
  /** The bus and the scheduler's store: present, the snapshot lists capabilities and the events / call routes exist. */
  bus?: Bus;
  events?: Store;
  /** The model routes for other spaces (model/api.ts `createPeerModelRoutes`) and what the snapshot says about them. */
  model?: Routes;
  modelInfo?: () => PeerModelInfo | undefined;
  /** The ledger routes for a hub's usage page (model/api.ts `createPeerUsageRoutes`), whatever this space offers other spaces. */
  ledger?: Routes;
  /** The agent CLIs on this machine (model/inventory.ts `peerRow`), whatever this space offers other spaces. */
  inventory?: () => MachineInventory;
  /** Whether a conversation gets an answer here, for the snapshot, and the route that looks again (model/readiness.ts `createPeerReadinessRoutes`). */
  readiness?: { here: () => Readiness; routes: Routes };
  /** The level a conversation begins with here (permissions/api.ts `createPeerPermissionRoutes`). */
  permissions?: Routes;
  /** The app-model routes for a hub's Models page (model/app-models.ts `createPeerAppModelRoutes`). */
  appModels?: Routes;
  /** The task routes for a hub's Tasks page (scheduler/api.ts `createPeerTaskRoutes`). */
  tasks?: Routes;
  /** The feedback routes for a hub's Settings → Feedback (feedback/api.ts `createFeedbackPeerServeRoutes`). */
  feedback?: Routes;
  /** The workspace memory's routes for a hub's memory sync (agents/memory-sync.ts `createMemoryPeerRoutes`). */
  memory?: Routes;
  /** What this machine's watch over itself found (ops/watch.ts), carried by the snapshot. */
  ops?: () => OpsView;
  /** W-Pages for a hub (pages/index.ts `peerRoutes`); present, the snapshot says `pages: true`. */
  pages?: Routes;
  /**
   * `POST /api/peer/connections/adopt` (adopt.ts `createAdoptHandler`): a hub moving this Space onto a package
   * connection. HTTPS only, behind the token; never one of `createPeerServeHandlers`, so no connection reaches it.
   */
  adopt?: (req: Request) => Response | Promise<Response>;
};

const PROXY_TIMEOUT_MS = 60_000;
const NOT_SHARED = "application is not shared through legacy peers";

/** What `sharedFix` reads of the feedback routes' answers. */
const feedbackRows = object({ items: array(object({ id: number, app: string, status: string })) });
const fixAnswer = object({ queued: number });

/** The HTTPS peer routes: every handler of `createPeerServeHandlers` behind the `SPACE_HUB_TOKEN` bearer check. */
export function createPeerServeRoutes(opts: PeerServeOptions): Routes {
  if (!opts.token) return {};
  const routes: Routes = {};
  // The legacy channel's own routes (scopes.ts `LEGACY_ONLY_ROUTES`), not handlers a connection could reach.
  const legacyOnly: Routes = opts.adopt ? { "/api/peer/connections/adopt": { POST: (req) => opts.adopt!(req) } } : {};
  for (const [path, entry] of Object.entries({ ...createPeerServeHandlers(opts), ...legacyOnly })) {
    const methods = typeof entry === "function" ? { GET: entry } : entry;
    routes[path] = Object.fromEntries(Object.entries(methods).map(([method, h]) => [method, (async (req, server) => (tokenEquals(bearer(req), opts.token) ? h!(req, server) : json({ ok: false, error: "unauthorized" }, 401))) as Handler]));
  }
  return routes;
}

/**
 * Every `/api/peer/*` route without the bearer check: whoever calls them has been let in already (the
 * HTTPS token, or a connection's scope). What else applies is applied here, the same for both: the apps
 * `allowApp` keeps out (installed packages, which a connection shares by its own grant; that grant together with
 * the `agents` scope opens the conversations with their agents, `talksWith`, and nothing else here), the options
 * left unset (no terminal unless it is enabled, no model routes unless `SPACE_PEER_MODEL` names runtimes).
 */
export function createPeerServeHandlers(opts: Omit<PeerServeOptions, "token">): Routes {
  const guarded =
    (allowed: (app: string, req: Request) => boolean) =>
    (h: Handler): Handler =>
    async (req, server) => {
      if (req.params.app && !allowed(req.params.app, req)) return json({ ok: false, error: NOT_SHARED }, 403);
      try {
        return await h(req, server);
      } catch (e) {
        return json({ ok: false, error: (e as Error).message ?? String(e) }, 400);
      }
    };
  const guard = guarded((app) => opts.allowApp?.(app) !== false);
  /** An app's agents: also those of a package the caller's connection may talk with. */
  const talks = (app: string, req: Request): boolean => {
    // An agent this Space runs for an app of a third one (agents/away.ts) is this Space's owner's alone.
    if (awayOf(app)) return false;
    if (opts.allowApp?.(app) !== false) return true;
    const connection = requestConnection(req);
    return connection !== undefined && opts.talksWith?.(connection, app) === true;
  };
  const talkGuard = guarded(talks);

  /** What grows with the Space goes gzipped to a hub that takes it (Bun's fetch does and unpacks it, and so does a hub over a connection: client.ts). */
  const packed =
    (h: Handler): Handler =>
    async (req, server) => {
      const r = await h(req, server);
      return r && gzipped(req, r);
    };

  /** A list answer without the apps legacy peers do not share (package apps). */
  const onlyShared = async (r: Response | undefined, key: "apps" | "items" = "apps"): Promise<Response | undefined> => {
    if (!r || !r.ok || !opts.allowApp) return r;
    const data = (await r.json()) as Record<string, { app: string }[]>;
    return json({ ...data, [key]: (data[key] ?? []).filter((a) => opts.allowApp!(a.app)) });
  };

  const mirror = (routes: Routes, path: string, method: Method): Handler => {
    const h = handlerOf(routes, path, method);
    return (req, server) => h(req, server);
  };

  /** The feedback settings with the choices for apps legacy peers do not share left out of the body. */
  const sharedSettings: Handler = async (req, server) => {
    const save = mirror(opts.feedback!, "/api/peer/feedback/settings", "PUT");
    const text = await req.text();
    const patch = opts.allowApp ? jsonFields(text) : null;
    const apps = fieldsOrNull(patch?.apps);
    if (!apps) return save(withBody(req, text), server);
    return save(withBody(req, JSON.stringify({ ...patch, apps: Object.fromEntries(Object.entries(apps).filter(([app]) => opts.allowApp!(app))) })), server);
  };

  /**
   * Fixes for the apps legacy peers share only. The body names an app, rows, or nothing (all that waits); whose
   * a row is, and which apps have some waiting, is read from the same list the hub is shown.
   */
  const sharedFix: Handler = async (req, server) => {
    const fix = mirror(opts.feedback!, "/api/peer/feedback/fix", "POST");
    const text = await req.text();
    const body = jsonFields(text) ?? {};
    const ids = Array.isArray(body.ids) && body.ids.length ? body.ids : undefined;
    if (!opts.allowApp) return fix(withBody(req, text), server);
    if (!ids && typeof body.app === "string" && body.app) {
      return opts.allowApp(body.app) ? fix(withBody(req, text), server) : json({ ok: false, error: NOT_SHARED }, 403);
    }
    const list = await mirror(opts.feedback!, "/api/peer/feedback", "GET")(Object.assign(new Request(new URL("/api/peer/feedback?limit=500", req.url)), { params: {} }), server);
    if (!list?.ok) return list;
    const rows = decodeValue(await list.json(), feedbackRows, "feedback").items.filter((r) => opts.allowApp!(r.app));
    const asked = ids
      ? [{ ids: ids.filter((id: unknown) => rows.some((r) => r.id === id)) }].filter((b) => b.ids.length)
      : [...new Set(rows.filter((r) => r.status === "later").map((r) => r.app))].map((app) => ({ app }));
    let queued = 0;
    for (const one of asked) {
      const r = await fix(withBody(req, JSON.stringify(one)), server);
      if (!r?.ok) return r;
      queued += decodeValue(await r.json(), fixAnswer, "fix").queued;
    }
    return json({ ok: true, queued });
  };

  /** A task route by id, refused for a task of an app legacy peers do not share. */
  const sharedTask =
    (h: Handler): Handler =>
    async (req, server) => {
      if (opts.allowApp) {
        const one = await mirror(opts.tasks!, "/api/peer/tasks/:id", "GET")(Object.assign(new Request(req.url), { params: req.params }), server);
        if (!one || !one.ok) return one;
        const { task } = (await one.json()) as { task: { app: string } };
        if (!opts.allowApp(task.app)) return json({ ok: false, error: NOT_SHARED }, 403);
      }
      return h(req, server);
    };

  /**
   * Call a local GET route in-process and return its JSON body. The lists are read with the
   * manifests' icons: this machine's icon pack is its own panel's, a hub shows its own. With no server
   * the call is never a viewer at this machine (hosts.ts `localViewer`): the apps' public urls, wherever
   * the peer request came from.
   */
  const local = async <T>(routes: Routes, path: string, base: string): Promise<T> => {
    const url = new URL(path, base);
    url.searchParams.set("icons", "manifest");
    const req = Object.assign(new Request(url), { params: {} as Record<string, string> });
    const r = await handlerOf(routes, url.pathname, "GET")(req, undefined as unknown as Bun.Server<unknown>);
    return (await r!.json()) as T;
  };

  return {
    "/api/peer/snapshot": {
      GET: guard(async (req) => {
        const base = new URL(req.url).origin;
        // Services first: that list waits for the health probes, so the app views read after it
        // carry the same fresh result instead of "unknown" for a service not probed yet.
        const [services, widgets, agents] = await Promise.all([
          local<{ services: unknown[] }>(opts.panel, "/api/services", base),
          local<{ widgets: unknown[] }>(opts.panel, "/api/widgets", base),
          local<{ agents: { id: string; peer?: string; app?: string; implicit?: true }[] }>(opts.agents, "/api/agents?implicit=1", base),
        ]);
        const apps = await local<{ apps: unknown[] }>(opts.panel, "/api/apps", base);
        // Only what lives here: a peer that is itself a hub does not pass its own peers on
        // (a hub of hubs would list them twice, under the wrong name).
        const own = <T extends { peer?: string; app?: string; name?: string }>(list: T[]) => list.filter((x) => !x.peer && opts.allowApp?.(x.app ?? x.name ?? "") !== false);
        // An agent is listed to who may talk with it, so a hub offers a conversation with a shared package by this alone.
        const met = agents.agents.filter((a) => !a.peer && talks(a.app ?? "", req));
        // Every hub reads this every 30 s and it runs to tens of kilobytes, so it goes gzipped to a hub that takes it.
        return gzipped(req, json({
          ok: true,
          name: opts.name,
          ...(opts.id ? { id: opts.id } : {}),
          apps: own(apps.apps as { peer?: string }[]),
          services: own(services.services as { peer?: string }[]),
          // The Space's own card shows what the `agents` scope grants, not `panel` (docs/work.md); a widget an agent made is a widget as an app's.
          widgets: own(widgets.widgets as { peer?: string; app?: string; name?: string }[]).filter((w) => w.app !== SPACE_APP || madeIdOf(w.name ?? "") !== null),
          // The space agent too: the hub groups it with its own, and the chat picks the machine (docs/peers.md#agents-on-several-machines).
          agents: met.filter((a) => !a.implicit),
          // Beside the list, not in it: a hub that does not know them shows the same agents as before.
          implicitAgents: met.filter((a) => a.implicit),
          terminal: opts.terminal !== undefined,
          desktop: opts.desktop !== undefined,
          pages: opts.pages !== undefined,
          requestIds: true,
          appCommands: opts.away !== undefined,
          capabilities: (opts.bus?.capabilities() ?? []).filter((c) => opts.allowApp?.(c.app) !== false),
          ...(opts.model && opts.modelInfo?.() ? { model: opts.modelInfo() } : {}),
          ...(opts.inventory ? { inventory: opts.inventory() } : {}),
          ...(opts.readiness ? { readiness: opts.readiness.here() } : {}),
          ...(opts.ops ? { ops: opts.ops() } : {}),
          asOf: new Date().toISOString(),
        }));
      }),
    },
    "/api/peer/apps/:app": { DELETE: guard(mirror(opts.panel, "/api/apps/:app", "DELETE")) },
    "/api/peer/apps/:app/icon": { GET: talkGuard(mirror(opts.panel, "/api/apps/:app/icon", "GET")) },
    "/api/peer/agents/:app/:agent/avatar": { GET: talkGuard(mirror(opts.panel, "/api/agents/:app/:agent/avatar", "GET")) },
    "/api/peer/apps/:app/proxy/*": {
      GET: guard(async (req, server) => {
        const port = opts.servicePort?.(req.params.app ?? "");
        if (!port) return json({ ok: false, error: `no service for app "${req.params.app ?? ""}"` }, 404);
        const u = new URL(req.url);
        const rest = u.pathname.replace(/^\/api\/peer\/apps\/[^/]+\/proxy/, "");
        if (!rest.startsWith("/api/")) return json({ ok: false, error: "only the app's /api/ paths are proxied" }, 404);
        // The app's own socket (a live stream an app on the hub relays): bridged frame by frame.
        if (wantsWebSocket(req)) {
          const attachment = bridge(`ws://127.0.0.1:${port}${rest}${u.search}`, {}, `app ${req.params.app}`);
          if (server.upgrade(req, { data: { attachment } })) return undefined;
          return json({ ok: false, error: "websocket upgrade failed" }, 400);
        }
        const up = await (opts.fetch ?? fetch)(`http://127.0.0.1:${port}${rest}${u.search}`, { headers: { accept: req.headers.get("accept") ?? "application/json" }, signal: AbortSignal.any([req.signal, AbortSignal.timeout(opts.proxyTimeoutMs ?? PROXY_TIMEOUT_MS)]) });
        return new Response(up.body, { status: up.status, headers: { "content-type": up.headers.get("content-type") ?? "application/octet-stream", "cache-control": "no-store" } });
      }),
    },
    "/api/peer/widgets/:app/:name/embed": { GET: guard(mirror(opts.panel, "/api/widgets/:app/:name/embed", "GET")) },
    ...(opts.events
      ? {
          "/api/peer/events": {
            GET: guard((req) => {
              const q = new URL(req.url).searchParams;
              const since = Math.max(0, Number(q.get("since") ?? 0) || 0);
              const limit = Number(q.get("limit") ?? 200);
              const events = opts.events!.listEventsSince(since, Number.isFinite(limit) ? limit : 200, { localOnly: true });
              // `next` is the last id this page looked at, hidden apps included: a page they fill entirely
              // still moves the hub's cursor on, instead of being asked for again forever.
              const next = events.length ? events[events.length - 1]!.id : since;
              return json({ ok: true, events: events.filter((e) => opts.allowApp?.(e.app) !== false).map((e) => ({ id: e.id, ...eventPayload(e) })), latestId: opts.events!.latestEventId(), next });
            }),
          },
        }
      : {}),
    ...(opts.bus
      ? {
          "/api/peer/call/:app/:capability": {
            POST: guard(async (req) => {
              const caller = req.headers.get("x-space-caller")?.trim() ?? "";
              if (!caller) return json({ ok: false, error: "x-space-caller is required" }, 400);
              const body = await req.arrayBuffer();
              if (body.byteLength > MAX_CALL_BODY_BYTES) return json({ ok: false, error: `body is ${body.byteLength} bytes; the limit is ${MAX_CALL_BODY_BYTES}` }, 413);
              try {
                const r = await opts.bus!.call(caller, req.params.app ?? "", req.params.capability ?? "", {
                  body: body.byteLength ? body : null,
                  contentType: req.headers.get("content-type") ?? undefined,
                  accept: req.headers.get("accept") ?? undefined,
                  signal: req.signal,
                });
                return new Response(r.body, { status: r.status, headers: { ...(r.contentType ? { "content-type": r.contentType } : {}), "cache-control": "no-store", "x-space-call-id": String(r.record.id), "x-space-call-ms": String(r.record.durationMs) } });
              } catch (e) {
                if (e instanceof CallError) return json({ ok: false, error: e.message }, e.status);
                throw e;
              }
            }),
          },
        }
      : {}),
    ...(opts.model
      ? {
          "/api/peer/model/run": { POST: guard(mirror(opts.model, "/api/peer/model/run", "POST")) },
          "/api/peer/model/runs/:ref/cancel": { POST: guard(mirror(opts.model, "/api/peer/model/runs/:ref/cancel", "POST")) },
          "/api/peer/model/image": { POST: guard(mirror(opts.model, "/api/peer/model/image", "POST")) },
        }
      : {}),
    ...(opts.ledger
      ? {
          "/api/peer/model/usage": { GET: guard(mirror(opts.ledger, "/api/peer/model/usage", "GET")) },
          "/api/peer/model/calls": { GET: guard(mirror(opts.ledger, "/api/peer/model/calls", "GET")) },
        }
      : {}),
    ...(opts.feedback
      ? {
          "/api/peer/feedback/settings": {
            GET: guard(async (req, server) => onlyShared(await mirror(opts.feedback!, "/api/peer/feedback/settings", "GET")(req, server))),
            PUT: guard(async (req, server) => onlyShared(await sharedSettings(req, server))),
          },
          "/api/peer/feedback": { GET: guard(async (req, server) => onlyShared(await mirror(opts.feedback!, "/api/peer/feedback", "GET")(req, server), "items")) },
          "/api/peer/feedback/fix": { POST: guard(sharedFix) },
        }
      : {}),
    ...(opts.memory
      ? {
          "/api/peer/memory": { GET: guard(mirror(opts.memory, "/api/peer/memory", "GET")) },
          "/api/peer/memory/:file": {
            GET: guard(mirror(opts.memory, "/api/peer/memory/:file", "GET")),
            PUT: guard(mirror(opts.memory, "/api/peer/memory/:file", "PUT")),
            DELETE: guard(mirror(opts.memory, "/api/peer/memory/:file", "DELETE")),
          },
        }
      : {}),
    ...(opts.pages
      ? {
          "/api/peer/pages/sites": { GET: guard(mirror(opts.pages, "/api/pages/sites", "GET")) },
          "/api/peer/pages/sites/:name/versions": { GET: guard(mirror(opts.pages, "/api/pages/sites/:name/versions", "GET")) },
          "/api/peer/pages/sites/:name/chat": { GET: guard(mirror(opts.pages, "/api/pages/sites/:name/chat", "GET")) },
          "/api/peer/pages/sites/:name/view": { GET: guard(mirror(opts.pages, "/api/pages/sites/:name/view", "GET")) },
          "/api/peer/pages/sites/:name/live": { GET: guard(mirror(opts.pages, "/api/pages/sites/:name/live", "GET")) },
          "/api/peer/pages/preview/*": { GET: guard(mirror(opts.pages, "/api/peer/pages/preview/*", "GET")) },
        }
      : {}),
    ...(opts.appModels
      ? {
          "/api/peer/model/apps": {
            GET: guard(async (req, server) => {
              const r = await mirror(opts.appModels!, "/api/peer/model/apps", "GET")(req, server);
              if (!r || !r.ok || !opts.allowApp) return r;
              const data = (await r.json()) as { apps: { app: string }[] };
              return json({ ...data, apps: data.apps.filter((a) => opts.allowApp!(a.app)) });
            }),
          },
          "/api/peer/apps/:app/model": { PATCH: guard(mirror(opts.appModels, "/api/peer/apps/:app/model", "PATCH")) },
        }
      : {}),
    ...(opts.tasks
      ? {
          "/api/peer/tasks": {
            GET: guard(async (req, server) => {
              const r = await mirror(opts.tasks!, "/api/peer/tasks", "GET")(req, server);
              if (!r || !r.ok || !opts.allowApp) return r;
              const data = (await r.json()) as { tasks: { app: string }[] };
              return json({ ...data, tasks: data.tasks.filter((t) => opts.allowApp!(t.app)) });
            }),
          },
          "/api/peer/tasks/models": { GET: guard(mirror(opts.tasks, "/api/peer/tasks/models", "GET")) },
          "/api/peer/tasks/:id/runs": { GET: guard(sharedTask(mirror(opts.tasks, "/api/peer/tasks/:id/runs", "GET"))) },
          "/api/peer/tasks/:id/model": { PATCH: guard(sharedTask(mirror(opts.tasks, "/api/peer/tasks/:id/model", "PATCH"))) },
        }
      : {}),
    ...(opts.readiness ? { "/api/peer/model/readiness": { POST: guard(mirror(opts.readiness.routes, "/api/model/readiness", "POST")) } } : {}),
    ...(opts.permissions ? { "/api/peer/permissions/resolve": { GET: guard(mirror(opts.permissions, "/api/permissions/resolve", "GET")) } } : {}),
    ...(opts.conversations
      ? {
          "/api/peer/conversations": { GET: guard(packed(mirror(opts.conversations, "/api/peer/conversations", "GET"))) },
          "/api/peer/conversations/:id": { PATCH: guard(mirror(opts.conversations, "/api/peer/conversations/:id", "PATCH")) },
        }
      : {}),
    ...(opts.work
      ? {
          "/api/peer/conversations/:id/asks": { GET: guard(mirror(opts.work, "/api/peer/conversations/:id/asks", "GET")) },
          "/api/peer/conversations/:id/answer": { POST: guard(mirror(opts.work, "/api/peer/conversations/:id/answer", "POST")) },
        }
      : {}),
    ...(opts.develop
      ? {
          "/api/peer/develop/projects": { GET: guard(mirror(opts.develop, "/api/develop/projects", "GET")), POST: guard(mirror(opts.develop, "/api/develop/projects", "POST")) },
          "/api/peer/develop/dirs": { GET: guard(mirror(opts.develop, "/api/develop/dirs", "GET")) },
          "/api/peer/develop/sessions": { POST: guard(mirror(opts.develop, "/api/develop/sessions", "POST")) },
        }
      : {}),
    "/api/peer/agents/:app/:agent/chat": { POST: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/chat", "POST")) },
    "/api/peer/agents/:app/:agent/warm": { POST: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/warm", "POST")) },
    // A card's state names its agent in the body; an action's token was only ever sent to a chat the guard let through.
    "/api/peer/agents/cards/state": {
      POST: guard(async (req, server) => {
        const text = await req.text();
        const agent = jsonFields(text)?.agent;
        if (typeof agent === "string" && !talks(agent.split("/")[0] ?? "", req)) return json({ ok: false, error: NOT_SHARED }, 403);
        return mirror(opts.agents, "/api/agents/cards/state", "POST")(withBody(req, text), server);
      }),
    },
    // Looked up per request: a space whose agent routes have no cards (tests' stubs) still builds its peer routes.
    "/api/peer/agents/cards/action": { POST: guard((req, server) => mirror(opts.agents, "/api/agents/cards/action", "POST")(req, server)) },
    "/api/peer/agents/:app/:agent/sessions": { GET: talkGuard(packed(mirror(opts.agents, "/api/agents/:app/:agent/sessions", "GET"))) },
    "/api/peer/agents/:app/:agent/sessions/:sid": {
      GET: talkGuard(packed((req, server) =>
        opts.hasApp?.(req.params.app ?? "") === false ? json({ ok: false, error: `unknown agent: ${req.params.app}/${req.params.agent}` }, 404) : mirror(opts.agents, "/api/agents/:app/:agent/sessions/:sid", "GET")(req, server))),
    },
    "/api/peer/agents/:app/:agent/sessions/:sid/image": { GET: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/sessions/:sid/image", "GET")) },
    "/api/peer/agents/:app/:agent/sessions/:sid/file": { GET: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/sessions/:sid/file", "GET")) },
    "/api/peer/agents/runs": { GET: guard(async (req, server) => {
      const response = await mirror(opts.agents, "/api/agents/runs", "GET")(req, server);
      if (!response || !opts.allowApp || !response.ok) return response;
      const data = await response.json() as { runs: { agent: string }[] };
      return json({ ...data, runs: data.runs.filter((r) => talks(r.agent.split("/")[0]!, req)) });
    }) },
    "/api/peer/agents/:app/:agent/runs": { GET: talkGuard(packed(mirror(opts.agents, "/api/agents/:app/:agent/runs", "GET"))) },
    "/api/peer/agents/:app/:agent/runs/:id": { GET: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/runs/:id", "GET")) },
    "/api/peer/agents/:app/:agent/runs/:id/events": { GET: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/runs/:id/events", "GET")) },
    "/api/peer/agents/:app/:agent/runs/:id/stop": { POST: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/runs/:id/stop", "POST")) },
    "/api/peer/agents/:app/:agent/runs/:id/steer": { POST: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/runs/:id/steer", "POST")) },
    "/api/peer/agents/:app/:agent/runs/:id/approvals/:rid": { POST: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/runs/:id/approvals/:rid", "POST")) },
    "/api/peer/agents/:app/:agent/watch": { GET: talkGuard(mirror(opts.agents, "/api/agents/:app/:agent/watch", "GET")) },
    ...(opts.away
      ? {
          "/api/peer/agents/:app/:agent/brief": { GET: talkGuard(mirror(opts.away, "/api/agents/:app/:agent/brief", "GET")) },
          "/api/peer/agents/:app/:agent/exec": { POST: talkGuard(mirror(opts.away, "/api/agents/:app/:agent/exec", "POST")) },
        }
      : {}),
    ...(opts.terminal
      ? {
          "/api/peer/terminal": { GET: guard(mirror(opts.terminal, "/api/terminal", "GET")) },
          "/api/peer/terminal/sessions": { POST: guard(mirror(opts.terminal, "/api/terminal/sessions", "POST")) },
          "/api/peer/terminal/sessions/:id/resume": { POST: guard(mirror(opts.terminal, "/api/terminal/sessions/:id/resume", "POST")) },
          "/api/peer/terminal/sessions/:id": { DELETE: guard(mirror(opts.terminal, "/api/terminal/sessions/:id", "DELETE")) },
          "/api/peer/terminal/ws": { GET: guard(mirror(opts.terminal, "/api/terminal/ws", "GET")) },
        }
      : {}),
    ...(opts.desktop
      ? {
          "/api/peer/desktop": { GET: guard(mirror(opts.desktop, "/api/desktop", "GET")) },
          "/api/peer/desktop/sessions": {
            // Whatever reaches this route came through a hub: the session starts at the channel's bitrate
            // (docs/desktop.md#bitrate). The body, with the viewer's quality, goes along unchanged.
            POST: guard((req, server) => {
              const headers = new Headers(req.headers);
              headers.set(DESKTOP_PATH_HEADER, "channel");
              return mirror(opts.desktop!, "/api/desktop/sessions", "POST")(Object.assign(new Request(req, { headers }), { params: req.params }), server);
            }),
          },
          "/api/peer/desktop/sessions/:id": { DELETE: guard(mirror(opts.desktop, "/api/desktop/sessions/:id", "DELETE")) },
          "/api/peer/desktop/ws": { GET: guard(mirror(opts.desktop, "/api/desktop/ws", "GET")) },
        }
      : {}),
    ...(opts.browser
      ? {
          "/api/peer/browser": { GET: guard(mirror(opts.browser, "/api/browser", "GET")) },
          "/api/peer/browser/tasks/:id/view": { POST: guard(mirror(opts.browser, "/api/browser/tasks/:id/view", "POST")) },
          "/api/peer/browser/ws": { GET: guard(mirror(opts.browser, "/api/browser/ws", "GET")) },
        }
      : {}),
  };
}

/** The JSON object of a body already read; null for anything else, which the route itself refuses. */
function jsonFields(text: string): Record<string, unknown> | null {
  try {
    return fieldsOrNull(JSON.parse(text));
  } catch {
    return null;
  }
}

/** The request again with this body: the one it came with has been read. */
function withBody(req: Request & { params: Record<string, string> }, body: string): Request & { params: Record<string, string> } {
  return Object.assign(new Request(req.url, { method: req.method, headers: req.headers, body, signal: req.signal }), { params: req.params });
}

/** One route's handler, called in process. */
export function handlerOf(routes: Routes, path: string, method: Method): Handler {
  const entry = routes[path];
  const h = typeof entry === "function" ? entry : entry?.[method];
  if (!h) throw new Error(`no ${method} handler for ${path}`);
  return h;
}
