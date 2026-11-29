/**
 * What opening something of a Space does outside the panel's own launcher (an `aispace://open`
 * link, `--open`, a link leaving a page), as the Mac's `AppModel.open` and `openLink`: an app
 * becomes a tab of the window, a plain link to another site goes to the browser, an agent opens its
 * chat in the panel, a widget opens its link as a link from a page would, and an address of the
 * panel's own page (a built-in's `/?page=settings`, a link into it such as `/#order=12`, the bare
 * `/`) is the client's panel, never a tab (`panelRoute`). Pure: the caller acts on
 * the answer (src/main/index.ts `perform`).
 */
import { type Entry, pageUrl } from "../core/catalogue.ts";
import { appForUrl } from "../core/desktop.ts";
import { hostOf, sameOrigin } from "../core/url.ts";

export type OpenAction =
  /** A tab of the window: `app:<id>` for an app, `page:<url>` for another page of the Space (never the panel's own page). */
  | { kind: "tab"; id: string; title: string; icon?: string; url: string }
  | { kind: "external"; url: string }
  /** A page of the window (the route table, src/renderer/routes.tsx). */
  | { kind: "route"; route: string }
  /** The Space's panel, shown; a fragment (`/#inbox`, `/#chat=<agent>`) opens one of its windows. */
  | { kind: "panel"; path: string }
  | { kind: "none" };

export type OpenContext = {
  /** The Space's panel URL. */
  space: string;
  lang: string;
  /** The domain the Space's router serves apps under (`GET /api/router`). */
  domain?: string;
  /** The direct-origin rewrite (src/web/direct.ts `directLinks`), identity when off. */
  direct?: (url: string) => string;
  apps: Entry[];
  /** The Space's name: the title of a tab of another of its pages. */
  name?: string;
};

/** The Space's own origin, or an app host under the domain its router serves (the Mac's `isSpace`). */
export function isSpaceUrl(url: string, ctx: Pick<OpenContext, "space" | "domain">): boolean {
  if (sameOrigin(url, ctx.space)) return true;
  const host = hostOf(url);
  return !!ctx.domain && !!host && (host === ctx.domain || host.endsWith(`.${ctx.domain}`));
}

/** The panel's link to an agent's chat (src/web/panel-link.ts), with a draft that is never sent. */
export const chatPath = (agent?: string, text?: string) => {
  const q = new URLSearchParams();
  q.set("chat", agent ?? "");
  if (text) q.set("text", text);
  return `/#${q.toString()}`;
};

export function openEntry(entry: Entry, ctx: OpenContext): OpenAction {
  if (entry.kind === "agent") return { kind: "panel", path: chatPath(entry.ref) };
  const raw = pageUrl(entry.link, ctx.space, ctx.lang);
  if (!raw) return { kind: "panel", path: "/" };
  // An entry whose link is the panel's own page (a built-in's page) opens in the panel.
  const panel = panelPath(raw, ctx.space);
  if (panel !== null) return { kind: "panel", path: panel };
  const url = ctx.direct ? ctx.direct(raw) : raw;
  if (entry.kind === "widget") return openLink(url, ctx);
  // A plain link to another site is the browser's; an app of the Space is a tab.
  if (entry.reach === "link" && !isSpaceUrl(raw, ctx)) return { kind: "external", url };
  return { kind: "tab", id: `app:${entry.ref}`, title: entry.title, ...(entry.icon ? { icon: entry.icon } : {}), url };
}

/** A link leaving a page: an app of the Space opens in its tab, anything else in the browser (the Mac's `openLink`). */
export function openLink(url: string, ctx: OpenContext): OpenAction {
  const app = appForUrl(url, ctx.apps, ctx.space, ctx.lang);
  if (app) return { kind: "tab", id: `app:${app.ref}`, title: app.title, ...(app.icon ? { icon: app.icon } : {}), url };
  return /^https?:\/\//i.test(url) ? { kind: "external", url } : { kind: "none" };
}

/**
 * Any address a page asks for, of a Space or not (a link leaving a page, a widget's or a
 * notification's link, a window a page opens): the panel for the panel's own page, an app's tab, a
 * tab for another page of the Space, the browser for anything else.
 */
export function routeUrl(url: string, ctx: OpenContext): OpenAction {
  const panel = panelPath(url, ctx.space);
  if (panel !== null) return { kind: "panel", path: panel };
  const a = openLink(url, ctx);
  if (a.kind === "external" && isSpaceUrl(url, ctx)) return { kind: "tab", id: `page:${url.split("#")[0]}`, title: ctx.name ?? (hostOf(url) || url), url };
  return a;
}

/** The panel's windows a built-in page names (src/web/panel-link.ts `WINDOWS`). */
export const BUILTIN_WINDOWS = ["inbox", "terminal", "settings", "shortcuts", "store", "orders"] as const;

/** A built-in a name stands for (`settings`, `builtin:settings`), as `aispace://open?app=` and `--open` name them; null for any other name. */
export function builtinOf(ref: string): (typeof BUILTIN_WINDOWS)[number] | null {
  const name = ref.replace(/^builtin:/, "");
  return (BUILTIN_WINDOWS as readonly string[]).includes(name) ? (name as (typeof BUILTIN_WINDOWS)[number]) : null;
}

/** A fragment the panel reads as a link (src/web/panel-link.ts): a name, then `=`, `&` or nothing. */
const LINK_FRAGMENT = /^[a-z][a-z-]{0,31}(?:[=&]|$)/;

/**
 * What the client shows for an address of the panel's own page (a path with its query and
 * fragment, on the Space's origin), or null for any other path:
 *
 * - a built-in's page (`/?page=settings`) is that window over the panel's page: `settings`;
 * - a chat page (`/?page=chat&agent=…&session=…`) is the panel's chat on that agent, resuming that
 *   conversation: `chat=<agent>&session=<sid>` (the panel reads the session in host mode);
 * - a link into the panel (`/#order=12`, `/#inbox`, `/#chat=…`) keeps its fragment, which the panel
 *   reads; `#orders=<topic>` (an Orders notification without an order) is the Orders window;
 * - the page itself (`/`, `/index.html`, any other query) is the panel, shown as it is: `hash` null.
 *
 * The client's panel is the Space's panel page in host mode; the same page of the Space's own
 * origin, in a tab, is another copy without host mode, whose built-in tiles open new windows.
 */
export function panelRoute(pathQueryHash: string): { hash: string | null } | null {
  const m = /^\/(?:index\.html)?(?:\?([^#]*))?(?:#(.*))?$/.exec(pathQueryHash);
  if (!m) return null;
  const params = new URLSearchParams(m[1] ?? "");
  const page = params.get("page");
  if (page === "chat") {
    const agent = params.get("agent")?.trim();
    const session = params.get("session")?.trim();
    return { hash: `${agent ? `chat=${encodeURIComponent(agent)}` : "chat"}${session ? `&session=${encodeURIComponent(session)}` : ""}` };
  }
  if (page && (BUILTIN_WINDOWS as readonly string[]).includes(page)) return { hash: page };
  const fragment = m[2] ?? "";
  if (/^orders=/.test(fragment)) return { hash: "orders" };
  return { hash: LINK_FRAGMENT.test(fragment) ? fragment : null };
}

/**
 * The panel path (`/#settings`, or `/` for the panel as it is) an address of the Space's own panel
 * page opens, or null when the address is anything else (an app, another page, another site).
 */
export function panelPath(url: string, space: string): string | null {
  if (!sameOrigin(url, space)) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const r = panelRoute(u.pathname + u.search + u.hash);
  return r ? (r.hash ? `/#${r.hash}` : "/") : null;
}
