/**
 * The in-app app view's rules, without Electron (src/main/app-views.ts applies them): which origins
 * a view may show, where a link, a redirect or a popup goes, which requests carry the client's
 * credential, the view's rectangle, what a failed load means and the view's keys. Pure.
 *
 * An app is reached at the address the Space gives for it (`GET /api/apps` `url`): a path on the
 * Space's own origin (`/_space/apps/<id>`, which redirects with a one-time ticket to the package
 * gateway's isolated origin), an app's own loopback port, or an app's own hostname.
 */

/** `scheme://host[:port]` of an http(s) URL, or null. */
export function originOf(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * The origins one view may show: the Space's, the app address's, and those its own server redirects
 * led to (the package gateway's origin, an access layer's sign-in page). Only the Space's origin
 * ever gets the client's credential (see `attachCredential`).
 */
export class Origins {
  private readonly set = new Set<string>();
  constructor(
    readonly space: string,
    appAddress: string,
  ) {
    this.set.add(space);
    const app = originOf(appAddress);
    if (app) this.set.add(app);
  }
  has(origin: string | null): boolean {
    return !!origin && this.set.has(origin);
  }
  allows(url: string): boolean {
    return this.has(originOf(url));
  }
  /** Learn an origin a redirect led to (http(s) only). */
  learn(url: string): void {
    const o = originOf(url);
    if (o) this.set.add(o);
  }
  list(): string[] {
    return [...this.set];
  }
}

export type Where = "view" | "external" | "deny";

/** A link or a location change in the page (`will-navigate`): in the view, the system browser, or nowhere. */
export function navigationDecision(url: string, origins: Origins): Where {
  if (origins.allows(url)) return "view";
  return externalOk(url) ? "external" : "deny";
}

/**
 * A server redirect of the main frame (`will-redirect`): a redirect answered by an origin of the view
 * stays in the view and its target's origin is learned (the package gateway's ticket, an access
 * layer's sign-in); a redirect that started anywhere else follows the link rule.
 */
export function redirectDecision(from: string | null, to: string, origins: Origins): { where: Where; learn: boolean } {
  if (origins.allows(to)) return { where: "view", learn: false };
  if (from && origins.allows(from) && originOf(to)) return { where: "view", learn: true };
  return { where: externalOk(to) ? "external" : "deny", learn: false };
}

/** `window.open` / `target=_blank`: a page of the view's origins loads in the same view; anything else goes to the system browser. */
export function popupDecision(url: string, origins: Origins): Where {
  if (origins.allows(url)) return "view";
  return externalOk(url) ? "external" : "deny";
}

/** What the system browser may be handed: http(s) and mailto, no credentials in the URL. */
export function externalOk(raw: string): boolean {
  if (raw.length > 4096) return false;
  try {
    const u = new URL(raw);
    if (u.protocol === "mailto:") return true;
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** WebSocket URLs come to the request hooks as ws(s):; the credential rule compares http(s) origins. */
export const httpUrlOf = (url: string) => url.replace(/^ws(s?):/i, "http$1:");

export type OutgoingRequest = {
  url: string;
  method: string;
  /** Electron's `resourceType`: "mainFrame", "subFrame", "xhr", "webSocket", "script", … */
  resourceType: string;
  /** The URL of the document that makes the request (its frame), or its referrer; "" when unknown. */
  initiator: string;
};

/**
 * Does this request carry the client's credential? Only when it goes to the Space's own origin
 * (exactly: scheme, host and port), and either the Space's own page asks (a fetch, an SSE stream, a
 * WebSocket of a page on the Space's origin) or it is a plain top-level page load (GET). A page of
 * another origin, an app's own included, never makes the Space's origin see the credential: a
 * form POST or a fetch from it goes out without one. The credential never goes in a URL.
 */
export function attachCredential(r: OutgoingRequest, spaceOrigin: string): boolean {
  if (originOf(httpUrlOf(r.url)) !== spaceOrigin) return false;
  if (originOf(r.initiator) === spaceOrigin) return true;
  return r.resourceType === "mainFrame" && r.method.toUpperCase() === "GET";
}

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

export type LoadProblem = "offline" | "signin" | "error";

/** Chromium's net errors meaning "could not reach it" (net_error_list.h). */
const UNREACHABLE = new Set([-7, -15, -21, -100, -101, -102, -103, -104, -105, -106, -108, -109, -118, -137, -324]);

/** A failed main-frame load (`did-fail-load`): what to show instead of the page. -3 is an aborted load (a refused navigation, a new one). */
export function failProblem(errorCode: number): LoadProblem | null {
  if (errorCode === -3 || errorCode === 0) return null;
  return UNREACHABLE.has(errorCode) ? "offline" : "error";
}

/**
 * A finished main-frame navigation (`did-navigate`): a 5xx is an error; on the Space's origin a 401 or
 * 403, or the panel's sign-in redirect (`/?next=…`), means the Space wants a sign-in.
 */
export function responseProblem(url: string, status: number, spaceOrigin: string): LoadProblem | null {
  const onSpace = originOf(url) === spaceOrigin;
  if (onSpace && (status === 401 || status === 403)) return "signin";
  if (onSpace) {
    const u = new URL(url);
    if (u.pathname === "/" && u.searchParams.has("next")) return "signin";
  }
  if (status >= 500) return "error";
  return null;
}

export type ViewKey = "reload" | "back" | "forward";

/** Cmd (macOS) / Ctrl (elsewhere) + R, [ and ]: reload, back, forward. Esc and everything else: nothing. */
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

/** The window's title while an app is shown. */
export const appWindowTitle = (app: string, brand: string) => `${app} — ${brand}`;

/** The 应用 page's "加一个": the Space's store page, opened as an app with this reserved id. */
export const STORE_APP = "_store";

/** What the main process tells the page about the view it shows. */
export type AppViewState = {
  id: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  problem: LoadProblem | null;
  /** The view could not be opened at all (no such app, no address). */
  missing?: boolean;
};

export type AppCommand = "back" | "forward" | "reload" | "browser";

/** Keep the few most recent views alive; the ids to close when one more is opened. */
export function evict(order: string[], keep: number): { order: string[]; close: string[] } {
  return { order: order.slice(-keep), close: order.slice(0, Math.max(0, order.length - keep)) };
}

/** Move an id to the most recent end. */
export const touch = (order: string[], id: string) => [...order.filter((x) => x !== id), id];

/** A download's file name: no folders or characters a file system refuses, and not one taken yet ("report (1).pdf"). */
export function downloadName(raw: string, taken: (name: string) => boolean): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const safe = base.replace(/[:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "").slice(0, 200) || "download";
  const dot = safe.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
  let name = safe;
  for (let i = 1; taken(name) && i < 1000; i++) name = `${stem} (${i})${ext}`;
  return name;
}
