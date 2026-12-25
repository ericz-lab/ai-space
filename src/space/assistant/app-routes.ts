import { chatBody } from "../agents/images.ts";
import { ANSWERED_IN_SPACE, isOwnRequest } from "../agents/runs.ts";
import { sameOrigin } from "../auth/caller.ts";
import { cookieValue } from "../auth/gate.ts";
import { hostName } from "../auth/hosts.ts";
import { error, json } from "../http.ts";
import type { Manifest, ManifestAgent } from "../manifest/manifest.ts";
import { avatarUrl } from "../panel/view.ts";
import { assistantSpeechHandlers, type SpeechApiOptions } from "../speech/api.ts";
import { routerApp } from "../usage/api.ts";
import { APP_PATTERN } from "../usage/types.ts";
import { type AssistantApiOptions, createAssistantRoutes } from "./api.ts";
import { ASSISTANT_COOKIE, type AssistantSessions, handoffPage, safeNext, sessionCookie } from "./direct-session.ts";
import { effectiveChoice, machinesFor, pickError, type MachineOptions } from "./options.ts";
import { ASSISTANT_PERMISSIONS, type AppAssistantSpec, type AssistantPermission } from "./spec.ts";

/**
 * The assistant on an app's own origin (docs/assistant.md#routes), a Bun.serve `routes` table. The page
 * loads `/_space/assistant.js`; the router sends `/_space/*` of every app hostname here and names the app
 * (`X-Space-App` with the router's key, `routerApp`), the package gateway does the same for its apps
 * (`gateway` below). The page never names the app, the agent, the permission or the tools:
 *
 *   GET  /_space/assistant.js                     the loader (public)        GET /_space/assistant/main.js   the drawer (public)
 *   GET  /_space/assistant/config                 { enabled, app, agent, placement, presets, permission, speech }
 *   GET  /_space/assistant/session?ticket&next    on a direct site: the panel's ticket for a session cookie (direct-session.ts)
 *   GET  /_space/assistant/options                /api/assistant/options for the manifest's agent
 *   PUT  /_space/assistant/choice                 { machine, model } → /api/assistant/choice for it
 *   GET  /_space/assistant/avatar                 the agent's avatar file
 *   POST /_space/assistant/chat                   ┐ /api/agents/<app>/<agent>/<the same suffix>, or with ?machine=<peer>
 *   GET  /_space/assistant/runs[/:id[/events]]    │ /api/peers/<peer>/agents/<app>/<agent>/<suffix>; the chat runs at the
 *   POST /_space/assistant/runs/:id/stop|steer    │ manifest's permission tier, on a model the options offer
 *   POST /_space/assistant/runs/:id/approvals/:rid│
 *   GET  /_space/assistant/watch                  │
 *   GET  /_space/assistant/sessions[/:sid[/image]]│
 *   POST /_space/assistant/cards/state|action     ┘ /api/agents/cards/*, bound to the agent
 *   GET  /_space/assistant/speech/status          ┐ as /api/assistant/speech/*, the app from the router:
 *   POST /_space/assistant/speech/transcribe      │ tag voice-input, the Space's terms
 *   GET  /_space/assistant/speech/live            ┘ WebSocket
 *
 * Who may (docs/assistant.md#trust): a request the router (or the gateway) vouches for, from the app's own
 * page (no other site, no bearer), by a person the access layer signed in, or the gateway's session; a direct
 * site (no access layer) with the session the panel handed over, or where loopback is no sign-in anyway. Anything
 * else is refused, never run.
 */

type Params = Record<string, string>;
type Req = Request & { params?: Params };
type Server = Bun.Server<unknown>;
type Handler = (req: Req & { params: Params }, server: Server) => Response | undefined | Promise<Response | undefined>;
type Table = Record<string, unknown>;
type Method = "GET" | "POST" | "PUT";

export type AssistantBundle = { js: string; etag: string };

