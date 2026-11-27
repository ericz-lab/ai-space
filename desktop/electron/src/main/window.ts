/**
 * The main window. macOS keeps its native traffic lights over a hidden title bar (the renderer
 * draws the centred name); Windows and Linux get a frameless window whose bar and controls the
 * renderer draws (home.html of the design). That is the only per-OS difference.
 *
 * Security: context isolation, no Node in the renderer, a sandboxed renderer, only the bundled
 * page is ever loaded (navigation and new windows are refused; http(s) links go to the system
 * browser), no permission is granted, no <webview>.
 */
import { BrowserWindow, nativeTheme, shell } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BRAND } from "../brand.ts";
import { safeExternalUrl } from "../shared/platform.ts";

/** The design's page backgrounds (ui.css `--bg`, and the light home's white). */
export const BG = { light: "#FFFFFF", dark: "#0B0B0C" };

export const rendererDir = (distDir: string) => join(distDir, "renderer");
export const rendererUrl = (distDir: string) => pathToFileURL(join(rendererDir(distDir), "index.html")).toString();

export function createMainWindow(distDir: string, opts: { width?: number; height?: number; hash?: string; devTools?: boolean; quiet?: boolean } = {}): BrowserWindow {
  const mac = process.platform === "darwin";
  const win = new BrowserWindow({
    width: opts.width ?? 1280,
    height: opts.height ?? 800,
    minWidth: 960,
    minHeight: 600,
    title: BRAND.name,
    show: false,
    // Hidden windows keep drawing, so a quiet run can capture them.
    paintWhenInitiallyHidden: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? BG.dark : BG.light,
    ...(mac ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 16, y: 15 } } : { frame: false }),
    webPreferences: {
      preload: join(distDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      // A quiet run's hidden window keeps its timers and frames (the page signals when it has drawn).
      backgroundThrottling: !opts.quiet,
      devTools: opts.devTools ?? false,
    },
  });

  const own = rendererUrl(distDir);
  const isOwn = (url: string) => url.split("#")[0] === own;
  win.webContents.on("will-navigate", (e, url) => {
    if (!isOwn(url)) e.preventDefault();
  });
  win.webContents.on("will-redirect", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    const safe = safeExternalUrl(url);
    if (safe) void shell.openExternal(safe);
    return { action: "deny" };
  });
  win.webContents.on("will-attach-webview", (e) => e.preventDefault());

  const onTheme = () => win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? BG.dark : BG.light);
  nativeTheme.on("updated", onTheme);
  win.on("closed", () => nativeTheme.off("updated", onTheme));

  // A screenshot or a developer drive never shows the window: it is drawn hidden (capturePage works on it).
  if (!opts.quiet) win.once("ready-to-show", () => win.show());
  void win.loadFile(join(rendererDir(distDir), "index.html"), { hash: opts.hash ?? "/" });
  return win;
}
