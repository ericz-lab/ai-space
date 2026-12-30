/**
 * The rules of the panel's one window shell (Window.tsx), without React or the DOM: which layer a
 * key goes to, what Escape does there, whether a click on the scrim closes, and where Tab moves the
 * focus inside a window. docs/design-guidelines.md, "Windows".
 */
import { imeKey } from "./ime-keys.ts";

/** An open window or dialog, in the order it opened. Dialogs stand above every window. */
export type Layer = { kind: "window" | "dialog"; order: number };

/** The layer that takes the keys: the newest dialog, else the newest window. */
export function topLayer<T extends Layer>(layers: readonly T[]): T | undefined {
  let top: T | undefined;
  for (const l of layers) {
    if (!top || rank(l) > rank(top)) top = l;
  }
  return top;
}
const rank = (l: Layer) => (l.kind === "dialog" ? 1e12 : 0) + l.order;

/** The parts of a key event Escape reads. */
export type KeyLike = { key: string; defaultPrevented: boolean; isComposing?: boolean; keyCode?: number };

/**
 * Whether the shell reacts to this key as Escape: not when something inside took it already (a menu
 * that closed on it), and not while an input method composes (the key ends the composition there).
 */
export const acceptsEscape = (e: KeyLike) => e.key === "Escape" && !e.defaultPrevented && !imeKey(e);

/**
 * What Escape does on the top layer, in order:
 * - a dialog cancels, unless it is busy (then nothing, and the window under it keeps it too);
 * - a window first takes a step back inside itself (`stepped`: its `onEscape` said it did: a
 *   sub-page, a detail page, a history list, a key sheet; or the key belongs to a terminal's shell
 *   or a remote machine);
 * - then it closes, except a window shown as a page (a tab of its own), which Escape never closes.
 */
export type EscapeOutcome = "cancel" | "stepped" | "close" | "none";
export function escapeOutcome(layer: { kind: "dialog"; cancellable: boolean } | { kind: "window"; page: boolean }, stepped: boolean): EscapeOutcome {
  if (layer.kind === "dialog") return layer.cancellable ? "cancel" : "none";
  if (stepped) return "stepped";
  return layer.page ? "none" : "close";
}

/**
 * Whether a click on the scrim closes: only a press that started on the scrim (a drag out of a
 * text field must not), never for a page, and never while the window guards something (unsaved
 * input, a live session, work under way).
 */
export const scrimCloses = (o: { pressedOnScrim: boolean; page: boolean; guarded: boolean }) => o.pressedOnScrim && !o.page && !o.guarded;

/**
 * Where Tab moves the focus among a window's `count` focusable elements, the focus being on the one
 * at `index` (-1: on none of them, the window's surface itself or outside it). A number is the
 * element to focus instead of the browser's own move; null leaves the move to the browser (it stays
 * inside). With nothing to focus the result is -1: keep the focus on the surface.
 */
export function cycleTarget(count: number, index: number, shift: boolean): number | null {
  if (count <= 0) return -1;
  if (index < 0) return shift ? count - 1 : 0;
  if (!shift && index >= count - 1) return 0;
  if (shift && index === 0) return count - 1;
  return null;
}

/** The sizes of a window (width × height), the same in every window of a size. */
export const WINDOW_SIZES = ["s", "m", "l", "xl"] as const;
export type WindowSize = (typeof WINDOW_SIZES)[number];

/** How long a closing window takes to leave (styles.css `--dur-exit`). */
export const EXIT_MS = 140;
