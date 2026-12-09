/**
 * The Develop page's Preview in the client (docs/electron-desktop.md#the-develop-preview), its pure
 * rules: which addresses a preview view may load and which requests it may make, when its view is
 * on the window (and when it is a picture instead), where it goes and at what emulated width, which
 * pick it takes, and what it keeps of the page's console. No Electron: src/main/preview-views.ts
 * applies them.
 */
import { type AddressReason, checkAddress, isLoopbackHost, portOf } from "../../../../src/space/develop/preview-rules.ts";
import { cleanUrl } from "../../../../src/space/feedback/context.ts";
import { type LogKind, type NativeLog, type NativePlace, type NativeRect, type NativeRefusal, cleanLog } from "../../../../src/space/develop/preview-native.ts";

// ---------------------------------------------------------------- addresses

/**
 * What a preview view is told about its Space: the Space's own address (never loaded in a preview,
 * nor any of its ports on loopback), the ports the Space says are its own (`spacePorts` of
 * GET …/preview, src/space/develop/preview.ts), and whether the Space is on this computer.
 */
export type PreviewSpace = { url: string; ports: readonly number[] };

/** The Space's ports on loopback: those it names, plus its own address's when that is on loopback. */
export function spacePorts(space: PreviewSpace): number[] {
  const out = new Set(space.ports.filter((p) => Number.isInteger(p) && p > 0 && p < 65536));
  try {
    const u = new URL(space.url);
    if (isLoopbackHost(u.hostname)) out.add(portOf(u));
  } catch {
    /* no address */
  }
  return [...out];
}

/** The Space is on this computer: its address is on loopback (docs/electron-desktop.md#signing-in, "Apps of this computer"). */
export function isLocalSpace(spaceUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(spaceUrl).hostname);
  } catch {
    return false;
  }
}

export type PreviewCheck = { ok: true; url: string; loopback: boolean } | { ok: false; reason: AddressReason | NativeRefusal };

/**
 * An address for a preview view: the browser tab's rules (preview-rules.ts `checkAddress`: http(s)
 * only, no credentials, not the Space's port on loopback), not the Space's own origin, and the
 * loopback rule: an address on loopback (this computer) only when the Space is on this computer too,
 * or the person typed it here. A remote Space's kept address or its app's address that names
 * loopback names that Space's machine, not this one; loading it here would reach whatever listens
 * on this computer, unasked.
 */
export function previewAddress(raw: string, o: { space: PreviewSpace; typed: boolean }): PreviewCheck {
  const c = checkAddress(raw, { spacePorts: spacePorts(o.space) });
  if (!c.ok) return c;
  if (sameOrigin(c.url, o.space.url)) return { ok: false, reason: "space" };
  if (c.loopback && !o.typed && !isLocalSpace(o.space.url)) return { ok: false, reason: "loopback" };
  return c;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Whether a preview view may load `url` (a navigation of its page or a frame, or any request): http
 * and https (and ws/wss for a dev server's reload socket) only, never the Space's own origin or its
 * ports on loopback, and loopback only when `loopbackOk` (the Space is on this computer, or the
 * person typed a loopback address into this view). Null when allowed, else why not.
 */
export function previewRequest(url: string, o: { space: PreviewSpace; loopbackOk: boolean }): "scheme" | "space" | "loopback" | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "scheme";
  }
  // Chromium's own (a page's devtools, data: and blob: never reach here, but say so if they do).
  if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "devtools:") return null;
  if (!["http:", "https:", "ws:", "wss:"].includes(u.protocol)) return "scheme";
  const web = new URL(url.replace(/^ws/i, "http"));
  if (sameOrigin(web.toString(), o.space.url)) return "space";
  if (isLoopbackHost(web.hostname)) {
    if (spacePorts(o.space).includes(portOf(web))) return "space";
    if (!o.loopbackOk && !isLocalSpace(o.space.url)) return "loopback";
  }
  return null;
}

// ---------------------------------------------------------------- on the window, or not

/**
 * What a preview view is now: on the window at its place (`show`), off it with a picture of it in
 * the panel (`freeze`: something of the panel's or the window's is over its place, which a native
 * view would cover, as it always draws over the page), or off it with nothing (`hide`).
 */
export type PreviewMode = "show" | "freeze" | "hide";

export type PreviewGates = {
  place: NativePlace | null;
  /** The window's page has something over the panel frame at that place (a card, the downloads list), or the frame is not shown. */
  shell: "clear" | "covered" | "hidden";
  /** Its Space is the one on show. */
  selected: boolean;
  /** An app's tab is in front (its view covers the panel). */
  appInFront: boolean;
  /** The window is shown and not minimized. */
  windowShown: boolean;
  /** Its page failed to load: the panel says why in its place, which the view would cover. */
  failed: boolean;
};

export function previewMode(g: PreviewGates): PreviewMode {
  if (!g.place?.rect || !g.selected || g.appInFront || !g.windowShown || g.failed || g.shell === "hidden") return "hide";
  if (g.place.covered || g.shell === "covered") return "freeze";
  return "show";
}

/** How long a view waits for the panel to draw its picture before it leaves anyway. */
export const FREEZE_WAIT_MS = 400;

export type Emulation = { width: number; height: number; scale: number };

/**
 * The view's bounds in the window (DIP) for a place in the window page's CSS pixels at its zoom,
 * kept inside the window's content, and the emulated width: the page laid out `width` CSS pixels
 * wide and drawn at `scale`, so a phone's 375 px page fits a narrower panel, and a zoomed window
 * still shows 375 px.
 */
