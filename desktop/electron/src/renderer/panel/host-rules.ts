/**
 * The rules of the panel's side of the window (host.ts), without the page: its saved light/dark
 * mode, and a two-finger swipe.
 */
export const STORAGE_KEY = "panel-appearance";
export const BOOT_KEY = "panel-appearance-boot";
export type Mode = "system" | "light" | "dark";
export const isMode = (m: unknown): m is Mode => m === "system" || m === "light" || m === "dark";

/** The mode the panel saved; "system" when it saved none (the panel's default). */
export function savedMode(storage: Pick<Storage, "getItem">): Mode {
  try {
    const m = (JSON.parse(storage.getItem(STORAGE_KEY) ?? "null") as { mode?: unknown } | null)?.mode;
    return isMode(m) ? m : "system";
  } catch {
    return "system";
  }
}

/**
 * Sets the saved mode of the panel's appearance, and of the record its page paints from before the
 * bundle runs, keeping everything else. False when there is nothing saved to change.
 */
export function writeMode(storage: Pick<Storage, "getItem" | "setItem">, mode: Mode): boolean {
  try {
    const prefs = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null") as Record<string, unknown> | null;
    if (!prefs || typeof prefs !== "object" || prefs.mode === mode) return false;
    storage.setItem(STORAGE_KEY, JSON.stringify({ ...prefs, mode }));
    const boot = JSON.parse(storage.getItem(BOOT_KEY) ?? "null") as Record<string, unknown> | null;
    if (boot && typeof boot === "object") storage.setItem(BOOT_KEY, JSON.stringify({ ...boot, mode }));
    return true;
  } catch {
    return false;
  }
}

/** How far, in px of scrolling, a sideways swipe goes before it turns a page. */
export const SWIPE_PX = 90;

/**
 * The swipe's rule, without the page: wheel deltas of one gesture add up; once their sideways part
 * passes SWIPE_PX, and is more than twice the vertical part, one page is turned, and no other until
 * the next gesture. A gesture starts with `start` (fingers down again, even while macOS still sends
 * the last swipe's momentum) or after a pause of `gap` ms, for input that does not say where it starts.
 */
export function swipeTracker(turn: (dir: -1 | 1) => void, gap = 260) {
  let x = 0;
  let y = 0;
  let last = 0;
  let done = false;
  return (dx: number, dy: number, at: number, start = false) => {
    if (start || at - last > gap) {
      x = 0;
      y = 0;
      done = false;
    }
    last = at;
    x += dx;
    y += dy;
    if (done || Math.abs(x) < SWIPE_PX || Math.abs(x) < 2 * Math.abs(y)) return;
    done = true;
    // Fingers moving left scroll the content right (a positive delta): the next page.
    turn(x > 0 ? 1 : -1);
  };
}

