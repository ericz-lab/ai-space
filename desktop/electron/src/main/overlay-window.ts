/**
 * The window of a desktop ornament (the floating ball, the desk pet: src/shared/overlay.ts says
 * what each system allows): transparent, frameless, always on top at the floating level, on every
 * workspace and over full-screen apps where the system allows it, never focused, out of the Dock,
 * the taskbar and Alt+Tab. Its page is the client's own (`aispace-ui://shell/<page>`), with the
 * overlay preload (src/preload/overlay.ts) and nothing else: no navigation, no popups, no
 * webviews. Its calls are answered on its own `webContents.ipc`, so no other page reaches them.
 */
import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { join } from "node:path";
import { type OverlaySupport, overlayWindowKind, passThroughBy, type Rect } from "../shared/overlay.ts";
import type { Platform } from "../shared/platform.ts";
import { SHELL_ORIGIN } from "../shared/scheme.ts";

export type OverlayOptions = {
  distDir: string;
  /** `ball.html` or `pet.html`, beside the shell's page. */
  page: string;
  query?: Record<string, string>;
  bounds: Rect;
  platform: Platform;
  support: OverlaySupport;
  /** A screenshot run: drawn at full opacity into a window nobody sees (as the main window's). */
  quiet: boolean;
  devTools: boolean;
};

export function createOverlay(o: OverlayOptions): BrowserWindow {
  const kind = overlayWindowKind(o.platform);
  const win = new BrowserWindow({
    ...o.bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    closable: true,
    alwaysOnTop: true,
    acceptFirstMouse: true,
    roundedCorners: false,
    thickFrame: false,
    enableLargerThanScreen: true,
    paintWhenInitiallyHidden: true,
    title: "",
    ...kind,
    webPreferences: {
      preload: join(o.distDir, "overlay-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: false,
      devTools: o.devTools,
    },
  });
  // The floating level: over normal windows, under the menus and the screen saver.
  win.setAlwaysOnTop(true, "floating");
  // macOS: on every Space and beside full-screen apps (fullScreenAuxiliary), without turning the
  // app into a UI element for a moment (which hides its Dock icon). Elsewhere: every workspace
  // where the window manager does that.
  if (o.platform === "darwin") win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  else win.setVisibleOnAllWorkspaces(true);
  if (o.platform === "darwin") win.setHiddenInMissionControl(true);
  const wc = win.webContents;
  const url = `${SHELL_ORIGIN}/${o.page}?${new URLSearchParams({ platform: o.platform, ...o.query }).toString()}`;
  wc.on("will-navigate", (e) => e.preventDefault());
  wc.on("will-redirect", (e) => e.preventDefault());
  wc.on("will-frame-navigate", (e) => {
    if (!e.isMainFrame) e.preventDefault();
  });
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-attach-webview", (e) => e.preventDefault());
  if (process.env.AI_SPACE_CONSOLE === "1") wc.on("console-message", (e) => console.error(`[${o.page}] ${e.level}: ${e.message}`));
  void win.loadURL(url);
  return win;
}

/** Windows of a screenshot run: invisible, and every click goes through whatever the page says. */
const invisible = new WeakSet<BrowserWindow>();

/** Shows the window without taking the keyboard from the app in front; a screenshot run's stays invisible and lets every click through. */
export function showOverlay(win: BrowserWindow, quiet: boolean): void {
  if (quiet) {
    invisible.add(win);
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
  }
  const asked = win.getBounds();
  win.showInactive();
  // Some window managers drop the level on show.
  win.setAlwaysOnTop(true, "floating");
  // And some place a new window themselves once it is mapped (weston's XWayland centres it): its own place again.
  if (process.platform === "linux") holdPlace(win, asked);
}

/** Linux: the window's place again while the window manager may still move a newly mapped window (looked at for 1.5 s). */
export function holdPlace(win: BrowserWindow, asked: { x: number; y: number; width: number; height: number }): void {
  for (const ms of [100, 300, 700, 1500])
    setTimeout(() => {
      if (win.isDestroyed()) return;
      const now = win.getBounds();
      // Moved since by the ornament itself (a drag, the dial): that place is its own.
      if (now.width !== asked.width || now.height !== asked.height) return;
      if (now.x !== asked.x || now.y !== asked.y) win.setBounds(asked);
    }, ms);
}

/**
 * Where nothing is drawn, clicks go to what is under the window: on macOS and Windows the page
 * hit-tests the forwarded moves and says whether to let them through; on Linux the window's input
 * shape is set to what it draws.
 */
export function passThrough(win: BrowserWindow, platform: Platform, through: boolean): void {
  if (win.isDestroyed() || invisible.has(win) || passThroughBy(platform) !== "forward") return;
  win.setIgnoreMouseEvents(through, { forward: true });
}

export function setInputShape(win: BrowserWindow, platform: Platform, rects: Rect[]): void {
  if (win.isDestroyed() || invisible.has(win) || passThroughBy(platform) !== "shape") return;
  try {
    win.setShape(rects.map((r) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) })));
  } catch {}
}

/** A call of the window's own page (its webContents only). */
export function onCall(win: BrowserWindow, channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  win.webContents.ipc.handle(channel, async (e, ...args) => {
    try {
      return await fn(e, ...args);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

/** A message of the window's own page that needs no answer (the hit test's, many a second). */
export function onMessage(win: BrowserWindow, channel: string, fn: (e: IpcMainEvent, ...args: unknown[]) => void): void {
  win.webContents.ipc.on(channel, (e, ...args) => {
    try {
      fn(e, ...args);
    } catch {}
  });
}
