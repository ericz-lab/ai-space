/**
 * The rules of a page shown inside the window (an app's tab, the web panel), without Electron;
 * src/main/views.ts applies them. Where a link goes is core's `decideNavigation`
 * (src/core/navigation.ts); this file adds the view's
 * rectangle, what a failed load means, the view's keys, the browser address of a package app and
 * a download's file name. Pure.
 */
import { decideNavigation, type NavigationDecision } from "../core/navigation.ts";
import { origin, parseUrl, sameOrigin } from "../core/url.ts";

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

export type LoadProblem = "offline" | "signin" | "unpaired" | "error" | "crashed" | "empty" | "hung";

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
const UNREACHABLE = new Set([-7, -15, -21, -100, -101, -102, -103, -104, -105, -106, -108, -109, -118, -137, -324, -331]);

/** A failed main-frame load (`did-fail-load`): what to show instead of the page. -3 is an aborted load (a refused navigation, a new one). */
export function failProblem(errorCode: number): LoadProblem | null {
  if (errorCode === -3 || errorCode === 0) return null;
  return UNREACHABLE.has(errorCode) ? "offline" : "error";
}

/** A finished main-frame navigation: on the Space's origin a 401 or 403 means a sign-in, its `/pair` that it does not know this computer (docs/remote.md#the-remote-entry); a 5xx anywhere is an error. */
export function responseProblem(url: string, status: number, space: string): LoadProblem | null {
  if (sameOrigin(url, space) && parseUrl(url)?.path === "/pair") return "unpaired";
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

/** Whether a Space path is a package app's entry (src/space/packages/panel.ts; the iPhone's `ConnectionRules.isPackageEntry`). */
export function isPackageEntry(path: string): boolean {
  const parts = path.split("?")[0]!.split("/").filter(Boolean);
  if (parts[0] !== "_space") return false;
  return (parts.length === 3 && parts[1] === "apps") || (parts.length === 5 && parts[1] === "connections" && parts[3] === "apps");
}

/**
 * The page of a tab to open in the system browser (the iPhone's `ConnectionRules.browserURL`). A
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

/** At most this many windows an app's tab (with the windows it opened) keeps open at once. */
export const POPUP_MAX = 4;
/** An input of the person's this recent makes a page's request for a window a gesture (Chromium's transient activation). */
export const GESTURE_MS = 5000;

/**
 * The path a Space's package gateway hands an app's own origin out on (src/space/packages/gateway.ts
 * `TICKET_PATH`): the Space's entry for a package app (`/_space/apps/<id>`) redirects to
 * `<the app's origin>/_space/package-session?ticket=…`, on a per-app loopback name
 * (`<app>-<hash>.localhost:<port>`), its public name or its direct origin.
 */
export const PACKAGE_SESSION_PATH = "/_space/package-session";
/**
 * The same for a source app with an assistant (src/space/assistant/direct-session.ts `SESSION_ROUTE`): the Space's open
 * entry (`/_space/open/<app>`) redirects to `<the app's direct origin>/_space/assistant/session?ticket=…`.
 */
export const ASSISTANT_SESSION_PATH = "/_space/assistant/session";

/**
 * The origins that are an app's tab's own, the one rule its links, its new windows and its
 * microphone follow: the origin of the address the tab was opened at (its catalogue address, as
 * the client gives it: the Space's, a loopback port, a direct origin), and every origin a server
 * redirect from one of them took the tab's main frame to on the Space's package-session path (the
 * Space handing the app its own origin). Nothing else joins: a page the app later navigated to,
 * another site's redirect, an access layer's sign-in page.
 */
export function tabOrigins(opened: string): string[] {
  const o = origin(opened);
  return o ? [o] : [];
}

/**
 * An app page of a Space reached through its remote entry (docs/remote.md#app-pages): https, one name
 * more before the Space's own, on its port. Nothing the Space says makes another address one of its own.
 */
export function isRelayApp(url: string, space: string): boolean {
  const u = parseUrl(url);
  const s = parseUrl(space);
  if (!u || !s || u.userinfo !== undefined || u.scheme !== "https" || s.scheme !== "https" || (u.port ?? 443) !== (s.port ?? 443) || !u.host.endsWith(`.${s.host}`)) return false;
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(u.host.slice(0, -s.host.length - 1));
}

/** A main-frame server redirect `from` → `to`: the origin it adds to the tab's own (`tabOrigins`), or null. `paired`: the address of a paired Space, whose apps are where `isRelayApp` says only. */
export function redirectOrigin(from: string, to: string, origins: readonly string[], paired?: string): string | null {
  if (paired !== undefined && !isRelayApp(to, paired)) return null;
  const u = parseUrl(to);
  if (!u || (u.scheme !== "http" && u.scheme !== "https") || (u.path !== PACKAGE_SESSION_PATH && u.path !== ASSISTANT_SESSION_PATH)) return null;
  if (!isOwnPage(from, origins) || isOwnPage(to, origins)) return null;
  return origin(to) ?? null;
}

/** An address on one of the tab's own origins. */
export function isOwnPage(url: string, origins: readonly string[]): boolean {
  return origins.some((o) => sameOrigin(url, o));
}

/**
 * A main-frame navigation of a page of an app's tab (or a window it opened), as core's
 * `decideNavigation` with the tab's own origins as its home: an address on any of them stays; a
 * click from a page on them to another origin leaves (an app's tab, the browser). Electron cannot
 * tell a click from a script, so a navigation the page starts counts as a click; a page that is
 * not on them (an access layer's sign-in) keeps its links, so a sign-in can complete.
 */
export function tabNavigation(url: string, isMainFrame: boolean, page: string, origins: readonly string[]): NavigationDecision {
  const own = origins.find((o) => sameOrigin(url, o));
  return decideNavigation({ url, isMainFrame, isLinkActivation: true, opensNewWindow: false, fromHomePage: isOwnPage(page, origins) }, own ?? origins[0] ?? "");
}

/** A page of an app's tab (or a window it opened) asks for a new window (`window.open`, `target=_blank`). */
export type PopupAsk = {
  url: string;
  /** The address of the page that asks. */
  from: string;
  /** The tab's own origins (`tabOrigins`): the app's. */
  origins: readonly string[];
  /** The person clicked or typed in that page within GESTURE_MS. */
  gesture: boolean;
  /** Windows this tab has open now. */
  open: number;
  /** A window of that name (`window.open(url, name)`) is open for this tab. */
  named: boolean;
};

/**
 * Where a new window an app asks for goes: "window", a window of the client (the page that asks
 * and the address are both on the tab's own origins, `tabOrigins`, after the person's gesture,
 * under POPUP_MAX), with or without `window.opener` (`noopener` is the page's choice); "reuse", the
 * window of that name, loaded again; "external", the system browser (another origin); "deny",
 * nothing (no gesture: no popup storms; or too many windows). An empty address or about:blank is
 * the asking page's own (a window the page fills itself).
 */
export type PopupDecision = "window" | "reuse" | "external" | "deny";
export function decidePopup(a: PopupAsk): PopupDecision {
  if (!a.gesture) return "deny";
  const blank = a.url === "" || /^about:blank(?:[?#]|$)/i.test(a.url);
  const own = isOwnPage(a.from, a.origins) && (blank || isOwnPage(a.url, a.origins));
  if (!own) return blank ? "deny" : "external";
  if (a.named) return "reuse";
  return a.open < POPUP_MAX ? "window" : "deny";
}

/** What a new-window decision saw, for the log: origins only, never a path, query or ticket. */
export function popupLogLine(a: PopupAsk, decision: PopupDecision): string {
  const at = (u: string) => (u === "" || /^about:blank/i.test(u) ? "blank" : (origin(u) ?? (parseUrl(u)?.scheme ?? u.split(":")[0] ?? "?") + ":"));
  return `new window ${decision} (url ${at(a.url)}, from ${at(a.from)}, own ${a.origins.join(" ") || "none"})`;
}

/** A new window's size from `window.open`'s features (`width=…,height=…`), kept sensible; 1100 × 760 without them. */
export function popupSize(features: string): { width: number; height: number } {
  const get = (k: string) => {
    const m = new RegExp(`(?:^|[,\\s])${k}\\s*=\\s*(\\d{1,5})`, "i").exec(features);
    return m ? Number(m[1]) : undefined;
  };
  const clamp = (v: number | undefined, lo: number, hi: number, d: number) => (v === undefined ? d : Math.min(hi, Math.max(lo, v)));
  return { width: clamp(get("width") ?? get("innerWidth"), 320, 3840, 1100), height: clamp(get("height") ?? get("innerHeight"), 240, 2400, 760) };
}
