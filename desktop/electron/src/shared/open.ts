/**
 * What opening something of a Space does outside the panel's own launcher (a tile's link, a widget's
 * or a notification's link, an `aispace://open` link, `--open`, a link leaving a page). The one
 * rule, the same as the web panel's in a browser
 * (docs/electron-desktop.md#the-panels-own-pages):
 *
 * - an app becomes a tab of the window, a plain link to another site goes to the browser, an agent
 *   opens its chat in the panel, a widget opens its link as a link from a page would;
 * - a built-in's page (`/?page=settings`) and a chat page (`/?page=chat&agent=&session=`), which a
 *   browser opens in a new tab, are a tab of the client: a page of the panel's own document of that
 *   Space, already running (`pageFragment`, src/web/host-pages.ts), one per built-in (per agent for a chat);
 * - a link to one order or group (`/#order=12`, `/#group=3`) and `/#orders`, which a browser turns
 *   into the Orders page (`/?page=orders&order=12`), are the Orders tab, on that order or group;
 * - any other link into the panel (`/#inbox`, `/#chat=…`), which a browser opens as the launcher
 *   with that window over it, and the bare `/`, are the client's panel.
 *
 * Pure: the caller acts on the answer (src/main/index.ts `perform`).
 */
import { LOOPBACK, siteOf } from "../../../../src/space/app-bar.ts";
import { type Entry, pageUrl } from "../core/catalogue.ts";
import { appForUrl } from "../core/desktop.ts";
import { hostOf, parseUrl, sameOrigin } from "../core/url.ts";
import { isRelayApp } from "./app-view.ts";
import type { Key } from "./i18n.ts";

/** The built-ins that have a page of their own: every one of src/web/panel-link.ts `WINDOWS` (open.test.ts compares). */
export const BUILTIN_PAGES = ["inbox", "terminal", "desktop", "settings", "shortcuts", "store", "orders", "develop", "pages"] as const;
export type BuiltinPage = (typeof BUILTIN_PAGES)[number];
/** A page of the panel that is a tab: a built-in's, or the chat's. */
export type PanelPage = BuiltinPage | "chat";

/** A page's name in the bar, in the client's words (a chat's becomes its agent's once the panel says it). */
export const PAGE_WORDS: Record<PanelPage, Key> = {
  chat: "chat",
  inbox: "inbox",
  terminal: "terminal",
  desktop: "remoteDesktop",
  settings: "settings",
  shortcuts: "shortcuts",
  store: "appStore",
  orders: "ordersTitle",
  develop: "developTitle",
  pages: "pagesTitle",
};

const isBuiltinPage = (name: string): name is BuiltinPage => (BUILTIN_PAGES as readonly string[]).includes(name);

/**
 * A page the panel reports open (`builtin:<name>`, `chat:<agent>`), with the name its tab shows: the
 * client's word for a built-in it knows, the agent's for a chat, and for a built-in newer than the
 * client the name the panel reported, so a report never fails over a page the client lacks.
 */
export function reportedPage(id: string, reported: string | undefined, word: (page: PanelPage) => string): { page: string; title: string } {
  if (id.startsWith("chat:")) return { page: "chat", title: reported || word("chat") };
  const page = id.slice("builtin:".length);
  return { page, title: isBuiltinPage(page) ? word(page) : reported || page };
}

export type OpenAction =
  /** A tab of the window: `app:<id>` for an app, `page:<url>` for another page of the Space (never the panel's own page). */
  | { kind: "tab"; id: string; title: string; icon?: string; url: string }
  /** A page of the panel as a tab of its own (`pageFragment`): `search` is the page's query, `?page=settings`. */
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
  /** The direct sites the client confirmed as this computer through this Space's panel (src/main/direct.ts). */
  sites?: readonly DirectSite[];
  /** The origins on other sites whose frames the client signs in (app-frames.ts). */
  frames?: readonly string[];
  /** This computer was paired with the Space (docs/electron-desktop.md#a-paired-space): only its app pages on the relay are its own beside itself. */
  paired?: boolean;
};

/**
 * A direct origin's names the client confirmed as this computer (docs/electron-desktop.md#apps-of-this-computer):
 * every `https://<label>.<domain>:<port>`. Taken from a confirmed probe url, the host without its first label.
 */
export type DirectSite = { domain: string; port: number };

/** An https address on one of the confirmed direct sites: a name under its domain, on its port. */
export function isDirectUrl(url: string, sites: readonly DirectSite[] | undefined): boolean {
  if (!sites?.length) return false;
  const u = parseUrl(url);
  if (!u || u.scheme !== "https" || !u.host) return false;
  const port = u.port ?? 443;
  return sites.some((s) => s.port === port && u.host.endsWith(`.${s.domain}`));
}

/** The Space's own origin, an app host under the domain its router serves, or a name of a direct site confirmed through it; of a paired Space its own origin and its app pages on the relay, whatever it says. */
export function isSpaceUrl(url: string, ctx: Pick<OpenContext, "space" | "domain" | "sites" | "paired">): boolean {
  if (sameOrigin(url, ctx.space)) return true;
  if (ctx.paired) return isRelayApp(url, ctx.space);
  const host = hostOf(url);
  if (ctx.domain && host && (host === ctx.domain || host.endsWith(`.${ctx.domain}`))) return true;
  return isDirectUrl(url, ctx.sites);
}