export type AssistantAppOptions = {
  /** The key the router sends with `X-Space-App` (`routerApp`). */
  routerKey: string;
  /** An app of this Space by name, as the registry has it. */
  manifest: (app: string) => Manifest | undefined;
  /** The machines and the stored picks, as `/api/assistant/*` read them. */
  choices: Omit<AssistantApiOptions, "callerApp">;
  /** agents/api.ts's routes: the conversation on this machine. */
  agents: Table;
  /** peers/api.ts's routes: the same agent on a peer (`/api/peers/:peer/agents/...`), the hub's own forwarding. */
  peerAgents: Table;
  /** panel/api.ts's routes, for the agent's avatar. */
  panel?: Table;
  /** The app a chat card's token was issued for (agents/api.ts `cardApp`), to keep a page to its own cards. */
  cardApp?: (token: string) => string | undefined;
  /** The mode the manifest's tier leaves once it is held to the level the person set for the agent (docs/permissions.md#the-level). Absent: the manifest's. */
  clipMode?: (agent: string, mode: string | undefined) => string | undefined;
  speech: SpeechApiOptions;
  /** The widget's two scripts (src/web/assistant-widget/build.ts). */
  script: (bundle: "loader" | "main") => Promise<AssistantBundle>;
  /**
   * `directDomain` (SPACE_DIRECT_DOMAIN): its sites have no access layer and are reached from this machine only.
   * `directTrusted`: whether such a request may run the assistant, true only where a request on loopback without a
   * credential is already the operator (SPACE_AUTH=external and no SPACE_API_TOKEN).
   */
  trust: { directDomain?: string; directTrusted: boolean };
  /** The sessions the panel hands over to a direct site (direct-session.ts); absent, a direct site has none. */
  sessions?: AssistantSessions;
};

/** The access layer's signed-in login, as Cloudflare Access adds it and the router passes it on. */
export const ACCESS_USER_HEADER = "cf-access-authenticated-user-email";

/** The agent routes a page reaches, by the suffix after `/_space/assistant/` (and after `/api/agents/:app/:agent/`). */
const AGENT_ROUTES: { suffix: string; method: Method; body?: readonly string[] }[] = [
  { suffix: "chat", method: "POST", body: ["message", "sessionId", "fork", "model", "effort", "interactive", "context", "attach", "images"] },
  { suffix: "runs", method: "GET" },
  { suffix: "runs/:id", method: "GET" },
  { suffix: "runs/:id/events", method: "GET" },
  { suffix: "runs/:id/stop", method: "POST", body: [] },
  { suffix: "runs/:id/steer", method: "POST", body: ["message", "images", "attach"] },
  { suffix: "runs/:id/approvals/:rid", method: "POST", body: ["decision", "answers", "scope"] },
  { suffix: "watch", method: "GET" },
  { suffix: "sessions", method: "GET" },
  { suffix: "sessions/:sid", method: "GET" },
  { suffix: "sessions/:sid/image", method: "GET" },
];
/** The chat cards' routes (docs/chat-cards.md), which name no agent in their path. */
const CARD_ROUTES: { suffix: string; body: readonly string[] }[] = [
  { suffix: "cards/state", body: ["card"] },
  { suffix: "cards/action", body: ["token", "card", "action", "items"] },
];

const PREFIX = "/_space/assistant";

type Bound = { app: string; manifest: Manifest; spec: AppAssistantSpec; agent: ManifestAgent };

