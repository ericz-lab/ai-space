/**
 * The script a menu command runs in a Space's panel frame (src/main/index.ts `runPanel`), using
 * only what the panel itself answers to (src/web/App.tsx, docs/panel.md#panel-links):
 *
 * - a window by its fragment (`#chat`, the links into the panel such as `#inbox`), which the panel reads
 *   on `hashchange` and then clears; with `front`, over the screens (the library is left first);
 * - a page by its fragment: `#library`, `#screen=<n>` (1 is home), `#screen` (the screen shown last,
 *   leaving the library), `#new-screen`;
 * - a key as the person would press it on the page (Mod+K focuses the command box; ArrowLeft and
 *   ArrowRight move one page of the row, the library left of home, as the panel's own arrows do).
 *
 * Pure: the text is built here and run with `WebFrameMain.executeJavaScript`.
 */
import type { PanelCommand } from "./ctx.ts";
import type { Platform } from "../shared/platform.ts";

const key = (k: string, mod: boolean, platform: Platform) =>
  `document.dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(k)},bubbles:true,cancelable:true${mod ? (platform === "darwin" ? ",metaKey:true" : ",ctrlKey:true") : ""}}));`;

/** An arrow pressed on the page, out of any field that has the focus (the panel ignores arrows typed in one). */
const arrow = (k: "ArrowLeft" | "ArrowRight") =>
  `(()=>{const a=document.activeElement;if(a&&a!==document.body&&a.blur)a.blur();document.dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(k)},bubbles:true,cancelable:true}));})()`;

/** The fragment of a page command. */
export function pageHash(cmd: Extract<PanelCommand, { page: string } | { screen: number }>): string | null {
  if ("screen" in cmd) return Number.isInteger(cmd.screen) && cmd.screen >= 1 && cmd.screen <= 999 ? `screen=${cmd.screen}` : null;
  switch (cmd.page) {
    case "library":
      return "library";
    case "home":
      return "screen=1";
    case "screens":
      return "screen";
    case "new-screen":
      return "new-screen";
    default:
      return null;
  }
}

/**
 * The fragment a command is in the new shell (docs/unified-shell.md), which has no screens: the
 * library is All, and a page of the row is just the shell as it was left.
 */
export function shellHash(cmd: PanelCommand): string | null {
  if ("hash" in cmd) return cmd.hash.replace(/^#/, "");
  return "page" in cmd && cmd.page === "library" ? "library" : null;
}

export function panelScript(cmd: PanelCommand, platform: Platform): string {
  if ("key" in cmd) return `(()=>{${key(cmd.key, !!cmd.mod, platform)}})()`;
  if (!("hash" in cmd) && "page" in cmd && (cmd.page === "previous" || cmd.page === "next")) return arrow(cmd.page === "previous" ? "ArrowLeft" : "ArrowRight");
  const h = ("hash" in cmd ? cmd.hash : (pageHash(cmd) ?? "")).replace(/^#/, "");
  // The same fragment twice in a row fires no hashchange: clear it first (the panel clears it after reading anyway).
  const set = `const set=(h)=>{if(location.hash===h){history.replaceState(history.state,"",location.pathname+location.search);}location.hash=h;};`;
  // From the library, the screen shown last first (`#screen`); the window's fragment a moment later,
  // as a second fragment set at once would be read in its place.
  if ("hash" in cmd && cmd.front) return `(()=>{${set}const h=${JSON.stringify(`#${h}`)};if(document.documentElement.dataset.panelPage==="library"){set("#screen");setTimeout(()=>set(h),80);}else set(h);})()`;
  return `(()=>{${set}set(${JSON.stringify(`#${h}`)});})()`;
}