export function previewLayout(rect: NativeRect, width: number | null, zoom: number, content: { width: number; height: number }): { bounds: NativeRect; emulation: Emulation | null } | null {
  const z = zoom > 0 && Number.isFinite(zoom) ? zoom : 1;
  const x0 = Math.max(0, Math.round(rect.x * z));
  const y0 = Math.max(0, Math.round(rect.y * z));
  const x1 = Math.min(content.width, Math.round((rect.x + rect.width) * z));
  const y1 = Math.min(content.height, Math.round((rect.y + rect.height) * z));
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  const bounds = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  if (!width) return { bounds, emulation: null };
  const scale = Math.max(0.1, Math.min(4, bounds.width / width));
  return { bounds, emulation: { width, height: Math.max(1, Math.round(bounds.height / scale)), scale } };
}

/** The window page's rectangle of a place the panel frame reported: offset by the frame's own place and cut to it. */
export function inFrame(rect: NativeRect, frame: NativeRect): NativeRect | null {
  const x0 = Math.max(frame.x, frame.x + rect.x);
  const y0 = Math.max(frame.y, frame.y + rect.y);
  const x1 = Math.min(frame.x + frame.width, frame.x + rect.x + rect.width);
  const y1 = Math.min(frame.y + frame.height, frame.y + rect.y + rect.height);
  return x1 - x0 >= 1 && y1 - y0 >= 1 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

/** Views kept at once across the window; past that the one shown longest ago closes (never the one in front). */
export const MAX_VIEWS = 3;

/** The keys to close so at most `max` stay: least recently shown first, never `keep`. */
export function evict(lastShown: ReadonlyMap<string, number>, keep: string | null, max = MAX_VIEWS): string[] {
  const order = [...lastShown.entries()].filter(([k]) => k !== keep).sort((a, b) => a[1] - b[1]);
  const over = lastShown.size - max;
  return over > 0 ? order.slice(0, over).map(([k]) => k) : [];
}

// ---------------------------------------------------------------- picking

/**
 * One pick per press: `press` starts one and gives its number, `take` accepts the answer of that
 * press only, once (then the gate is closed again), and `cancel` closes it. An answer that comes
 * without a press, for an older press, or a second time is dropped, so nothing the page does can
 * fill the composer by itself.
 */
export class PickGate {
  private n = 0;
  private open: number | null = null;
  get picking(): boolean {
    return this.open !== null;
  }
  press(): number {
    this.open = ++this.n;
    return this.open;
  }
  take(id: number): boolean {
    if (this.open === null || id !== this.open) return false;
    this.open = null;
    return true;
  }
  cancel(): boolean {
    const was = this.open !== null;
    this.open = null;
    return was;
  }
}

/** The capture of a picked element: its box (the page's CSS pixels) at the view's scale, cut to the view. Null when nothing of it is in view. */
export function elementShot(box: { x: number; y: number; w: number; h: number }, scale: number, view: { width: number; height: number }): NativeRect | null {
  const s = scale > 0 && Number.isFinite(scale) ? scale : 1;
  const x0 = Math.max(0, Math.floor(box.x * s));
  const y0 = Math.max(0, Math.floor(box.y * s));
  const x1 = Math.min(view.width, Math.ceil((box.x + box.w) * s));
  const y1 = Math.min(view.height, Math.ceil((box.y + box.h) * s));
  return x1 - x0 >= 1 && y1 - y0 >= 1 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

// ---------------------------------------------------------------- the console

/** A console message as Electron reports it (`console-message`): errors and warnings only. */
export function consoleLog(d: { level: string; message: string; sourceId?: string; lineNumber?: number }, at: number): NativeLog | null {
  const kind: LogKind | null = d.level === "error" ? "error" : d.level === "warning" ? "warning" : null;
  if (!kind) return null;
  const source = d.sourceId ? `${d.sourceId}${d.lineNumber ? `:${d.lineNumber}` : ""}` : "";
  return cleanLog({ kind, text: d.message, source, at });
}

/** An address as a log line shows it: without credentials or secret-looking parameters; another scheme without its query. */
const shownUrl = (url: string): string => cleanUrl(url) || url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1").replace(/[?#].*$/s, "").slice(0, 300);

/** Errors a page's requests end with that say nothing about the page (a navigation that replaced another, a request the preview itself refused). */
const QUIET_ERRORS = new Set(["net::ERR_ABORTED", "net::ERR_BLOCKED_BY_CLIENT"]);

/** A request that failed (a network error) or answered 4xx/5xx, as a log line; null for one worth nothing. */
export function requestLog(d: { url: string; method: string; statusCode?: number; error?: string; resourceType?: string }, at: number): NativeLog | null {
  if (d.error) {
    if (QUIET_ERRORS.has(d.error)) return null;
    return cleanLog({ kind: "request", text: `${d.error.replace(/^net::/, "")} ${shownUrl(d.url)}`, source: "", method: d.method, at });
  }
  if (typeof d.statusCode !== "number" || d.statusCode < 400) return null;
  return cleanLog({ kind: "request", text: shownUrl(d.url), source: "", status: d.statusCode, method: d.method, at });
}

/** A request the preview refused, as a line the person sees (and may hand on). */
export function refusedLog(url: string, why: "scheme" | "space" | "loopback", at: number): NativeLog | null {
  const words = { scheme: "refused by the preview: only http(s) pages are shown", space: "refused by the preview: the Space's own address", loopback: "refused by the preview: this computer's loopback, not typed here" }[why];
  return cleanLog({ kind: "request", text: `${words}: ${shownUrl(url)}`, source: "", at });
}
