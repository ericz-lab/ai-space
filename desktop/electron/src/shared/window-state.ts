/**
 * Where the main window stood and how large it was, kept from one start to the next, and how far its
 * pages are zoomed by the View menu. Pure: src/main/window-memory.ts reads and writes the file and asks
 * the system for its displays.
 */
export type Rect = { x: number; y: number; width: number; height: number };

/** `bounds`: the window as it stands neither maximized nor full screen. */
export type WindowKept = { bounds: Rect; maximized: boolean; fullScreen: boolean };

/** The window's place at a start: without `x` and `y` the system puts it in the middle of the main display. */
export type WindowPlace = { width: number; height: number; x?: number; y?: number };

export const WINDOW_SIZE = { width: 1280, height: 820 };
export const WINDOW_MIN = { width: 820, height: 540 };

/** The file's text, or null for none and for anything that is no window. */
export function parseWindow(text: string | undefined | null): WindowKept | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "");
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const { bounds, maximized, fullScreen } = raw as Record<string, unknown>;
  if (!bounds || typeof bounds !== "object") return null;
  const { x, y, width, height } = bounds as Record<string, unknown>;
  const whole = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && Math.abs(v) < 100_000;
  if (!whole(x) || !whole(y) || !whole(width) || !whole(height) || width <= 0 || height <= 0) return null;
  return { bounds: { x, y, width, height }, maximized: maximized === true, fullScreen: fullScreen === true };
}

/** The window's top, by which a person moves it. */
const BAR = 40;
/** As much of the top as has to be on a display to take hold of it. */
const HOLD = { width: 120, height: 20 };

const shared = (a: Rect, b: Rect) => ({ width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x), height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) });

/**
 * Where a kept window opens on the displays there are now (`areas`: their work areas, the main one
 * first). It stands where it stood while a person can take hold of its top there; else (that display is
 * gone, or smaller now) it keeps its size, as far as the main display has room, and opens in its middle.
 */
export function placeWindow(kept: WindowKept | null, areas: readonly Rect[]): WindowPlace {
  if (!kept) return WINDOW_SIZE;
  const { bounds } = kept;
  const within = (area: Rect | undefined) => ({
    width: Math.max(WINDOW_MIN.width, Math.min(bounds.width, area?.width ?? bounds.width)),
    height: Math.max(WINDOW_MIN.height, Math.min(bounds.height, area?.height ?? bounds.height)),
  });
  const home = areas.find((area) => {
    const top = shared({ ...bounds, height: Math.min(BAR, bounds.height) }, area);
    return top.width >= HOLD.width && top.height >= HOLD.height;
  });
  return home ? { x: bounds.x, y: bounds.y, ...within(home) } : within(areas[0]);
}

/**
 * A window that counts as full screen and stands partly outside its display is not in full screen: macOS
 * moves no window that is. It has come to stand on a desktop, still drawn without the window's buttons.
 */
export const strayedFromFullScreen = (window: Rect, display: Rect): boolean =>
  window.x < display.x || window.y < display.y || window.x + window.width > display.x + display.width || window.y + window.height > display.y + display.height;

/** The zoom level (Chromium's: each step of 1 is 20 %) after Zoom In (1), Zoom Out (-1) or Actual Size (0): half a step at a time, between about 50 % and 300 %. */
export const zoomLevel = (now: number, by: -1 | 0 | 1): number => (by === 0 ? 0 : Math.max(-4, Math.min(6, Math.round(now * 2 + by) / 2)));
