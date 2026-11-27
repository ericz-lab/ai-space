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