export function createAssistantAppRoutes(opts: AssistantAppOptions): {
  routes: Record<string, Partial<Record<Method, Handler>>>;
  /** A request the package gateway took for one of its own apps (its session checked, packages/gateway.ts): answered as the router's. */
  gateway: (app: string, req: Request, server: Server) => Promise<Response | undefined>;
} {
  const fromGateway = new WeakMap<Request, string>();
  /** The app a request passed the gates for, for the speech handlers. */
  const passed = new WeakMap<Request, string>();
  const choiceRoutes = createAssistantRoutes(opts.choices);
  const speech = assistantSpeechHandlers(opts.speech, async (req) => passed.get(req));

  /** The router's (or the gateway's) word for the app, never the page's. */
  const appOf = (req: Request): string | Response => {
    const app = fromGateway.get(req) ?? routerApp(req, opts.routerKey);
    if (!app) return error(400, "no X-Space-App from the router: the assistant's requests arrive through the router");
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
    return "sign-in required: the assistant answers only behind the access layer of app hostnames (Cloudflare Access)";
  };

  const heldTo = (agent: string, tier: AssistantPermission): AssistantPermission => {
    if (!opts.clipMode) return tier;
    const mode = opts.clipMode(agent, tier === "default" ? undefined : tier);
    return ASSISTANT_PERMISSIONS.find((p) => p === mode) ?? "default";
  };

  const bound = (app: string): Bound | undefined => {
    const m = opts.manifest(app);
    const spec = m && m.status !== "archived" ? m.assistant : undefined;
    const agent = spec ? m!.agents.find((a) => a.name === spec.agent) : undefined;
    return m && spec && agent ? { app, manifest: m, spec: { ...spec, permission: heldTo(`${app}/${agent.name}`, spec.permission) }, agent } : undefined;
  };

  /** Every gate but the assistant's own declaration: the router's app, the page's own origin, a person. */
  const gate = (req: Request, write: boolean): Bound | Response => {
    const app = appOf(req);
    if (app instanceof Response) return app;
    if (!fromPage(req, write)) return error(403, "cross-origin request refused: the assistant answers its app's own pages");
    const why = noPerson(req, app);
    if (why) return json({ ok: false, error: why, signIn: true }, 401);
    const b = bound(app);
    if (!b) return error(404, `${app} has no assistant: its manifest declares none, or its agent is gone`);
    passed.set(req, app);
    return b;
  };
  const guarded = (write: boolean, h: (req: Req & { params: Params }, server: Server, b: Bound) => Response | undefined | Promise<Response | undefined>): Handler => async (req, server) => {
    const b = gate(req, write);
    if (b instanceof Response) return b;
    try {
      return await h(req, server, b);
    } catch (e) {
      return error(400, (e as Error).message ?? String(e));
    }
  };

  const machinesOf = (b: Bound) => machinesFor(opts.choices, b.app, b.agent.name);
  /** The machine a request names (`machine=`, "" this one), else the one in effect; refused when the agent is not there. */
  const machineOf = (req: Request, b: Bound, machines: MachineOptions[]): string | Response => {
    if (!machines.length) return error(404, `no machine has ${b.app}/${b.agent.name}`);
    const asked = new URL(req.url).searchParams.get("machine");
    const machine = asked ?? effectiveChoice(machines, opts.choices.choices.get(b.app, b.agent.name)).machine;
    if (!machines.some((m) => m.machine === machine)) return error(400, `${machine || "this machine"} has no ${b.app}/${b.agent.name}`);
    return machine;
  };
  /** A new conversation's model on `machine` when the page names none: the pick, if it is for that machine and still offered; else that machine's default (""). */
  const defaultModel = (b: Bound, machines: MachineOptions[], machine: string): string => {
    const stored = opts.choices.choices.get(b.app, b.agent.name);
    const eff = effectiveChoice(machines, stored);
    if (eff.machine === machine) return eff.model;
    return stored && stored.machine === machine && stored.model && !pickError(machines, { machine, model: stored.model }) ? stored.model : "";
  };

  /** One call of an agent route here or on a peer, as the owner: a fresh request with nothing of the page's but the body and a few headers. */
  const call = async (req: Request, b: Bound, machine: string, local: string, peer: string, params: Params, body?: string): Promise<Response | undefined> => {
    const table = machine ? opts.peerAgents : opts.agents;
    const key = machine ? peer : local;
    const method = req.method as Method;
    const h = handlerOf(table, key, method);
    if (!h) return error(404, "not found");
    const all: Params = { ...params, app: b.app, agent: b.agent.name, ...(machine ? { peer: machine } : {}) };
    const url = new URL(req.url);
    url.searchParams.delete("machine");
    const path = key.replace(/:([a-z]+)/g, (_, k: string) => encodeURIComponent(all[k] ?? ""));
    const headers = new Headers();
    for (const name of ["accept", "last-event-id"]) {
      const v = req.headers.get(name);
      if (v) headers.set(name, v);
    }
    if (body !== undefined) headers.set("content-type", "application/json");
    const inner = Object.assign(new Request(`http://space.internal${path}${url.search}`, { method, headers, ...(body !== undefined ? { body } : {}), signal: req.signal }), { params: all });
    // No server: the answer is for a page on the app's origin, never a viewer at this machine's loopback.
    return h(inner, undefined as never);
  };

  /** The JSON body of a POST, only with the keys the page may send. */
  const pageBody = async (req: Request, allowed: readonly string[]): Promise<Record<string, unknown> | Response> => {
    let body: Record<string, unknown>;
    try {
      body = !req.body || req.headers.get("content-length") === "0" ? {} : await chatBody(req);
    } catch (e) {
      return error((e as Error).message.includes("too large") ? 413 : 400, (e as Error).message.includes("too large") ? (e as Error).message : "body must be a JSON object");
    }
    const extra = Object.keys(body).find((k) => !allowed.includes(k));
    if (extra) return error(400, `the assistant does not take "${extra}": its agent, permission and tools come from the app's manifest`);
    return body;
  };

  const chat: Handler = guarded(true, async (req, _server, b) => {
    const machines = machinesOf(b);
    const machine = machineOf(req, b, machines);
    if (machine instanceof Response) return machine;
    const body = await pageBody(req, AGENT_ROUTES[0]!.body!);
    if (body instanceof Response) return body;
    if (body.model !== undefined) {
      if (typeof body.model !== "string") return error(400, "model must be a string");
      if (body.model) {
        const why = pickError(machines, { machine, model: body.model });
        if (why) return error(400, why);
      } else delete body.model;
    } else if (typeof body.sessionId !== "string") {
      // A new conversation runs on the pick; a conversation that goes on keeps its own model.
      const model = defaultModel(b, machines, machine);
      if (model) body.model = model;
    }
    // The manifest's tier (within the person's level), whatever the page asked: `default` sends none, the chat route's read-only default.
    const permission = b.spec.permission === "default" ? {} : { permissionMode: b.spec.permission };
    const res = await call(req, b, machine, "/api/agents/:app/:agent/chat", "/api/peers/:peer/agents/:app/:agent/chat", {}, JSON.stringify({ ...body, ...permission }));
    if (!res) return res;
    const headers = new Headers(res.headers);
    headers.set("x-space-machine", machine);
    return new Response(res.body, { status: res.status, headers });
  });

  const agentRoute = (r: (typeof AGENT_ROUTES)[number]): Handler =>
    guarded(r.method !== "GET", async (req, _server, b) => {
      if (isOwnRequest(req.params.rid)) return error(403, ANSWERED_IN_SPACE);
      const machines = machinesOf(b);
      const machine = machineOf(req, b, machines);
      if (machine instanceof Response) return machine;
      let body: string | undefined;
      if (r.body) {
        const parsed = await pageBody(req, r.body);
        if (parsed instanceof Response) return parsed;
        body = JSON.stringify(parsed);
      }
      return call(req, b, machine, `/api/agents/:app/:agent/${r.suffix}`, `/api/peers/:peer/agents/:app/:agent/${r.suffix}`, req.params, body);
    });

  const cardRoute = (r: (typeof CARD_ROUTES)[number]): Handler =>
    guarded(true, async (req, _server, b) => {
      const machines = machinesOf(b);
      const machine = machineOf(req, b, machines);
      if (machine instanceof Response) return machine;
      const parsed = await pageBody(req, r.body);
      if (parsed instanceof Response) return parsed;
      // A card's state is asked of this agent's app; an action's token must be one of this app's turns (on this machine; a peer checks its own).
      if (r.suffix === "cards/state") parsed.agent = `${b.app}/${b.agent.name}`;
      else if (!machine && typeof parsed.token === "string") {
        const owner = opts.cardApp?.(parsed.token);
        if (owner !== undefined && owner !== b.app) return error(403, "this card belongs to another app");
      }
      return call(req, b, machine, `/api/agents/${r.suffix}`, `/api/peers/:peer/agents/${r.suffix}`, {}, JSON.stringify(parsed));
    });

  const script = (bundle: "loader" | "main"): Handler => async (req) => {
    const { js, etag } = await opts.script(bundle);
    if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
    return new Response(js, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", etag, "x-content-type-options": "nosniff" } });
  };

  const routes: Record<string, Partial<Record<Method, Handler>>> = {
    [`${PREFIX}.js`]: { GET: script("loader") },
    [`${PREFIX}/main.js`]: { GET: script("main") },
    [`${PREFIX}/config`]: {
      GET: (req) => {
        const app = appOf(req);
        if (app instanceof Response) return app;
        if (!fromPage(req, false)) return error(403, "cross-origin request refused: the assistant answers its app's own pages");
        const b = bound(app);
        if (!b) return json({ ok: true, enabled: false, app });
        // Nothing of the assistant for a visitor nobody signed in: the widget stays off.
        if (noPerson(req, app)) return json({ ok: true, enabled: false, app, reason: "sign-in" });
        return json(configView(b, speechState(opts.speech, app)));
      },
    },
    // The panel's ticket for a session on this direct site (direct-session.ts). Through the router only: on the Server's
    // own port (no router key) and on any name but a direct site's, there is no such path.
    [`${PREFIX}/session`]: {
      GET: (req) => {
        const app = fromGateway.has(req) ? undefined : routerApp(req, opts.routerKey);
        const origin = directOrigin(req);
        if (!app || !APP_PATTERN.test(app) || !origin || !opts.sessions) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
        // A top-level navigation: a script on another page cannot spend a ticket in this browser's name.
        const mode = req.headers.get("sec-fetch-mode");
        if ((mode !== null && mode !== "navigate") || req.headers.has("authorization")) return error(403, "open the app from Space's panel");
        const q = new URL(req.url).searchParams;
        const next = safeNext(q.get("next"));
        if (!next) return error(400, "next must be a path on this origin");
        const current = cookieValue(req, ASSISTANT_COOKIE);
        const session = opts.sessions.redeem(q.get("ticket") ?? "", app, origin, current || undefined);
        if (!session) return new Response("Invalid or expired ticket: open the app from Space's panel again", { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
        return handoffPage(next, sessionCookie(session));
      },
    },
    [`${PREFIX}/options`]: {
      GET: guarded(false, async (_req, _server, b) => {
        const q = new URLSearchParams({ app: b.app, agent: b.agent.name });
        return handlerOf(choiceRoutes, "/api/assistant/options", "GET")!(Object.assign(new Request(`http://space.internal/api/assistant/options?${q}`), { params: {} }), undefined as never);
      }),
    },
    [`${PREFIX}/choice`]: {
      PUT: guarded(true, async (req, _server, b) => {
        const body = await pageBody(req, ["machine", "model"]);
        if (body instanceof Response) return body;
        const inner = new Request("http://space.internal/api/assistant/choice", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ machine: body.machine ?? null, model: body.model ?? null, app: b.app, agent: b.agent.name }) });
        return handlerOf(choiceRoutes, "/api/assistant/choice", "PUT")!(Object.assign(inner, { params: {} }), undefined as never);
      }),
    },
    [`${PREFIX}/avatar`]: {
      GET: guarded(false, async (_req, _server, b) => {
        const h = opts.panel ? handlerOf(opts.panel, "/api/agents/:app/:agent/avatar", "GET") : undefined;
        if (!h) return error(404, "no avatar");
        return h(Object.assign(new Request(`http://space.internal/api/agents/${encodeURIComponent(b.app)}/${encodeURIComponent(b.agent.name)}/avatar`), { params: { app: b.app, agent: b.agent.name } }), undefined as never);
      }),
    },
    [`${PREFIX}/chat`]: { POST: chat },
    ...Object.fromEntries(AGENT_ROUTES.slice(1).map((r) => [`${PREFIX}/${r.suffix}`, { [r.method]: agentRoute(r) }])),
    ...Object.fromEntries(CARD_ROUTES.map((r) => [`${PREFIX}/${r.suffix}`, { POST: cardRoute(r) }])),
    [`${PREFIX}/speech/status`]: { GET: guarded(false, (req, server) => speech.status(req, server)) },
    [`${PREFIX}/speech/transcribe`]: { POST: guarded(true, (req, server) => speech.transcribe(req, server)) },
    // A socket is opened with a GET: held to the page's own origin like a write.
    [`${PREFIX}/speech/live`]: { GET: guarded(true, (req, server) => speech.live(req, server)) },
  };

  return {
    routes,
    gateway: async (app, req, server) => {
      const url = new URL(req.url);
      for (const [template, methods] of Object.entries(routes)) {
        const params = matchPath(template, url.pathname);
        const h = params && methods[req.method as Method];
        if (!params) continue;
        if (!h) return error(405, "method not allowed");
        // The gateway's own request, not a copy: a socket is upgraded on it.
        fromGateway.set(req, app);
        return h(Object.assign(req, { params }), server);
      }
      return new Response("Not found", { status: 404 });
    },
  };
}

