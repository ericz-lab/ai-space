/**
 * The panel's side of the window it is shown in (docs/electron-desktop.md#the-panel-inside-the-window).
 * It runs before the panel's modules, in the panel's own page, and uses only what the panel already
 * has or says:
 *
 * - `data-panel-host="desktop"` on the root: the library leaves the row of screens, the dock and
 *   its hint are not drawn (src/web/App.tsx `HOST_NAV`); the bar has the library and the screens.
 * - What the bar draws from: the page shown (`data-panel-page`, `data-panel-screens`, which the
 *   panel sets under that attribute), the built-in pages open in it and the one in front
 *   (`data-panel-pages`, `data-panel-front`: the bar's tabs of them), and the panel's look, its scheme and the tokens it paints on
 *   the root (src/web/theme.ts), posted to the window's page whenever they change. A light/dark mode
 *   the person picks in the panel's Settings goes with it (`mode`), once per change.
 * - `__aispaceDesktop.setMode(mode)`, which the main process calls when Settings › Appearance
 *   changes: the panel's saved mode becomes that one and the panel paints it at once (a `storage`
 *   event, as when another tab saves). A panel that saved no appearance follows the system's
 *   scheme, which is the client's already, and is left alone.
 * - A sideways two-finger swipe on a trackpad moves one screen, as the panel's arrows do.
 *
 * The frame has no bridge: messages go to the window's page only (the shell's origin), which checks
 * they come from a panel frame of its own.
 */
import { SHELL_ORIGIN } from "../../shared/scheme.ts";
import { isMode, type Mode, STORAGE_KEY, savedMode, swipeTracker, writeMode } from "./host-rules.ts";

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
let lastSent = "";
/** What each screen holds (src/web/host-preview.ts), as the panel wrote it on its root. */
function preview(): unknown {
  try {
    return JSON.parse(root.dataset.panelPreview ?? "null");
  } catch {
    return null;
  }
}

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
  const msg = {
    type: "aispace-panel",
    page: root.dataset.panelPage ?? null,
    screens: Number(root.dataset.panelScreens ?? 0),
    preview: preview(),
    // The built-in pages open in this document and the one in front (src/web/host-pages.ts): the bar's tabs.
    pages: pages(),
    // This document (a reload is another): its first word on its pages is not a close of the last one's.
    doc: performance.timeOrigin,
    front: root.dataset.panelFront ?? null,
    look: { scheme: root.dataset.theme === "dark" ? "dark" : "light", vars: tokens() },
    // Its language and voice input language (Settings › General): the client's follow them.
    lang: /^zh/i.test(root.lang) ? "zh" : "en",
    voiceLang: voiceLanguage(),
    ...(changed ? { mode } : {}),
  };
  const key = JSON.stringify(msg);
  if (key === lastSent) return;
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
new MutationObserver(soon).observe(root, { attributes: true, attributeFilter: ["style", "data-theme", "data-panel-page", "data-panel-screens", "data-panel-preview", "data-panel-pages", "data-panel-front"] });
// A mode picked while the scheme stays the same paints nothing new: the select's change says it.
document.addEventListener("change", soon, true);
document.addEventListener("click", soon, true);
window.addEventListener("load", soon);

declare global {
  interface Window {
    __aispaceDesktop?: { setMode(mode: string): void };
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
document.addEventListener(
  "wheel",
  (e) => {
    // A pinch (ctrlKey), a vertical scroll, or a sideways one that a part of the page takes itself.
    if (e.ctrlKey || e.deltaX === 0 || scrollsSideways(e.target instanceof Element ? e.target : null)) return;
    // Over a window (settings, chat, the inbox) the panel takes no arrows either; it decides that.
    track(e.deltaX, e.deltaY, e.timeStamp);
  },
  { passive: true },
);
