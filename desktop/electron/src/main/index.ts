/**
 * The desktop client's main process (docs/electron-desktop.md): the window and its shell page, each
 * saved Space's session and its panel served into the window, the tabs, the menus, the tray,
 * `aispace://` links, and the features (src/main/features/index.ts). Bundled to dist/main.cjs by
 * build.ts. The developer flags are src/shared/flags.ts.
 */
// First: on Linux in a Wayland session this starts again through XWayland, before Electron opens a display.
import "./linux/ozone.ts";
import { app, BrowserWindow, Menu, type MenuItemConstructorOptions, nativeTheme, screen, session, shell, webContents } from "electron";
import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { origin, resolveUrl, sameOrigin } from "../core/url.ts";
import { BRAND } from "../brand.ts";
import { parseFlags, windowless } from "../shared/flags.ts";
import { type Key, pickLang, t as translate, type Vars } from "../shared/i18n.ts";
import { totalUnread } from "../shared/notifications.ts";
import { buildMenu, type MenuSpec } from "../shared/menu.ts";
import { parseQuickChatSettings } from "../shared/quick-chat.ts";
import { type BuiltinPage, builtinOf, builtinPage, type OpenAction, openEntry, PAGE_WORDS, type PanelPage, pageFragment, pageTabId, panelUrl, reportedPage, routeUrl, tabFragment } from "../shared/open.ts";
import { type Key as PageKey, translate as pageWords } from "../../../../src/web/messages.ts";
import { CLIENT_PAGE_KEY, CLIENT_SECTIONS, type ClientSection, isClientSection, SETTINGS_TAB, settingsPlace, settingsRoute, tabSection } from "../shared/client-settings.ts";
import { FILES, nativeDirs, userDataDirs } from "../shared/paths.ts";
import { asPlatform, safeExternalUrl } from "../shared/platform.ts";
import { connOfUrl, pathOfSchemeUrl, spaceOrigin } from "../shared/scheme.ts";
import { applyPatch, parseSettings, serializeSettings, type Settings } from "../shared/settings.ts";
import { badgeCount, EMPTY_LIVE } from "../shared/live.ts";
import { type DownloadsView, EMPTY_DOWNLOADS } from "../shared/downloads.ts";
import { AppTray } from "./tray.ts";
import { trayModel } from "./tray-menu.ts";
import type { ClientState } from "../shared/state.ts";
import { driveBarTint } from "./bar-tint.ts";
import { Connections } from "./connections.ts";
import type { Command, Ctx, PanelCommand } from "./ctx.ts";
import { FEATURES } from "./features/index.ts";
import { previewViews } from "./features/preview.ts";
import { drivePreview } from "./preview-drive.ts";
import { JsonFile } from "./files.ts";
import { driveFlicker } from "./flicker.ts";
import { Ipc } from "./ipc.ts";
import { FileLog } from "./log.ts";
import { AutostartLoginItem, DryLoginItem, ElectronLoginItem, type LoginItem } from "./login.ts";
import { panelScript } from "./panel-commands.ts";
import { handleScheme, registerScheme } from "./protocol.ts";
import { selftest } from "./selftest.ts";
import { guardPermissions, type Space, Spaces, useFakeMicrophone } from "./spaces.ts";
import { StateHub } from "./state.ts";
import { pastAccess } from "./monitor.ts";
import { composeShot, SIGNIN_TAB, Views } from "./views.ts";
import { background, createMainWindow } from "./window.ts";
import { SocketBridge, trustSystemCertificates } from "./ws-bridge.ts";

declare const __VERSION__: string;

const flags = parseFlags(process.argv);
// `--dictate`, `--quick-chat` or `--quick-order` alone starts as `--hidden` does: the window is made but not shown.
if (windowless(process.argv)) flags.hidden = true;
const platform = asPlatform(process.platform);
const drawn = flags.platform ?? platform;
const quiet = !!flags.screenshot;
const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : app.getVersion();

if (quiet) {
  // An automated run never shows the native error dialog: it says what broke and exits non-zero.
  const fail = (e: unknown) => {
    console.error(`[fatal] ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    app.exit(1);
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  if (process.platform === "darwin") app.dock?.hide();
  // The invisible window still counts as shown to its pages (the panel loads its widgets only while visible).
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
}
if (flags.userData) {
  app.setPath("userData", resolve(flags.userData));
  app.setAppLogsPath(join(resolve(flags.userData), "logs"));
}
if (flags.lang) app.commandLine.appendSwitch("lang", flags.lang === "zh" ? "zh-CN" : "en-US");
// One storage per origin, as a browser's tabs of one site have: the panel is a frame under the window's
// page (`aispace-ui://shell`), while Quick Chat is a top-level page of the same Space origin, and
// Chromium would otherwise keep a frame's storage apart by its top-level site. The panel's appearance
// and language live there, and Quick Chat takes the panel's theme from it.
app.commandLine.appendSwitch("disable-features", "ThirdPartyStoragePartitioning");
if (flags.fakeMedia) {
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  useFakeMicrophone();
}
registerScheme();

const DIST = join(app.getAppPath(), "dist");
const dirs = flags.userData ? userDataDirs(platform, resolve(flags.userData)) : nativeDirs(platform, process.env, homedir());
const log = new FileLog(app.getPath("logs"));
const say = (line: string) => log.line(line);

const single = quiet || app.requestSingleInstanceLock();
if (!single) app.quit();

let quitting = false;
let win: BrowserWindow | null = null;
let settings: Settings = parseSettings(null);
/** The language saved when the client started (the `language` flow: a panel that loads never changes it). */
let savedLanguage: Settings["language"] = "system";
const settingsListeners = new Set<(s: Settings, prev: Settings) => void>();
const settingsFile = new JsonFile<Settings>(join(dirs.config, FILES.settings));
const connections = new Connections(dirs.config, FILES.connections);
// The window's own page only (the panel's Settings page reaches the client's settings channels through it: src/renderer/shell/frame-bridge.ts).
const ipc = new Ipc();
const commands = new Map<string, Command>();
const extraMenu: Record<string, { id: string; label: () => string; shortcut?: string }[]> = {};
const spaceListeners = new Set<(id: string) => void>();
let pendingLinks: string[] = [];
let shotReady: (() => void) | null = null;

const lang = () => flags.lang ?? (settings.language === "system" ? pickLang(app.getPreferredSystemLanguages()) : settings.language);
const t = (key: Key, vars: Vars = {}) => translate(lang(), key, { brand: BRAND.name, ...vars });

const loginItem: LoginItem =
  !app.isPackaged || process.env.AI_SPACE_LOGIN_DRY === "1"
    ? new DryLoginItem(false, say)
    : platform === "linux"
      ? new AutostartLoginItem(
          { configHome: process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), executable: BRAND.executable, name: BRAND.name, exec: process.env.APPIMAGE || process.execPath },
          {
            write: (p, text) => writeFile(p, text, { mode: 0o644 }).catch(async (e) => {
              const { mkdir } = await import("node:fs/promises");
              await mkdir(join(p, ".."), { recursive: true });
              await writeFile(p, text, { mode: 0o644 });
              if (!existsSync(p)) throw e;
            }),
            remove: async (p) => (await import("node:fs/promises")).rm(p, { force: true }),
            exists: async (p) => existsSync(p),
          },
        )
      : new ElectronLoginItem(app, process.platform);

const sockets = new SocketBridge({ log: say });
const spaces = new Spaces({
  platform,
  version: VERSION,
  cacheDir: dirs.cache,
  log: say,
  onChange: (id) => {
    endSignIn(id);
    publish();
    for (const l of spaceListeners) l(id);
  },
  tabOrigins: (wc) => views.originsOf(wc),
});

const hub = new StateHub({
  brand: BRAND.name,
  version: VERSION,
  platform: drawn,
  lang: "en",
  dark: false,
  settings,
  loginDry: loginItem.dry,
  connections: [],
  route: "/",
  status: {},
  live: {},
  tabs: [],
  firstLaunch: { phase: "looking" },
  panelEpoch: {},
  covered: false,
  onScreen: null,
  window: { fullScreen: flags.fullScreenLayout, maximized: false, zoom: flags.zoom ?? 1 },
  features: {},
});
let selected: string | undefined;

const views = new Views({
  platform,
  devTools: flags.devtools,
  quiet,
  background,
  log: say,
  openLink: (connId, url) => openUrl(url, connId),
  // An address of the Space's panel page from an app's tab on the Space's origin: a built-in's tab, or the panel.
  panelLink: (connId, url) => {
    const sp = spaces.get(connId);
    const own = sp ? panelUrl(url, sp.conn.url) : null;
    if (!own) return false;
    perform(own, connId);
    return true;
  },
  openExternal: (url) => external(url),
  // A page tab's ✕ or Reload in the bar: the panel's document closes or mounts afresh that page.
  onPageCommand: (connId, id, c) => {
    if (c === "close" && pageFront.get(connId.toLowerCase()) === id) pageFront.set(connId.toLowerCase(), null);
    panelHash(connId, `page-${c}=${encodeURIComponent(id)}`);
  },
  onChange: () => publish(),
  onSignInPage: (connId) => void signedIn(connId),
  reveal: () => revealPanel(),
  // A tab opened only to carry a download closed itself: the window shows what it showed before.
  onCarrierClosed: (connId, id) => {
    const back = tabBack.get(id);
    tabBack.delete(id);
    if (connId !== selected || hub.get().route !== `/app/${encodeURIComponent(id)}`) return;
    const was = back?.startsWith("/app/") ? decodeURIComponent(back.slice(5)) : null;
    go(back && (!was || views.list(selected).some((x) => x.id === was)) ? back : "/");
  },
});
/** The route shown before a tab was opened: where the window goes back to when the tab only carried a download. */
const tabBack = new Map<string, string>();

/** What went to the system browser in a test run (which opens none): the driven flows read it. */
const sentToBrowser: string[] = [];
function external(url: string): void {
  const safe = safeExternalUrl(url);
  if (!safe) return;
  if (quiet) {
    sentToBrowser.push(safe);
    say(`browser (not opened in a test run): ${safe}`);
    return;
  }
  void shell.openExternal(safe);
}

// ---------------------------------------------------------------- state and navigation

function publish(): void {
  const s = hub.get();
  const conns = connections.all();
  const status: ClientState["status"] = {};
  const live: ClientState["live"] = {};
  for (const sp of spaces.all()) {
    status[sp.conn.id] = sp.monitor.status;
    live[sp.conn.id] = sp.monitor.live;
  }
  hub.set({ lang: lang(), dark: nativeTheme.shouldUseDarkColors, settings, connections: conns, selected, status, live, tabs: views.list(selected), route: s.route, covered: views.covering, onScreen: views.onScreen });
  const n = totalUnread(spaces.all().map((sp) => (sp.monitor.status.kind === "ready" ? sp.monitor.live : undefined)));
  if (!quiet) app.setBadgeCount(n);
  rebuildMenu();
}

/** A route of the window; the client's settings (`/settings/<id>`, the older `/preferences/<id>`) go where `openSettings` says. */
function go(route: string): void {
  const asked = settingsRoute(route);
  if (asked) return openSettings(asked.section);
  show(route);
}

function show(route: string): void {
  const r = connections.all().length === 0 ? (route === "/settings" || route.startsWith("/settings/") ? route : "/welcome") : route === "/welcome" ? "/" : route;
  const was = hub.get().route;
  // The panel shown again over an app's tab (where threads may have been read): it reads its counts again.
  if (r === "/" && was !== "/") freshen(selected);
  // A tab frozen under a card of the window's page is put back whatever comes to the front.
  views.thaw();
  const id = r.startsWith("/app/") ? decodeURIComponent(r.slice(5)) : null;
  // The panel's document shows the page of a page tab, and leaves it for the Panel (`#screen`); an app's tab covers it as it is.
  const page = selected && id ? views.page(selected, id) : undefined;
  if (selected && page && pageFront.get(selected.toLowerCase()) !== page.id) showPage(selected, page.id, tabFragment(page.id));
  else if (selected && r === "/" && pageFront.get(selected.toLowerCase())) showPage(selected, null, "screen");
  if (id) views.select(selected, id);
  else if (r === "/signin") views.select(selected, SIGNIN_TAB);
  else views.select(selected, null);
  hub.set({ route: r });
  publish();
}

/**
 * What may have changed while the panel was not in front, read again: the client's counts (the
 * badge, the tray, the Dock; at most one look per 5 seconds) and the panel page's own, which it
 * reads again when its window is focused (src/web/App.tsx) — a focus it would not get from the
 * window's bar, so it is given one.
 */
function freshen(id: string | null | undefined): void {
  if (!id) return;
  spaces.get(id)?.monitor.nudge();
  const origin = spaceOrigin(id);
  const frame = win?.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`${origin}/`));
  void frame?.executeJavaScript(`window.dispatchEvent(new Event("focus"))`).catch(() => {});
}

/**
 * The window's page under a tab's view is drawn before the view leaves it
 * (docs/electron-desktop.md#no-flashes-between-pages): the state says no view covers it any more
 * (`covered`), so the window's page shows the panel's frame again (it was hidden, not removed, so
 * nothing in it starts over); the window's page then has drawn that, and the panel's page has drawn
 * whatever it was asked meanwhile (a page link such as `#library` runs right after this starts,
 * while the view still covers it), with its slide between pages held still for this once
 * (src/renderer/panel/panel.html `data-desktop-still`). At most about half a second.
 */
async function revealPanel(): Promise<void> {
  publish();
  const w = win;
  if (!w || w.isDestroyed()) return;
  const frame = panelFrame();
  void frame?.executeJavaScript(`document.documentElement.dataset.desktopStill = ""`).catch(() => {});
  await within(w.webContents.executeJavaScript(SHELL_UNCOVERED), 300);
  if (frame && hub.get().route === "/") await within(frame.executeJavaScript(PANEL_DRAWN), 300);
  setTimeout(() => void panelFrame()?.executeJavaScript(`delete document.documentElement.dataset.desktopStill`).catch(() => {}), 700);
}
/** The window's page shows the panel's frame (no view covers it in its state) and has drawn it. */
const SHELL_UNCOVERED = `new Promise((done) => { let n = 0; const step = () => { const p = document.querySelector('.dk-panels'); if (!p || getComputedStyle(p).visibility !== 'hidden' || n++ > 40) requestAnimationFrame(() => requestAnimationFrame(() => done(true))); else requestAnimationFrame(step); }; step(); })`;
/** The panel's page has settled (nothing changed for a moment) and drawn it. */
const PANEL_DRAWN = `new Promise((done) => { const t0 = performance.now(); let last = t0; const mo = new MutationObserver(() => { last = performance.now(); }); mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); const tick = () => { const now = performance.now(); if (now - last > 32 || now - t0 > 250) { mo.disconnect(); requestAnimationFrame(() => requestAnimationFrame(() => done(true))); } else requestAnimationFrame(tick); }; requestAnimationFrame(tick); })`;

/**
 * The built-in page each Space's panel document shows in front (src/web/host-pages.ts), as the
 * client last asked or the panel last said; null: its screens or library.
 */
const pageFront = new Map<string, string | null>();
/** What each panel last said is open (`pages.report`): only a change is acted on, so a report sent before an ask never undoes it. */
const pagesSaid = new Map<string, string>();
/** Per Space, the panel's document that said them last (a reload is another). */
const pagesDoc = new Map<string, number>();

/** A fragment link to a Space's panel document, in place: the route stays as it is (`runPanel` shows the panel). */
function panelHash(connId: string, hash: string, tries = 20): void {
  const origin = spaceOrigin(connId);
  const frame = win?.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`${origin}/`));
  if (!frame) {
    if (tries > 0) setTimeout(() => panelHash(connId, hash, tries - 1), 150);
    return;
  }
  void frame.executeJavaScript(panelScript({ hash }, platform)).catch((e) => say(`panel page: ${(e as Error).message}`));
}

/** The panel's document of a Space shows a built-in's page in front (`page=…`), or none (`screen`: the screen shown last). */
function showPage(connId: string, id: string | null, hash: string): void {
  pageFront.set(connId.toLowerCase(), id);
  panelHash(connId, hash);
}

function select(id: string): void {
  const c = connections.get(id);
  if (!c) return;
  selected = c.id;
  const sp = spaces.ensure(c);
  void sp.monitor.look();
  go("/");
}

/** The client's section each Space's Settings tab shows now (src/renderer/panel/settings-host.tsx tells). */
const clientShown = new Map<string, ClientSection>();

/**
 * The client's own settings at a section, else the one shown last (docs/electron-desktop.md#settings):
 * the Settings tab of the Space on show, at the client's group, when the Space answers; the window's
 * own Settings page (`/settings/<id>`, the client's group alone) when there is no Space, or it wants
 * a sign-in, is out of reach or is not an ai-space. While the Space is still being looked at it waits
 * for the answer (at most five seconds).
 */