/**
 * A request from the app's own page. Never one with a bearer: the page holds none, and a request with an
 * `Authorization` header is let past the browser-write check. `write` (a write or a socket): its `Origin` is
 * this origin, or without one `Sec-Fetch-Site` says same-origin; a request that says neither is refused. A read:
 * no other origin and no other site.
 */
function fromPage(req: Request, write: boolean): boolean {
  if (req.headers.has("authorization")) return false;
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (write) return origin === null ? site === "same-origin" : sameOrigin(req);
  if (origin !== null && !sameOrigin(req)) return false;
  return site === null || site === "same-origin" || site === "none";
}

function speechState(opts: SpeechApiOptions, app: string) {
  const caller = { app, tag: "voice-input" };
  const state = (why: string | undefined) => (why ? { available: false, reason: why } : { available: true });
  return { live: state(opts.service.liveUnavailable(caller)), transcribe: state(opts.service.transcribeUnavailable(caller)) };
}

function configView(b: Bound, speech: ReturnType<typeof speechState>) {
  const { manifest: m, agent: a, spec } = b;
  const avatar = avatarUrl(m, a);
  const agentText = Object.fromEntries(Object.entries(m.i18n ?? {}).flatMap(([lang, t]) => (t.agents?.[a.name]?.title ? [[lang, { title: t.agents[a.name]!.title }]] : [])));
  const presets = spec.presets.map((p, i) => {
    const text = Object.fromEntries(Object.entries(m.i18n ?? {}).flatMap(([lang, t]) => {
      const tr = t.assistant?.presets?.[i];
      return tr && (tr.label || tr.prompt) ? [[lang, tr]] : [];
    }));
    return { ...p, ...(Object.keys(text).length ? { i18n: text } : {}) };
  });
  return {
    ok: true,
    enabled: true,
    app: b.app,
    agent: {
      id: `${b.app}/${a.name}`,
      name: a.name,
      title: a.title,
      // An avatar file is served on this origin; an emoji or an http(s) picture is given as it is.
      ...(avatar.startsWith("/api/") ? { avatar: `${PREFIX}/avatar` } : { avatar }),
      ...(Object.keys(agentText).length ? { i18n: agentText } : {}),
    },
    placement: spec.placement,
    presets,
    permission: spec.permission,
    speech,
  };
}

/** The handler of one method of a route table entry (a method table or a bare function). */
function handlerOf(table: Table, key: string, method: Method): Handler | undefined {
  const v = table[key];
  if (typeof v === "function") return v as Handler;
  const h = v && typeof v === "object" ? (v as Record<string, unknown>)[method] : undefined;
  return typeof h === "function" ? (h as Handler) : undefined;
}

/** `template`'s `:params` in `path`, or undefined when it does not match. */
export function matchPath(template: string, path: string): Params | undefined {
  const t = template.split("/");
  const p = path.split("/");
  if (t.length !== p.length) return undefined;
  const params: Params = {};
  for (let i = 0; i < t.length; i++) {
    if (t[i]!.startsWith(":")) {
      if (!p[i]) return undefined;
      try {
        params[t[i]!.slice(1)] = decodeURIComponent(p[i]!);
      } catch {
        return undefined;
      }
    } else if (t[i] !== p[i]) return undefined;
  }
  return params;
}
