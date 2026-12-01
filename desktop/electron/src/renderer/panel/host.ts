/**
 * The panel's side of the window it is shown in (docs/electron-desktop.md#the-panel-inside-the-window).
 * It runs before the panel's modules, in the panel's own page, and uses only what the panel already
 * has or says:
 *
 * - `data-panel-host="desktop"` on the root: the dock and its hint are not drawn, and the panel
 *   says on its root which page it shows (src/web/App.tsx `HOST_NAV`); the library stays left of
 *   home in the row, as in a browser.
 * - What the bar draws from: the built-in pages open in it and the one in front
 *   (`data-panel-pages`, `data-panel-front`: the bar's tabs of them), and the panel's look, its scheme and the tokens it paints on
 *   the root (src/web/theme.ts), posted to the window's page whenever they change. A light/dark mode
 *   the person picks in the panel's Settings goes with it (`mode`), once per change.
 * - `__aispaceDesktop.setMode(mode)`, which the main process calls when Settings › Appearance
 *   changes: the panel's saved mode becomes that one and the panel paints it at once (a `storage`
 *   event, as when another tab saves). A panel that saved no appearance follows the system's
 *   scheme, which is the client's already, and is left alone.
 * - Its language, once it is known, and each one the person picks after that (`lang`, once per
 *   change); `__aispaceDesktop.setLang(lang)` is the client's reaching it, the same way. One the
 *   client set is not reported back, so two changes close together cannot chase each other.
 * - A sideways two-finger swipe on a trackpad moves one page of the row, as the panel's arrows do
 *   (from home, the previous page is the library), for a panel whose row does not scroll by itself:
 *   one that does (src/web/Pager.tsx) says so on its root, `data-panel-swipe="own"`.
 *
 * The frame has no bridge: messages go to the window's page only (the shell's origin), which checks
 * they come from a panel frame of its own.
 */
import { SHELL_ORIGIN } from "../../shared/scheme.ts";
import { isLang, isMode, LANG_KEY, type Mode, type PanelLang, panelLang, STORAGE_KEY, savedMode, swipeTracker, writeLang, writeMode } from "./host-rules.ts";

const root = document.documentElement;
root.dataset.panelHost = "desktop";

/** The tokens the panel painted on the root (theme.ts `paint`). */
function tokens(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (let i = 0; i < root.style.length; i++) {
    const k = root.style.item(i);
    if (k.startsWith("--")) vars[k] = root.style.getPropertyValue(k).trim();
  }
  return vars;
}

let lastMode: Mode = savedMode(localStorage);
/** The language the client knows of: the last one reported, or the last one it set. */
let lastLang: PanelLang | null = null;
let lastSent = "";
/** The built-in pages open (src/web/App.tsx `data-panel-pages`), or null before the panel has said. */
function pages(): unknown {
  if (root.dataset.panelPages === undefined) return null;
  try {
    return JSON.parse(root.dataset.panelPages);
  } catch {
    return [];
  }
}

/** The panel's voice input language as it saved it (src/web/voice.ts): "" its language, "auto", or a code. */
function voiceLanguage(): string {
  try {
    return localStorage.getItem("panel-voice-language") ?? "";
  } catch {
    return "";
  }
}

function report(): void {
  if (window.parent === window) return;
  const mode = savedMode(localStorage);
  const changed = mode !== lastMode;
  lastMode = mode;
  const lang = panelLang(localStorage, root.lang);
  const langChanged = lang !== null && lang !== lastLang;
  if (langChanged) lastLang = lang;
  const msg = {
    type: "aispace-panel",
    // The built-in pages open in this document and the one in front (src/web/host-pages.ts): the bar's tabs.
    pages: pages(),
    // This document (a reload is another): its first word on its pages is not a close of the last one's.
    doc: performance.timeOrigin,
    front: root.dataset.panelFront ?? null,
    look: { scheme: root.dataset.theme === "dark" ? "dark" : "light", vars: tokens() },
    // Its language (when it changed) and voice input language (Settings › General): the client's follow them.
    ...(langChanged ? { lang } : {}),
    voiceLang: voiceLanguage(),
    ...(changed ? { mode } : {}),
  };
  const key = JSON.stringify(msg);
  // A change is always said, also when the last message happened to say the same one.
  if (key === lastSent && !changed && !langChanged) return;
  lastSent = key;
  window.parent.postMessage(msg, SHELL_ORIGIN);
}
let queued = false;
const soon = () => {
  if (queued) return;
  queued = true;
  setTimeout(() => {
    queued = false;
    report();
  }, 0);
};
new MutationObserver(soon).observe(root, { attributes: true, attributeFilter: ["lang", "style", "data-theme", "data-panel-pages", "data-panel-front"] });
// A mode picked while the scheme stays the same paints nothing new: the select's change says it.
document.addEventListener("change", soon, true);
document.addEventListener("click", soon, true);
window.addEventListener("load", soon);

declare global {
  interface Window {
    __aispaceDesktop?: { setMode(mode: string): void; setLang(lang: string): void };
  }
}
window.__aispaceDesktop = {
  setMode(mode) {
    if (!isMode(mode)) return;
    lastMode = mode;
    if (writeMode(localStorage, mode)) window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
    lastMode = savedMode(localStorage);
    soon();
  },
  setLang(lang) {
    if (!isLang(lang)) return;
    lastLang = lang;
    if (writeLang(localStorage, lang)) window.dispatchEvent(new StorageEvent("storage", { key: LANG_KEY }));
    soon();
  },
};

// ---- a two-finger swipe moves one screen

/** True when something under the pointer scrolls sideways itself (a wide table, a code block, the terminal). */
function scrollsSideways(el: Element | null): boolean {
  for (let n = el; n && n !== document.body && n !== root; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 1) {
      const o = getComputedStyle(n).overflowX;
      if (o === "auto" || o === "scroll") return true;
    }
  }
  return false;
}

const track = swipeTracker((dir) => document.dispatchEvent(new KeyboardEvent("keydown", { key: dir > 0 ? "ArrowRight" : "ArrowLeft", bubbles: true, cancelable: true })));
const onWheel = (e: WheelEvent) => {
  // The row scrolls by itself. Nothing may wait for this page then, so the listener goes.
  if (root.dataset.panelSwipe === "own") return document.removeEventListener("wheel", onWheel);
  // A part of the page took it; Chromium then leaves the gesture's later events cancelable too.
  if (e.defaultPrevented) return;
  // Wheel events carry no phase, but Chromium makes only the first one of a gesture cancelable,
  // none of its momentum. It can be a vertical one, so it counts before the checks below.
  if (e.cancelable) track(0, 0, e.timeStamp, true);
  // A pinch (ctrlKey), a vertical scroll, or a sideways one that a part of the page takes itself.
  if (e.ctrlKey || e.deltaX === 0 || scrollsSideways(e.target instanceof Element ? e.target : null)) return;
  // Over a window (settings, chat, the inbox) the panel takes no arrows either; it decides that.
  track(e.deltaX, e.deltaY, e.timeStamp);
};
// Never prevented, but not passive: for a passive listener no event is cancelable.
document.addEventListener("wheel", onWheel, { passive: false });
