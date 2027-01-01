import type { I18nText, Manifest, ManifestAgent, ManifestWidget } from "../manifest/manifest.ts";
import type { GatewayChoices } from "../runtimes/gateway-models.ts";
import type { ChatFeatures } from "../runtimes/types.ts";
import type { Health } from "./health.ts";
import { type RegisteredApp, manifestFor } from "./registry.ts";

/**
 * What the panel API shows for apps and agents. Loopback addresses, prompts
 * and tool lists stay on the server; the browser only gets what it renders.
 * `i18n` carries the manifest's translations of the text next to it, by
 * language tag, only when there are any; the browser picks (i18n.md).
 */

export type ViewI18n = Record<string, I18nText>;

/** On what a runtime's models answer, as the model menu groups them: a subscription its CLI is signed in to, the model gateway's keys, or an API of its own. */
export type ModelSource = { by: "subscription" | "gateway" | "api"; name: string };

export type AgentView = {
  /** `<app>/<name>`, or `<peer>/<app>/<name>` for an agent on a peer. */
  id: string;
  /** Set when the agent lives on a peer machine; `app` and `name` stay the peer's bare names. */
  peer?: string;
  app: string;
  name: string;
  title: string;
  description?: string;
  i18n?: ViewI18n;
  /** Emoji, or a URL the panel can load. */
  avatar: string;
  /** The owning app's icon, for the corner of the agent's tile. */
  appIcon: string;
  /** The runtime a new chat starts on; in an app's own view, only the manifest's declaration. */
  runtime?: string;
  /** The model a new chat runs on when the person picks none, `runtime/tier` or `runtime/model` (docs/panel.md#agent-models). */
  defaultModel?: string;
  /**
   * What a new conversation starts on instead while `defaultModel` certainly cannot answer (docs/runtimes.md#when-nobody-chose).
   * The page shows it beside Send and sends it as its model; a request that names none keeps the default.
   */
  standIn?: string;
  /** Runtime/tier values the chat may pick (docs/panel.md#agent-models), each with what it answers on (`ModelSource`; absent from an older peer's). */
  modelOptions?: { value: string; runtime: string; tier: "basic" | "junior" | "intermediate" | "advanced"; model: string; from?: ModelSource; unavailable?: "signed-out" | "offline" }[];
  /** The model gateway's own models the chat may pick besides (docs/model-gateway.md#in-a-conversation); absent when it has none. */
  gateway?: GatewayChoices;
  /** What each runtime's chat can do on the machine the agent is on, by runtime name; absent from an older peer's. */
  chat?: Record<string, ChatFeatures>;
  /** Set on a peer's agent while the peer does not answer: the entry is its last snapshot (docs/peers.md#agents-on-several-machines). */
  stale?: boolean;
  /** The assistant of an app that declares no agent (agents/implicit.ts); listed only when asked for. */
  implicit?: true;
  /** An agent of a peer's app, run on this machine (agents/away.ts): where the app is; `app` is then `<app>@<peer>`. Listed only when asked for. */
  away?: { app: string; peer: string };
};

export type AppView = {
  /** The layout key: the name, or `<peer>/<name>` for an app on a peer. */
  id: string;
  name: string;
  /** Set when the app lives on a peer machine. */
  peer?: string;
  /**
   * Set when the app is a package another Space shares over a connection (docs/app-packages.md):
   * `peer` is then that Space's name, and the app is only used here, never managed.
   */
  connection?: string;
  /** True when the entry comes from a snapshot of a peer that is not answering. */
  stale?: boolean;
  title: string;
  description?: string;
  i18n?: ViewI18n;
  icon: string;
  url?: string;
  /**
   * A local app's direct site (docs/router.md#the-direct-origin): `url` with its origin swapped for the direct one,
   * and `space`, the owning Space's id, which the site's `/_space/direct` answers. Passed on unchanged by peers and hubs.
   */
  /**
   * `open`: set on an app of this Space that declares an assistant, when the Space can sign a browser in on its direct
   * origin: this panel's entry (`/_space/open/<app>`) that opens it there signed in. A panel uses it only for its own Space's apps.
   */
  direct?: { url: string; space: string; open?: string };
  /**
   * A package's origin on its Space's mesh origin (docs/router.md#the-mesh-origin), `https://<origin label>.<mesh domain>:<port>`,
   * and `space`, the owning Space's id, which `/_space/mesh` there answers: what a panel probes to learn whether this browser
   * reaches that Space over the mesh. Set on this Space's packages and on a connected Space's that sends its mesh origin.
   */
  mesh?: { url: string; space: string };
  /** The id of the Space that owns a package shared over a connection (`connection` set): a panel matches it with a `direct.space`. */
  spaceId?: string;
  repo?: string;
  status: Manifest["status"];
  manifestOnly: boolean;
  hidden: boolean;
  service?: { port: number; health: Health | "unknown" };
  agents: AgentView[];
  widgets: { id: string; name: string; title: string; i18n?: ViewI18n; kind: string; size: string; link: string }[];
};

