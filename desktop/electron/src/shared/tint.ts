/**
 * The bar's colour from the app in front, as Safari's tab bar and Android Chrome follow a page's
 * `theme-color` (docs/electron-desktop.md#the-bar-follows-the-app): the page's
 * `<meta name="theme-color">` (Electron's `did-change-theme-color`, or the look below), else the
 * page's own background (the computed `background-color` of `body`, else of the root element).
 * src/main/views.ts reads them per app tab; the bar (src/renderer/shell/TopBar.tsx) takes the
 * colour and a light or dark foreground. Pure.
 */
import type { TabView } from "./state.ts";

export type TintTone = "light" | "dark";

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC = /^rgba?\(\s*([^)]*)\)$/i;

/**
 * A colour as `#rrggbb` (lowercase), or null: hex of 3, 6 or 8 digits, `rgb()` / `rgba()` with
 * commas or spaces (`rgb(1 2 3 / 0.5)`), numbers or percentages. Anything not fully opaque, or not
 * understood (named colours included: the page's look answers `rgb(...)` for them anyway), is null.
 */
export function parseTint(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  const hex = HEX.exec(s);
  if (hex) {
    let h = hex[1]!.toLowerCase();
    if (h.length === 3) h = [...h].map((c) => c + c).join("");
    if (h.length === 8) {
      if (h.slice(6) !== "ff") return null;
      h = h.slice(0, 6);
    }
    return `#${h}`;
  }
  const fn = FUNC.exec(s);
  if (!fn) return null;
  const body = fn[1]!.trim();
  let parts: string[];
  let alpha: string | undefined;
  if (body.includes(",")) {
    parts = body.split(",").map((p) => p.trim());
    if (parts.length === 4) alpha = parts.pop();
  } else {
    const [rgb, a, ...more] = body.split("/").map((p) => p.trim());
    if (more.length || !rgb) return null;
    parts = rgb.split(/\s+/);
    alpha = a;
  }
  if (parts.length !== 3) return null;
  if (alpha !== undefined) {
    const a = channel(alpha, 1);
    if (a === null || a < 1) return null;
  }
  const rgb = parts.map((p) => channel(p, 255));
  if (rgb.some((c) => c === null)) return null;
  return `#${(rgb as number[]).map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, "0")).join("")}`;
}

/** One channel: a number, or a percentage of `max`. */
function channel(p: string, max: number): number | null {
  const pct = /^(-?\d*\.?\d+)%$/.exec(p);
  if (pct) return (Number(pct[1]) / 100) * max;
  if (!/^-?\d*\.?\d+(e-?\d+)?$/i.test(p)) return null;
  const n = Number(p);
  return Number.isFinite(n) ? n : null;
}

/** WCAG relative luminance of `#rrggbb`. */
export function luminance(hex: string): number {
  const lin = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5);
}

/**
 * The bar's foreground on a colour: "light" (a light ground, dark text) when dark text has at least
 * the contrast white text would have (luminance above ~0.18), else "dark" (light text).
 */
export function tintTone(hex: string): TintTone {
  return luminance(hex) > 0.179 ? "light" : "dark";
}

/**
 * The script that looks at a page for its colour: the `theme-color` meta that applies (its `media`
 * matched, the first one wins, as browsers do), and the computed `background-color` of `body`,
 * else of the root element; each drawn on a 1×1 canvas and read back, so any CSS colour (a name,
 * `oklch()`) answers as `rgb(r, g, b)` and anything not fully opaque as null. Answers
 * `[meta, background]`; never throws.
 */
