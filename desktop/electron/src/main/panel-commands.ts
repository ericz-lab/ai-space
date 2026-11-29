/**
 * The script a menu command runs in a Space's panel frame (src/main/index.ts `runPanel`), using
 * only what the panel itself answers to (src/web/App.tsx, docs/panel.md#panel-links):
 *
 * - a window by its fragment (`#inbox`, `#terminal`, `#settings`, `#chat`), which the panel reads
 *   on `hashchange` and then clears;
 * - a key as the person would press it on the page (Mod+K focuses the command box; ArrowLeft and
 *   ArrowRight move one screen);
 * - a page: the library is the leftmost (Escape there leaves it for home), home the first screen.
 *
 * Pure: the text is built here and run with `WebFrameMain.executeJavaScript`.
 */
import type { PanelCommand } from "./ctx.ts";
import type { Platform } from "../shared/platform.ts";

/** Presses enough to reach the leftmost page from anywhere (the panel has at most this many screens). */
export const MAX_PAGES = 24;

const key = (k: string, mod: boolean, platform: Platform) =>
  `document.dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(k)},bubbles:true,cancelable:true${mod ? (platform === "darwin" ? ",metaKey:true" : ",ctrlKey:true") : ""}}));`;

/** Keys pressed one after another, spaced out so the panel's own state updates between them. */
const presses = (steps: [string, number][]) =>
  `(async()=>{const a=document.activeElement;if(a&&a!==document.body&&a.blur)a.blur();for(const [k,n] of ${JSON.stringify(steps)}){for(let i=0;i<n;i++){document.dispatchEvent(new KeyboardEvent("keydown",{key:k,bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,16));}}})()`;

export function panelScript(cmd: PanelCommand, platform: Platform): string {
  if ("hash" in cmd) {
    const h = cmd.hash.replace(/^#/, "");
    // The same fragment twice in a row fires no hashchange: clear it first (the panel clears it after reading anyway).
    return `(()=>{const h=${JSON.stringify(`#${h}`)};if(location.hash===h){history.replaceState(history.state,"",location.pathname+location.search);}location.hash=h;})()`;
  }
  if ("key" in cmd) return `(()=>{${key(cmd.key, !!cmd.mod, platform)}})()`;
  switch (cmd.page) {
    case "previous":
      return presses([["ArrowLeft", 1]]);
    case "next":
      return presses([["ArrowRight", 1]]);
    case "library":
      return presses([["ArrowLeft", MAX_PAGES]]);
    case "home":
      // Left to the library (the leftmost page), then one right: the first screen.
      return presses([["ArrowLeft", MAX_PAGES], ["ArrowRight", 1]]);
  }
}
