/**
 * The rules of a page shown inside the window (an app's tab, the web panel), without Electron;
 * src/main/views.ts applies them. Where a link goes is core's `decideNavigation`
 * (desktop/linux/src/core/navigation.ts, the Mac's NavigationPolicy); this file adds the view's
 * rectangle, what a failed load means, the view's keys, the browser address of a package app and
 * a download's file name. Pure.
 */
import { origin, parseUrl, sameOrigin } from "../../../linux/src/core/url.ts";

export type Rect = { x: number; y: number; width: number; height: number };

/**
 * The view's bounds from the rectangle the page measured (CSS pixels = DIPs at zoom 1), inside the
 * window's content size: whole pixels, never outside the window, null when nothing is left to show.
 */
export function viewRect(r: Rect | null | undefined, content: { width: number; height: number }): Rect | null {
  if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite)) return null;
  const x = Math.max(0, Math.round(r.x));
  const y = Math.max(0, Math.round(r.y));
  const right = Math.min(content.width, Math.round(r.x + r.width));
  const bottom = Math.min(content.height, Math.round(r.y + r.height));
  if (right - x < 1 || bottom - y < 1) return null;
  return { x, y, width: right - x, height: bottom - y };
}

export type LoadProblem = "offline" | "signin" | "error" | "crashed" | "empty" | "hung";

/** What a finished page shows, as the tab looks at it (src/main/views.ts `watchBlank`): its text and its visible things, or no answer in time. */
export type PageProbe = { answered: false } | { answered: true; text: number; things: number };

/** The script that answers a PageProbe's counts: visible text, and pictures, drawings, frames and controls. */
export const PROBE_SCRIPT = `(() => { const b = document.body; if (!b) return [0, 0]; return [b.innerText.trim().length, [...b.querySelectorAll("img,svg,canvas,video,iframe,input,button,textarea,select,object,embed")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4; }).length]; })()`;

/**
 * A page that loaded but shows nothing is not left as a bare ground: after two looks a few seconds
 * apart, one with no text and nothing drawn is "empty", one whose page never answered is "hung"
 * (stuck in a script). Any content, or one answer with content, is fine.
 */
export function blankProblem(looks: PageProbe[]): LoadProblem | null {
  if (looks.length < 2) return null;
  if (looks.every((l) => !l.answered)) return "hung";
  return looks.every((l) => l.answered && l.text === 0 && l.things === 0) ? "empty" : null;
}

/** Chromium's net errors meaning "could not reach it" (net_error_list.h). */
const UNREACHABLE = new Set([-7, -15, -21, -100, -101, -102, -103, -104, -105, -106, -108, -109, -118, -137, -324]);

/** A failed main-frame load (`did-fail-load`): what to show instead of the page. -3 is an aborted load (a refused navigation, a new one). */
export function failProblem(errorCode: number): LoadProblem | null {
  if (errorCode === -3 || errorCode === 0) return null;
  return UNREACHABLE.has(errorCode) ? "offline" : "error";
}

/** A finished main-frame navigation: on the Space's origin a 401 or 403 means a sign-in; a 5xx anywhere is an error. */
export function responseProblem(url: string, status: number, space: string): LoadProblem | null {
  if (sameOrigin(url, space) && (status === 401 || status === 403)) return "signin";
  if (status >= 500) return "error";
  return null;
}

export type ViewKey = "reload" | "back" | "forward";

/** Cmd (macOS) / Ctrl (elsewhere) + R, [ and ]: reload, back, forward, while a page has the keyboard. */
export function viewKey(input: { type: string; key: string; meta: boolean; control: boolean; alt: boolean; shift: boolean }, platform: "darwin" | "win32" | "linux"): ViewKey | null {
  if (input.type !== "keyDown" || input.alt) return null;
  const mod = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  if (!mod) return null;
  const k = input.key.toLowerCase();
  if (k === "r" && !input.shift) return "reload";
  if (k === "[") return "back";
  if (k === "]") return "forward";
  return null;
}

/** Whether a Space path is a package app's entry (src/space/packages/panel.ts; the Mac's `ConnectionRules.isPackageEntry`). */
export function isPackageEntry(path: string): boolean {
  const parts = path.split("?")[0]!.split("/").filter(Boolean);
  if (parts[0] !== "_space") return false;
  return (parts.length === 3 && parts[1] === "apps") || (parts.length === 5 && parts[1] === "connections" && parts[3] === "apps");
}

/**
 * The page of a tab to open in the system browser (the Mac's `ConnectionRules.browserURL`). A
 * package app opens through its entry on the Space, which redirects with a one-time ticket to the
 * app's own origin, and that origin only admits the view that redeemed it: so the browser gets the
 * entry again, with the page the tab was on in `path`, and redeems a ticket of its own.
 */
export function browserUrl(current: string | undefined, home: string): string {
  if (!current) return home;
  const h = parseUrl(home);
  if (!h || sameOrigin(current, home) || !isPackageEntry(h.path)) return current;
  const page = parseUrl(current);
  if (!page) return home;
  const path = (page.path || "/") + (page.query ? `?${page.query}` : "");
  const kept = h.query
    .split("&")
    .filter((p) => p && !p.startsWith("path="));
  if (path !== "/") kept.push(`path=${encodeURIComponent(path)}`);
  return `${origin(home)}${h.path}${kept.length ? `?${kept.join("&")}` : ""}`;
}

/** A download's file name: no folders or characters a file system refuses, and not one taken yet ("report (1).pdf"). */
export function downloadName(raw: string, taken: (name: string) => boolean): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const safe = base.replace(/[:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "").slice(0, 200) || "download";
  const dot = safe.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
  let name = safe;
  for (let i = 1; taken(name) && i < 1000; i++) name = `${stem} (${i})${ext}`;
  return name;
}
