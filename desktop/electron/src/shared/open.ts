/**
 * What opening something of a Space does outside the panel's own launcher (an `aispace://open`
 * link, `--open`, a link leaving a page), as the Mac's `AppModel.open` and `openLink`: an app
 * becomes a tab of the window, a plain link to another site goes to the browser, an agent opens its
 * chat in the panel, a widget opens its link as a link from a page would. Pure: the caller acts on
 * the answer (src/main/index.ts `perform`).
 */
import { type Entry, pageUrl } from "../../../linux/src/core/catalogue.ts";
import { appForUrl } from "../../../linux/src/core/desktop.ts";
import { hostOf, sameOrigin } from "../../../linux/src/core/url.ts";

export type OpenAction =
  /** A tab of the window: `app:<id>` for an app, `builtin:<name>` for a page of the panel, `page:<url>` for another page of the Space. */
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

/** The panel's windows a built-in page names (src/web/panel-link.ts `WINDOWS`). */
const BUILTIN_WINDOWS = ["inbox", "terminal", "settings", "shortcuts", "store", "orders"];

/**
 * The panel's own window for a built-in page's address (`/?page=settings`, `/?page=chat&agent=…`),
 * as the fragment that opens it over the panel's page (`settings`, `chat=<agent>`), or null for any
 * other address. The client shows these in its panel rather than the Space's own page in a tab. A
 * chat page that resumes a session stays a page (null): the panel's chat link cannot name one.
 */
export function builtinWindow(pathAndQuery: string): string | null {
  const q = /^\/(?:index\.html)?\?([^#]*)/.exec(pathAndQuery)?.[1];
  if (q === undefined) return null;
  const params = new URLSearchParams(q);
  const page = params.get("page");
  if (page === "chat") {
    // A chat that resumes a session is a page of its own (a tab): the panel's link has no session.
    if (params.get("session")) return null;
    const agent = params.get("agent")?.trim();
    return agent ? `chat=${encodeURIComponent(agent)}` : "chat";
  }
  return page && BUILTIN_WINDOWS.includes(page) ? page : null;
}