/** One row of the Services list: every app that declares a service, whether or not it has a tile. */
export type ServiceView = {
  app: string;
  peer?: string;
  title: string;
  i18n?: ViewI18n;
  icon: string;
  port: number;
  health: Health | "unknown";
  status: Manifest["status"];
  hidden: boolean;
  /** Who runs the process (docs/supervision.md); absent on a peer's row from an older space. */
  supervisor?: "space" | "operator";
  /** Under the space's supervision: what the last sync did to the unit (installed, unchanged, conflict, failed, …) and the health wait after a start. */
  supervision?: { action: string; error?: string; health?: string };
};

/** The manifest's translations of the app's own text, or of one agent's / widget's, as `{ i18n }` or nothing. */
export function appI18n(m: Manifest): { i18n?: ViewI18n } {
  return pickI18n(m, (e) => e);
}
export function agentI18n(m: Manifest, a: ManifestAgent): { i18n?: ViewI18n } {
  return pickI18n(m, (e) => e.agents?.[a.name]);
}
export function widgetI18n(m: Manifest, w: ManifestWidget): { i18n?: ViewI18n } {
  return pickI18n(m, (e) => e.widgets?.[w.name]);
}
function pickI18n(m: Manifest, select: (entry: NonNullable<Manifest["i18n"]>[string]) => I18nText | undefined): { i18n?: ViewI18n } {
  const out: ViewI18n = {};
  for (const [lang, entry] of Object.entries(m.i18n ?? {})) {
    const t = select(entry);
    if (!t) continue;
    const text: I18nText = { ...(t.title !== undefined ? { title: t.title } : {}), ...(t.description !== undefined ? { description: t.description } : {}) };
    if (Object.keys(text).length) out[lang] = text;
  }
  return Object.keys(out).length ? { i18n: out } : {};
}

const isEmoji = (s: string) => !/^[\w./-]/.test(s) && !/^https?:\/\//.test(s) && s.length <= 8;

