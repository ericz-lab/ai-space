/**
 * The two desktop ornaments (the floating ball and the desk pet, docs/electron-desktop.md#on-the-desktop)
 * are small windows over every app: transparent, frameless, always on top, never taking the
 * keyboard, letting clicks through outside what they draw. What each system allows differs, and
 * that is decided here, without Electron:
 *
 * - macOS: a non-activating panel (`type: "panel"`) at the floating level, on every Space and over
 *   full-screen apps (`setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`); clicks
 *   pass through with `setIgnoreMouseEvents(true, { forward: true })`, toggled by the page's own
 *   hit test on the forwarded moves.
 * - Windows: a tool window (`type: "toolbar"`: not in the taskbar, not in Alt+Tab), not focusable,
 *   always on top; clicks pass through the same way.
 * - Linux on X11 (or XWayland: in a Wayland session the client starts itself with `--ozone-platform=x11`): kept above
 *   by the window manager; Electron cannot forward ignored mouse moves there, so the window's input
 *   shape (`setShape`) is cut to what it draws instead. A native Wayland window can neither keep
 *   itself above the others nor choose where it stands: the ornaments are not opened there, and
 *   Settings says so.
 */
import type { Platform } from "./platform.ts";

/** `full`: everything works; `xwayland`: X11 through XWayland (above normal windows, under full-screen ones); `wayland`: native Wayland, the ornaments cannot work; `none`: no display at all. */
export type OverlaySupport = "full" | "xwayland" | "wayland" | "none";

export const overlayUsable = (s: OverlaySupport) => s === "full" || s === "xwayland";

/**
 * What this system gives the ornaments. On Linux a Wayland session runs Electron natively on
 * Wayland unless it was started with `--ozone-platform=x11`, which src/main/linux/ozone.ts does
 * by itself wherever XWayland is there (src/shared/linux-session.ts); Electron 38 and later ignore
 * `ELECTRON_OZONE_PLATFORM_HINT`.
 */
export function overlaySupport(platform: Platform, env: Record<string, string | undefined>, argv: readonly string[]): OverlaySupport {
  if (platform !== "linux") return "full";
  const flag = argv.find((a) => a.startsWith("--ozone-platform="))?.slice("--ozone-platform=".length);
  const wayland = !!env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland";
  if (wayland) return flag === "x11" && env.DISPLAY ? "xwayland" : "wayland";
  return env.DISPLAY ? "full" : "none";
}

/** How clicks get through the parts of the window nothing is drawn on: forwarded moves and a hit test in the page, or the window's input shape. */
export const passThroughBy = (platform: Platform): "forward" | "shape" => (platform === "linux" ? "shape" : "forward");

/** The per-system part of an ornament's window (Electron's `BrowserWindowConstructorOptions` fields). */
export function overlayWindowKind(platform: Platform): { type?: "panel" | "toolbar"; skipTaskbar: boolean; focusable: boolean } {
  if (platform === "darwin") return { type: "panel", skipTaskbar: true, focusable: false };
  if (platform === "win32") return { type: "toolbar", skipTaskbar: true, focusable: false };
  return { skipTaskbar: true, focusable: false };
}

export type Rect = { x: number; y: number; width: number; height: number };

/**
 * A circle as the horizontal strips `setShape` takes (Linux), `step` pixels high each, every strip
 * as wide as the circle is at its middle, rounded outward so nothing drawn is cut.
 */
export function circleStrips(cx: number, cy: number, r: number, step = 4): Rect[] {
  const out: Rect[] = [];
  for (let y = Math.floor(cy - r); y < cy + r; y += step) {
    const mid = Math.min(Math.abs(y - cy), Math.abs(y + step - cy));
    const half = Math.sqrt(Math.max(0, r * r - mid * mid));
    const x = Math.floor(cx - half);
    out.push({ x, y, width: Math.ceil(cx + half) - x, height: step });
  }
  return out;
}

/** The overlay page's bridge (src/preload/overlay.ts): only `ball.*` and `pet.*` calls, answered by that window alone. */
export type OverlayBridge = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  on(event: string, fn: (payload: unknown) => void): () => void;
};

export const isOverlayChannel = (s: unknown): s is string => typeof s === "string" && s.length <= 48 && /^(ball|pet)\.[a-zA-Z]+$/.test(s);

/**
 * The floating ball's channels between its page (src/renderer/overlay/ball.tsx) and the main process
 * (src/main/features/floating-ball.ts): `state` and `shot` go to the page, the others come from it.
 * A value never changes alone: both sides use these names.
 */
export const BALL = {
  ready: "ball.ready",
  expand: "ball.expand",
  hidden: "ball.hidden",
  pass: "ball.pass",
  dragEnd: "ball.dragEnd",
  press: "ball.press",
  release: "ball.release",
  drop: "ball.drop",
  menu: "ball.menu",
  state: "ball.state",
  shot: "ball.shot",
} as const;

/** The desk pet's channels (src/renderer/overlay/pet.tsx, src/main/features/desk-pet.ts): `state` goes to the page, the others come from it. */
export const PET = {
  ready: "pet.ready",
  pass: "pet.pass",
  shape: "pet.shape",
  moved: "pet.moved",
  open: "pet.open",
  menu: "pet.menu",
  state: "pet.state",
} as const;

/**
 * A screenshot of an ornament (dev/ornament-shots.ts): `--ornament-shot=ball:<state>` or
 * `pet:<state>` and `--ornament-out=<file>`, given with `--screenshot` so the run is hidden. The
 * feature draws that state in its invisible window, saves the PNG and quits.
 */
export type OrnamentShot = { kind: "ball" | "pet"; state: string; out: string };

export function parseOrnamentShot(argv: readonly string[]): OrnamentShot | undefined {
  const v = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const m = /^(ball|pet):([a-z-]{1,32})$/.exec(v("ornament-shot") ?? "");
  const out = v("ornament-out");
  if (!m || !out || !argv.some((a) => a.startsWith("--screenshot="))) return undefined;
  return { kind: m[1] as "ball" | "pet", state: m[2]!, out };
}
