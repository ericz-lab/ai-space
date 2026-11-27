/**
 * The desktop client's main process (docs/electron-desktop.md): one window, the Space connection,
 * the bridge. Bundled to dist/main.cjs by build.ts.
 *
 * Developer flags (also in a packaged build; they only change what this process shows):
 *   --route=<hash>         open on a page, e.g. --route=/all or --route=/thing/12
 *   --theme=light|dark     force the theme instead of the OS's
 *   --lang=zh|en           force the language instead of the OS's
 *   --size=<w>x<h>         the window's size
 *   --screenshot=<file>    draw the page, save a PNG of it there, quit
 *   --platform=win32|linux draw the page as on that system (the drawn title bar), for screenshots
 *   --devtools             allow the developer tools (View menu)
 * The Space: AI_SPACE_URL (+ AI_SPACE_TOKEN) instead of this machine's (src/main/connection.ts).
 */
import { app, BrowserWindow, Menu, nativeTheme, type MenuItemConstructorOptions } from "electron";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BRAND } from "../brand.ts";
import { IPC } from "../shared/ipc.ts";
import { registerIpc } from "./ipc.ts";
import { envSource, SpaceSession } from "./session.ts";
import { createMainWindow, rendererUrl } from "./window.ts";

app.setName(BRAND.name);

const flag = (name: string) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  return hit === undefined ? undefined : hit.includes("=") ? hit.slice(name.length + 3) : "";
};
const route = flag("route");
const theme = flag("theme") === "dark" ? "dark" : flag("theme") === "light" ? "light" : undefined;
const lang = flag("lang");
const size = /^(\d{3,4})x(\d{3,4})$/.exec(flag("size") ?? "");
const screenshot = flag("screenshot");
const platform = flag("platform") === "win32" ? "win32" : flag("platform") === "linux" ? "linux" : undefined;
const devTools = flag("devtools") !== undefined || !app.isPackaged;

if (theme) nativeTheme.themeSource = theme;

// The bundles' folder: <app>/dist (the package's `main` is dist/main.cjs).
const DIST = join(app.getAppPath(), "dist");

let win: BrowserWindow | null = null;
const session = new SpaceSession(envSource(), () => win?.webContents.send(IPC.changed));

const single = screenshot !== undefined || app.requestSingleInstanceLock();
if (!single) app.quit();

app.on("second-instance", () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

// Nothing the page could ask for is granted (camera, notifications, …). Phase 2's capsule asks for the microphone in its own window.
app.on("web-contents-created", (_e, contents) => {
  contents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  contents.session.setPermissionCheckHandler(() => false);
});

function menu(): void {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    { role: "appMenu" },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "reload" }, ...(devTools ? [{ role: "toggleDevTools" as const }] : []), { type: "separator" }, { role: "togglefullscreen" }] },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function open(): void {
  win = createMainWindow(DIST, {
    ...(size ? { width: Number(size[1]), height: Number(size[2]) } : {}),
    ...(route ? { hash: route } : {}),
    devTools,
  });
  const w = win;
  w.on("show", () => session.setWatching(true));
  w.on("hide", () => session.setWatching(false));
  w.on("minimize", () => session.setWatching(false));
  w.on("restore", () => session.setWatching(true));
  w.on("closed", () => {
    session.setWatching(false);
    if (win === w) win = null;
  });
}

let rendered: (() => void) | null = null;

async function takeScreenshot(file: string): Promise<void> {
  const w = win!;
  await new Promise<void>((res) => {
    const t = setTimeout(res, 10_000);
    rendered = () => {
      clearTimeout(t);
      res();
    };
  });
  await new Promise((res) => setTimeout(res, 1500));
  const image = await w.webContents.capturePage();
  await writeFile(file, image.toPNG());
  console.log(`[screenshot] ${file}`);
  app.exit(0);
}

app.whenReady().then(() => {
  menu();
  registerIpc({
    session,
    rendererUrl: rendererUrl(DIST),
    languages: () => (lang ? [lang] : app.getPreferredSystemLanguages()),
    ...(theme ? { theme } : {}),
    ...(platform ? { platform } : {}),
    onRendered: () => rendered?.(),
  });
  open();
  // Phase 2: register the capsule's global hotkey here (globalShortcut) and open src/main/capsule.ts.
  if (screenshot) void takeScreenshot(resolve(screenshot));
  app.on("activate", () => {
    if (!win) open();
  });
});

app.on("window-all-closed", () => {
  session.stop();
  if (process.platform !== "darwin") app.quit();
});