/** The app icon as the browser sees it: an emoji, an http(s) URL, or the icon route. */
export function iconUrl(m: Manifest): string {
  if (!m.icon) return "📦";
  if (isEmoji(m.icon) || /^https?:\/\//.test(m.icon)) return m.icon;
  return `/api/apps/${encodeURIComponent(m.app)}/icon`;
}

export function avatarUrl(m: Manifest, a: ManifestAgent): string {
  if (!a.avatar) return iconUrl(m);
  if (isEmoji(a.avatar) || /^https?:\/\//.test(a.avatar)) return a.avatar;
  return `/api/agents/${encodeURIComponent(m.app)}/${encodeURIComponent(a.name)}/avatar`;
}

/**
 * The panel's entry that opens an app with the assistant on its direct origin (docs/assistant.md#signing-in-on-the-direct-origin):
 * `/_space/open/<app>?path=<path>`, relative to the panel, as a package's `/_space/apps/<app>` is.
 */
export const OPEN_PATH = "/_space/open/";
export function openUrl(app: string, path = "/"): string {
  return `${OPEN_PATH}${encodeURIComponent(app)}?path=${encodeURIComponent(path)}`;
}

/** A widget or agent link relative to the app's public URL; falls back to the app URL or empty. */
export function resolveLink(m: Manifest, link: string | undefined): string {
  if (link && /^https?:\/\//.test(link)) return link;
  if (m.spec === 2 && m.url) {
    // The entry's own query (its `{lang}` and `{accent}`) stays after the link's path.
    if (!link) return m.url;
    const q = m.url.indexOf("?");
    return `${q < 0 ? m.url : m.url.slice(0, q)}?path=${encodeURIComponent(link.startsWith("/") ? link : "/" + link)}${q < 0 ? "" : `&${m.url.slice(q + 1)}`}`;
  }
  if (m.url?.startsWith(OPEN_PATH)) {
    // The open entry's path resolves the link, as the app's own url would; the result is another open entry.
    if (!link) return m.url;
    const q = m.url.indexOf("?");
    const base = q < 0 ? "/" : new URLSearchParams(m.url.slice(q + 1)).get("path") ?? "/";
    try {
      const u = new URL(link, `http://app.invalid${base.startsWith("/") ? base : "/"}`);
      return `${q < 0 ? m.url : m.url.slice(0, q)}?path=${encodeURIComponent(u.pathname + u.search + u.hash)}`;
    } catch {
      return m.url;
    }
  }
  if (!m.url) return "";
  if (!link) return m.url;
  try {
    return new URL(link, m.url).toString();
  } catch {
    return m.url;
  }
}

export function agentView(m: Manifest, a: ManifestAgent, chat?: Pick<AgentView, "runtime" | "defaultModel" | "modelOptions" | "gateway">): AgentView {
  return {
    id: `${m.app}/${a.name}`,
    app: m.app,
    name: a.name,
    title: a.title,
    ...(a.description !== undefined ? { description: a.description } : {}),
    ...agentI18n(m, a),
    avatar: avatarUrl(m, a),
    appIcon: iconUrl(m),
    ...(a.runtime !== undefined ? { runtime: a.runtime } : {}),
    ...chat,
  };
}

/**
 * `url` on `origin`, the rest of it (path, query, placeholders) exactly as written; undefined when `url` is not an
 * absolute http(s) one.
 */
export function swapOrigin(url: string, origin: string): string | undefined {
  const m = /^https?:\/\/[^/?#]*(.*)$/i.exec(url);
  return m ? origin + (m[1] || "/") : undefined;
}

/**
 * `local`: the viewer is at this machine, and the url and the links derived from it are the loopback form when the app has one.
 * `direct`: the app's direct site and this Space's id; the view's `direct` derives from the public url whatever `local` is.
 * `mesh`: a package's origin on the mesh origin and this Space's id, passed on as the view's `mesh`.
 */
export function appView(entry: RegisteredApp, opts: { hidden: boolean; health?: Health | "unknown"; local?: boolean; direct?: { origin: string; space: string; open?: string }; mesh?: { url: string; space: string } }): AppView {
  const m = manifestFor(entry, opts.local === true);
  const directUrl = opts.direct && entry.manifest.url ? swapOrigin(entry.manifest.url, opts.direct.origin) : undefined;
  return {
    id: m.app,
    name: m.app,
    title: m.title ?? m.app,
    ...(m.description !== undefined ? { description: m.description } : {}),
    ...appI18n(m),
    icon: iconUrl(m),
    ...(m.url !== undefined ? { url: m.url } : {}),
    ...(directUrl && opts.direct ? { direct: { url: directUrl, space: opts.direct.space, ...(opts.direct.open ? { open: opts.direct.open } : {}) } } : {}),
    ...(opts.mesh ? { mesh: { url: opts.mesh.url, space: opts.mesh.space } } : {}),
    ...(m.repo !== undefined ? { repo: m.repo } : {}),
    status: m.status,
    manifestOnly: entry.manifestOnly,
    hidden: opts.hidden,
    ...(m.service ? { service: { port: m.service.port, health: opts.health ?? "unknown" } } : {}),
    agents: m.agents.map((a) => agentView(m, a)),
    widgets: m.widgets.map((w) => ({ id: `${m.app}/${w.name}`, name: w.name, title: w.title ?? m.title ?? m.app, ...widgetI18n(m, w), kind: w.kind, size: w.size, link: resolveLink(m, w.link) })),
  };
}

export function serviceView(entry: RegisteredApp, opts: { hidden: boolean; health?: Health; supervisor?: ServiceView["supervisor"]; supervision?: ServiceView["supervision"] }): ServiceView | undefined {
  const m = entry.manifest;
  if (!m.service) return undefined;
  return {
    app: m.app,
    title: m.title ?? m.app,
    ...appI18n(m),
    icon: iconUrl(m),
    port: m.service.port,
    health: opts.health ?? "unknown",
    status: m.status,
    hidden: opts.hidden,
    ...(opts.supervisor ? { supervisor: opts.supervisor } : {}),
    ...(opts.supervision ? { supervision: opts.supervision } : {}),
  };
}
