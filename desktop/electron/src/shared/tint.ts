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
 * The look at a page for its colour, as a function declaration the scripts below call: the
 * `theme-color` meta that applies (its `media` matched, the first one wins, as browsers do), and the
 * computed `background-color` of `body`, else of the root element; each drawn on a 1×1 canvas and
 * read back, so any CSS colour (a name, `oklch()`) answers as `rgb(r, g, b)` and anything not fully
 * opaque as null. When that background is fading (a CSS transition of `background-color` running on
 * the element), it answers the colour the fade ends on and, third, the fade's rest as
 * `[ms, easing]`, so the bar fades with the page instead of jumping to its first frame. Answers
 * `[meta, background, fade]`; never throws.
 */
const LOOK = `function look() { try {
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
  const fading = (e) => { try {
    for (const a of e.getAnimations ? e.getAnimations() : []) {
      if (a.transitionProperty !== "background-color" || a.playState !== "running" || !a.effect) continue;
      const k = a.effect.getKeyframes();
      const to = k.length ? rgb(k[k.length - 1].backgroundColor) : null;
      const ms = a.effect.getComputedTiming().endTime - (Number(a.currentTime) || 0);
      // A CSS transition's timing function is the effect's easing (its keyframes' are linear).
      const t = a.effect.getTiming().easing;
      const ease = t && t !== "linear" ? t : (k[0] && k[0].easing) || t || "";
      if (to && ms > 0) return [to, [Math.round(ms), String(ease)]];
    }
  } catch {} return null; };
  const bg = (e) => {
    const c = e ? rgb(getComputedStyle(e).backgroundColor) : null;
    if (!c) return null;
    const f = fading(e);
    return f || [c, null];
  };
  const page = bg(document.body) || bg(document.documentElement) || [null, null];
  return [meta, page[0], page[1]];
} catch { return [null, null, null]; } }`;

/** The script that looks at a page for its colour (`LOOK`): answers `[meta, background, fade]`; never throws. */
export const TINT_PROBE_SCRIPT = `(() => { ${LOOK}; return look(); })()`;

/**
 * The script that waits for a page to change its colours by itself, with no navigation (an app's own
 * light/dark switch setting `data-theme` or a class on `<html>`): an expression answering a Promise
 * that resolves with a look at the page (`LOOK`'s `[meta, background, fade]`) the next time its
 * colours may have changed, which is any attribute of the root element or of `body` (class,
 * data-theme, style…), the root gaining or losing a child (`body` arriving), in `head` a
 * `theme-color` meta or a `style` / `link` element added, removed or changed, or the system's
 * `prefers-color-scheme` turning. The look is taken in the page's next animation frame, after the
 * page's own code for the change has run and before that frame is painted, so the bar is told the
 * colour the page is about to show (a page that draws no frames, a tab behind another, is looked at
 * 100 ms later instead). One watch per document, kept on a private global: arming again resolves the
 * earlier one `false` and replaces it, so observers never stack; each watch disconnects once it sees
 * a change, so a page that keeps mutating costs nothing between watches. Never throws (a failure
 * answers `false`); with no `body` yet only the root is watched.
 */
export const TINT_WATCH_SCRIPT = `(() => { try {
  ${LOOK}
  const K = Symbol.for("ai-space.tint-watch");
  const before = window[K];
  if (before && typeof before.stop === "function") before.stop(false);
  return new Promise((resolve) => { try {
    let done = false;
    let seen = false;
    const root = document.documentElement;
    const body = document.body;
    const head = document.head;
    const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    const tag = (n) => !!n && n.nodeType === 1 && (n.localName === "style" || n.localName === "link" || (n.localName === "meta" && /^theme-color$/i.test(n.getAttribute("name") || "")));
    const counts = (r) => {
      if (r.target === root || r.target === body) return true;
      if (tag(r.target) || (r.target && tag(r.target.parentNode))) return true;
      for (const n of r.addedNodes || []) if (tag(n)) return true;
      for (const n of r.removedNodes || []) if (tag(n)) return true;
      return false;
    };
    const mo = new MutationObserver((records) => { for (const r of records) if (counts(r)) return changed(); });
    const onScheme = () => changed();
    const me = { stop: (v) => stop(v) };
    function quiet() {
      try { mo.disconnect(); } catch {}
      try { if (mq) mq.removeEventListener("change", onScheme); } catch {}
    }
    function stop(v) {
      if (done) return;
      done = true;
      quiet();
      if (window[K] === me) delete window[K];
      resolve(v);
    }
    function changed() {
      if (done || seen) return;
      seen = true;
      quiet();
      let ran = false;
      const go = () => { if (ran) return; ran = true; stop(look()); };
      try { requestAnimationFrame(go); } catch {}
      setTimeout(go, 100);
    }
    window[K] = me;
    if (root) mo.observe(root, { attributes: true, childList: true });
    if (body) mo.observe(body, { attributes: true });
    if (head) mo.observe(head, { childList: true, subtree: true, attributes: true, characterData: true });
    if (mq) mq.addEventListener("change", onScheme);
  } catch { resolve(false); } });
} catch { return false; } })()`;

/** A fade the bar copies: how long it has left (ms) and its CSS easing. */
export type TintFade = { ms: number; ease: string };

/** The longest fade the bar copies; a longer one is cut to it. */
const FADE_MAX_MS = 2000;
/** Easings the bar takes from a page as they are (anything else fades with `ease`). */
const EASE = /^(ease|ease-in|ease-out|ease-in-out|linear|cubic-bezier\(\s*-?[\d.]+\s*,\s*-?[\d.]+\s*,\s*-?[\d.]+\s*,\s*-?[\d.]+\s*\))$/;

/** What a look answered, as `{ meta, page, fade }`: colours (`#rrggbb` or null each), and the page's fade or null. */
export function readTintProbe(answer: unknown): { meta: string | null; page: string | null; fade: TintFade | null } {
  if (!Array.isArray(answer)) return { meta: null, page: null, fade: null };
  return { meta: parseTint(answer[0]), page: parseTint(answer[1]), fade: readFade(answer[2]) };
}

function readFade(v: unknown): TintFade | null {
  if (!Array.isArray(v) || typeof v[0] !== "number" || !Number.isFinite(v[0]) || v[0] < 1) return null;
  const ease = typeof v[1] === "string" && EASE.test(v[1].trim()) ? v[1].trim() : "ease";
  return { ms: Math.min(Math.round(v[0]), FADE_MAX_MS), ease };
}

/**
 * The bar's colour for what the window shows: the tab in front when it is an app's tab (not the
 * Panel, not a built-in's page, not the sign-in view) with no load problem and a colour; else null
 * (the bar keeps the panel's own colour).
 */
export function barTint(route: string, tabs: TabView[]): { color: string; tone: TintTone; fade?: TintFade } | null {
  if (!route.startsWith("/app/")) return null;
  const id = decodeURIComponent(route.slice(5));
  const tab = tabs.find((t) => t.id === id);
  if (!tab || tab.page || tab.problem || !tab.tint) return null;
  const color = parseTint(tab.tint);
  if (!color) return null;
  return { color, tone: tintTone(color), ...(tab.tintFade ? { fade: tab.tintFade } : {}) };
}
