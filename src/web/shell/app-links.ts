/**
 * Where a link on a card leads inside the shell (docs/dashboards.md#where-a-card-opens): which app of the Space,
 * and which page of it. An app is known by every address it has: its own, its direct origin, and for an installed
 * package this panel's entry, whose `path` names the page.
 */
import { parseUrl } from "../../space/parse-url.ts";
import type { AppInfo } from "../api.ts";
import { isPackage } from "./shell-rules.ts";

/** `page`: a path of the app with its query and fragment; absent for its front page, which stays as the person left it. */
export type AppPlace = { id: string; page?: string };

/** Stands for the panel's own origin in an address that has none. */
const HERE = "https://panel.invalid";
/** What the panel adds to an app's address for its looks; no part of which page it is. */
const HINTS = ["lang", "accent"];

function bare(page: string): string {
  const u = new URL(HERE + page);
  for (const hint of HINTS) u.searchParams.delete(hint);
  return u.pathname + u.search + u.hash;
}

/** Where an address lies: `site`, the origin or the package's entry, and the page on it. */
function split(href: string): { site: string; page: string } | null {
  if (isPackage(href)) {
    const u = new URL(href, HERE), page = u.searchParams.get("path") ?? "/";
    return { site: u.pathname, page: page.startsWith("/") ? page : `/${page}` };
  }
  const u = /^https?:\/\//i.test(href) ? parseUrl(href) : null;
  return u && { site: u.origin, page: u.pathname + u.search + u.hash };
}

/**
 * The app `href` leads to, null for an address of none of them. Of several on one origin it is the one whose folder
 * is the closest, and of equals `own`, the app whose card this is.
 */
export function placeOf(href: string, apps: AppInfo[], own?: string): AppPlace | null {
  const to = split(href);
  if (!to) return null;
  let best: { id: string; front: string; depth: number } | null = null;
  for (const app of apps)
    for (const url of [app.url, app.direct?.url]) {
      const at = url ? split(url) : null;
      if (!at || at.site !== to.site) continue;
      const path = new URL(HERE + at.page).pathname, folder = path.slice(0, path.lastIndexOf("/") + 1);
      // A package's entry leads to that package alone, whatever the page.
      if (!isPackage(href) && !`${new URL(HERE + to.page).pathname}/`.startsWith(folder)) continue;
      if (!best || folder.length > best.depth || (folder.length === best.depth && app.id === own)) best = { id: app.id, front: at.page, depth: folder.length };
    }
  if (!best) return null;
  return bare(to.page) === bare(best.front) ? { id: best.id } : { id: best.id, page: to.page };
}

/** An app's address at one of its pages, with the panel's hints (language, accent, the near road) as `url` has them. */
export function hrefAt(url: string, page: string | undefined): string {
  if (!page) return url;
  const u = new URL(url, HERE);
  if (isPackage(url)) {
    u.searchParams.set("path", page);
    return u.pathname + u.search;
  }
  const to = new URL(u.origin + page);
  for (const hint of HINTS) {
    const value = u.searchParams.get(hint);
    if (value && !to.searchParams.has(hint)) to.searchParams.set(hint, value);
  }
  return to.href;
}
