/**
 * What opening something of a Space does outside the panel's own launcher (a tile's link, a widget's
 * or a notification's link, an `aispace://open` link, `--open`, a link leaving a page), as the Mac's
 * `AppModel.open` and `openLink`. The one rule, the same as the web panel's in a browser
 * (docs/electron-desktop.md#the-panels-own-pages):
 *
 * - an app becomes a tab of the window, a plain link to another site goes to the browser, an agent
 *   opens its chat in the panel, a widget opens its link as a link from a page would;
 * - a built-in's page (`/?page=settings`) and a chat page (`/?page=chat&agent=&session=`), which a
 *   browser opens in a new tab, are a tab of the client: the bundled panel in page mode on the
 *   client's own origin for that Space (`pageTab`), one per built-in (per agent for a chat);
 * - a link into the panel (`/#inbox`, `/#order=12`, `/#chat=…`), which a browser opens as the
 *   launcher with that window over it, and the bare `/`, are the client's panel.
 *
 * Pure: the caller acts on the answer (src/main/index.ts `perform`).
 */
import { type Entry, pageUrl } from "../core/catalogue.ts";
import { appForUrl } from "../core/desktop.ts";
import { hostOf, resolveUrl, sameOrigin } from "../core/url.ts";
import { pathOfSchemeUrl, spaceOrigin } from "./scheme.ts";

/** The built-ins that have a page of their own (src/web/panel-link.ts `WINDOWS`). */
export const BUILTIN_PAGES = ["inbox", "terminal", "settings", "shortcuts", "store", "orders"] as const;
export type BuiltinPage = (typeof BUILTIN_PAGES)[number];
/** A page of the panel that is a tab: a built-in's, or the chat's. */
export type PanelPage = BuiltinPage | "chat";

export type OpenAction =
  /** A tab of the window: `app:<id>` for an app, `page:<url>` for another page of the Space (never the panel's own page). */
  | { kind: "tab"; id: string; title: string; icon?: string; url: string }
  /** A page of the panel as a tab of its own (`pageTab`): `search` is the page's query, `?page=settings`. */
  | { kind: "page"; page: PanelPage; search: string }
  | { kind: "external"; url: string }
  /** A page of the window (the route table, src/renderer/routes.tsx). */
  | { kind: "route"; route: string }
  /** The Space's panel, shown; a fragment (`/#inbox`, `/#chat=<agent>`) opens one of its windows over it. */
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

/** A built-in's page, as an open action. */
export const builtinPage = (page: BuiltinPage): OpenAction => ({ kind: "page", page, search: `?page=${page}` });