function openSettings(section: ClientSection | null = null, tries = 0): void {
  const sp = spaces.get(selected);
  const place = sp && connections.all().length ? settingsPlace(sp.monitor.status.kind) : "window";
  if (place === "wait" && tries < 50) {
    setTimeout(() => openSettings(section, tries + 1), 100);
    return;
  }
  if (section && settings.preferencesSection !== section) void ctx.settings.set({ preferencesSection: section });
  // No section named (Settings…): the Desktop Client page's top.
  if (place === "tab" && sp) return perform({ kind: "page", page: "settings", search: `?page=settings&section=${encodeURIComponent(tabSection(section))}` }, sp.conn.id);
  show(section ? `/settings/${section}` : "/settings");
  showWindow();
}

/** The client's section on show: in the Settings tab in front, or the window's own Settings page. */
function clientSection(): ClientSection | null {
  const r = hub.get().route;
  // The window's own page shows every card at once: the part asked for, else its first.
  if (r === "/settings" || r.startsWith("/settings/")) return settingsRoute(r)?.section ?? "connections";
  return selected && r === `/app/${encodeURIComponent(SETTINGS_TAB)}` ? (clientShown.get(selected.toLowerCase()) ?? null) : null;
}

function perform(a: OpenAction, connId = selected): void {
  const sp = spaces.get(connId);
  switch (a.kind) {
    case "tab": {
      if (!sp) return;
      // The Space's own panel page is never a tab, whoever asks: a built-in's tab, or the panel.
      const own = panelUrl(a.url, sp.conn.url);
      if (own) return perform(own, sp.conn.id);
      if (connId !== selected) select(sp.conn.id);
      const before = hub.get().route;
      if (before !== `/app/${encodeURIComponent(a.id)}`) tabBack.set(a.id, before);
      views.open(sp, { id: a.id, title: a.title, ...(a.icon ? { icon: a.icon } : {}), url: a.url });
      go(`/app/${encodeURIComponent(a.id)}`);
      showWindow();
      return;
    }
    case "page": {
      // A page of the panel's own document, already running: told by its fragment, shown in place (no view, no load).
      if (!sp) return;
      if (connId !== selected) select(sp.conn.id);
      const id = pageTabId(a.page, a.search);
      const fragment = pageFragment(a.search);
      const url = new URL(`/?${fragment}`, sp.conn.url).href;
      const known = views.page(sp.conn.id, id);
      views.openPage({ id, connId: sp.conn.id, title: a.page === "chat" ? (known?.title ?? pageTitle("chat")) : pageTitle(a.page), icon: pageIcon(sp, a.page), url });
      showPage(sp.conn.id, id, fragment);
      go(`/app/${encodeURIComponent(id)}`);
      showWindow();
      return;
    }
    case "external":
      return external(a.url);
    case "route":
      return showWindow(a.route);
    case "panel":
      if (sp && sp.conn.id !== selected) select(sp.conn.id);
      return runPanel(a.path.includes("#") ? { hash: a.path.slice(a.path.indexOf("#") + 1), front: true } : undefined);
    case "none":
      return;
  }
}

/** A built-in's name in the bar, in the client's language (a chat page's becomes its agent's once loaded). */
function pageTitle(page: PanelPage): string {
  return t(PAGE_WORDS[page]);
}

/** A built-in's icon, the Space's (its icon pack's, else the panel's own picture of it); a chat's is a speech bubble. */
function pageIcon(sp: Space, page: string): string {
  return page === "chat" ? "💬" : (sp.monitor.builtinIcons[page] ?? `/${page}.svg`);
}

/**
 * A link leaving a page, or one that came from outside: a built-in's page (`/?page=…`) as its tab,
 * the panel for a link into it (an Orders notification's `/#order=12`), its app's tab, another page
 * of the Space in a tab, or the browser (src/shared/open.ts `routeUrl`).
 */
function openUrl(url: string, connId = selected): void {
  const sp = spaces.get(connId);
  if (!sp) return external(url);
  perform(routeUrl(url, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps, name: sp.conn.name, ...(sp.monitor.domain ? { domain: sp.monitor.domain } : {}) }), sp.conn.id);
}

/** A link or popup of the shell page or a panel frame: an address of the panel's origin is the same path of its Space. */
function openWindow(url: string, frameUrl: string | undefined): void {
  const own = connOfUrl(url);
  if (own) {
    const sp = spaces.get(own);
    if (!sp) return;
    const target = resolveUrl(pathOfSchemeUrl(url), sp.conn.url);
    if (target) openUrl(target, sp.conn.id);
    return;
  }
  if (/^https?:/i.test(url)) return openUrl(url, (frameUrl && connOfUrl(frameUrl)) || selected);
  external(url);
}

/**
 * Settings › Appearance in every panel shown so far (src/renderer/panel/host.ts `setMode`): a panel
 * that saved a mode of its own takes the client's, and paints it at once. A panel loaded later takes
 * it before it paints (`?desktop-mode=`, Panels.tsx).
 */
function pushMode(mode: string): void {
  pushPanels("setMode", mode);
}

/** The client's language in every panel shown so far, the same way ("system" names none: the panel's own stands). A panel loaded later takes it from `?desktop-lang=`. */
function pushLang(language: string): void {
  pushPanels("setLang", language);
}

function pushPanels(call: "setMode" | "setLang", value: string): void {
  for (const f of win && !win.isDestroyed() ? win.webContents.mainFrame.framesInSubtree : []) {
    if (!connOfUrl(f.url)) continue;
    void f.executeJavaScript(`window.__aispaceDesktop&&window.__aispaceDesktop.${call}(${JSON.stringify(value)})`).catch(() => {});
  }
}

/** Runs a command in the selected Space's panel frame (its fragment links, keys, pages). */
function runPanel(cmd?: PanelCommand): void {
  if (!selected) return;
  if (!hub.get().route.startsWith("/") || hub.get().route !== "/") go("/");
  showWindow();
  if (!cmd) return;
  const origin = spaceOrigin(selected);
  const attempt = (left: number) => {
    const frame = win?.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`${origin}/`));
    if (!frame) {
      if (left > 0) setTimeout(() => attempt(left - 1), 300);
      return;
    }
    void frame.executeJavaScript(panelScript(cmd, platform)).catch((e) => say(`panel command: ${(e as Error).message}`));
  };
  attempt(20);
}

/** The sign-in view is back on the Space: a look that starts now (one under way may have read before the cookie) says whether it is over. */
async function signedIn(connId: string): Promise<void> {
  await spaces.get(connId)?.monitor.fresh();
  endSignIn(connId);
}

/**
 * Ends the sign-in view once the access layer lets this client through, whichever look found it:
 * the view's page may not load again after a sign-in. The Space's own sign-in, when it has one too,
 * is the panel's card. Otherwise the view would go on as a second panel, the web one.
 */
function endSignIn(connId: string): void {
  const sp = spaces.get(connId);
  if (!sp || !views.tab(connId, SIGNIN_TAB) || !pastAccess(sp.monitor.status)) return;
  views.endSignIn(connId);
  const epoch = { ...hub.get().panelEpoch, [sp.conn.id]: (hub.get().panelEpoch[sp.conn.id] ?? 0) + 1 };
  hub.set({ panelEpoch: epoch });
  if (hub.get().route === "/signin" && connId === selected) go("/");
}

// ---------------------------------------------------------------- the window

