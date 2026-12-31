/**
 * The main window. macOS keeps its traffic lights over a hidden title bar; Windows and Linux get a
 * frameless window whose bar and controls the page draws. Security: context isolation, no Node in
 * the page, a sandboxed renderer, the preload only in the main frame, no <webview>, no permission
 * but the microphone for a Space's panel frame. The window loads the shell page only; its frames
 * may show a Space's panel (src/shared/scheme.ts) and nothing else of the web: any other navigation
 * is refused, and links and popups are routed by `openWindow` (an app's tab, or the browser).
 */
import { BrowserWindow, nativeTheme } from "electron";
import { join } from "node:path";
import { BRAND } from "../brand.ts";
import { WINDOW_MIN, WINDOW_SIZE, type WindowPlace } from "../shared/window-state.ts";
import { isShellUrl, SCHEME, SHELL_URL } from "../shared/scheme.ts";
import { linuxWindowIcon } from "./linux/window-icon.ts";
import { outOfSight } from "./out-of-sight.ts";

/** The panel's grounds (src/web/styles.css `--bg`). */
export const BG = { light: "#F6F7FB", dark: "#1C2030" };
export const background = () => (nativeTheme.shouldUseDarkColors ? BG.dark : BG.light);

export type WindowOptions = {
  distDir: string;
  place?: WindowPlace;
  /** A phone's window has whatever its screen leaves it, a keyboard over half of it too. */
  phone: boolean;
  devTools: boolean;
  quiet: boolean;
  /** A test run's window: made beside the displays (src/main/out-of-sight.ts). */
  apart: boolean;
  /** The platform the page draws (for screenshots of another system's bar). */
  drawn: "darwin" | "win32" | "linux";
  /** A link or a popup of the page or a panel frame: where it goes is the caller's. */
  openWindow: (url: string, frameUrl: string | undefined) => void;
};

export function createMainWindow(o: WindowOptions): BrowserWindow {
  const mac = process.platform === "darwin";
  const icon = linuxWindowIcon(process.platform, process.execPath);
  const place = o.place ?? WINDOW_SIZE;
  const win = new BrowserWindow({
    ...(icon ? { icon } : {}),
    ...place,
    ...(o.apart ? { ...outOfSight(place), enableLargerThanScreen: true } : {}),
    ...(o.phone ? {} : { minWidth: WINDOW_MIN.width, minHeight: WINDOW_MIN.height }),
    title: BRAND.name,
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: background(),
    ...(mac ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 16, y: 16 } } : { frame: false }),
    webPreferences: {
      preload: join(o.distDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      scrollBounce: true,
      // On a phone the Space's page covers this one, and Linux then draws it no more: it could not come forward with the sheet.
      backgroundThrottling: !o.quiet && !o.phone,
      devTools: o.devTools,
    },
  });
  const wc = win.webContents;
  wc.on("will-navigate", (e) => {
    if (!isShellUrl(e.url)) e.preventDefault();
  });
  // A panel frame stays on its own scheme (its pages, its windows by fragment); a link out of it is routed.
  wc.on("will-frame-navigate", (e) => {
    if (e.isMainFrame) return;
    if (e.url.startsWith(`${SCHEME}:`) || /^(about|data|blob):/i.test(e.url)) return;
    e.preventDefault();
    o.openWindow(e.url, e.frame?.url);
  });
  wc.on("will-redirect", (e) => {
    if (e.isMainFrame && !isShellUrl(e.url)) e.preventDefault();
  });
  wc.setWindowOpenHandler(({ url, referrer }) => {
    o.openWindow(url, referrer?.url);
    return { action: "deny" };
  });
  wc.on("will-attach-webview", (e) => e.preventDefault());

  const onTheme = () => win.setBackgroundColor(background());
  nativeTheme.on("updated", onTheme);
  win.on("closed", () => nativeTheme.off("updated", onTheme));

  void win.loadURL(`${SHELL_URL}?platform=${o.drawn}`);
  return win;
}