export function openEntry(entry: Entry, ctx: OpenContext): OpenAction {
  if (entry.kind === "agent") return { kind: "panel", path: chatPath(entry.ref) };
  const raw = pageUrl(entry.link, ctx.space, ctx.lang);
  if (!raw) return { kind: "panel", path: "/" };
  // An entry whose link is the panel's own page (a built-in's page) opens as the panel would.
  const own = panelUrl(raw, ctx.space);
  if (own) return own;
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
 * notification's link, a window a page opens): a page of the panel as its tab, the panel for a link
 * into it, an app's tab, a tab for another page of the Space, the browser for anything else.
 */
export function routeUrl(url: string, ctx: OpenContext): OpenAction {
  const own = panelUrl(url, ctx.space);
  if (own) return own;
  const a = openLink(url, ctx);
  if (a.kind === "external" && isSpaceUrl(url, ctx)) return { kind: "tab", id: `page:${url.split("#")[0]}`, title: ctx.name ?? (hostOf(url) || url), url };
  return a;
}

/** A built-in a name stands for (`settings`, `builtin:settings`), as `aispace://open?app=` and `--open` name them; null for any other name. */
export function builtinOf(ref: string): BuiltinPage | null {
  const name = ref.replace(/^builtin:/, "");
  return (BUILTIN_PAGES as readonly string[]).includes(name) ? (name as BuiltinPage) : null;
}

/** A fragment the panel reads as a link (src/web/panel-link.ts): a name, then `=`, `&` or nothing. */
const LINK_FRAGMENT = /^[a-z][a-z-]{0,31}(?:[=&]|$)/;

export type PanelAddress = { page: PanelPage; search: string } | { hash: string | null };

/**
 * What an address of the panel's own page (a path with its query and fragment, on the Space's
 * origin) is, as a browser shows it; null for any other path:
 *
 * - a built-in's page (`/?page=settings`, with whatever else its query says) or a chat page
 *   (`/?page=chat&agent=…&session=…`): that page, which a browser opens in a tab of its own;
 * - a link into the panel (`/#order=12`, `/#inbox`, `/#chat=…`) keeps its fragment, which the panel
 *   reads and opens that window over its launcher; `#orders=<topic>` (an Orders notification without
 *   an order) is the Orders window;
 * - the page itself (`/`, `/index.html`, any other query) is the panel, shown as it is: `hash` null.
 */
export function panelAddress(pathQueryHash: string): PanelAddress | null {
  const m = /^\/(?:index\.html)?(?:\?([^#]*))?(?:#(.*))?$/.exec(pathQueryHash);
  if (!m) return null;
  const query = m[1] ?? "";
  const page = new URLSearchParams(query).get("page");
  if (page === "chat" || (page && (BUILTIN_PAGES as readonly string[]).includes(page))) return { page: page as PanelPage, search: `?${query}` };
  const fragment = m[2] ?? "";
  if (/^orders=/.test(fragment)) return { hash: "orders" };
  return { hash: LINK_FRAGMENT.test(fragment) ? fragment : null };
}

/** The open action for an address of the panel's own page on the Space's origin, or null for any other address. */
export function panelUrl(url: string, space: string): OpenAction | null {
  if (!sameOrigin(url, space)) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const a = panelAddress(u.pathname + u.search + u.hash);
  if (!a) return null;
  if ("page" in a) return { kind: "page", page: a.page, search: a.search };
  return { kind: "panel", path: a.hash ? `/#${a.hash}` : "/" };
}

/** The query of a page tab without the client's own parameters (`desktop-lang`, …) the page drops as it loads. */
function pageQuery(search: string): URLSearchParams {
  const q = new URLSearchParams(search.replace(/^\?/, ""));
  for (const k of [...q.keys()]) if (k.startsWith("desktop-")) q.delete(k);
  return q;
}

/** The tab's id for a page: one per built-in, one per agent for the chat. */
export function pageTabId(page: PanelPage, search: string): string {
  if (page !== "chat") return `builtin:${page}`;
  return `chat:${pageQuery(search).get("agent")?.trim() ?? ""}`;
}

/**
 * A page of the panel as a tab: the client's own origin for that Space with the page's query, so
 * the bundled panel shows it in page mode with its proxy, its socket shim and the client's look
 * (`extra`: the `desktop-*` parameters the panel's page takes, as the panel's frame gets them). The
 * title and icon are the built-in's (a chat's is its agent's name once the page names it).
 */
export function pageTab(a: { page: PanelPage; search: string }, connId: string, o: { title: string; icon?: string; extra?: Record<string, string> }): { id: string; title: string; icon?: string; url: string } {
  const q = pageQuery(a.search);
  for (const [k, v] of Object.entries(o.extra ?? {})) q.set(k, v);
  return { id: pageTabId(a.page, a.search), title: o.title, ...(o.icon ? { icon: o.icon } : {}), url: `${spaceOrigin(connId)}/?${q.toString()}` };
}

/**
 * Whether a page tab already open must load the asked address, or is only brought to the front:
 * a built-in's page asked again by name is the same page (the person's place in it stays); an
 * address that says more (a shortcut to run, a conversation to resume) and is not the one shown loads.
 */
export function pageNeedsLoad(current: string, asked: string): boolean {
  const ask = pageQuery(asked.includes("?") ? asked.slice(asked.indexOf("?")) : "");
  const more = [...ask.keys()].filter((k) => k !== "page" && k !== "agent");
  if (!more.length) return false;
  const cur = pageQuery(current.includes("?") ? current.slice(current.indexOf("?")).split("#")[0]! : "");
  return more.some((k) => cur.get(k) !== ask.get(k));
}

/**
 * A Settings page already open, asked for again at a section (`?page=settings&section=client:voice`,
 * the client's own settings): the panel's link that moves it there without loading the page again
 * (`settings=client%3Avoice`, set as its fragment, src/web/panel-link.ts), so what it shows and
 * holds stays; null for any other ask (it loads, or only comes to the front, as `pageNeedsLoad` says).
 */
export function pageSectionHash(asked: string): string | null {
  const q = pageQuery(asked.includes("?") ? asked.slice(asked.indexOf("?")).split("#")[0]! : "");
  const section = q.get("section");
  if (q.get("page") !== "settings" || !section || [...q.keys()].some((k) => k !== "page" && k !== "section")) return null;
  return /^[a-z][a-z0-9-]{0,31}(?::[a-z][a-z0-9-]{0,31})?$/.test(section) ? `settings=${encodeURIComponent(section)}` : null;
}

/**
 * The Space's own address for a page of its client origin (`aispace-ui://space-<id>/?page=settings`
 * → `<Space>/?page=settings`), as a browser shows it (Open in Browser, a link of a page tab).
 * Any other URL is returned as it is.
 */
export function spaceAddress(url: string, space: string): string {
  if (!/^aispace-ui:/i.test(url)) return url;
  const m = /^([^?#]*)(?:\?([^#]*))?(#.*)?$/.exec(pathOfSchemeUrl(url))!;
  const q = pageQuery(m[2] ?? "").toString();
  return resolveUrl(`${m[1]}${q ? `?${q}` : ""}${m[3] ?? ""}`, space) ?? space;
}
