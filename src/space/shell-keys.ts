import type { letterOf } from "./letter-key.ts";

/** The shell's own shortcuts, passed on from a page in a frame: ⌘K the search, ⌘B the rail (Ctrl elsewhere). */
export const SHELL_KEYS = ["k", "b"] as const;
export type ShellKey = (typeof SHELL_KEYS)[number];

/**
 * In a frame of the shell's, whose keys the shell does not hear: tells it of its shortcuts, and of no other key. The
 * page comes first: a key it handled or stopped stays its own, as do bold in an editor and a Mac's Ctrl+K and Ctrl+B.
 * `tell` answers whether a shell is there. Sent as text into a component's frame (components/frame.ts), so it uses
 * nothing from this module.
 */
export function passShellKeys(tell: (key: ShellKey) => boolean, letter: typeof letterOf): void {
  const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
  const last = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !e.isTrusted || e.repeat || e.isComposing || e.keyCode === 229) return;
    if (e.altKey || e.shiftKey || !(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return;
    const k = letter(e);
    if (k !== "k" && k !== "b") return;
    const at = e.composedPath()[0];
    if (k === "b" && at instanceof HTMLElement && at.isContentEditable) return;
    if (tell(k)) e.preventDefault();
  };
  // Added again at the start of each press, it hears it after every listener of the page's.
  window.addEventListener("keydown", () => {
    window.removeEventListener("keydown", last);
    window.addEventListener("keydown", last);
  }, true);
}