export const TINT_PROBE_SCRIPT = `(() => { try {
  const x = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgb = (c) => {
    if (!x || !c) return null;
    x.clearRect(0, 0, 1, 1);
    x.fillStyle = "rgba(0, 0, 0, 0)";
    x.fillStyle = c;
    x.fillRect(0, 0, 1, 1);
    const d = x.getImageData(0, 0, 1, 1).data;
    return d[3] === 255 ? "rgb(" + d[0] + ", " + d[1] + ", " + d[2] + ")" : null;
  };
  let meta = null;
  for (const m of document.querySelectorAll('meta[name="theme-color" i]')) {
    const media = m.getAttribute("media");
    if (media && !matchMedia(media).matches) continue;
    const c = (m.getAttribute("content") || "").trim();
    if (!c) continue;
    meta = rgb(c);
    break;
  }
  const bg = (e) => (e ? rgb(getComputedStyle(e).backgroundColor) : null);
  return [meta, bg(document.body) || bg(document.documentElement)];
} catch { return [null, null]; } })()`;

/**
 * The script that waits for a page to change its colours by itself, with no navigation (an app's own
 * light/dark switch setting `data-theme` or a class on `<html>`): an expression answering a Promise
 * that resolves `true` the next time the page's colours may have changed, which is any attribute of
 * the root element or of `body` (class, data-theme, style…), the root gaining or losing a child
 * (`body` arriving), in `head` a `theme-color` meta or a `style` / `link` element added, removed or
 * changed, or the system's `prefers-color-scheme` turning. One watch per document, kept on a private
 * global: arming again resolves the earlier one `false` and replaces it, so observers never stack;
 * each watch disconnects once it resolves, so a page that keeps mutating costs nothing between
 * watches. Never throws (a failure answers `false`); with no `body` yet only the root is watched.
 */
export const TINT_WATCH_SCRIPT = `(() => { try {
  const K = Symbol.for("ai-space.tint-watch");
  const before = window[K];
  if (before && typeof before.stop === "function") before.stop(false);
  return new Promise((resolve) => { try {
    let done = false;
    const root = document.documentElement;
    const body = document.body;
    const head = document.head;
    const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    const look = (n) => !!n && n.nodeType === 1 && (n.localName === "style" || n.localName === "link" || (n.localName === "meta" && /^theme-color$/i.test(n.getAttribute("name") || "")));
    const counts = (r) => {
      if (r.target === root || r.target === body) return true;
      if (look(r.target) || (r.target && look(r.target.parentNode))) return true;
      for (const n of r.addedNodes || []) if (look(n)) return true;
      for (const n of r.removedNodes || []) if (look(n)) return true;
      return false;
    };
    const mo = new MutationObserver((records) => { for (const r of records) if (counts(r)) return stop(true); });
    const onScheme = () => stop(true);
    const me = { stop: (v) => stop(v) };
    function stop(v) {
      if (done) return;
      done = true;
      try { mo.disconnect(); } catch {}
      try { if (mq) mq.removeEventListener("change", onScheme); } catch {}
      if (window[K] === me) delete window[K];
      resolve(v);
    }
    window[K] = me;
    if (root) mo.observe(root, { attributes: true, childList: true });
    if (body) mo.observe(body, { attributes: true });
    if (head) mo.observe(head, { childList: true, subtree: true, attributes: true, characterData: true });
    if (mq) mq.addEventListener("change", onScheme);
  } catch { resolve(false); } });
} catch { return false; } })()`;

/** What the look answered, as `{ meta, page }` colours (`#rrggbb` or null each). */
export function readTintProbe(answer: unknown): { meta: string | null; page: string | null } {
  if (!Array.isArray(answer)) return { meta: null, page: null };
  return { meta: parseTint(answer[0]), page: parseTint(answer[1]) };
}

/**
 * The bar's colour for what the window shows: the tab in front when it is an app's tab (not the
 * Panel, not a built-in's page, not the sign-in view) with no load problem and a colour; else null
 * (the bar keeps the panel's own colour).
 */
export function barTint(route: string, tabs: TabView[]): { color: string; tone: TintTone } | null {
  if (!route.startsWith("/app/")) return null;
  const id = decodeURIComponent(route.slice(5));
  const tab = tabs.find((t) => t.id === id);
  if (!tab || tab.page || tab.problem || !tab.tint) return null;
  const color = parseTint(tab.tint);
  return color ? { color, tone: tintTone(color) } : null;
}