function showWindow(route?: string): void {
  if (!app.isReady()) return;
  if (!win || win.isDestroyed()) openMainWindow();
  if (route) go(route);
  if (!quiet && win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

function openMainWindow(): void {
  win = createMainWindow({ distDir: DIST, ...(flags.size ?? {}), devTools: flags.devtools, quiet, drawn, openWindow });
  views.attach(win);
  win.on("close", (e) => {
    if (quitting || quiet) return;
    // Closing hides the window: the client keeps running in the menu bar / tray, the Dock reopens it.
    if (platform === "darwin" || settings.menuBar) {
      e.preventDefault();
      win?.hide();
    }
  });
  win.on("closed", () => {
    win = null;
  });
  // The bar follows the window: no room for the traffic lights in full screen, Restore when maximized.
  const w = win;
  const looks = () => {
    if (w.isDestroyed()) return;
    hub.set({ window: { fullScreen: w.isFullScreen() || flags.fullScreenLayout, maximized: w.isMaximized(), zoom: w.webContents.getZoomFactor() } });
  };
  for (const ev of ["enter-full-screen", "leave-full-screen", "maximize", "unmaximize", "restore"] as const) w.on(ev as "maximize", looks);
  // Back to the window (from another app, Quick Chat, the browser): what changed elsewhere is read again.
  w.on("focus", () => freshen(selected));
  w.webContents.on("zoom-changed", () => setTimeout(looks, 0));
  w.webContents.on("did-finish-load", () => {
    if (flags.zoom) w.webContents.setZoomFactor(flags.zoom);
    // Without the traffic lights, as macOS shows a window in full screen.
    if (flags.fullScreenLayout && process.platform === "darwin") w.setWindowButtonVisibility(false);
    looks();
  });
  // A developer run can see what the pages say (the shell and each panel frame).
  if (process.env.AI_SPACE_CONSOLE === "1")
    win.webContents.on("console-message", (e) => console.error(`[page ${e.frame?.url?.slice(0, 40) ?? ""}] ${e.level}: ${e.message}${e.level === "error" ? ` (${e.sourceId.replace(/^.*\//, "")}:${e.lineNumber})` : ""}`));
  if (!quiet && !flags.hidden) win.once("ready-to-show", () => win?.show());
  if (quiet) {
    // A screenshot run draws a window nobody sees: shown fully transparent, inactive and letting every
    // click through, so its pages count as visible (the panel loads its widgets only then) and its
    // views have a surface to capture, while nothing appears and nothing takes focus.
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
    win.showInactive();
  }
  if (flags.hidden) flags.hidden = false;
}

// ---------------------------------------------------------------- menus and commands

let lastMenu = "";
function rebuildMenu(): void {
  if (!app.isReady()) return;
  const extra: Record<string, { id: string; label: string; shortcut?: string }[]> = {};
  for (const [m, items] of Object.entries(extraMenu)) extra[m] = items.map((i) => ({ id: i.id, label: i.label(), ...(i.shortcut ? { shortcut: i.shortcut } : {}) }));
  const spec = buildMenu({ brand: BRAND.name, platform, lang: lang(), connections: connections.all(), ...(selected ? { selected } : {}), hasSpace: !!selected, devtools: flags.devtools, extra });
  const key = JSON.stringify(spec);
  if (key === lastMenu) return;
  lastMenu = key;
  Menu.setApplicationMenu(Menu.buildFromTemplate(toTemplate(spec)));
}

function toTemplate(spec: MenuSpec[]): MenuItemConstructorOptions[] {
  return spec.map((m) => ({
    label: m.label,
    ...(m.role ? { role: m.role as MenuItemConstructorOptions["role"] } : {}),
    submenu: m.items.map((i): MenuItemConstructorOptions => {
      if (i.type === "separator") return { type: "separator" };
      if (i.type === "role") return { role: i.role as MenuItemConstructorOptions["role"], ...(i.label ? { label: i.label } : {}) };
      return { label: i.label, enabled: i.enabled, ...(i.accelerator ? { accelerator: i.accelerator } : {}), ...(i.checked !== undefined ? { type: "checkbox" as const, checked: i.checked } : {}), click: () => runCommand(i.id) };
    }),
  }));
}

function runCommand(id: string, arg?: unknown): void {
  if (id.startsWith("select-space:")) {
    select(id.slice("select-space:".length));
    showWindow();
    return;
  }
  const fn = commands.get(id);
  if (!fn) return say(`command: ${id} has no handler`);
  void Promise.resolve(fn(arg)).catch((e) => say(`command ${id}: ${(e as Error).message}`));
}

function register(id: string, fn: Command): void {
  commands.set(id, fn);
}

function shownTab(): string | undefined {
  const r = hub.get().route;
  return r.startsWith("/app/") ? decodeURIComponent(r.slice(5)) : undefined;
}

register("about", () => app.showAboutPanel());
// Settings… (the app menu, ⌘, , the tray): Settings at the client's own sections.
register("preferences", () => openSettings());
register("edit-connections", () => openSettings("connections"));
register("quit", () => {
  quitting = true;
  app.quit();
});
register("close-window", () => win?.close());
register("main-window", () => showWindow());
register("back-to-space", () => showWindow("/"));
register("web-panel", () => showWindow("/"));
register("search", () => runPanel({ key: "k", mod: true }));
register("home", () => runPanel({ page: "library" }));
register("screens", () => runPanel({ page: "home" }));
register("new-screen", () => runPanel({ page: "new-screen" }));
register("previous-page", () => runPanel({ page: "previous" }));
register("next-page", () => runPanel({ page: "next" }));
// Settings, Inbox and Terminal are their tabs, as their tiles open them; Chat is the panel's floating
// chat, as an agent's tile opens it (src/shared/open.ts).
register("space-settings", () => perform(builtinPage("settings")));
register("inbox", () => perform(builtinPage("inbox")));
register("chat", () => runPanel({ hash: "chat", front: true }));
register("terminal", () => perform(builtinPage("terminal")));
register("reload", () => {
  const tab = shownTab();
  if (tab && selected) return views.command(selected, tab, "reload");
  if (!selected) return;
  hub.set({ panelEpoch: { ...hub.get().panelEpoch, [selected]: (hub.get().panelEpoch[selected] ?? 0) + 1 } });
  void spaces.get(selected)?.monitor.look();
});
register("open-in-browser", () => {
  const tab = shownTab();
  if (tab && selected) return views.command(selected, tab, "browser");
  const sp = spaces.get(selected);
  if (sp) external(sp.conn.url);
});
register("devtools", () => win?.webContents.toggleDevTools());
register("documentation", () => external("https://ai-space.me"));

// ---------------------------------------------------------------- the context features get

const ctx: Ctx = {
  brand: BRAND.name,
  version: VERSION,
  platform,
  flags,
  dirs,
  log: say,
  i18n: { lang, t },
  settings: {
    get: () => settings,
    async set(patch) {
      const next = applyPatch(settings, patch);
      if (!next) return { ok: false, error: "invalid settings" };
      const prev = settings;
      settings = next;
      await settingsFile.write(serializeSettings(next));
      for (const l of settingsListeners) l(next, prev);
      publish();
      return { ok: true, data: next };
    },
    onChange(fn) {
      settingsListeners.add(fn);
      return () => settingsListeners.delete(fn);
    },
    feature: <T>(name: string) => settings.features[name] as T | undefined,
    async setFeature(name, value) {
      const prev = settings;
      settings = { ...settings, features: { ...settings.features, [name]: value } };
      await settingsFile.write(serializeSettings(settings));
      for (const l of settingsListeners) l(settings, prev);
      publish();
    },
  },
  loginItem,
  connections,
  spaces: {
    selected: () => spaces.get(selected),
    get: (id) => spaces.get(id),
    all: () => spaces.all(),
    select,
    async refresh(id) {
      await Promise.all((id ? [spaces.get(id)] : spaces.all()).map((sp) => sp?.monitor.look()));
    },
    async signOut(id) {
      sockets.closeSpace(id);
      await spaces.signOut(id);
      views.forget(id);
      await spaces.get(id)?.monitor.look();
      hub.set({ panelEpoch: { ...hub.get().panelEpoch, [id]: (hub.get().panelEpoch[id] ?? 0) + 1 } });
      publish();
    },
    live: (id) => spaces.get(id)?.monitor.live ?? EMPTY_LIVE,
    onChange(fn) {
      spaceListeners.add(fn);
      return () => spaceListeners.delete(fn);
    },
  },
  windows: { main: () => win, show: showWindow },
  nav: { route: () => hub.get().route, go, perform, openUrl, panel: runPanel, settings: (section) => openSettings(section ?? null), clientSection },
  tabs: views,
  ipc: { handle: (channel, fn) => ipc.handle(channel, fn) },
  state: { get: () => hub.get(), set: (patch) => hub.set(patch), feature: (name, value) => hub.feature(name, value), onChange: (fn) => hub.onChange(fn) },
  links: { onLink: (fn) => takeLink(fn) },
  commands: { register, run: runCommand },
  menu: {
    add(menu, item, run) {
      (extraMenu[menu] ??= []).push(item);
      register(item.id, run);
      rebuildMenu();
    },
    rebuild: () => {
      lastMenu = "";
      rebuildMenu();
    },
  },
};

// ---------------------------------------------------------------- the shell's own calls

ipc.handle("state.get", () => hub.get());
ipc.handle("nav.go", (_e, route) => {
  if (typeof route === "string" && route.length < 512 && route.startsWith("/")) go(route);
});
ipc.handle("space.select", (_e, id) => {
  if (typeof id === "string") select(id);
});
ipc.handle("space.menu", (e, x, y) => {
  const items: MenuItemConstructorOptions[] = connections.all().map((c) => ({ label: c.name, type: "checkbox", checked: c.id === selected, click: () => select(c.id) }));
  items.push({ type: "separator" }, { label: t("editConnections"), click: () => openSettings("connections") });
  const w = BrowserWindow.fromWebContents(e.sender);
  Menu.buildFromTemplate(items).popup({ ...(w ? { window: w } : {}), x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) });
});
ipc.handle("space.reload", () => runCommand("reload"));
ipc.handle("space.signIn", () => {
  const sp = spaces.get(selected);
  if (!sp) return;
  views.signIn(sp);
  go("/signin");
});
ipc.handle("tabs.select", (_e, id) => {
  if (typeof id === "string") go(`/app/${encodeURIComponent(id)}`);
});
ipc.handle("tabs.command", (_e, id, command) => {
  if (!selected || typeof id !== "string" || !["back", "forward", "reload", "browser", "close"].includes(command)) return;
  const tabs = views.list(selected);
  const i = tabs.findIndex((x) => x.id === id);
  views.command(selected, id, command);
  if (command === "close" && shownTab() === id) {
    const rest = views.list(selected);
    go(rest.length ? `/app/${encodeURIComponent(rest[Math.min(i, rest.length - 1)]!.id)}` : "/");
  }
});
ipc.handle("tabs.closeAll", () => {
  if (!selected) return;
  views.closeAll(selected);
  if (shownTab()) go("/");
});
ipc.handle("view.bounds", (_e, rect) => {
  const r = rect && typeof rect === "object" ? (rect as { x: number; y: number; width: number; height: number }) : null;
  views.setBounds(r && [r.x, r.y, r.width, r.height].every((v) => typeof v === "number" && Number.isFinite(v)) ? r : null);
});
ipc.handle("view.freeze", () => views.freeze());
ipc.handle("view.frozen", () => views.frozenDrawn());
ipc.handle("view.thaw", () => views.thaw());
ipc.handle("window.control", (e, action) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return;
  if (action === "minimize") w.minimize();
  else if (action === "maximize") w.isMaximized() ? w.unmaximize() : w.maximize();
  else if (action === "close") w.close();
});
ipc.handle("panel.page", (_e, to) => {
  if (to === "screens") runPanel({ page: to });
});
// The mode picked in a panel's own Settings becomes the client's (Settings › Appearance), which
// every other panel then takes (`pushMode`), so the window, its bar, Quick Chat and the ornaments follow.
ipc.handle("panel.mode", (_e, mode) => {
  if ((mode === "system" || mode === "light" || mode === "dark") && mode !== settings.appearance) void ctx.settings.set({ appearance: mode });
});
// The language picked in a panel's own Settings › General is the client's (its bar, menus, tray,
// overlays, notifications): the panel has no "system", so the client's stays "system" while that
// is what it resolves to; with no Space, the client's own row (the window's Settings page) sets it.
ipc.handle("panel.lang", (_e, l) => {
  if (l !== "zh" && l !== "en" || flags.lang) return;
  const system = pickLang(app.getPreferredSystemLanguages());
  const next = settings.language === "system" && l === system ? "system" : l;
  if (next !== settings.language) void ctx.settings.set({ language: next });
});
ipc.handle("shell.openExternal", (_e, url) => external(String(url)));
ipc.handle("shot.ready", () => shotReady?.());
// A panel's Settings page says which of the client's sections it shows (null: none), with its Space (the window's page adds it): remembered as the last one shown.
ipc.handle("clientSettings.shown", (_e, section, conn) => {
  if (typeof conn !== "string" || !spaces.get(conn)) return;
  if (section === null) clientShown.delete(conn.toLowerCase());
  else if (isClientSection(section)) {
    clientShown.set(conn.toLowerCase(), section);
    if (settings.preferencesSection !== section) void ctx.settings.set({ preferencesSection: section });
  }
});
// The built-in pages a Space's panel has open and the one in front (src/web/host-pages.ts): their tabs
// in the bar. A page the panel opened itself (a tile) comes to the front as its tab; one it closed (its
// ✕) leaves; its front going back to the screens shows the Panel.
ipc.handle("pages.report", (_e, conn, pages, front, doc) => {
  const sp = typeof conn === "string" ? spaces.get(conn) : undefined;
  if (!sp || !Array.isArray(pages) || pages.length > 32) return;
  const key = sp.conn.id.toLowerCase();
  // The panel loaded again (Reload, a crash, a reconnect) comes up with no page: its tabs stay, and
  // their pages open again in the new document, the one in front last.
  const was = pagesDoc.get(key);
  if (typeof doc === "number" && doc) pagesDoc.set(key, doc);
  const kept = views.list(sp.conn.id).filter((t) => t.page);
  if (typeof doc === "number" && was !== undefined && doc !== was && pages.length === 0 && kept.length) {
    pagesSaid.delete(key);
    pageFront.delete(key);
    const route = hub.get().route;
    const ahead = sp.conn.id === selected ? kept.find((t) => route === `/app/${encodeURIComponent(t.id)}`) : undefined;
    for (const t of [...kept.filter((x) => x !== ahead), ...(ahead ? [ahead] : [])]) panelHash(sp.conn.id, t.url ? pageFragment(new URL(t.url).search) : tabFragment(t.id));
    if (!ahead) panelHash(sp.conn.id, "screen");
    return;
  }
  const list = pages.filter((p): p is { id: string; title: string; href: string } => !!p && typeof p.id === "string" && typeof p.title === "string" && typeof p.href === "string");
  const said = JSON.stringify([list.map((p) => p.id), front]);
  const titles = new Map(list.map((p) => [p.id, p]));
  views.setPages(sp.conn.id, list, (id) => {
    const p = titles.get(id);
    const { page, title } = reportedPage(id, p?.title, pageTitle);
    return { title, icon: pageIcon(sp, page), url: p?.href ? new URL(p.href, sp.conn.url).href : "" };
  });
  if (pagesSaid.get(key) === said) return;
  pagesSaid.set(key, said);
  const now = typeof front === "string" && titles.has(front) ? front : null;
  if (pageFront.get(key) === now) return;
  pageFront.set(key, now);
  if (sp.conn.id !== selected) return;
  const route = hub.get().route;
  if (now) {
    if (route !== `/app/${encodeURIComponent(now)}`) go(`/app/${encodeURIComponent(now)}`);
  } else if (/^\/app\/(builtin|chat)%3A/.test(route)) go("/");
});

// ---------------------------------------------------------------- deep links (before ready they wait)

function takeLink(handler: (link: string) => void): void {
  for (const l of pendingLinks) handler(l);
  pendingLinks = [];
  linkHandler = handler;
}
let linkHandler: ((link: string) => void) | null = null;
const onLink = (link: string) => (linkHandler ? linkHandler(link) : pendingLinks.push(link));
app.on("open-url", (e, url) => {
  e.preventDefault();
  onLink(url);
});
for (const a of process.argv) if (/^aispace:/i.test(a)) pendingLinks.push(a);
const secondListeners = new Set<(argv: string[]) => void>();
app.on("second-instance", (_e, argv) => {
  // A second launch hands over what it was asked: an `aispace://` link, a page, an entry to open.
  const link = argv.find((a) => /^aispace:/i.test(a));
  const asked = parseFlags(argv);
  if (link) onLink(link);
  if (asked.route) showWindow(asked.route);
  if (asked.open) {
    showWindow();
    openKey(asked.open);
  }
  if (asked.quickChat) runCommand("quickChat.open");
  if (asked.quickOrder) runCommand("quickOrder.open");
  // `--dictate` alone is voice's (features/voice.ts toggles a recording), `--quick-chat` alone opens
  // only Quick Chat, `--quick-order` only Quick Order's box: the window stays as it is.
  if (!link && !asked.route && !asked.open && !windowless(argv)) showWindow();
  for (const l of secondListeners) l(argv);
});

app.on("before-quit", () => {
  quitting = true;
});
app.on("will-quit", () => sockets.closeAll());
app.on("activate", () => showWindow());
app.on("window-all-closed", () => {
  if (platform !== "darwin" && !settings.menuBar) app.quit();
});

// ---------------------------------------------------------------- start

async function start(): Promise<void> {
  if (flags.theme) nativeTheme.themeSource = flags.theme;
  settings = parseSettings(await settingsFile.read());
  savedLanguage = settings.language;
  if (!flags.theme) nativeTheme.themeSource = settings.appearance;
  settingsListeners.add((s, prev) => {
    if (s.language !== prev.language) pushLang(s.language);
    if (s.appearance === prev.appearance) return;
    if (!flags.theme) nativeTheme.themeSource = s.appearance;
    pushMode(s.appearance);
  });
  nativeTheme.on("updated", () => {
    views.retheme();
    publish();
  });
  app.setAboutPanelOptions({ applicationName: BRAND.name, applicationVersion: VERSION, version: "" });

  trustSystemCertificates(say);
  // The panel frames are of this client's own origins: only they get the microphone in the window's session.
  guardPermissions(session.defaultSession, platform, (url) => !!connOfUrl(url));
  handleScheme({
    rendererDir: join(DIST, "renderer"),
    space: (id) => spaces.get(id),
    onSignIn: (id) => spaces.get(id)?.monitor.nudge(),
    onUnreachable: (id) => spaces.get(id)?.monitor.nudge(),
    onWrite: (id) => void spaces.get(id)?.monitor.fresh(),
    sockets,
    ...(quiet ? { onRequest: (_id: string, path: string) => void requested.push({ at: Date.now(), path }) } : {}),
  });

  await connections.load();
  if (connections.setAside) say(`connections: unreadable, set aside as ${connections.setAside}`);
  for (const c of connections.all()) spaces.ensure(c);
  connections.onChange(() => {
    const all = connections.all();
    for (const sp of spaces.all()) {
      const c = all.find((x) => x.id.toLowerCase() === sp.conn.id.toLowerCase());
      if (!c || c.url !== sp.conn.url) sockets.closeSpace(sp.conn.id);
    }
    spaces.prune(all);
    for (const c of all) spaces.ensure(c);
    if (selected && !connections.get(selected)) {
      views.forget(selected);
      selected = connections.default?.id;
      if (selected) select(selected);
    }
    if (!selected && connections.default) select(connections.default.id);
    if (!all.length) go("/welcome");
    publish();
  });
  selected = connections.default?.id;

  for (const f of FEATURES) await f.register(ctx);

  publish();
  // With no Space saved, the first launch; a start on the client's settings still opens them (the window's own page).
  const start = connections.all().length ? (flags.route ?? "/") : flags.route && settingsRoute(flags.route) ? flags.route : "/welcome";
  // A start on the client's settings shows the panel (or the first launch) until they open where they belong.
  hub.set({ route: settingsRoute(start) ? (connections.all().length ? "/" : "/welcome") : start });
  if (selected) void spaces.get(selected)?.monitor.look();
  // Started at login (`--hidden`): the window is made but stays hidden until asked for.
  openMainWindow();
  hub.onChange((s) => {
    if (win && !win.isDestroyed()) win.webContents.send("state", s);
  });
  go(start === "/signin" ? "/" : start);
  if (start === "/signin") whenLooked((sp) => (views.signIn(sp), go("/signin")));
  if (flags.open) openKey(flags.open);
  if (flags.page === "library" || flags.page === "home" || /^\d{1,3}$/.test(flags.page ?? "")) {
    const page = flags.page!;
    whenLooked(() => setTimeout(() => runPanel(page === "library" ? { page: "library" } : page === "home" ? { page: "home" } : { screen: Number(page) }), 1500));
  }
  if (flags.screenshot) void screenshot(resolve(flags.screenshot));
  if (flags.selftest) void runSelftest();
}

/** Once the Space on show has been looked at (or after ten seconds). */
function whenLooked(fn: (sp: Space) => void, tries = 0): void {
  const sp = spaces.get(selected);
  if (sp && sp.monitor.status.kind !== "connecting") return fn(sp);
  if (tries < 100) setTimeout(() => whenLooked(fn, tries + 1), 100);
}

/** `--open=app:<id>`: that entry of the Space on show, once its catalogue is in. */
function openKey(key: string): void {
  const builtin = key.startsWith("builtin:") ? builtinOf(key) : null;
  if (builtin) return whenLooked((sp) => perform(builtinPage(builtin), sp.conn.id));
  whenLooked((sp) => {
    const entry = sp.monitor.apps.find((a) => `app:${a.ref}` === key);
    if (entry) perform(openEntry(entry, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps, ...(sp.monitor.domain ? { domain: sp.monitor.domain } : {}) }), sp.conn.id);
    else say(`--open: no ${key}`);
  });
}

/** `--selftest`: the window's life, the tray, the menus, links and a second launch, checked in a visible run (src/main/selftest.ts). */
async function runSelftest(): Promise<void> {
  await selftest({
    win: () => win,
    route: () => hub.get().route,
    go,
    runCommand,
    loginItem,
    setLaunchAtLogin: async (on) => {
      await ctx.settings.set({ launchAtLogin: on });
      return loginItem.set(on);
    },
    settings: () => settings,
    panelEval: async (code) => panelFrame()?.executeJavaScript(code),
    tabEval: async (id, code) => (selected && views.page(selected, id) ? panelFrame()?.executeJavaScript(code) : selected ? views.tab(selected, id)?.view.webContents.executeJavaScript(code) : undefined),
    onSecondInstance: (fn) => secondListeners.add(fn),
    quit: () => runCommand("quit"),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What the pages asked their Space's origin for, in a test run (the panel's own files under `/_desktop/` included). */
const requested: { at: number; path: string }[] = [];
/** A page's answer, or "timed out" when the page does not answer in time (a page stuck in a loop). */
const within = <T,>(p: Promise<T>, ms: number): Promise<T | string> => Promise.race([p.catch((e: Error) => `error ${e.message}`), new Promise<string>((r) => setTimeout(() => r("timed out"), ms))]);

/** The selected Space's panel frame, as the window has it. */
const panelFrame = () => (selected ? win?.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`${spaceOrigin(selected!)}/`)) : undefined);
const panelText = async () => String((await panelFrame()?.executeJavaScript("document.body.innerText").catch(() => "")) ?? "");
/**
 * Runs in the page of a tab of the selected Space, or "timed out": an app's view, or for a built-in's
 * tab (`builtin:inbox`) the panel's own document, which shows it (its `innerText` is the page in front).
 */
const pageEval = (id: string, code: string) => within(Promise.resolve(selected && views.page(selected, id) ? panelFrame()?.executeJavaScript(code) : selected ? views.tab(selected, id)?.view.webContents.executeJavaScript(code) : undefined), 4000);
/** A person's click in a built-in's page (the panel's frame in the window). */
const pageClick = (find: string) => personClick(win?.webContents, find, true);
/** Every page's WebContents of the app: a built-in opened makes none. */
const contentsCount = () => webContents.getAllWebContents().length;

/**
 * A person's click on what `find` (an expression of the page) names, in a page (the window's, a
 * tab's) or, with `frame`, the selected Space's panel frame in the window: "clicked" or why not.
 */
async function personClick(wc: Electron.WebContents | undefined, find: string, frame = false, stamp?: () => void): Promise<string> {
  if (!wc) return "no page";
  const code = `(() => { const e = ${find}; if (!e) return null; e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: b.x + Math.min(b.width / 2, 30), y: b.y + Math.min(b.height / 2, 20) }; })()`;
  const r = (await within(Promise.resolve(frame ? panelFrame()?.executeJavaScript(code) : wc.executeJavaScript(code)), 4000)) as { x: number; y: number } | null;
  if (!r || typeof r !== "object") return "not found";
  const at = frame && selected ? ((await win!.webContents.executeJavaScript(`(() => { const f = [...document.querySelectorAll('iframe')].find((f) => f.src.startsWith(${JSON.stringify(spaceOrigin(selected!))}) && f.getBoundingClientRect().width > 0); const b = f.getBoundingClientRect(); return { x: b.x, y: b.y }; })()`)) as { x: number; y: number }) : { x: 0, y: 0 };
  stamp?.();
  await cdpClick(wc, [at.x + r.x, at.y + r.y]);
  return "clicked";
}

/** A person's key with modifiers (CDP input) in a page: `Meta+Comma`, `Enter`. */
async function cdpKey(wc: Electron.WebContents, key: string, code: string, keyCode: number, modifiers = 0): Promise<void> {
  if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
  for (const type of ["rawKeyDown", "keyUp"]) await wc.debugger.sendCommand("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode, modifiers });
}

/** A developer flow, run in the window as a person would (`--drive`), with what it found. */
async function drive(name: string): Promise<{ ok: boolean; detail: string }> {
  if (name === "first-launch-install") {
    // Connect to Local on a computer with none: the bundled Server's installer runs (a stub payload).
    await win!.webContents.executeJavaScript("document.querySelector('.dk-choice')?.click()");
    await sleep(2500);
    const fl = hub.get().firstLaunch;
    return { ok: fl.phase === "installing" && fl.stage === "placing", detail: fl.phase === "installing" ? `installing ${fl.stage} ${fl.progress.toFixed(3)}` : `phase ${fl.phase}` };
  }
  if (name === "settings-alone") return driveSettingsAlone();
  const sp = spaces.get(selected);
  if (!sp) return { ok: false, detail: "no Space" };
  if (name === "timing") {
    // A built-in's tile clicked on home → the first frame that shows its page, first open and again,
    // and what the open asked the Space for (`requested`). The frame is the page's own animation
    // frame in which the panel's document first holds the page in front (it is drawn right after).
    const out: string[] = [];
    let worst = 0;
    // The panel's start settles first (its second look at the catalogue, its streams), so only the open's own requests are counted.
    await sleep(4000);
    const contents = contentsCount();
    for (const b of ["settings", "inbox", "terminal"]) {
      const id = `builtin:${b}`;
      for (const round of ["first", "again"]) {
        runPanel({ screen: 1 });
        await sleep(1500);
        await panelFrame()?.executeJavaScript(`(() => { window.__shownAt = 0; const look = () => { const o = document.documentElement.classList.contains('page-mode') && document.querySelector('.overlay:not(.off)'); if (o && o.innerText.trim().length > 10) window.__shownAt = performance.timeOrigin + performance.now(); else requestAnimationFrame(look); }; requestAnimationFrame(look); })()`);
        let t0 = 0;
        await personClick(win!.webContents, `document.querySelector('.page:not([inert]) .tile[data-entry="builtin:${b}"]')`, true, () => (t0 = Date.now()));
        let at = 0;
        while (!at && Date.now() - t0 < 5000) {
          at = Number(await panelFrame()?.executeJavaScript("window.__shownAt"));
          if (!at) await sleep(5);
        }
        const ms = at ? Math.round(at - t0) : -1;
        worst = Math.max(worst, ms < 0 ? 9999 : ms);
        await sleep(1500);
        const paths = requested.filter((r) => r.at >= t0 && !r.path.startsWith("/_desktop/")).map((r) => r.path.replace(/\?.*/, ""));
        out.push(`${b} ${round}: ${ms} ms, route ${hub.get().route === `/app/${encodeURIComponent(id)}` ? "its tab" : hub.get().route}, requests ${paths.length} [${[...new Set(paths)].join(" ")}]`);
        go("/");
        await sleep(600);
      }
    }
    const made = contentsCount() - contents;
    return { ok: worst <= 100 && made === 0, detail: `${out.join("; ")}; new pages ${made}` };
  }
  if (name === "settings") return driveSettings(sp);
  // The Develop page's Preview against a real Space and a local page (src/main/preview-drive.ts).
  if (name === "preview" && previewViews)
    return drivePreview({ win: win!, conn: sp.conn.id, views: previewViews, panelFrame, panelHash: (h) => panelHash(sp.conn.id, h), click: cdpClick, key: cdpKey, scale: screen.getDisplayMatching(win!.getBounds()).scaleFactor, out: dirname(flags.screenshot ?? ".") });
  if (name === "signin-builtin") {
    const before: string = sp.monitor.status.kind;
    const now = () => sp.monitor.status.kind as string;
    await panelFrame()?.executeJavaScript(`(() => { const i = document.querySelector('.auth-card input[type=password]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); })()`);
    await sleep(3000);
    const text = await panelText();
    return { ok: before === "signin" && now() === "ready" && text.includes("Notes"), detail: `status ${before} → ${sp.monitor.status.kind}; panel shows Notes: ${text.includes("Notes")}` };
  }
  if (name === "signin-access") {
    const before: string = sp.monitor.status.kind;
    const now = () => sp.monitor.status.kind as string;
    views.signIn(sp);
    go("/signin");
    await sleep(2000);
    const view = views.tab(sp.conn.id, SIGNIN_TAB)?.view.webContents;
    const at = view?.getURL() ?? "";
    await view?.executeJavaScript("document.getElementById('signin').click()");
    await sleep(3500);
    const text = await panelText();
    return { ok: before === "signin" && now() === "ready" && hub.get().route === "/" && text.includes("Notes"), detail: `status ${before} → ${sp.monitor.status.kind}; sign-in page ${at.replace(/\?.*/, "")}; route ${hub.get().route}; panel shows Notes: ${text.includes("Notes")}` };
  }
  if (name === "signin-both") {
    // The access layer, then the Space's own sign-in: the view ends after the first, and the panel's card asks for the password.
    const kind = () => sp.monitor.status.kind as string;
    views.signIn(sp);
    go("/signin");
    await sleep(2000);
    await views.tab(sp.conn.id, SIGNIN_TAB)?.view.webContents.executeJavaScript("document.getElementById('signin').click()");
    await sleep(3500);
    const ended = !views.tab(sp.conn.id, SIGNIN_TAB) && hub.get().route === "/";
    const card = await panelFrame()?.executeJavaScript("!!document.querySelector('.auth-card input[type=password]')").catch(() => false);
    if (!ended || !card) return { ok: false, detail: `after the access layer: view ended ${ended}; route ${hub.get().route}; status ${JSON.stringify(sp.monitor.status)}; the panel's card ${card}` };
    await panelFrame()?.executeJavaScript(`(() => { const i = document.querySelector('.auth-card input[type=password]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); })()`);
    await sleep(3000);
    const text = await panelText();
    return { ok: kind() === "ready" && hub.get().route === "/" && text.includes("Notes"), detail: `view ended, the panel's card asked; status ${kind()}; route ${hub.get().route}; panel shows Notes: ${text.includes("Notes")}` };
  }
  if (name === "signin-late") {
    // Signed in with no page load of the view after it (it stays on the access layer's page): the client's own look ends the view.
    views.signIn(sp);
    go("/signin");
    await sleep(2000);
    await sp.session.cookies.set({ url: sp.conn.url, name: "fake_access", value: "ok", path: "/" });
    await sp.monitor.fresh();
    await sleep(2500);
    const ended = !views.tab(sp.conn.id, SIGNIN_TAB);
    const text = await panelText();
    return { ok: ended && hub.get().route === "/" && text.includes("Notes"), detail: `status ${sp.monitor.status.kind}; view ended ${ended}; route ${hub.get().route}; panel shows Notes: ${text.includes("Notes")}` };
  }
  if (name === "panel-commands") {
    // The menu's Inbox is the Inbox's tab, as its tile opens it; Home and Screens move the panel.
    const out: string[] = [];
    runCommand("inbox");
    await sleep(1800);
    const inbox = hub.get().route === `/app/${encodeURIComponent("builtin:inbox")}` && (await pageEval("builtin:inbox", "document.body.innerText.includes('Mark all read')")) === true;
    out.push(`inbox tab ${inbox}`);
    runCommand("home");
    await sleep(1200);
    const lib = hub.get().route === "/" && (await panelFrame()?.executeJavaScript("document.documentElement.dataset.panelPage === 'library'"));
    out.push(`library ${lib}`);
    runCommand("screens");
    await sleep(1200);
    const home = await panelFrame()?.executeJavaScript("document.documentElement.dataset.panelPage !== 'library'");
    out.push(`home ${home}`);
    return { ok: !!inbox && !!lib && !!home, detail: out.join(", ") };
  }
  if (name === "terminal") {
    // The Terminal's tab (a page of the panel's own document): a session, its socket (through ws-bridge.ts), typing, the echo.
    runCommand("terminal");
    await sleep(2000);
    const id = "builtin:terminal";
    const js = (code: string) => pageEval(id, code);
    await js(`document.querySelector('.overlay:not(.off) .term .term-new')?.click()`);
    await sleep(2000);
    const open = await js(`!!document.querySelector('.term-tab.open')`);
    const during = sockets.count;
    await js(`(() => { const t = document.querySelector('.overlay:not(.off) .term-pane:not([hidden]) .xterm-helper-textarea') || [...document.querySelectorAll('.overlay:not(.off) .xterm-helper-textarea')].pop(); t.focus(); t.dispatchEvent(new InputEvent('input', { data: 'echo hello-desktop', inputType: 'insertText', bubbles: true })); })()`);
    await sleep(1200);
    const screen = String((await js(`[...document.querySelectorAll('.xterm-rows')].map((r) => r.innerText).join('\\n')`)) ?? "");
    // Aborting the page's stream lets go of the Space's socket (Electron cancels the handler's stream).
    const before = sockets.count;
    await js(`(async () => { const a = (window.__driveAbort = new AbortController()); const t = await (await fetch('/api/terminal/sessions', { method: 'POST', body: '{}' })).json(); const r = await fetch('/_desktop/ws', { method: 'POST', body: JSON.stringify({ url: '/api/terminal/ws?ticket=' + t.ticket }), signal: a.signal }); await r.body.getReader().read(); })()`);
    const peak = sockets.count;
    await js(`window.__driveAbort.abort()`);
    await sleep(1000);
    const afterAbort = sockets.count;
    // The tab mounted afresh (Reload): its sockets go with the page it had.
    views.command(sp.conn.id, id, "reload");
    await sleep(2500);
    const afterReload = sockets.count;
    const echoed = screen.includes("echo hello-desktop");
    return {
      ok: !!open && during === 1 && echoed && peak === before + 1 && afterAbort === before && afterReload === 0,
      detail: `route ${hub.get().route}; session open ${open}; sockets ${during}; echo on screen ${echoed}; aborted stream ${before}→${peak}→${afterAbort}; after reload ${afterReload}`,
    };
  }
  if (name === "direct-local") {
    // A Space on this computer (the fake with `local`): the panel's tile carries the app's loopback
    // address, a click opens it as the app's tab in the Space's session, and the tab's own origin gets
    // the microphone (with --fake-media).
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const clockHref = async () => String(await js(`[...document.querySelectorAll('a')].find((a) => a.innerText.split('\\n').some((l) => l.trim() === 'Clock'))?.href ?? ''`));
    // The home screen seeds only the first apps; with more in the catalogue the tile is in the library.
    if (!(await clockHref())) {
      runPanel({ page: "library" });
      await sleep(1500);
    }
    const href = await clockHref();
    await js(`[...document.querySelectorAll('a')].find((a) => a.innerText.split('\\n').some((l) => l.trim() === 'Clock'))?.click()`);
    await sleep(2500);
    const view = views.tab(sp.conn.id, "app:clock")?.view.webContents;
    const at = view?.getURL() ?? "";
    const text = String((await view?.executeJavaScript("document.body.innerText").catch(() => "")) ?? "");
    const mic = String((await view?.executeJavaScript(`navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => (s.getTracks().forEach((t) => t.stop()), 'granted'), (e) => e.name)`).catch((e: Error) => e.message)) ?? "");
    const loopback = /^http:\/\/127\.0\.0\.1:\d+\/$/.test(href);
    return {
      ok: loopback && at === href && hub.get().route === "/app/app%3Aclock" && text.includes("Clock") && mic === "granted",
      detail: `tile ${href}; route ${hub.get().route}; tab at ${at}; tab shows Clock: ${text.includes("Clock")}; microphone in the tab ${mic}`,
    };
  }
  if (name === "voice") {
    // The panel's own mic button in the command box: the microphone of this origin, its socket, the transcript.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const mic = String(await js(`navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => (s.getTracks().forEach((t) => t.stop()), 'granted'), (e) => e.name)`));
    await js(`document.querySelector('.omni-mic.idle')?.click()`);
    await sleep(2500);
    const recording = String(await js(`document.querySelector('.omni-mic')?.className ?? 'none'`));
    await js(`document.querySelector('.omni-mic')?.click()`);
    await sleep(2500);
    const text = String(await js(`document.querySelector('.omni-field')?.value ?? ''`));
    const error = String(await js(`document.querySelector('.omni-error')?.innerText ?? ''`));
    const bytes = Number(/Heard (\d+) bytes/.exec(text)?.[1] ?? 0);
    return { ok: mic === "granted" && recording.includes("recording") && bytes > 0 && sockets.count === 0, detail: `microphone ${mic}; button ${recording}; field "${text}"${error ? `; error "${error}"` : ""}; sockets left ${sockets.count}` };
  }
  if (name === "theme") {
    // A theme and a mode picked in Settings (its tab, the panel's page): the page paints them at once,
    // the panel's frame takes them from the shared storage, the window (its bar, Settings) takes the
    // panel's tokens, and the mode becomes the client's; then Settings › Appearance reaches the
    // panel and the tab at once; a reloaded panel keeps both.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const tab = (code: string) => pageEval("builtin:settings", code);
    const read = `JSON.stringify({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(), accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() })`;
    type Look = { theme: string; bg: string; accent: string };
    const look = async () => ({ panel: JSON.parse(String(await js(read))) as Look, shell: JSON.parse(String(await win!.webContents.executeJavaScript(read))) as Look, tab: JSON.parse(String((await tab(read)) ?? "{}")) as Look, barBg: String(await win!.webContents.executeJavaScript(`getComputedStyle(document.querySelector('.dk-bar')).backgroundColor`)) });
    const same = (l: Awaited<ReturnType<typeof look>>) => l.panel.theme === l.shell.theme && l.panel.bg === l.shell.bg && l.panel.accent === l.shell.accent && l.tab.theme === l.panel.theme && l.tab.bg === l.panel.bg;
    const pick = (i: number, value: string) => tab(`(() => { const s = document.querySelectorAll('.setbody .setselect')[${i}]; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const out: string[] = [];
    const checks: boolean[] = [];
    runCommand("space-settings");
    await sleep(2000);
    const before = await look();
    out.push(`before ${before.panel.theme} ${before.panel.bg}, bar and tab follow ${same(before)}`);
    checks.push(same(before) && before.panel.theme === "light");
    await tab(`[...document.querySelectorAll('.setnav button')][1]?.click()`);
    await sleep(500);
    await pick(0, "dark");
    await sleep(900);
    const dark = await look();
    out.push(`Settings tab Dark → tab ${dark.tab.theme}, panel ${dark.panel.theme}, window ${dark.shell.theme} (bar ${dark.barBg}), Preferences ${settings.appearance}, system scheme ${nativeTheme.shouldUseDarkColors ? "dark" : "light"}`);
    checks.push(dark.panel.theme === "dark" && same(dark) && settings.appearance === "dark" && nativeTheme.shouldUseDarkColors && dark.barBg !== before.barBg);
    await pick(1, "warm");
    await sleep(500);
    await tab(`[...document.querySelectorAll('.setbtns .btn2.primary')].pop()?.click()`);
    await sleep(900);
    const warm = await look();
    out.push(`theme Warm saved → tab ${warm.tab.bg}, panel ${warm.panel.bg} ${warm.panel.accent}, window ${warm.shell.bg} ${warm.shell.accent}`);
    checks.push(warm.panel.bg !== dark.panel.bg && same(warm));
    go("/");
    await ctx.settings.set({ appearance: "light" });
    await sleep(900);
    const light = await look();
    const stored = String(await js(`JSON.parse(localStorage.getItem('panel-appearance')).mode`));
    out.push(`Preferences Light → panel ${light.panel.theme} ${light.panel.bg} (saved ${stored}), tab ${light.tab.theme}, window ${light.shell.theme} ${light.shell.bg}`);
    checks.push(light.panel.theme === "light" && stored === "light" && same(light) && light.panel.bg !== before.panel.bg);
    runCommand("reload");
    await sleep(3000);
    const again = await look();
    out.push(`panel loaded again → panel ${again.panel.theme} ${again.panel.bg}, window ${again.shell.bg}`);
    checks.push(again.panel.theme === "light" && again.panel.bg === light.panel.bg && same(again));
    return { ok: checks.every(Boolean), detail: out.join("; ") };
  }
  if (name === "language") {
    // The language picked in Settings (the panel's General), both ways: the panel, its Settings tab
    // and the client all take it and keep it, in the same document (a reload shows as a flash); a
    // reloaded panel starts in it. Run without `--lang`, which leaves `panel.lang` out.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const find = `[...document.querySelectorAll('select.setselect')].find((s) => [...s.options].map((o) => o.value).join() === 'en,zh')`;
    const pick = (value: string) => js(`(() => { const s = ${find}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const read = async () => JSON.parse(String(await js(`JSON.stringify({ doc: performance.timeOrigin, html: document.documentElement.lang, select: ${find}?.value ?? null })`))) as { doc: number; html: string; select: string | null };
    const html = { zh: "zh-CN", en: "en" } as const;
    const out: string[] = [];
    const checks: boolean[] = [];
    const start = savedLanguage;
    const first = await read();
    out.push(`started on ${start} → panel ${first.html}, client ${settings.language}`);
    checks.push(settings.language === start && first.html === html[lang()]);
    runCommand("space-settings");
    await sleep(1500);
    const { doc } = await read();
    for (const to of ["en", "zh", "en", "zh"] as const) {
      await pick(to);
      await sleep(1500);
      const now = await read();
      out.push(`${to} → panel ${now.html} (select ${now.select}), client ${lang()}, same document ${now.doc === doc}`);
      checks.push(now.html === html[to] && now.select === to && lang() === to && now.doc === doc);
    }
    // Two picks close together end on the last one, and stay there.
    void pick("en");
    await pick("zh");
    await sleep(1500);
    const quick = await read();
    out.push(`en then zh at once → panel ${quick.html}, client ${lang()}, same document ${quick.doc === doc}`);
    checks.push(quick.html === html.zh && lang() === "zh" && quick.doc === doc);
    // The client's own setting reaches the panel live too.
    await ctx.settings.set({ language: "en" });
    await sleep(900);
    const pushed = await read();
    out.push(`client en → panel ${pushed.html}, client ${lang()}, same document ${pushed.doc === doc}`);
    checks.push(pushed.html === html.en && lang() === "en" && pushed.doc === doc);
    await pick("zh");
    await sleep(900);
    go("/");
    runCommand("reload");
    await sleep(3000);
    const again = await read();
    out.push(`loaded again → panel ${again.html}, client ${lang()}, another document ${again.doc !== doc}`);
    checks.push(again.html === html.zh && lang() === "zh" && again.doc !== doc);
    return { ok: checks.every(Boolean), detail: out.join("; ") };
  }
  if (name === "builtins") {
    // Every built-in from every way a person opens one, against the shapes of the real Space (home
    // with its built-in tiles, Orders on screen 2, a package app on the Space's own origin, a widget
    // whose rows link to `/?page=…`, an Orders thread whose link is `/#order=7`): each time that
    // built-in's tab in the bar, with its name and icon, and its page shown by the panel's own
    // document (no new page, no new process); opened again, the same tab in front; never a window,
    // never the Space's own panel in a tab. Clicks and keys are a person's (CDP input), not `.click()`.
    const js = (code: string) => within(Promise.resolve(panelFrame()?.executeJavaScript(code)), 4000);
    // A Space with its own sign-in (the owner's): signed in on the panel's card first.
    if ((await js(`!!document.querySelector('.auth-card input[type=password]')`)) === true) {
      await js(`(() => { const i = document.querySelector('.auth-card input[type=password]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); })()`);
      await sleep(3000);
    }
    // Settings opens on the section shown last: Account, the section that once left it blank (src/web/Auth.tsx).
    perform({ kind: "page", page: "settings", search: "?page=settings&section=account" }, sp.conn.id);
    await sleep(800);
    views.close(sp.conn.id, "builtin:settings");
    go("/");
    await sleep(300);
    const clickIn = (wc: Electron.WebContents | undefined, find: string, frame: boolean) => personClick(wc, find, frame);
    const click = (find: string) => clickIn(win!.webContents, find, true);
    // A built-in's tile by what it is (its entry), never by its name: the flow runs in either language.
    const tile = (b: string) => `document.querySelector('.page:not([inert]) .tile[data-entry="builtin:${b}"]')`;
    const others = () => new Set(BrowserWindow.getAllWindows().filter((w) => w !== win && !w.isDestroyed()).map((w) => w.id));
    const before = others();
    const stray = () => [...others()].filter((id) => !before.has(id)).length;
    // Every built-in the panel has (`BUILTIN_PAGES`); Orders, on screen 2, last.
    const builtins = ["settings", "inbox", "shortcuts", "terminal", "store", "develop", "pages", "desktop", "orders"] as const satisfies readonly BuiltinPage[];
    // The panel's words in the language the flow runs in (src/web/messages.ts): every piece of one, around its {vars}, on the page.
    const says = (key: PageKey) =>
      `[${pageWords(lang(), key)
        .split(/\{[a-z]+\}/)
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => JSON.stringify(x))
        .join(",")}].every((x) => document.body.innerText.includes(x))`;
    // What each page shows when it is really there (its own content, never a bare ground); the fake Space's own data is in English always.
    const shows: Record<string, string> = {
      settings: `document.querySelectorAll('.setnav button').length >= 9 && ${says("auth.changePassword")} && ${says("auth.sessions")}`,
      inbox: `document.body.innerText.includes('Waiting for you: Tidy the build') && ${says("inbox.readAll")}`,
      shortcuts: says("sc.blurb"),
      terminal: says("term.idleAfter"),
      store: says("catalog.none"),
      orders: says("orders.empty"),
      // The fake Space has no projects, pages or machines: their window shown is the page.
      develop: `[...document.querySelectorAll('.develop')].some((e) => e.offsetParent !== null)`,
      pages: `[...document.querySelectorAll('.pages-win')].some((e) => e.offsetParent !== null)`,
      desktop: `[...document.querySelectorAll('.desk')].some((e) => e.offsetParent !== null)`,
      chat: `document.body.innerText.includes('Tidy up last week')`,
    };
    const out: string[] = [];
    let ok = true;
    const seen = new Map<string, number>();
    const tabRoute = (id: string) => `/app/${encodeURIComponent(id)}`;
    /** One open: that built-in's tab in front, with its page, name and icon; the same tab when opened before; no window, no new page. */
    const check = async (how: string, b: string, act: () => Promise<string | void>) => {
      const id = b === "chat" ? "chat:notes/writer" : `builtin:${b}`;
      const contents = contentsCount();
      const did = (await act()) ?? "done";
      await sleep(1800);
      const tab = views.list(selected).find((x) => x.id === id);
      const shown = await pageEval(id, shows[b]!);
      const said = shown === true ? "" : ` "${String(await pageEval(id, "document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160)"))}"`;
      const again = seen.has(id);
      // The page's mount stays while its tab does: a mark left in it is still there when it is opened again.
      const mark = String(await pageEval(id, `document.querySelector('.overlay:not(.off)')?.dataset.driveSeen ?? ''`));
      if (!again) {
        seen.set(id, contents);
        await pageEval(id, `(() => { const o = document.querySelector('.overlay:not(.off)'); if (o) o.dataset.driveSeen = '1'; })()`);
      }
      const reused = !again || mark === "1";
      const made = contentsCount() - contents;
      const ones = views.list(selected).filter((x) => x.id === id).length;
      const icon = String(await win!.webContents.executeJavaScript(`(() => { const i = document.querySelector('.dk-tab.on img'); return i ? (i.complete && i.naturalWidth > 0 ? 'drawn ' : 'not drawn ') + i.getAttribute('src').replace(/^.*\\//, '') : (document.querySelector('.dk-tab.on .dk-tab-glyph')?.textContent ?? 'none'); })()`));
      const leaked = views.list(selected).filter((x) => x.id.startsWith("page:") && /\/(\?|#|$)/.test(new URL(x.url).pathname + new URL(x.url).search)).length;
      const iconOk = b === "chat" ? icon === "💬" : icon === `drawn ${b}.svg`;
      const titleOk = b === "chat" ? tab?.title === "Writer" : tab?.title === pageTitle(b as PanelPage);
      const fine = did !== "not found" && hub.get().route === tabRoute(id) && !!tab && !!tab.page && titleOk && iconOk && shown === true && reused && made === 0 && ones === 1 && stray() === 0 && leaked === 0 && !!tab.url && !tab.url.startsWith("aispace-ui:");
      ok &&= fine;
      out.push(`${how} ${b}: ${did === "clicked" || did === "done" ? "" : `${did}, `}tab "${tab?.title ?? "none"}" ${icon}, page ${shown === true ? "shown" : `${String(shown)}${said}`}, ${again ? (reused ? "same tab" : "another tab ✗") : "new tab"}${made ? `, ${made} new pages ✗` : ""}${fine ? "" : ` ✗ (route ${hub.get().route}, windows ${stray()}, tabs ${views.list(selected).map((x) => x.id).join(",")})`}`);
      go("/");
      await sleep(300);
    };
    const layout = JSON.parse(String(await js(`fetch('/api/panel/layout').then((r) => r.text())`))) as { layout: { screens: { items: string[] }[] } };
    const screenOf = (b: string) => layout.layout.screens.findIndex((x) => x.items.includes(`builtin:${b}`)) + 1;
    for (const b of builtins) {
      // A tile of the screen it is pinned to (Orders is on screen 2, as on the real Space).
      await check(`screen ${screenOf(b)} tile`, b, async () => {
        runPanel({ screen: screenOf(b) });
        await sleep(900);
        return click(tile(b));
      });
      await check("library tile", b, async () => {
        runPanel({ page: "library" });
        await sleep(900);
        return click(tile(b));
      });
      // The command box on home: the built-in's name (its id, which it knows in every language), then Enter.
      await check("command box", b, async () => {
        runPanel({ screen: 1 });
        await sleep(900);
        if ((await click(`document.querySelector('.omni-field')`)) !== "clicked") return "not found";
        const wc = win!.webContents;
        if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
        await wc.debugger.sendCommand("Input.insertText", { text: b });
        await sleep(500);
        await cdpKey(wc, "Enter", "Enter", 13);
      });
      // A widget's row that links to the built-in's page (`/?page=…`).
      await check("widget link", b, async () => {
        runPanel({ screen: 1 });
        await sleep(900);
        return click(`[...document.querySelectorAll('.page:not([inert]) .widget-list a')].find((a) => a.innerText.includes(${JSON.stringify(`Go to ${b}`)}))`);
      });
      // aispace://open?app=<name> (or builtin:<name>) and --open=builtin:<name>, with the Library in front.
      await check("aispace://", b, async () => {
        runPanel({ page: "library" });
        await sleep(900);
        onLink(`aispace://open?app=${b === "orders" ? "builtin:orders" : b}`);
      });
      await check("--open", b, async () => openKey(`builtin:${b}`));
    }
    // The app menu's Settings, Inbox and Terminal, with an app's tab in front.
    const notes = sp.monitor.apps.find((a) => a.ref === "notes");
    for (const [cmd, b] of [["space-settings", "settings"], ["inbox", "inbox"], ["terminal", "terminal"]] as const) {
      if (notes) perform(openEntry(notes, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
      await sleep(1200);
      await check("app menu over a tab", b, async () => runCommand(cmd));
    }
    // The Terminal's tab connects over the socket shim: ＋ makes a session, its socket opens; the
    // session and its screen stay while another page is in front and the tab comes back; ✕ ends them.
    {
      perform(builtinPage("terminal"), sp.conn.id);
      await sleep(800);
      const did = await pageClick(`document.querySelector('.overlay:not(.off) .term .term-new')`);
      await sleep(2500);
      const open = await pageEval("builtin:terminal", `!!document.querySelector('.term-tab.open') && !!document.querySelector('.xterm')`);
      const fine = did === "clicked" && open === true && sockets.count >= 1;
      ok &&= fine;
      out.push(`terminal tab: ＋ ${did}, session ${open}, sockets ${sockets.count}${fine ? "" : " ✗"}`);
      const live = sockets.count;
      await pageEval("builtin:terminal", `document.querySelector('.term-tab.open')?.setAttribute('data-drive-kept', '1')`);
      go("/");
      await sleep(600);
      perform(builtinPage("settings"), sp.conn.id);
      await sleep(600);
      const hidden = String(await panelFrame()?.executeJavaScript(`(() => { const t = document.querySelector('.term'); return t ? (t.closest('.overlay').classList.contains('off') ? 'hidden' : 'shown') : 'gone'; })()`));
      await personClick(win!.webContents, `[...document.querySelectorAll('.dk-tab-main')].find((b) => b.innerText.trim() === ${JSON.stringify(pageTitle("terminal"))})`);
      await sleep(800);
      const kept = await pageEval("builtin:terminal", `!!document.querySelector('.term-tab.open[data-drive-kept="1"]') && !!document.querySelector('.overlay:not(.off) .xterm')`);
      const survived = hub.get().route === tabRoute("builtin:terminal") && hidden === "hidden" && kept === true && sockets.count === live;
      ok &&= survived;
      out.push(`terminal away and back: ${hidden} under Settings, session kept ${kept}, sockets ${live} → ${sockets.count}${survived ? "" : ` ✗ (route ${hub.get().route})`}`);
      // ✕ in the bar: the page leaves the panel's document, and its session's socket with it.
      await personClick(win!.webContents, `document.querySelector('.dk-tab.on .dk-tab-close')`);
      seen.delete("builtin:terminal");
      await sleep(1000);
      const gone = String(await panelFrame()?.executeJavaScript(`document.querySelectorAll('.term-tab.open').length`));
      const closed = gone === "0" && sockets.count === 0 && !views.list(selected).some((x) => x.id === "builtin:terminal");
      ok &&= closed;
      out.push(`terminal tab ✕: sessions left ${gone}, sockets ${sockets.count}${closed ? "" : " ✗"}`);
      views.close(sp.conn.id, "builtin:settings");
      seen.delete("builtin:settings");
      go("/");
    }
    /** An open that stays in the panel (as a browser shows the launcher with that window over it): the panel's window, no new tab. */
    const inPanel = async (how: string, heading: string, act: () => Promise<string | void>) => {
      const tabs = views.list(selected).length;
      const did = (await act()) ?? "done";
      await sleep(1500);
      const text = String((await js(`[...document.querySelectorAll('.overlay:not(.off)')].map((e) => e.innerText).join(' ').replace(/\\s+/g, ' ').trim()`)) ?? "");
      const fine = did !== "not found" && hub.get().route === "/" && views.list(selected).length === tabs && stray() === 0 && text.startsWith(heading);
      ok &&= fine;
      out.push(`${how}: ${did === "clicked" || did === "done" ? "" : `${did}, `}route ${hub.get().route}, +tabs ${views.list(selected).length - tabs}, panel shows "${text.slice(0, 24)}"${fine ? "" : " ✗"}`);
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await sleep(300);
      await js(`document.querySelectorAll('.overlay:not(.off)').forEach((o) => o.dispatchEvent(new MouseEvent('click', { bubbles: true })))`);
      await sleep(300);
    };
    // The real Space's Orders thread (`/#order=7`): its link in the Inbox's tab, and as a notification's.
    await inPanel("the Inbox tab's Orders thread link", pageWords(lang(), "orders.title"), async () => {
      perform(builtinPage("inbox"), sp.conn.id);
      await sleep(1200);
      await pageClick(`[...document.querySelectorAll('.overlay:not(.off) :is(.inbox-row, li, button)')].find((e) => (e.innerText || '').includes('Waiting for you'))`);
      await sleep(800);
      return pageClick(`[...document.querySelectorAll('.overlay:not(.off) a.inbox-pill')].find((a) => a.getAttribute('href') === '/#order=7')`);
    });
    ok &&= views.list(selected).some((x) => x.id === "builtin:inbox");
    await inPanel("notification link /#order=7", pageWords(lang(), "orders.title"), async () => openUrl(new URL("/#order=7", sp.conn.url).href));
    await inPanel("link /#inbox", pageWords(lang(), "inbox.title"), async () => openUrl(new URL("/#inbox", sp.conn.url).href));
    // A chat page (the tray's running turn, Quick Chat's link): its tab, resuming the conversation;
    // the fake's running turn of notes/writer is that session ("Tidy up last week's meeting notes").
    await check("chat page link", "chat", async () => openUrl(new URL("/?page=chat&agent=notes%2Fwriter&session=sess-r1", sp.conn.url).href));
    views.close(sp.conn.id, "chat:notes/writer");
    seen.delete("chat:notes/writer");
    // The floating chat (an agent's tile stays in the panel), then its "Open in a new tab" button.
    await check("floating chat's Open in a new tab", "chat", async () => {
      runPanel({ hash: "chat=notes%2Fwriter" });
      await sleep(1500);
      const floating = String(await js(`!!document.querySelector('.overlay:not(.off) .chat .icon-btn[aria-label=${JSON.stringify(pageWords(lang(), "chat.openTab"))}]')`));
      if (floating !== "true") return "no floating chat";
      await js(`(() => { const r = [...document.querySelectorAll('.chat-row, .chat-sessions button, button')].find((e) => (e.innerText || '').includes('Tidy up last week')); r && r.click(); })()`);
      await sleep(800);
      return click(`document.querySelector('.overlay:not(.off) .chat .icon-btn[aria-label=${JSON.stringify(pageWords(lang(), "chat.openTab"))}]')`);
    });
    // A package app's tab on the Space's own origin: its links to a built-in open that built-in's tab
    // (never the Space's panel in that tab or a window); its link to `/` shows the panel.
    const digest = sp.monitor.apps.find((a) => a.ref === "digest");
    if (digest) {
      const into = async (b: string, id: string) => {
        perform(openEntry(digest, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
        await sleep(1200);
        await check(`package app's ${id === "settings" ? "target=_blank" : "same-tab"} link`, b, async () => clickIn(views.tab(sp.conn.id, "app:digest")?.view.webContents, `document.getElementById(${JSON.stringify(id)})`, false));
      };
      await into("settings", "settings");
      await into("inbox", "inbox");
      perform(openEntry(digest, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
      await sleep(1000);
      const home = await clickIn(views.tab(sp.conn.id, "app:digest")?.view.webContents, `document.getElementById('home')`, false);
      await sleep(1500);
      const stays = views.tab(sp.conn.id, "app:digest")?.view.webContents.getURL() ?? "";
      const back = home === "clicked" && hub.get().route === "/" && stays.includes("/_space/apps/digest");
      ok &&= back;
      out.push(`package app's link to /: route ${hub.get().route}, its tab still on ${stays.replace(sp.conn.url.replace(/\/$/, ""), "")}${back ? "" : " ✗"}`);
      views.close(sp.conn.id, "app:digest");
    } else {
      ok = false;
      out.push("no package app ✗");
    }
    // A page tab's own link to an app: the app's tab.
    {
      perform(builtinPage("inbox"), sp.conn.id);
      await sleep(800);
      await pageEval("builtin:inbox", `void window.open('/apps/notes/', '_blank')`);
      await sleep(1500);
      const fine = hub.get().route === tabRoute("app:notes") && stray() === 0;
      ok &&= fine;
      out.push(`the Inbox tab's link to Notes: route ${hub.get().route}${fine ? "" : " ✗"}`);
      views.close(sp.conn.id, "app:notes");
    }
    // ✕ on a built-in's page (it goes to `/`, the launcher in a browser's tab): its tab closes, the panel shows.
    {
      perform(builtinPage("settings"), sp.conn.id);
      await sleep(1000);
      const did = await pageClick(`document.querySelector('.overlay:not(.off) .settings .win-close')`);
      await sleep(1200);
      const unmounted = String(await panelFrame()?.executeJavaScript(`document.querySelectorAll('.panel.settings').length`));
      const fine = did === "clicked" && hub.get().route === "/" && !views.list(selected).some((x) => x.id === "builtin:settings") && unmounted === "0";
      ok &&= fine;
      out.push(`✕ on the Settings page: ${did}, route ${hub.get().route}, settings left mounted ${unmounted}, tabs ${views.list(selected).map((x) => x.id).join(",")}${fine ? "" : " ✗"}`);
    }
    // A real app still opens as its tab.
    runPanel({ page: "library" });
    await sleep(900);
    await click(`document.querySelector('.page:not([inert]) .tile[data-entry="app:notes"]')`);
    await sleep(1500);
    const appTab = hub.get().route === tabRoute("app:notes");
    ok &&= appTab;
    out.push(`app tile: route ${hub.get().route}`);
    // Nothing opened a window, and no tab ever showed the Space's own panel page.
    const panelTabs = views.list(selected).filter((x) => x.id.startsWith("page:")).map((x) => x.id);
    ok &&= stray() === 0 && panelTabs.length === 0;
    out.push(`windows ${stray()}, tabs of the Space's panel [${panelTabs.join(",")}], tabs [${views.list(selected).map((x) => x.id).join(",")}]`);
    for (const x of views.list(selected)) views.close(selected!, x.id);
    go("/");
    // An app whose page shows nothing: its tab shows the card with Reload, not a bare ground.
    const blank = sp.monitor.apps.find((a) => a.ref === "blank");
    if (blank) perform(openEntry(blank, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
    await sleep(10_000);
    const problem = views.list(selected).find((x) => x.id === "app:blank")?.problem ?? "none";
    ok &&= problem === "empty";
    out.push(`app with an empty page: ${problem}`);
    return { ok, detail: out.join("; ") };
  }
  if (name === "inbox") {
    // Unread threads read in the Inbox's tab, as a person does: back on the Panel, the Inbox tile's
    // badge, the bar's, the tray's title and the Dock's count are all 0 at once (not at the next 30 s look).
    const js = (code: string) => within(Promise.resolve(panelFrame()?.executeJavaScript(code)), 4000);
    if ((await js(`!!document.querySelector('.auth-card input[type=password]')`)) === true) {
      await js(`(() => { const i = document.querySelector('.auth-card input[type=password]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); })()`);
      await sleep(3000);
    }
    const tile = `(() => { const t = [...document.querySelectorAll('.page:not([inert]) .tile')].find((e) => e.innerText.split('\\n').some((l) => l.trim() === 'Inbox')); return t ? (t.querySelector('.badge, [class*=badge]')?.textContent ?? '').trim() : 'no tile'; })()`;
    const counts = async () => {
      const live = sp.monitor.live;
      const tray = AppTray.current?.tray;
      return { bar: badgeCount(hub.get().live[sp.conn.id]), tile: String(await js(tile)), tray: tray && platform === "darwin" ? tray.getTitle() : trayModel(ctx).title, dock: totalUnread([live]) };
    };
    runPanel({ page: "home" });
    await sleep(1500);
    const before = await counts();
    await js(`(() => { const t = [...document.querySelectorAll('.page:not([inert]) .tile')].find((e) => e.innerText.split('\\n').some((l) => l.trim() === 'Inbox')); t && t.click(); })()`);
    await sleep(1800);
    const inTab = hub.get().route === `/app/${encodeURIComponent("builtin:inbox")}`;
    const clicked = await pageEval("builtin:inbox", `(() => { const b = [...document.querySelectorAll('.overlay:not(.off) .inbox-pill')].find((e) => e.innerText.includes('Mark all read')); if (!b) return 'no button'; b.click(); return 'clicked'; })()`);
    const at = Date.now();
    await sleep(2500);
    // Back to the Panel, as the bar's Panel tab does.
    go("/");
    await sleep(800);
    const after = await counts();
    const ok = before.bar === 3 && inTab && clicked === "clicked" && after.bar === 0 && (after.tile === "" || after.tile === "0") && after.dock === 0 && !/\d/.test(after.tray);
    return { ok, detail: `before ${JSON.stringify(before)}; Inbox tab ${inTab}; mark all read: ${clicked}; ${Date.now() - at} ms later, on the Panel ${JSON.stringify(after)}` };
  }
  if (name === "maximize") {
    // Windows and Linux: the drawn window buttons show Restore while the window is maximized.
    win!.maximize();
    await sleep(800);
    const label = String(await win!.webContents.executeJavaScript(`document.querySelectorAll('.dk-wincontrols button')[1]?.getAttribute('aria-label') ?? 'none'`));
    return { ok: hub.get().window.maximized && label === t("windowRestore"), detail: `maximized ${hub.get().window.maximized}; middle button "${label}"` };
  }
  if (name === "popups") {
    // An app's own windows: Present (a link with target=_blank on the app's origin) opens a window of
    // the client with its opener; the presenter's Audience window answers its message; a link to
    // another site goes to the browser; a script's window.open without a click opens nothing;
    // fullscreen covers the window; closing the tab closes its windows.
    const app = sp.monitor.apps.find((a) => a.ref === "slides");
    if (!app) return { ok: false, detail: "no slides app" };
    perform(openEntry(app, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
    await sleep(1800);
    const tab = views.tab(sp.conn.id, "app:slides");
    if (!tab) return { ok: false, detail: "no tab" };
    const wc = tab.view.webContents;
    const click = async (w: Electron.WebContents, sel: string) => {
      const r = (await within(w.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`), 3000)) as [number, number] | null | string;
      if (!Array.isArray(r)) return false;
      const [x, y] = [Math.round(r[0]), Math.round(r[1])];
      w.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      w.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      return true;
    };
    const windows = () => views.popupsOf(sp.conn.id, "app:slides");
    const out: string[] = [];
    // A script's window.open, no click: nothing opens.
    await within(wc.executeJavaScript(`void window.open("present")`), 2000);
    await sleep(800);
    const noGesture = windows().length;
    out.push(`window.open without a click: ${noGesture} windows`);
    // Another site: the browser.
    const sent = sentToBrowser.length;
    await click(wc, "#ext");
    await sleep(900);
    const ext = sentToBrowser.slice(sent).join(" ");
    out.push(`another site: browser ${ext || "none"}, ${windows().length} windows`);
    // Present: a window of the client, with its opener.
    await click(wc, "#present");
    await sleep(1800);
    const presenter = windows()[0];
    const by = presenter ? String(await within(presenter.webContents.executeJavaScript(`document.getElementById("by")?.textContent`), 3000)) : "no window";
    out.push(`Present: ${windows().length} window, opened by ${by}, at ${presenter?.webContents.getURL() ?? ""}, ${presenter ? presenter.getSize().join("×") : ""}`);
    // Audience from the presenter: a second window, and a message there and back.
    let exchange = "no presenter";
    if (presenter) {
      await click(presenter.webContents, "#audience");
      exchange = String(await within(presenter.webContents.executeJavaScript(`window.__exchange`), 6000));
    }
    const two = windows().length;
    out.push(`Audience: ${two} windows, exchange ${exchange}`);
    // Audience again: the window of that name is reused.
    if (presenter) await click(presenter.webContents, "#audience");
    await sleep(900);
    const reused = windows().length;
    out.push(`Audience again: ${reused} windows`);
    // Fullscreen in the tab: the view covers the window; Escape returns.
    await click(wc, "#fs");
    await sleep(1500);
    const [cw, ch] = win!.getContentSize();
    const full = tab.view.getBounds();
    const covered = full.x === 0 && full.y === 0 && full.width === cw && full.height === ch;
    wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    await sleep(1500);
    const back = tab.view.getBounds();
    const returned = back.y > 0;
    out.push(`fullscreen: view ${full.width}×${full.height} at ${full.x},${full.y} of ${cw}×${ch}; after Escape at y ${back.y}`);
    // Closing the tab closes its windows.
    const all = windows();
    views.close(sp.conn.id, "app:slides");
    await sleep(800);
    const closed = all.every((w) => w.isDestroyed());
    out.push(`tab closed: windows closed ${closed}`);
    // A package app on an origin of its own (the owner's Web Slides): its catalogue address on the
    // Space redirects with a ticket to it; Present, a relative target=_blank rel=noopener link there,
    // clicked with real mouse input, opens a window of the client (with no opener), not the browser;
    // a link to another site in its page goes to the browser.
    let decksOk = false;
    const decks = sp.monitor.apps.find((a) => a.ref === "decks");
    if (decks) {
      perform(openEntry(decks, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
      await sleep(2500);
      const dt = views.tab(sp.conn.id, "app:decks");
      const dwc = dt?.view.webContents;
      const at = dwc?.getURL() ?? "";
      const mouse = async (w: Electron.WebContents, sel: string) => {
        const r = (await within(w.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`), 3000)) as [number, number] | null | string;
        if (!Array.isArray(r)) return false;
        if (!w.debugger.isAttached()) w.debugger.attach("1.3");
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await w.debugger.sendCommand("Input.dispatchMouseEvent", { type, x: Math.round(r[0]), y: Math.round(r[1]), button: "left", clickCount: 1 });
        w.debugger.detach();
        return true;
      };
      const before = sentToBrowser.length;
      const clicked = !!dwc && (await mouse(dwc, "#present"));
      await sleep(1800);
      const dw = views.popupsOf(sp.conn.id, "app:decks");
      const shown = dw[0] ? String(await within(dw[0].webContents.executeJavaScript(`document.getElementById("presenting") ? "presenting, opener " + document.getElementById("by").textContent : document.title`), 3000)) : "no window";
      const handed = sentToBrowser.slice(before);
      const appOrigin = origin(at) ?? "";
      out.push(`own origin: tab at ${appOrigin} opened at ${origin(sp.conn.url)}, origins ${dt?.origins.join(" ")}; Present (mouse ${clicked}): ${dw.length} window at ${dw[0]?.webContents.getURL() ?? ""}, ${shown}, browser ${handed.join(" ") || "none"}`);
      const awayFrom = sentToBrowser.length;
      if (dwc) await mouse(dwc, "#away");
      await sleep(900);
      const away = sentToBrowser.slice(awayFrom).join(" ");
      out.push(`Elsewhere: browser ${away || "none"}, tab at ${origin(dwc?.getURL() ?? "")}`);
      decksOk = !!dt && !sameOrigin(at, sp.conn.url) && !!dt.origins.find((x) => sameOrigin(x, at)) && clicked && dw.length === 1 && dw[0]!.webContents.getURL() === `${appOrigin}/present/d1/` && shown === "presenting, opener none" && handed.length === 0 && away.includes("example.com/decks") && sameOrigin(dwc!.getURL(), at);
      views.close(sp.conn.id, "app:decks");
    } else out.push("no decks app");
    const ok = noGesture === 0 && ext.includes("example.com/slides") && by === "the deck" && two === 2 && exchange === "pong:opener" && reused === 2 && covered && returned && closed && decksOk;
    return { ok, detail: out.join("; ") };
  }
  if (name === "downloads" || name.startsWith("downloads-")) return driveDownloads(name, sp);
  if (name === "flicker") {
    // Every change of page recorded frame by frame as the system draws the window (src/main/flicker.ts).
    const r = await driveFlicker(
      {
        win: win!,
        panelFrame,
        route: () => hub.get().route,
        go,
        tabs: () => views.list(selected),
        tabWc: (id) => views.tab(sp.conn.id, id)?.view.webContents,
        openApp: (ref) => {
          const entry = sp.monitor.apps.find((a) => a.ref === ref);
          if (entry) perform(openEntry(entry, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
        },
        library: () => runCommand("home"),
        bar: 44,
        log: say,
        ...(process.env.AI_SPACE_FLICKER_OUT ? { out: process.env.AI_SPACE_FLICKER_OUT } : {}),
      },
      { slow: process.env.AI_SPACE_FLICKER_SLOW === "1", theme: flags.theme ?? "light" },
    );
    if (process.env.AI_SPACE_FLICKER_JSON) await writeFile(process.env.AI_SPACE_FLICKER_JSON, JSON.stringify(r.transitions.map((t) => ({ label: t.label, flashes: t.flashes, settledMs: t.settledMs, frames: t.frames.map((f) => `${Math.round(f.t)}:${f.verdict}:${f.dPrev.toFixed(1)}/${f.dFinal.toFixed(1)}/${f.flatness.toFixed(1)}`) }))));
    return { ok: r.ok, detail: r.detail };
  }
  if (name === "bar-tint") {
    // How far the bar is behind an app that changes its own colours, frame by frame (src/main/bar-tint.ts).
    const open = (ref: string) => {
      const entry = sp.monitor.apps.find((a) => a.ref === ref);
      if (entry) perform(openEntry(entry, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
    };
    return driveBarTint({
      win: win!,
      tabs: () => views.list(selected),
      tabWc: (id) => views.tab(sp.conn.id, id)?.view.webContents,
      openApp: open,
      go,
      appearance: async (mode) => {
        // As the system's own theme turning would (a --theme flag holds the client's theme otherwise).
        nativeTheme.themeSource = mode;
        await ctx.settings.set({ appearance: mode });
      },
      log: say,
    });
  }
  if (name === "screens") {
    // The Panel tab and the panel's row: the library left of home, then the screens. The menu's
    // Previous/Next Page, the arrows and a swipe move along it, the library included; the menu's
    // Library and New Screen, Escape in the library, the bar's Panel from the library and from a tab.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const shell = (code: string) => win!.webContents.executeJavaScript(code);
    const where = async () => {
      const page = String(await js(`document.documentElement.dataset.panelPage`));
      const bar = String(await shell(`[document.querySelector('.dk-tab-lib') ? 'library tab' : '', document.querySelector('.dk-tab-home.on') ? 'panel' : '', document.querySelector('.dk-pages, .dk-page') ? 'dots' : ''].filter(Boolean).join(' ')`));
      return `${page} [${bar}]`;
    };
    const edges = async () => String(await js(`['left', 'right'].filter((s) => document.querySelector('.page:not([inert]) .edge.' + s)).join(',') || 'none'`));
    const out: string[] = [];
    const step = async (label: string, run: () => unknown, wait = 700) => {
      await run();
      await sleep(wait);
      const w = await where();
      out.push(`${label}: ${w}`);
      return w;
    };
    const key = (k: string) => () => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true }))`);
    // A two-finger swipe to the right (wheel deltas to the left) goes to the previous page; to the left, the next.
    const wheel = (dx: number) => () => js(`(async () => { for (let i = 0; i < 12; i++) { document.querySelector('.page:not([inert]) .shell').dispatchEvent(new WheelEvent('wheel', { deltaX: ${dx}, deltaY: 0, bubbles: true })); await new Promise((r) => setTimeout(r, 16)); } })()`);
    // The Panel tab is a plain tab: nothing opens under it; and the bar has no Settings button.
    const under = async () => String(await shell(`(() => { const b = document.querySelector('.dk-tab-home .dk-tab-main'); return [b?.hasAttribute('aria-haspopup') ? 'popup' : '', b?.hasAttribute('aria-expanded') ? 'expanded' : '', document.querySelector('.dk-settings-btn') ? 'gear' : ''].filter(Boolean).join(',') || 'plain'; })()`));
    const chrome = String(await js(`[document.querySelector('.dock') ? 'dock' : '', document.querySelector('.screens-hint') ? 'hint' : ''].filter(Boolean).join(',') || 'none'`));
    out.push(`panel's own dock, hint at home: ${chrome}`);
    const homeEdges = await edges();
    out.push(`edges at home: ${homeEdges}`);
    const plain = await under();
    out.push(`the Panel tab: ${plain}`);
    const start = await where();
    out.push(`start: ${start}`);
    const next = await step("Next Page", () => runCommand("next-page"));
    const end = await step("Next Page at the last", () => runCommand("next-page"));
    const prev = await step("Previous Page", () => runCommand("previous-page"));
    const lib = await step("Previous Page at home", () => runCommand("previous-page"), 1200);
    const libEdges = await edges();
    out.push(`edges in the library: ${libEdges}`);
    const libEnd = await step("Previous Page in the library", () => runCommand("previous-page"));
    const fromLib = await step("Next Page in the library", () => runCommand("next-page"), 1200);
    const keyLib = await step("← at home", key("ArrowLeft"), 1200);
    const keyHome = await step("→ in the library", key("ArrowRight"), 1200);
    const swipeLib = await step("swipe right at home", wheel(-25), 1200);
    const swipeHome = await step("swipe left in the library", wheel(25), 1200);
    const lib2 = await step("Library (menu)", () => runCommand("home"), 1200);
    const back = await step("bar's Panel in the library", () => shell(`document.querySelector('.dk-tab-home .dk-tab-main').click()`), 1200);
    const again = await step("bar's Panel with a screen in front", () => shell(`document.querySelector('.dk-tab-home .dk-tab-main').click()`));
    const next2 = await step("Next Page", () => runCommand("next-page"));
    const swipeBack = await step("swipe right", wheel(-25));
    const swipeNext = await step("swipe left", wheel(25));
    await step("Library (menu) from screen 2", () => runCommand("home"), 1200);
    const esc = await step("Escape in the library", key("Escape"), 1200);
    const made = await step("New Screen (menu)", () => runCommand("new-screen"), 1200);
    // An app's tab in front: the Panel tab is not marked; the bar's Panel brings the Panel back, at the screen it showed.
    const sp2 = spaces.get(selected)!;
    const entry = sp2.monitor.apps.find((a) => a.ref === "notes");
    if (entry) perform(openEntry(entry, { space: sp2.conn.url, lang: lang(), apps: sp2.monitor.apps }), sp2.conn.id);
    const inTab = await step("an app's tab", () => undefined, 1500);
    const fromTabPanel = await step("bar's Panel from the tab", () => shell(`document.querySelector('.dk-tab-home .dk-tab-main').click()`), 1200);
    const routeAfterPanel = hub.get().route;
    if (entry) perform(openEntry(entry, { space: sp2.conn.url, lang: lang(), apps: sp2.monitor.apps }), sp2.conn.id);
    await sleep(1200);
    const fromTab = await step("Library (menu) from the tab", () => runCommand("home"), 1500);
    const ok =
      chrome === "none" &&
      homeEdges === "left,right" &&
      plain === "plain" &&
      start === "0 [panel]" &&
      next === "1 [panel]" &&
      end === next &&
      prev === start &&
      lib === "library [panel]" &&
      libEdges === "right" &&
      libEnd === lib &&
      fromLib === start &&
      keyLib === lib &&
      keyHome === start &&
      swipeLib === lib &&
      swipeHome === start &&
      lib2 === lib &&
      back === start &&
      again === start &&
      next2 === next &&
      swipeBack === start &&
      swipeNext === next &&
      esc === next &&
      made === "2 [panel]" &&
      /\[\]$/.test(inTab) &&
      fromTabPanel === "2 [panel]" &&
      routeAfterPanel === "/" &&
      fromTab === lib;
    return { ok, detail: out.join("; ") };
  }
  return { ok: false, detail: "unknown flow" };
}

/** A click with real mouse input (CDP) at the middle of what `sel` finds in that page, or at a point; false when it is not there. */
async function cdpClick(w: Electron.WebContents, at: string | [number, number]): Promise<boolean> {
  const r = typeof at === "string" ? ((await within(w.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(at)})?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`), 3000)) as [number, number] | null | string) : at;
  if (!Array.isArray(r)) return false;
  const attached = w.debugger.isAttached();
  if (!attached) w.debugger.attach("1.3");
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await w.debugger.sendCommand("Input.dispatchMouseEvent", { type, x: Math.round(r[0]), y: Math.round(r[1]), button: "left", clickCount: 1 });
  if (!attached) w.debugger.detach();
  return true;
}

/**
 * Downloads, driven with real mouse input against the fake Space's app Files (dev/fake-files.ts),
 * saved into the run's own `--downloads` folder. `downloads` checks every shape: an attachment, a
 * `download` attribute, `target=_blank` and `window.open` to an attachment (the window that carried
 * it closes), a blob a script saves, an attachment on another site (the browser), a slow one
 * (progress on the bar and the Dock, a second click on it, Cancel in the list), one that breaks
 * (said, then Retry), the package app Decks' `target=_blank` to the Space's file, and the panel's
 * own: a blob it saves and a `target=_blank` link to a file of the Space (the tab that carried it
 * closes). The others stop at a state for its picture: running, failed, the notice at the start,
 * the notice at the end.
 */
/**
 * The client's settings in the Settings tab (docs/electron-desktop.md#settings), as a person reaches
 * them: Settings… (the "preferences" command the menu and the tray run), ⌘, , the app menu's item and the Settings tile all end in the one tab of
 * the Space; each of the client's sections there shows its own content; a switch and a choice reach
 * the main process; every place that named a section lands on it; no other page has the bridge.
 */
async function driveSettings(sp: Space): Promise<{ ok: boolean; detail: string }> {
  const out: string[] = [];
  let ok = true;
  const note = (what: string, fine: boolean, detail = "") => {
    ok &&= fine;
    out.push(`${what}${detail ? ` ${detail}` : ""}${fine ? "" : " ✗"}`);
  };
  const ID = SETTINGS_TAB;
  const route = `/app/${encodeURIComponent(ID)}`;
  const js = (code: string) => pageEval(ID, code);
  // The Settings tab is a page of the panel's own document: opening it makes no page of its own.
  const contents0 = contentsCount();
  const shownKey = async () => String(await js(`(() => { const b = document.querySelector('.setnav button.on, .setnav button[aria-current]'); const c = document.querySelector('.sethost [data-client-page]'); const k = b?.dataset.section ?? 'none'; return c ? '${CLIENT_PAGE_KEY}' : k.startsWith('client:') ? 'loading ' + k : k; })()`));
  /** The Desktop Client part at the top of the page's scroll (a deep link lands on its heading), or none. */
  const topPart = async () => String(await js(`(() => { const body = document.querySelector('.setbody'); const parts = [...document.querySelectorAll('.sethost [data-client-section]')]; if (!body || !parts.length) return 'none'; const top = body.getBoundingClientRect().top; const p = parts.find((e) => e.getBoundingClientRect().bottom > top + 40); return p ? p.dataset.clientSection : 'none'; })()`));
  const until = async (test: () => boolean | Promise<boolean>, ms = 4000) => {
    for (let t = 0; t < ms; t += 150) {
      if (await test()) return true;
      await sleep(150);
    }
    return !!(await test());
  };
  const ones = () => views.list(sp.conn.id).filter((x) => x.id === ID).length;
  /** The Settings tab in front at a client section (any, or `want`), shown by the panel's document, no page of its own made. */
  const inTab = async (how: string, want?: string) => {
    const there = await until(async () => hub.get().route === route && (await shownKey()) === (want ?? (await shownKey())) && (await shownKey()).startsWith(want ? "" : "client:"), 5000);
    const key = await shownKey();
    const same = contentsCount() === contents0;
    note(how, there && ones() === 1 && same, `→ route ${hub.get().route}, section ${key}, tabs ${ones()}${same ? "" : `, ${contentsCount() - contents0} new pages`}`);
  };

  // Settings… (the app menu's, the tray's): the tab at the Desktop Client page.
  runCommand("preferences");
  await inTab("Settings… (preferences)", CLIENT_PAGE_KEY);
  const nav = JSON.parse(String(await js(`JSON.stringify([...document.querySelectorAll('.setnav button[data-section]')].map((b) => b.dataset.section))`))) as string[];
  note("one Desktop Client item, last in the nav", nav.filter((k) => k.includes(":")).join() === CLIENT_PAGE_KEY && nav.at(-1) === CLIENT_PAGE_KEY && !(await js(`!!document.querySelector('.setnav h4')`)), nav.join(","));
  note("the Space's own sections above it", nav.length - 1 >= 5, String(nav.length - 1));
  go("/");
  await sleep(500);

  // ⌘, : the key, as a person presses it in the window (a hidden run has no key window, so the menu's accelerator may not see it).
  win!.webContents.focus();
  await cdpKey(win!.webContents, ",", "Comma", 188, process.platform === "darwin" ? 4 : 2);
  let byKey = await until(() => hub.get().route === route, 2500);
  let keyHow = "CDP keys";
  if (!byKey) {
    // Electron's own input events go through the window's key handling, the menu's key equivalents included.
    keyHow = "input events";
    const modifiers: ("meta" | "control")[] = [process.platform === "darwin" ? "meta" : "control"];
    win!.webContents.sendInputEvent({ type: "keyDown", keyCode: ",", modifiers });
    win!.webContents.sendInputEvent({ type: "keyUp", keyCode: ",", modifiers });
    byKey = await until(() => hub.get().route === route, 2500);
  }
  out.push(`${process.platform === "darwin" ? "⌘," : "Ctrl+,"} as ${keyHow} in the window: ${byKey ? "opened" : "not seen (a hidden run has no key window for the menu's accelerator; the item itself follows)"}`);
  if (byKey) await inTab("⌘,");
  go("/");
  await sleep(500);

  // The app menu's Settings… (what ⌘, runs): its item, by its shortcut.
  const items = (m: Electron.Menu): Electron.MenuItem[] => m.items.flatMap((i) => [i, ...(i.submenu ? items(i.submenu) : [])]);
  const menuItem = items(Menu.getApplicationMenu() ?? new Menu()).find((i) => /(^|\+)(,|Comma)$/i.test(String(i.accelerator ?? "")) && !/shift/i.test(String(i.accelerator)));
  menuItem?.click();
  await inTab(`app menu "${menuItem?.label ?? "none"}" ${String(menuItem?.accelerator ?? "")}`, CLIENT_PAGE_KEY);

  // The Desktop Client page: each part under its heading with its own content, a chip that jumps to it; what is merged into the Space's sections is not here.
  const parts = CLIENT_SECTIONS.filter((id) => id !== "desk-pet");
  const listed = String(await js(`[...document.querySelectorAll('.sethost [data-client-section]')].map((e) => e.dataset.clientSection).join(',')`));
  note("its parts, in order", listed === parts.join(","), listed);
  for (const id of parts) {
    const r = JSON.parse(String(await js(`JSON.stringify((() => { const c = document.querySelector('.sethost [data-client-section="${id}"]'); return { text: (c?.innerText ?? '').replace(/\\s+/g, ' ').trim(), cards: c ? c.querySelectorAll('.setcard, .setrow').length : 0, head: c?.querySelector('.dk-part-title')?.innerText ?? '', wide: document.documentElement.scrollWidth > document.documentElement.clientWidth }; })())`)) || "{}") as { text: string; cards: number; head: string; wide: boolean };
    const did = await pageClick(`document.querySelector('.dk-chip[data-jump="${id}"]')`);
    // A part near the end lands as far as the page scrolls.
    const end = async () => Boolean(await js(`(() => { const b = document.querySelector('.setbody'); return !!b && b.scrollTop + b.clientHeight >= b.scrollHeight - 2; })()`));
    const landed = await until(async () => (await topPart()) === id || (await end()), 2000);
    note(`part ${id}`, r.text.length > 40 && r.cards > 0 && !!r.head && !r.wide && did === "clicked" && landed, `"${r.head}": ${r.cards} rows, chip ${did}${landed ? "" : `, top ${await topPart()}`}${r.wide ? ", wider than the page" : ""}`);
  }
  const merged = JSON.parse(String(await js(`JSON.stringify({ lang: !!document.querySelector('.sethost [data-client-section="general"] select'), voiceLang: !!document.querySelector('.sethost [data-client-section="voice"] select option[value="same"]') })`))) as { lang: boolean; voiceLang: boolean };
  note("no language, appearance or voice language rows of its own", !merged.lang && !merged.voiceLang, JSON.stringify(merged));

  // A switch end to end: Downloads › "Open the list when a download starts", clicked; the main process has it.
  const openList = () => !!(settings.features.downloads as { openList?: boolean } | undefined)?.openList;
  const before = openList();
  const sw = await pageClick(`[...document.querySelectorAll('.sethost [data-client-section="downloads"] input[role=switch]')].pop()`);
  const flipped = await until(() => openList() !== before, 2500);
  const drawnNow = async () => String(await js(`[...document.querySelectorAll('.sethost [data-client-section="downloads"] input[role=switch]')].pop()?.checked`));
  await until(async () => (await drawnNow()) === String(!before), 2500);
  const drawn = await drawnNow();
  note("downloads open-list switch", sw === "clicked" && flipped && drawn === String(!before), `(${sw}) main process ${before} → ${openList()}, switch drawn ${drawn}`);

  // A choice end to end: Quick Chat's shortcut, to Off. The select is focused and changed as a keyboard does it
  // (a mouse would open the system's own menu, which a hidden run cannot close).
  const shortcut = () => parseQuickChatSettings(settings.features["quick-chat"]).shortcut;
  const was = shortcut();
  await js(`(() => { const s = document.querySelector('.sethost [data-client-section="quick-chat"] select.setselect'); s.focus(); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'off'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const changed = await until(() => shortcut() === "off", 2500);
  const qcState = () => hub.get().features["quick-chat"] as { accelerator?: string | null } | undefined;
  await until(() => !qcState()?.accelerator, 2500);
  const qc = qcState();
  note("quick chat shortcut", changed, `${was} → ${shortcut()}, registered ${qc?.accelerator ?? "none"}`);

  // A Space's own section in the tab, then the Settings tile: the same tab, still on that section (as the panel keeps it).
  await pageClick(`document.querySelector('.setnav button[data-section="appearance"]')`);
  await until(async () => (await shownKey()) === "appearance");
  go("/");
  await sleep(600);
  runPanel({ page: "library" });
  await sleep(1200);
  const tile = await personClick(win!.webContents, `document.querySelector('.page:not([inert]) .tile[data-entry="builtin:settings"]')`, true);
  await inTab(`Settings tile (${tile})`, "appearance");

  // The desk pet's rows under the pet row of the Space's General, one place for the pet.
  await pageClick(`document.querySelector('.setnav button[data-section="general"]')`);
  await until(async () => (await shownKey()) === "general");
  const petText = async () => String(await js(`(() => { const r = document.querySelector('.setcard .sethost-rows [data-client-rows="desk-pet"]'); return r ? r.innerText.trim() : 'none'; })()`));
  await until(async () => (await petText()) !== "none", 2500);
  const petRows = await petText();
  note("the desk pet's rows in General", petRows !== "none", petRows);

  // Every place that named a section lands on it, in the same tab, without loading it again.
  await js(`window.__kept = 1`);
  const deep: [string, () => void, string][] = [
    ["Edit Connections (Space menu)", () => runCommand("edit-connections"), "connections"],
    ["the old route /preferences/voice", () => go("/preferences/voice"), "voice"],
    ["the floating ball's menu", () => ctx.nav.settings("floating-ball"), "floating-ball"],
    ["the tray's This Computer's Space line", () => ctx.nav.settings("local-space"), "local-space"],
    ["the desk pet's menu", () => ctx.nav.settings("desk-pet"), "desk-pet"],
    ["a route /settings/downloads (--route, a second launch)", () => go("/settings/downloads"), "downloads"],
  ];
  for (const [how, act, id] of deep) {
    go("/");
    await sleep(300);
    act();
    if (id === "desk-pet") {
      await inTab(how, "general");
      continue;
    }
    await inTab(how, CLIENT_PAGE_KEY);
    const at = await until(async () => (await topPart()) === id, 1500);
    note(`  at its heading`, at, await topPart());
  }
  note("never loaded again", (await js(`window.__kept`)) === 1);

  // The bridge is the panel's frame's own (through the window's page), never an app's tab's; it answers only the client's settings channels.
  const notes = sp.monitor.apps.find((a) => a.ref === "notes");
  if (notes) perform(openEntry(notes, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
  await sleep(2500);
  const appWc = views.tab(sp.conn.id, "app:notes")?.view.webContents;
  const bridges = { app: String(appWc ? await within(appWc.executeJavaScript("typeof window.space"), 3000) : "no page"), panel: String(await within(Promise.resolve(panelFrame()?.executeJavaScript("typeof window.space")), 3000)) };
  note("the bridge in the panel's frame only", bridges.app === "undefined" && bridges.panel === "object", JSON.stringify(bridges));
  const ask = (channel: string, arg: string) => js(`window.space.invoke(${JSON.stringify(channel)}, ${JSON.stringify(arg)}).then((r) => 'answered ' + JSON.stringify(r).slice(0, 40), (e) => 'refused: ' + e.message)`);
  const refused = { nav: String(await ask("nav.go", "/")), tabs: String(await ask("tabs.select", "app:notes")), state: String(await ask("state.get", "")) };
  note("its other channels refused", refused.nav.startsWith("refused") && refused.tabs.startsWith("refused") && refused.state.startsWith("answered"), JSON.stringify(refused));
  views.close(sp.conn.id, "app:notes");
  // The picture: the tab at the client's Voice section.
  ctx.nav.settings("voice");
  await sleep(1500);
  return { ok, detail: out.join("; ") };
}

/**
 * The client's settings with no Space to show them (none saved, signed out, out of reach):
 * Settings… opens the window's own Settings page, Connections and This Computer's Space among it.
 */
async function driveSettingsAlone(): Promise<{ ok: boolean; detail: string }> {
  const out: string[] = [];
  let ok = true;
  const note = (what: string, fine: boolean, detail = "") => {
    ok &&= fine;
    out.push(`${what}${detail ? ` ${detail}` : ""}${fine ? "" : " ✗"}`);
  };
  const shell = (code: string) => within(win!.webContents.executeJavaScript(code), 3000);
  const status = spaces.get(selected)?.monitor.status.kind ?? "no Space";
  await sleep(1500);
  const was = hub.get().route;
  runCommand("preferences");
  await sleep(1200);
  note(`(${status}, route was ${was}) Settings…`, hub.get().route === "/settings" && views.list(selected).length === 0, `→ ${hub.get().route}`);
  for (const id of ["connections", "local-space", "general", "desk-pet"] as const) {
    go(`/settings/${id}`);
    await sleep(800);
    const r = JSON.parse(String(await shell(`JSON.stringify((() => { const c = document.querySelector('.sethost [data-client-section="${id}"]'); return { text: (c?.innerText ?? '').replace(/\\s+/g, ' ').trim(), rows: c ? c.querySelectorAll('.setrow, .setcard').length : 0 }; })())`)) || "{}") as { text: string; rows: number };
    note(`part ${id}`, hub.get().route === `/settings/${id}` && r.text.length > 20 && r.rows > 0, `${hub.get().route}: ${r.rows} rows, "${r.text.slice(0, 48)}…"`);
  }
  // Nothing merged into a Space's section is out of reach here: the language row is the client's own.
  const langRow = Boolean(await shell(`!!document.querySelector('.sethost [data-client-section="general"] select option[value="system"]')`));
  note("language and appearance here", langRow);
  // The picture: Connections, where a Space is added or signed in again.
  go("/settings/connections");
  await sleep(800);
  return { ok, detail: out.join("; ") };
}

async function driveDownloads(name: string, sp: Space): Promise<{ ok: boolean; detail: string }> {
  const dir = flags.downloads ? resolve(flags.downloads) : "";
  if (!dir) return { ok: false, detail: "no --downloads folder" };
  const dl = (): DownloadsView => (hub.get().features.downloads as DownloadsView | undefined) ?? EMPTY_DOWNLOADS;
  const until = async <T,>(fn: () => T | null | undefined | false, ms: number): Promise<T | null> => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const v = fn();
      if (v) return v;
    }
    return null;
  };
  const files = sp.monitor.apps.find((a) => a.ref === "files");
  if (!files) return { ok: false, detail: "no files app" };
  perform(openEntry(files, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
  await sleep(1800);
  const tab = views.tab(sp.conn.id, "app:files");
  if (!tab) return { ok: false, detail: "no tab" };
  const wc = tab.view.webContents;
  const items = (asked: string) => dl().items.filter((d) => d.asked === asked);
  const one = (asked: string, state: string) => items(asked).find((d) => d.state === state);
  const openList = async () => {
    if (!(await win!.webContents.executeJavaScript(`!!document.querySelector('.dk-dl-card')`))) await cdpClick(win!.webContents, ".dk-dl-btn");
    await sleep(400);
  };
  const out: string[] = [];
  let ok = true;
  const check = (label: string, pass: boolean, detail: string) => {
    out.push(`${label}: ${pass ? "ok" : "FAIL"} (${detail})`);
    if (!pass) ok = false;
  };

  if (name === "downloads-running" || name === "downloads-toast") {
    await cdpClick(wc, "#slow");
    await until(() => one("big.bin", "running")?.received, 4000);
    if (name === "downloads-running") {
      await sleep(900);
      await openList();
    } else await sleep(300);
    const d = one("big.bin", "running");
    return { ok: !!d, detail: d ? `big.bin ${d.received}/${d.total}, progress ${dl().progress.toFixed(2)}` : "not running" };
  }
  if (name === "downloads-saved") {
    await cdpClick(wc, "#same");
    const d = await until(() => one("report.pdf", "done"), 4000);
    await sleep(300);
    return { ok: !!d, detail: `report.pdf ${d?.state ?? "missing"}; notice ${dl().toast?.kind ?? "none"}` };
  }
  if (name === "downloads-failed") {
    await cdpClick(wc, "#same");
    await until(() => one("report.pdf", "done"), 4000);
    await cdpClick(wc, "#fail");
    const d = await until(() => one("broken.zip", "failed"), 15000);
    await openList();
    return { ok: !!d, detail: `broken.zip ${d ? `${d.state} (${d.failure})` : "not failed"}` };
  }

  // Each shape that stays in the client: saved into the folder, in the list, no window left, nothing to the browser, the tab still in front.
  const shapes: [string, string, string][] = [
    ["#same", "report.pdf", "an attachment"],
    ["#attr", "notes.txt", "a download attribute"],
    ["#blank", "slides.pdf", "target=_blank to an attachment"],
    ["#open", "sheet.csv", "window.open to an attachment"],
    ["#blob", "export.json", "a blob a script saves"],
  ];
  for (const [sel, asked, what] of shapes) {
    const sent = sentToBrowser.length;
    const tabs = views.list(sp.conn.id).length;
    const clicked = await cdpClick(wc, sel);
    const d = await until(() => one(asked, "done"), 5000);
    await sleep(500);
    const onDisk = !!d && existsSync(join(dir, d.name));
    const windows = views.popupsOf(sp.conn.id, "app:files").length;
    const front = hub.get().route === "/app/app%3Afiles";
    check(what, clicked && !!d && onDisk && windows === 0 && sentToBrowser.length === sent && views.list(sp.conn.id).length === tabs && front, `${d ? `${d.name} ${d.state}, on disk ${onDisk}, from ${d.from}` : "no download"}; windows ${windows}; browser ${sentToBrowser.length - sent}; tabs ${tabs}→${views.list(sp.conn.id).length}; tab in front ${front}`);
  }
  // The Space's own address from the app's page on its own origin: a tab of the client carries it, closes, and the app's tab is in front again.
  {
    const sent = sentToBrowser.length;
    await cdpClick(wc, "#space");
    const d = await until(() => one("space-report.pdf", "done"), 5000);
    await sleep(800);
    const pageTabs = views.list(sp.conn.id).filter((x) => x.id.startsWith("page:")).length;
    const front = hub.get().route === "/app/app%3Afiles";
    check("the Space's file from an app on its own origin", !!d && pageTabs === 0 && front && sentToBrowser.length === sent, `${d ? `${d.name} from ${d.from}` : "no download"}; page tabs ${pageTabs}; tab in front ${front}; browser ${sentToBrowser.length - sent}`);
  }
  // Another site: the browser (the limit), nothing in the list; only its origin is printed.
  {
    const sent = sentToBrowser.length;
    await cdpClick(wc, "#cross");
    await sleep(900);
    const handed = sentToBrowser.slice(sent).map((u) => origin(u) ?? "?");
    check("an attachment on another site", handed.length === 1 && handed[0] !== origin(sp.conn.url) && !items("photo.jpg").length, `browser ${handed.join(" ") || "none"}; in the list ${items("photo.jpg").length}`);
  }
  // Slow: progress on the bar and the Dock; a second click while it runs; Cancel both in the list.
  {
    await cdpClick(wc, "#slow");
    const first = await until(() => one("big.bin", "running")?.received, 4000);
    const progress = dl().progress;
    const ring = Boolean(await win!.webContents.executeJavaScript(`!!document.querySelector('.dk-dl-btn.running .dk-dl-ring')`));
    await cdpClick(wc, "#slow");
    const two = await until(() => items("big.bin").filter((d) => d.state === "running").length === 2, 4000);
    const again = dl().toast?.kind;
    const names = items("big.bin").map((d) => d.name);
    const count = String(await win!.webContents.executeJavaScript(`document.querySelector('.dk-dl-count')?.textContent ?? ''`));
    check("a slow one: progress", !!first && progress > 0 && progress < 1 && ring, `received ${first}; progress bar ${progress.toFixed(3)}; ring ${ring}`);
    check("a second click while it runs", !!two && again === "again" && new Set(names).size === 2 && count === "2", `running ${items("big.bin").length}, names ${names.join(" | ")}; notice ${again}; count ${count}`);
    await openList();
    for (let i = 0; i < 2; i++) {
      await cdpClick(win!.webContents, ".dk-dl-item.running .btn2");
      await sleep(500);
    }
    const cancelled = await until(() => items("big.bin").every((d) => d.state === "cancelled") && items("big.bin"), 3000);
    await sleep(500);
    const left = (cancelled || []).filter((d) => existsSync(join(dir, d.name))).length;
    check("Cancel in the list", !!cancelled && left === 0 && dl().progress === -1, `${items("big.bin").map((d) => d.state).join(", ")}; files left ${left}; progress bar ${dl().progress}`);
    await win!.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
  }
  // One that breaks: said in the list and the notice, then Retry from the list.
  {
    await cdpClick(wc, "#fail");
    const failed = await until(() => one("broken.zip", "failed"), 15000);
    const notice = dl().toast?.kind;
    await openList();
    const said = String(await win!.webContents.executeJavaScript(`document.querySelector('.dk-dl-item.failed small')?.textContent ?? ''`));
    await cdpClick(win!.webContents, ".dk-dl-item.failed .btn2");
    const retried = await until(() => one("broken.zip", "done"), 8000);
    const onDisk = !!retried && existsSync(join(dir, retried.name));
    check("one that breaks, then Retry", !!failed && failed.failure === "network" && notice === "failed" && said.length > 0 && !!retried && onDisk && !one("broken.zip", "failed"), `failed ${failed?.failure ?? "no"}; notice ${notice}; list says "${said}"; retried ${retried?.state ?? "no"}, on disk ${onDisk}`);
    await win!.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
  }
  // A package app on its own origin: target=_blank to a file on the Space (one of its own origins): the window that carried it closes.
  const decks = sp.monitor.apps.find((a) => a.ref === "decks");
  if (decks) {
    perform(openEntry(decks, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
    await sleep(2500);
    const dwc = views.tab(sp.conn.id, "app:decks")?.view.webContents;
    const sent = sentToBrowser.length;
    const clicked = !!dwc && (await cdpClick(dwc, "#handout"));
    const d = await until(() => one("handout.pdf", "done"), 5000);
    await sleep(600);
    const windows = views.popupsOf(sp.conn.id, "app:decks").length;
    check("an app on its own origin, target=_blank to the Space's file", clicked && !!d && windows === 0 && sentToBrowser.length === sent && hub.get().route === "/app/app%3Adecks", `${d ? `${d.name} from ${d.from}` : "no download"}; windows ${windows}; browser ${sentToBrowser.length - sent}; route ${hub.get().route}`);
    views.close(sp.conn.id, "app:decks");
  }
  // The panel's own: a blob it saves (as Settings' theme export) and a target=_blank link to a file of the Space.
  {
    go("/");
    await sleep(800);
    const frame = panelFrame();
    const box = (await win!.webContents.executeJavaScript(`(() => { const f = [...document.querySelectorAll('iframe')].find((x) => x.src.startsWith(${JSON.stringify(spaceOrigin(sp.conn.id))})); const r = f?.getBoundingClientRect(); return r ? [r.left, r.top] : null; })()`)) as [number, number] | null;
    await frame?.executeJavaScript(`(() => {
      const s = 'position:fixed;z-index:99999;left:40px;padding:8px;background:#fff;color:#000';
      const a = document.createElement('a'); a.id = 'dl-blob'; a.textContent = 'theme'; a.style.cssText = s + ';top:120px';
      a.href = URL.createObjectURL(new Blob(['{"theme":"warm"}'], { type: 'application/json' })); a.download = 'panel-theme.json';
      const b = document.createElement('a'); b.id = 'dl-blank'; b.textContent = 'note'; b.style.cssText = s + ';top:170px'; b.href = '/files/panel-note.pdf'; b.target = '_blank';
      document.body.append(a, b);
    })()`);
    const at = async (id: string) => {
      const r = (await frame?.executeJavaScript(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`)) as [number, number] | undefined;
      return r && box ? ([box[0] + r[0], box[1] + r[1]] as [number, number]) : null;
    };
    const p1 = await at("dl-blob");
    if (p1) await cdpClick(win!.webContents, p1);
    const blob = await until(() => one("panel-theme.json", "done"), 4000);
    check("the panel saves a blob", !!blob && existsSync(join(dir, blob.name)), blob ? `${blob.name} from ${blob.from}` : "no download");
    const sent = sentToBrowser.length;
    const p2 = await at("dl-blank");
    if (p2) await cdpClick(win!.webContents, p2);
    const note = await until(() => one("panel-note.pdf", "done"), 5000);
    await sleep(800);
    const pageTabs = views.list(sp.conn.id).filter((x) => x.id.startsWith("page:")).length;
    check("the panel's target=_blank to a file of the Space", !!note && pageTabs === 0 && hub.get().route === "/" && sentToBrowser.length === sent, `${note ? `${note.name} from ${note.from}` : "no download"}; page tabs ${pageTabs}; route ${hub.get().route}; browser ${sentToBrowser.length - sent}`);
  }
  // Back on the tab, the list open for the picture: what this run downloaded.
  go("/app/app%3Afiles");
  await sleep(500);
  await openList();
  const onDisk = readdirSync(dir).sort();
  out.push(`folder: ${onDisk.join(", ")}`);
  return { ok, detail: out.join("; ") };
}

async function screenshot(file: string): Promise<void> {
  await new Promise<void>((res) => {
    const timer = setTimeout(res, 15_000);
    shotReady = () => {
      clearTimeout(timer);
      res();
    };
  });
  await new Promise((res) => setTimeout(res, flags.shotWait));
  const w = win!;
  if (flags.drive) {
    const r = await drive(flags.drive).catch((e: Error) => ({ ok: false, detail: e.message }));
    console.log(`[drive] ${r.ok ? "ok" : "fail"} ${flags.drive}: ${r.detail}`);
  }
  let image = await w.webContents.capturePage();
  const shown = views.shown ? await views.capture() : null;
  if (shown) image = composeShot(image, shown.image, shown.rect, screen.getDisplayMatching(w.getBounds()).scaleFactor);
  await writeFile(file, image.toPNG());
  console.log(`[screenshot] ${file}`);
  app.exit(0);
}

if (single) void app.whenReady().then(start);
