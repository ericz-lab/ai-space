/**
 * The Space's apps (`GET /api/apps`, src/space/panel) for the 应用 page: the title in the person's
 * language (the manifest's `i18n:`), the address the system browser opens (a path resolved against
 * the Space, `{lang}` and `{accent}` filled as the web panel fills them) and the icon to fetch. Pure.
 */
import type { Lang } from "./i18n.ts";

/** An app as the route lists it: only the fields the page reads. */
export type AppEntry = {
  id: string;
  name: string;
  title: string;
  description?: string;
  i18n?: Record<string, { title?: string; description?: string }>;
  icon: string;
  url?: string;
  hidden?: boolean;
  stale?: boolean;
  peer?: string;
  /** The app's own server on the Space's machine (the manifest's `service:`): its loopback port. */
  service?: { port?: unknown; health?: unknown } | null;
};

/** What crosses the bridge for one tile: no URL the page could be tricked into fetching. */
export type AppTile = {
  id: string;
  title: string;
  description?: string;
  /** A data: URL of the icon, or an emoji, or nothing (the page draws the title's first letter). */
  icon?: { kind: "image"; src: string } | { kind: "emoji"; text: string };
  /** The tile opens something. */
  openable: boolean;
};

/** The design's accent, light and dark, as the `{accent}` placeholder carries it (docs/ui-kit.md#accent). */
export const CLIENT_ACCENT = "111112.f2f2f3";

export function localizedApp(a: Pick<AppEntry, "title" | "description" | "i18n">, lang: Lang): { title: string; description?: string } {
  const i18n = a.i18n ?? {};
  const entry = i18n[lang] ?? Object.entries(i18n).find(([tag]) => tag.toLowerCase().split(/[-_]/)[0] === lang)?.[1];
  const description = entry?.description ?? a.description;
  return { title: entry?.title ?? a.title, ...(description !== undefined ? { description } : {}) };
}

/** The address to open: absolute http(s), placeholders filled; a path is the Space's. Null when there is none. */
export function appAddress(url: string | undefined, baseUrl: string, lang: Lang): string | null {
  if (!url?.trim()) return null;
  const filled = url.trim().replaceAll("{lang}", lang).replaceAll("%7Blang%7D", lang).replaceAll("{accent}", CLIENT_ACCENT).replaceAll("%7Baccent%7D", CLIENT_ACCENT);
  try {
    const u = new URL(filled, `${baseUrl}/`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export const isLoopbackHost = (host: string) => LOOPBACK.has(host.toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host);

/**
 * Where the window opens an app. `appAddress` is what the Space gives: a path on the Space (its
 * package gateway), the app's own loopback port, or the app's public hostname (a tunnel behind an
 * access layer, which a window without that layer's session only shows as a sign-in page).
 *
 * When the client is connected to the Space on this machine (`local`) and the app has a public
 * address but its own server is listed (`service.port`, the manifest's loopback port that the
 * tunnel forwards to), the window loads that server directly, path for path:
 * `https://usage.example.com/?lang=zh` → `http://127.0.0.1:8880/?lang=zh`. A Space path or a
 * loopback address is already local and stays; a remote Space keeps the address it gives (its
 * loopback is not this computer's). `public`: the address the Space gave, when it was replaced.
 */
export function windowAddress(a: Pick<AppEntry, "url" | "service">, baseUrl: string, lang: Lang, local: boolean): { address: string; public?: string } | null {
  const given = appAddress(a.url, baseUrl, lang);
  if (!given) return null;
  if (!local) return { address: given };
  const u = new URL(given);
  if (u.origin === new URL(baseUrl).origin || isLoopbackHost(u.hostname)) return { address: given };
  const port = a.service && typeof a.service === "object" ? a.service.port : undefined;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return { address: given };
  return { address: `http://127.0.0.1:${port}${u.pathname}${u.search}${u.hash}`, public: given };
}

/** The icon's kind: a Space path to fetch (with the client's credential), an emoji, or nothing usable. */
export function iconSource(icon: string): { kind: "path"; path: string } | { kind: "emoji"; text: string } | null {
  const s = icon.trim();
  if (s.startsWith("/api/") && !s.includes("..") && s.length < 512) return { kind: "path", path: s };
  // An emoji or a short symbol: no letters, digits or URL characters.
  if (s && [...s].length <= 4 && !/[\w/:.]/.test(s)) return { kind: "emoji", text: s };
  return null;
}

/** The apps the page shows: not hidden ones, sorted by title as the person reads it. */
export function listedApps(apps: AppEntry[], lang: Lang): AppEntry[] {
  return apps.filter((a) => !a.hidden).sort((a, b) => localizedApp(a, lang).title.localeCompare(localizedApp(b, lang).title, lang === "zh" ? "zh-CN" : "en"));
}

/** The App Store page of the Space's web panel (src/web/panel-link.ts `pageHref("store")`). */
export const storeAddress = (baseUrl: string) => `${baseUrl}/?page=store`;