/** A package on the origin a Space on this computer gives it (`http://<app>-<label>.localhost:<port>`, src/space/packages/gateway.ts), which nothing the Space lists names. */
export function isLocalPackage(url: string, space: string): boolean {
  if (!URL.canParse(url) || !URL.canParse(space)) return false;
  const u = new URL(url);
  return u.protocol === "http:" && /^[a-z0-9-]+-[0-9a-f]{16}\.localhost$/.test(u.hostname) && LOOPBACK.test(new URL(space).hostname);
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

/**
 * An app's tab as asked for from outside the pages (a link of another program, a notification, the
 * command line): with the new shell, the app's own first page belongs inside it, by the id answered;
 * null for any other page of the app, which the shell has no address for, and for an app the shell
 * cannot frame (a website added by its link, a package's over plain http), whose tab is the shorter way.
 */
export function appHome(a: OpenAction, ctx: OpenContext): string | null {
  if (a.kind !== "tab" || !a.id.startsWith("app:")) return null;
  const ref = a.id.slice(4);
  const home = pageUrl(ctx.apps.find((e) => e.ref === ref)?.link, ctx.space, ctx.lang);
  return home && bare(home) === bare(a.url) && (framedInShell(home, ctx.space) || !!ctx.frames?.includes(new URL(home).origin)) ? ref : null;
}

/** Whether a page of the Space can show an app in a frame in any browser: the rule of src/web/shell/shell-rules.ts `canFrame`. */
export function framedInShell(home: string, space: string): boolean {
  if (!URL.canParse(home) || !URL.canParse(space)) return false;
  const u = new URL(home), here = new URL(space);
  if (u.origin === here.origin && /^\/_space\/(?:apps|connections\/[^/]+\/apps)\//.test(u.pathname)) return here.protocol === "https:" || LOOPBACK.test(here.hostname);
  if (u.origin === here.origin && u.pathname.startsWith("/_space/open/")) return false;
  return LOOPBACK.test(u.hostname) || (u.protocol === here.protocol && siteOf(u.hostname) === siteOf(here.hostname));
}

/** An address without what only dresses the page (its language and accent hints). */
function bare(url: string): string | null {
  try {
    const u = new URL(url);
    for (const hint of ["lang", "accent"]) u.searchParams.delete(hint);
    return u.href.replace(/\/(?=$|[?#])/, "");
  } catch {
    return null;
  }
}

/** A link leaving a page: an app of the Space opens in its tab, anything else in the browser. */
export function openLink(url: string, ctx: OpenContext): OpenAction {
  const app = appForUrl(url, ctx.apps, ctx.space, ctx.lang);
  if (app) return { kind: "tab", id: `app:${app.ref}`, title: app.title, ...(app.icon ? { icon: app.icon } : {}), url };
  return /^https?:\/\//i.test(url) ? { kind: "external", url } : { kind: "none" };
}

/**
 * Any address a page asks for, of a Space or not (a link leaving a page, a widget's or a
 * notification's link, a window a page opens): a page of the panel as its tab, the panel for a link
 * into it, an app's tab, a tab for another page of the Space (a page on a confirmed direct site
 * among them: the catalogue has no direct address to match an app by), the browser for anything else.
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
  return isBuiltinPage(name) ? name : null;
}

/** A fragment the panel reads as a link (src/web/panel-link.ts): a name, then `=`, `&` or nothing; or a place in the new shell (`/talk/<id>`, src/web/shell/route.ts). */
const LINK_FRAGMENT = /^(?:[a-z][a-z-]{0,31}(?:[=&]|$)|\/)/;

export type PanelAddress = { page: PanelPage; search: string } | { hash: string | null };

/**
 * What an address of the panel's own page (a path with its query and fragment, on the Space's
 * origin) is, as a browser shows it; null for any other path:
 *
 * - a built-in's page (`/?page=settings`, with whatever else its query says) or a chat page
 *   (`/?page=chat&agent=…&session=…`): that page, which a browser opens in a tab of its own;
 * - a link to one order or group (`/#order=12`, `/#group=3`) is the Orders page on it
 *   (`?page=orders&order=12`), as a browser's panel turns it; `#orders` and `#orders=<topic>` (an
 *   Inbox thread's) are the Orders page as it is;
 * - any other link into the panel (`/#inbox`, `/#chat=…`) keeps its fragment, which the panel
 *   reads and opens that window over its launcher;
 * - the page itself (`/`, `/index.html`, `/next`, any other query) is the panel, shown as it is: `hash` null.
 */
export function panelAddress(pathQueryHash: string): PanelAddress | null {
  const m = /^\/(?:index\.html|next)?(?:\?([^#]*))?(?:#(.*))?$/.exec(pathQueryHash);
  if (!m) return null;
  const query = m[1] ?? "";
  const page = new URLSearchParams(query).get("page");
  if (page === "chat" || (page && isBuiltinPage(page))) return { page, search: `?${query}` };
  const fragment = m[2] ?? "";
  if (/^orders(?:[=&]|$)/.test(fragment)) return { page: "orders", search: "?page=orders" };
  const link = new URLSearchParams(fragment);
  const first = [...link.keys()][0];
  if (first === "order" || first === "group") {
    const id = Number(link.get(first));
    if (Number.isInteger(id) && id > 0) return { page: "orders", search: `?page=orders&${first}=${id}` };
  }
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
 * What tells the panel's document to show a page (src/web/host-pages.ts): its fragment link,
 * `page=settings&section=…`, `page=chat&agent=…&session=…`, from the page's query without the
 * client's own parameters.
 */
export function pageFragment(search: string): string {
  return pageQuery(search).toString();
}

/** The fragment that brings a page tab's page to the front as it is (by its id: `builtin:inbox`, `chat:<agent>`). */
export function tabFragment(id: string): string {
  return id.startsWith("chat:") ? `page=chat&agent=${encodeURIComponent(id.slice(5))}` : `page=${encodeURIComponent(id.replace(/^builtin:/, ""))}`;
}
