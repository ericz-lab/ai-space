/**
 * The desktop client's main process (docs/electron-desktop.md): the window and its shell page, each
 * saved Space's session and its panel served into the window, the tabs, the menus, the tray,
 * `aispace://` links, and the features (src/main/features/index.ts). Bundled to dist/main.cjs by
 * build.ts. The developer flags are src/shared/flags.ts.
 */
// First: on Linux in a Wayland session this starts again through XWayland, before Electron opens a display.
import "./linux/ozone.ts";
import { app, BrowserWindow, Menu, type MenuItemConstructorOptions, nativeTheme, powerMonitor, screen, session, shell } from "electron";
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir, networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import type { Back } from "../core/update.ts";
import { resolveUrl } from "../core/url.ts";
import { BRAND } from "../brand.ts";
import { parseFlags, windowless } from "../shared/flags.ts";
import type { DownloadsView } from "../shared/downloads.ts";
import { type Key, phoneWords, pickLang, t as translate, type Vars } from "../shared/i18n.ts";
import { totalUnread } from "../shared/notifications.ts";
import { buildMenu, type MenuSpec } from "../shared/menu.ts";
import { appHome, builtinOf, builtinPage, type OpenAction, type OpenContext, openEntry, PAGE_WORDS, type PanelPage, pageFragment, pageTabId, panelUrl, reportedPage, routeUrl, tabFragment } from "../shared/open.ts";
import { clientKey, type ClientSection, hasSection, isClientSection, SETTINGS_TAB, settingsPlace, settingsRoute, tabSection } from "../shared/client-settings.ts";
import { windowClose } from "../shared/leave.ts";
import { responseProblem } from "../shared/app-view.ts";
import { FINGER_SETTINGS } from "../shared/linux-phone.ts";
import { FILES, nativeDirs, userDataDirs } from "../shared/paths.ts";
import { asPlatform, safeExternalUrl } from "../shared/platform.ts";
import { connOfUrl, pathOfSchemeUrl, spaceOrigin } from "../shared/scheme.ts";
import { DirectCheck } from "./direct.ts";
import { readItems } from "../shared/settings-view.ts";
import { applyPatch, parseSettings, serializeSettings, type Settings } from "../shared/settings.ts";
import { EMPTY_LIVE, writeChangesLive } from "../shared/live.ts";
import { appRoute, sectionRoute, SHELL_TAB, type ShellSay, type ShellWindow } from "../shared/shell-page.ts";
import type { ClientState, Front } from "../shared/state.ts";
import { Connections } from "./connections.ts";
import type { Command, Ctx, PanelCommand } from "./ctx.ts";
import { featuresFor } from "./features/index.ts";
import { JsonFile } from "./files.ts";
import { Ipc, push } from "./ipc.ts";
import type { LeavePage } from "./leave.ts";
import { leaveDialog } from "./leave-dialog.ts";
import { onPhone } from "./linux/phone.ts";
import { FileLog } from "./log.ts";
import { AutostartLoginItem, DryLoginItem, ElectronLoginItem, type LoginItem } from "./login.ts";
import { panelScript, shellHash } from "./panel-commands.ts";
import { handleScheme, registerScheme } from "./protocol.ts";
import { SettingsView } from "./settings-view.ts";
import { selftest } from "./drive/selftest.ts";
import { screenshot } from "./drive/screenshot.ts";
import { within } from "./drive/helpers.ts";
import { followMicrophone, MIC_BLOCKED, sayBlocked, useFakeMicrophone } from "./microphone.ts";
import { watchNetworks } from "./network-watch.ts";
import { guardPermissions, type Space, Spaces } from "./spaces.ts";
import { StateHub } from "./state.ts";
import { pastAccess } from "./monitor.ts";
import { helpedOrigins } from "../shared/app-frames.ts";
import { shellUpdate, updateLink } from "../shared/update.ts";
import { beginUpdate } from "./update/begin.ts";
import { answerProbe } from "./update/probe.ts";
import { SIGNIN_TAB, Views } from "./views.ts";
import { strayedFromFullScreen, zoomLevel } from "../shared/window-state.ts";
import { WindowMemory } from "./window-memory.ts";
import { background, createMainWindow } from "./window.ts";
import { SocketBridge, trustSystemCertificates } from "./ws-bridge.ts";

declare const __VERSION__: string;

const flags = parseFlags(process.argv);
// `--dictate`, `--livedesk`, `--quick-chat` or `--quick-order` alone starts as `--hidden` does: the window is made but not shown.
if (windowless(process.argv)) flags.hidden = true;
const platform = asPlatform(process.platform);
const drawn = flags.platform ?? platform;
/** This computer is a phone: known once Electron is ready, before the first window (docs/electron-desktop.md#on-a-linux-phone). */
let phone = flags.phone;
const quiet = !!flags.screenshot;
/** A test run, whose windows nobody is to see (src/main/out-of-sight.ts); `--selftest` shows its window, there. */
const apart = quiet || flags.selftest;
const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : app.getVersion();

if (quiet) {
  // An automated run never shows the native error dialog: it says what broke and exits non-zero.
  const fail = (e: unknown) => {
    console.error(`[fatal] ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    app.exit(1);
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  // The invisible window still counts as shown to its pages (the panel loads its widgets only while visible).
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
}
if (apart && process.platform === "darwin") app.dock?.hide();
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
  useFakeMicrophone(!flags.fakeMicDenied);
}
registerScheme();

const DIST = join(app.getAppPath(), "dist");
const dirs = flags.userData ? userDataDirs(platform, resolve(flags.userData)) : nativeDirs(platform, process.env, homedir());
const log = new FileLog(app.getPath("logs"));
const say = (line: string) => log.line(line);

const single = quiet || flags.updateProbe || app.requestSingleInstanceLock();
if (!single) app.quit();

let quitting = false;
let win: BrowserWindow | null = null;
/**
 * Every way to quit (the menu, the tray, the system, closing the window where that ends the client, a
 * restart for an update) comes here: the pages are asked first, all in one question, and only then is
 * the client quitting.
 */
async function quit(ready: () => boolean = () => true): Promise<void> {
  if (!quitting && (!(await leave.may(app, () => [...views.pages(), ...panelPages()], () => win)) || !ready())) return;
  quitting = true;
  views.letGo();
  app.quit();
}
/** The panels of older Spaces are frames of the window's own page. */
const panelPages = (): LeavePage[] =>
  win && !win.isDestroyed() ? spaces.all().map((sp) => ({ name: sp.conn.name, frames: () => (win?.webContents.mainFrame.framesInSubtree ?? []).filter((f) => connOfUrl(f.url)?.toLowerCase() === sp.conn.id.toLowerCase()) })) : [];
let settings: Settings = parseSettings(null);
/** The language saved when the client started (the `language` flow: a panel that loads never changes it). */
let savedLanguage: Settings["language"] = "system";
const settingsListeners = new Set<(s: Settings, prev: Settings) => void>();
const settingsFile = new JsonFile<Settings>(join(dirs.config, FILES.settings));
const connections = new Connections(dirs.config, FILES.connections);
// The window's own page (an older Space's Settings page reaches the client's settings channels through it: src/renderer/shell/frame-bridge.ts), and the settings view for those channels.
const ipc = new Ipc(() => settingsView.page());
const commands = new Map<string, Command>();
const extraMenu: Record<string, { id: string; label: () => string; shortcut?: string }[]> = {};
const spaceListeners = new Set<(id: string) => void>();
const busy: (() => boolean)[] = [];
const networkBack: (() => void)[] = [];
let pendingLinks: string[] = [];
let shotReady: (() => void) | null = null;

const lang = () => flags.lang ?? (settings.language === "system" ? pickLang(app.getPreferredSystemLanguages()) : settings.language);
const t = (key: Key, vars: Vars = {}) => {
  const text = translate(lang(), key, { brand: BRAND.name, ...vars });
  return phone ? phoneWords(text) : text;
};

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
// Which Spaces' direct sites are this computer, as each panel asks (docs/electron-desktop.md#apps-of-this-computer).
const direct = new DirectCheck({ lookup: async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address), fetch: (url, init) => fetch(url, init), log: say });
const spaces: Spaces = new Spaces({
  platform,
  version: VERSION,
  cacheDir: dirs.cache,
  log: say,
  onChange: (id) => {
    takeFrames(id);
    endSignIn(id);
    settlePanel(id);
    publish();
    for (const l of spaceListeners) l(id);
  },
  onWrite: (id, path) => {
    if (writeChangesLive(path)) void spaces.get(id)?.monitor.fresh();
  },
  tabOrigins: (wc) => views.originsOf(wc),
  shellById: (connId, id) => views.shellById(connId, id),
  onFrames: (connId) => views.shellFrames(connId),
  onLost: (connId) => views.revive(connId),
});
/** The Space's apps on other sites, which its shell shows in frames this client signs in. */
function takeFrames(id: string): void {
  const sp = spaces.get(id);
  sp?.frames.take(helpedOrigins(sp.monitor.apps, sp.conn.url, lang()));
}
/** A tab that opened for something now done is closed: the window shows what it showed before. */
function leaveTab(connId: string, id: string): void {
  const back = tabBack.get(id);
  tabBack.delete(id);
  if (connId !== selected || hub.get().route !== `/app/${encodeURIComponent(id)}`) return;
  const was = back?.startsWith("/app/") ? decodeURIComponent(back.slice(5)) : null;
  go(back && (!was || views.list(selected).some((x) => x.id === was)) ? back : "/");
}

const hub = new StateHub({
  brand: BRAND.name,
  version: VERSION,
  platform: drawn,
  phone,
  sheet: false,
  lang: "en",
  dark: false,
  settings,
  loginDry: loginItem.dry,
  connections: [],
  route: "/",
  status: {},
  live: {},
  tabs: [],
  fronts: {},
  shellHead: false,
  looks: {},
  firstLaunch: { phase: "looking" },
  panelEpoch: {},
  covered: false,
  onScreen: null,
  window: { fullScreen: flags.fullScreenLayout, maximized: false, zoom: flags.zoom ?? 1 },
  features: {},
});
let selected: string | undefined;

/** The client's settings over the new shell's Settings page. */
const leave = leaveDialog({ lang, quiet, log: say });
const settingsView = new SettingsView({
  preload: join(DIST, "preload.cjs"),
  platform,
  devTools: flags.devtools,
  quiet,
  log: say,
  title: () => t(phone ? "clientSettingsPhone" : "clientSettingsGroup"),
  onKey: (key) => {
    if (key === "k" || key === "b") return runPanel({ key, mod: true });
    if (selected) views.command(selected, SHELL_TAB, key);
  },
  openExternal: (url) => external(url),
  onChange: () => {
    const section = settingsView.section;
    if (section && settings.preferencesSection !== section) void ctx.settings.set({ preferencesSection: section });
  },
});
const views: Views = new Views({
  leave,
  settings: settingsView,
  platform,
  phone: () => phone,
  screenSize: flags.phone ? flags.size : undefined,
  devTools: flags.devtools,
  quiet,
  background,
  log: say,
  openLink: (connId, url) => openUrl(url, connId, true),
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
  shellTab: (connId, url) => {
    const sp = spaces.get(connId);
    if (sp) openTab(sp, { id: `page:${url}`, title: sp.conn.name, url, shell: true });
  },
  // The links the shell's page has for the client itself (src/web/shell/UpdatePill.tsx; src/web/SettingsNav.tsx where the page has no place for its settings).
  clientLink: (url) => {
    const update = updateLink(url);
    if (update) return runCommand("update.restart", update);
    if (/^aispace:\/\/settings\/?$/i.test(url)) openSettings();
    // The one message for a refused microphone (src/web/mic.ts).
    if (/^aispace:\/\/microphone\/?$/i.test(url)) mic.open();
    if (/^aispace:\/\/restart\/?$/i.test(url)) mic.restart();
    if (phone && /^aispace:\/\/spaces\b/i.test(url)) return hub.set({ sheet: true });
    // The Space's name in the top the shell draws: its menu, under it.
    const at = /^aispace:\/\/spaces\/?\?x=(\d{1,5})&y=(\d{1,5})$/i.exec(url);
    const zoom = selected ? views.shellZoom(selected) : 1;
    if (at && win) spacesMenu(win, Number(at[1]) * zoom, Number(at[2]) * zoom);
  },
  onShellPage: (connId, status) => {
    const monitor = spaces.get(connId)?.monitor;
    if (status === 404) monitor?.doubtFront();
    else if (monitor && monitor.status.kind !== "ready") void monitor.fresh();
  },
  shellWants: () => ({
    mode: settings.appearance,
    lang: flags.lang ?? (settings.language === "system" ? null : settings.language),
    noPet: !!(hub.get().features.deskPet as { panelPetHidden?: boolean } | undefined)?.panelPetHidden,
  }),
  shellWindow: (connId) => shellTop(connId),
  shellMic: () => mic.state,
  shellUpdate: () => shellUpdate(hub.get().features),
  shellSaid: (connId, say, picked) => {
    const was = shellSays.get(connId.toLowerCase());
    shellSays.set(connId.toLowerCase(), say);
    if (was?.head !== say.head) publish();
    if (say.look) hub.set({ looks: { ...hub.get().looks, [connId]: say.look } });
    if (picked.mode) takeMode(picked.mode);
    if (picked.lang) takeLang(picked.lang);
    if (picked.voiceLang !== undefined) runCommand("voice.language", picked.voiceLang);
  },
  ofSpace: (connId, url): boolean => {
    const sp = spaces.get(connId);
    return !!sp && routeUrl(url, openContext(sp)).kind === "tab";
  },
  onChange: () => publish(),
  onSignInPage: (connId) => void signedIn(connId),
  reveal: () => revealPanel(),
  // A tab opened only to carry a download closed itself: the window shows what it showed before.
  onCarrierClosed: leaveTab,
  shellFrames: (connId) => spaces.get(connId)?.frames.state ?? { open: [], signIn: [] },
  // An app the shell could not sign in was opened in its tab for that: it goes back into the shell.
  onPage: (connId, id, url, status) => {
    const at = spaces.get(connId);
    if (at && responseProblem(url, status, at.conn.url) === "unpaired") void at.monitor.fresh();
    if (!spaces.get(connId)?.frames.shown(url, status) || !id.startsWith("app:")) return;
    views.close(connId, id);
    leaveTab(connId, id);
  },
});
const mic = followMicrophone({ platform, quiet, log: say, restart: () => runCommand("restart"), changed: () => views.shellMic() });
/** The route shown before a tab was opened: where the window goes back to when the tab only carried a download. */
const tabBack = new Map<string, string>();

/** px the window's buttons take at the left of the bar, and where they stand in one 44 px high. */
const LIGHTS = { room: 84, x: 16, y: 16 };

/**
 * The window's top as the shell in front is to draw it, in the place of the bar (docs/electron-desktop.md#one-head).
 * The bar stays where it says or holds what the page cannot: tabs, downloads, a line over the page, and the
 * window's own buttons on Windows and Linux. On a phone there is none: the page has the whole window while it shows,
 * and a way to the client's sheet, which holds the rest (docs/electron-desktop.md#on-a-linux-phone).
 */
function shellTop(connId: string): ShellWindow | null {
  const s = hub.get();
  const status = s.status[connId];
  const page = views.shellView(connId);
  if ((drawn !== "darwin" && !phone) || connId !== selected || !inShell(connId) || !page || page.problem || !views.shellPage(connId)) return null;
  if (phone) return { name: spaces.get(connId)?.conn.name ?? "", state: "ok", status: "", room: 0, back: page.canGoBack, forward: page.canGoForward, phone };
  if (views.list(connId).length) return null;
  if (!status || status.kind === "unreachable" || status.kind === "incompatible" || status.kind === "unpaired" || (status.kind === "signin" && status.via === "access")) return null;
  if ((s.features.downloads as DownloadsView | undefined)?.items.length) return null;
  const say = status.kind === "ready" ? (["ok", "statusConnected"] as const) : status.kind === "signin" ? (["warn", "statusSignedOut"] as const) : (["wait", "statusConnecting"] as const);
  const room = s.window.fullScreen ? 10 : LIGHTS.room / views.shellZoom(connId);
  return { name: spaces.get(connId)?.conn.name ?? "", state: say[0], status: t(say[1]), room: Math.round(room), back: page.canGoBack, forward: page.canGoForward };
}

/** Told on every change of the state: the page has the top as it is now, the bar and the window's buttons follow what it draws. */
let toldTop = "";
let toldUpdate = "";
function followTop(): void {
  const top = selected ? shellTop(selected) : null;
  const now = JSON.stringify([selected, top]);
  if (now !== toldTop) {
    toldTop = now;
    views.shellTop();
  }
  const update = JSON.stringify(shellUpdate(hub.get().features));
  if (update !== toldUpdate) {
    toldUpdate = update;
    views.shellTold();
  }
  const high = top && selected ? (shellSays.get(selected.toLowerCase())?.head ?? 0) * views.shellZoom(selected) : 0;
  const shellHead = high > 0 && hub.get().route === "/";
  if (shellHead !== hub.get().shellHead) hub.set({ shellHead });
  // In full screen macOS keeps the buttons in a strip of its own: a place given then puts them out of sight.
  if (platform === "darwin" && process.platform === "darwin" && win && !win.isDestroyed() && !win.isFullScreen()) {
    const y = shellHead ? Math.round(high / 2) - 6 : LIGHTS.y;
    if (win.getWindowButtonPosition()?.y !== y) win.setWindowButtonPosition({ x: LIGHTS.x, y });
  }
}

/** What each Space's shell last said of itself: Quick Chat takes its theme from here. */
const shellSays = new Map<string, ShellSay>();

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
  const fronts: ClientState["fronts"] = {};
  for (const sp of spaces.all()) {
    fronts[sp.conn.id] = sp.monitor.front;
    status[sp.conn.id] = sp.monitor.status;
    live[sp.conn.id] = sp.monitor.live;
  }
  hub.set({ lang: lang(), dark: nativeTheme.shouldUseDarkColors, settings, connections: conns, selected, status, live, fronts, shell: views.shellView(selected), tabs: views.list(selected), route: s.route, covered: views.covering, onScreen: views.onScreen });
  const n = totalUnread(spaces.all().map((sp) => (sp.monitor.status.kind === "ready" ? sp.monitor.live : undefined)));
  if (!quiet) app.setBadgeCount(n);
  rebuildMenu();
}

/** A route of the window; the client's settings (`/settings/<id>`, the older `/preferences/<id>`) go where `openSettings` says. */
function go(route: string): void {
  const asked = settingsRoute(route);
  if (asked) return openSettings(asked.section);
  // The shell's sign-in is its own view (the menu bar icon asks for this route too).
  if (route === "/signin" && inShell(selected)) return signInTo(inShell(selected));
  show(route);
}

function show(route: string): void {
  const r = connections.all().length === 0 ? (route === "/settings" || route.startsWith("/settings/") ? route : "/welcome") : route === "/welcome" ? "/" : route;
  const was = hub.get().route;
  // The panel shown again over an app's tab (where threads may have been read): it reads its counts again.
  if (r === "/" && was !== "/") freshen(selected);
  // A tab frozen under a card of the window's page is put back whatever comes to the front.
  views.thaw();
  if (hub.get().sheet) hub.set({ sheet: false });
  const id = r.startsWith("/app/") ? decodeURIComponent(r.slice(5)) : null;
  // The panel's document shows the page of a page tab, and leaves it for the Panel (`#screen`); an app's tab covers it as it is.
  const page = selected && id ? views.page(selected, id) : undefined;
  if (selected && page && pageFront.get(selected.toLowerCase()) !== page.id) showPage(selected, page.id, tabFragment(page.id));
  else if (selected && r === "/" && pageFront.get(selected.toLowerCase())) showPage(selected, null, "screen");
  if (id) views.select(selected, id);
  else if (r === "/signin") views.select(selected, SIGNIN_TAB);
  else if (r === "/" && inShell(selected)) showShell(inShell(selected)!);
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
  void panelDoc(id)?.executeJavaScript(`window.dispatchEvent(new Event("focus"))`).catch(() => {});
}

// ---------------------------------------------------------------- the new shell (docs/electron-desktop.md#a-space-with-the-new-shell)

/** The Space, when its own page is the new shell. */
function inShell(connId: string | null | undefined): Space | undefined {
  const sp = spaces.get(connId ?? undefined);
  return sp?.monitor.front === "shell" ? sp : undefined;
}

/** The Space's shell is there (views.ts `openShell`); not where the Space does not know this computer any more: the card that says so is shown instead. */
function openShell(sp: Space, hash?: string | null): void {
  if (sp.monitor.status.kind !== "unpaired") views.openShell(sp, hash);
}

/** The Space's shell in front, at a fragment when one is given (`page=inbox`, `/app/notes`). */
function showShell(sp: Space, hash?: string | null): void {
  const back = cameBack?.space === sp.conn.id ? cameBack.hash : undefined;
  if (back !== undefined) cameBack = null;
  openShell(sp, hash ?? back);
  views.select(sp.conn.id, SHELL_TAB);
}

/** Where the client was before it started again as its next version: its Space's shell opens there, once. */
let cameBack: Back | null = null;
function comeBack(to: Back): void {
  const c = connections.get(to.space);
  if (!c) return;
  selected = c.id;
  if (to.hash) cameBack = { space: c.id, hash: to.hash };
  const url = to.url;
  if (url) whenLooked(() => openUrl(url, c.id, true));
}

/** The same, asked for from anywhere: that Space chosen, the window shown. */
function goShell(sp: Space, hash?: string | null): void {
  if (sp.conn.id !== selected) select(sp.conn.id);
  if (hash) openShell(sp, hash);
  go("/");
  showWindow();
}

/** Every Space shown so far whose panel is what `monitor.front` said last, to see it change. */
const settled = new Map<string, Front>();

/**
 * A look said something new of a Space: which front end it has, for its panel to be that one (an
 * upgrade while the client runs, the first answer), or that it is back, for a page that could not load.
 */
function settlePanel(connId: string): void {
  const sp = spaces.get(connId);
  const front = sp?.monitor.front;
  if (sp?.monitor.status.kind === "unpaired") return turnedAway(sp);
  if (!sp || !front) return;
  const key = sp.conn.id.toLowerCase();
  const was = settled.get(key);
  settled.set(key, front);
  if (front === "classic") {
    if (was === "shell") views.closeShell(key);
  } else if (was !== "shell") {
    // The pages of the panel it had: the shell has them inside, and shows the one in front.
    const route = hub.get().route;
    const ahead = sp.conn.id === selected ? views.list(key).find((x) => x.page && route === `/app/${encodeURIComponent(x.id)}`) : undefined;
    views.setPages(key, [], () => ({ title: "", url: "" }));
    pageFront.delete(key);
    if (ahead) openShell(sp, tabFragment(ahead.id));
    if (sp.conn.id === selected && (ahead || route === "/")) show("/");
  } else if (!views.shellView(key)) {
    // Connected again (`turnedAway` took its pages).
    if (sp.conn.id === selected && hub.get().route === "/") show("/");
  } else if (pastAccess(sp.monitor.status) && ["offline", "error", "unpaired"].includes(views.shellView(key)?.problem ?? "")) views.command(key, SHELL_TAB, "reload");
}

/** The Space does not know this computer any more (docs/electron-desktop.md#a-paired-space): what is open of it goes, and the window shows the card that asks for a new link. */
function turnedAway(sp: Space): void {
  if (!views.shellView(sp.conn.id) && !views.list(sp.conn.id).length) return;
  sockets.closeSpace(sp.conn.id);
  views.forget(sp.conn.id);
  const route = hub.get().route;
  if (sp.conn.id === selected && (route === "/" || route.startsWith("/app/"))) show("/");
}

/** Its connections are likely dead: the computer woke, or is on another network. What waits is asked again, and what is open looks at its own. */
async function revive(sp: Space): Promise<void> {
  if (sp.conn.paired) {
    await sp.steady.renew();
    sp.steady.again();
  }
  views.revive(sp.conn.id);
  await sp.monitor.fresh();
}

/** A Space's panel as a document to run a script in: the shell's page where it stands, or the panel's frame; undefined while it is not there. */
function panelDoc(connId: string): { executeJavaScript(code: string): Promise<unknown> } | undefined {
  if (inShell(connId)) return views.shellPage(connId);
  const origin = spaceOrigin(connId);
  return win?.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`${origin}/`));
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
 * in the Settings of the Space on show (the new shell's page, or an older Space's Settings tab) when
 * the Space answers and has a place for them; the window's own Settings page (`/settings/<id>`, the
 * client's group alone) when there is no Space, or it wants a sign-in, is out of reach or is not an
 * ai-space. While the Space or its page is still on the way it waits (at most five seconds).
 */
function openSettings(section: ClientSection | null = null, tries = 0): void {
  const sp = spaces.get(selected);
  const shell = inShell(selected);
  const place = sp && connections.all().length ? settingsPlace(sp.monitor.status.kind, shell && settingsView.hosts(views.shellPage(shell.conn.id))) : "window";
  if (place === "wait" && tries < 50) {
    if (shell) openShell(shell);
    setTimeout(() => openSettings(section, tries + 1), 100);
    return;
  }
  if (section && !hasSection(section, phone)) section = null;
  if (section && settings.preferencesSection !== section) void ctx.settings.set({ preferencesSection: section });
  // No section named (Settings…): the Desktop Client page's top.
  if (place === "shell" && shell) {
    const last = settings.preferencesSection;
    const to = sectionRoute(clientKey(section ?? (isClientSection(last) && hasSection(last, phone) ? last : "connections")));
    void settingsView.prepare().then(() => inShell(selected) === shell && goShell(shell, to));
    return;
  }
  if (place === "tab" && sp) return perform({ kind: "page", page: "settings", search: `?page=settings&section=${encodeURIComponent(tabSection(section))}` }, sp.conn.id);
  show(section ? `/settings/${section}` : "/settings");
  showWindow();
}

/** The client's section on show: in the Space's Settings, or the window's own Settings page. */
function clientSection(): ClientSection | null {
  const r = hub.get().route;
  if (r === "/settings" || r.startsWith("/settings/")) return settingsRoute(r)?.section ?? "connections";
  if (r === "/") return settingsView.section;
  return selected && r === `/app/${encodeURIComponent(SETTINGS_TAB)}` ? (clientShown.get(selected.toLowerCase()) ?? null) : null;
}

/** A page of the Space in a tab of its own, in front. */
function openTab(sp: Space, a: { id: string; title: string; icon?: string; url: string; shell?: boolean }): void {
  if (sp.conn.id !== selected) select(sp.conn.id);
  const before = hub.get().route;
  if (before !== `/app/${encodeURIComponent(a.id)}`) tabBack.set(a.id, before);
  views.open(sp, a);
  go(`/app/${encodeURIComponent(a.id)}`);
  showWindow();
}

/** `fromPage`: a page asked for it beside itself, so an app opens in a tab of its own also where the shell could show it inside. */
function perform(a: OpenAction, connId = selected, fromPage = false): void {
  const sp = spaces.get(connId);
  const shellOf = inShell(connId);
  switch (a.kind) {
    case "tab": {
      if (!sp) return;
      // The Space's own panel page is never a tab, whoever asks: a built-in's tab, or the panel.
      const own = panelUrl(a.url, sp.conn.url);
      if (own) return perform(own, sp.conn.id);
      const inside = shellOf && !fromPage ? appHome(a, openContext(sp)) : null;
      if (inside) return goShell(sp, appRoute(inside));
      return openTab(sp, { id: a.id, title: a.title, ...(a.icon ? { icon: a.icon } : {}), url: a.url });
    }
    case "page": {
      // A page of the panel's own document, already running: told by its fragment, shown in place (no view, no load).
      if (!sp) return;
      if (shellOf) return goShell(shellOf, pageFragment(a.search));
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
      if (shellOf) return goShell(shellOf, a.path.includes("#") ? a.path.slice(a.path.indexOf("#") + 1) : null);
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
 * the Orders tab for a link to an order (an Orders notification's `/#order=12`), the panel for any
 * other link into it (`/#inbox`), its app's tab, another page
 * of the Space in a tab, or the browser (src/shared/open.ts `routeUrl`).
 */
function openUrl(url: string, connId = selected, fromPage = false): void {
  const sp = spaces.get(connId);
  if (!sp) return external(url);
  perform(routeUrl(url, openContext(sp)), sp.conn.id, fromPage);
}

/** What the opening rules know of a Space (src/shared/open.ts). */
const openContext = (sp: Space): OpenContext => ({ space: sp.conn.url, lang: lang(), apps: sp.monitor.apps, name: sp.conn.name, sites: direct.sites(sp.conn.id), frames: sp.frames.state.open, paired: !!sp.conn.paired, ...(sp.monitor.domain ? { domain: sp.monitor.domain } : {}) });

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

/** The mode, or the language, picked in a panel's own Settings: the client's from now on (`panel.mode`, `panel.lang`). */
function takeMode(mode: string): void {
  if ((mode === "system" || mode === "light" || mode === "dark") && mode !== settings.appearance) void ctx.settings.set({ appearance: mode });
}
function takeLang(l: string): void {
  if ((l !== "zh" && l !== "en") || flags.lang) return;
  const system = pickLang(app.getPreferredSystemLanguages());
  const next = settings.language === "system" && l === system ? "system" : l;
  if (next !== settings.language) void ctx.settings.set({ language: next });
}

function pushPanels(call: "setMode" | "setLang", value: string): void {
  views.shellTake();
  for (const f of win && !win.isDestroyed() ? win.webContents.mainFrame.framesInSubtree : []) {
    if (!connOfUrl(f.url)) continue;
    void f.executeJavaScript(`window.__aispaceDesktop&&window.__aispaceDesktop.${call}(${JSON.stringify(value)})`).catch(() => {});
  }
}

/** Runs a command in the selected Space's panel (its fragment links, keys, pages). */
function runPanel(cmd?: PanelCommand): void {
  if (!selected) return;
  const sp = inShell(selected);
  if (sp && cmd && !("key" in cmd)) return goShell(sp, shellHash(cmd));
  if (!hub.get().route.startsWith("/") || hub.get().route !== "/") go("/");
  showWindow();
  if (!cmd) return;
  const conn = selected;
  // A key goes to the shell itself, also where its page shows the classic panel or could not load.
  if (sp && !views.shellPage(conn)) openShell(sp, "screen");
  const attempt = (left: number) => {
    const frame = panelDoc(conn);
    if (!frame) {
      if (left > 0) setTimeout(() => attempt(left - 1), 300);
      return;
    }
    void frame.executeJavaScript(panelScript(cmd, platform)).catch((e) => say(`panel command: ${(e as Error).message}`));
  };
  attempt(20);
}

/** An access layer's sign-in: in the shell's own view where the Space has one (it comes back to the shell by itself), else in a view of its own. */
function signInTo(sp: Space | undefined): void {
  if (!sp) return;
  if (inShell(sp.conn.id)) {
    goShell(sp);
    return views.command(sp.conn.id, SHELL_TAB, "reload");
  }
  views.signIn(sp);
  go("/signin");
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
    // The self-test leaves the keyboard with whoever works on this computer.
    if (apart) return win.showInactive();
    win.show();
    win.focus();
  }
}

let windowMemory: WindowMemory | undefined;
function openMainWindow(): void {
  // A test run's window and one of a given size leave the person's alone.
  const memory = apart || flags.size || phone ? null : (windowMemory ??= new WindowMemory(join(dirs.config, FILES.window), say));
  const place = flags.size ?? (phone ? screen.getPrimaryDisplay().workArea : memory?.place());
  win = createMainWindow({ distDir: DIST, phone, ...(place ? { place } : {}), devTools: flags.devtools, quiet, apart, drawn, openWindow });
  views.attach(win);
  memory?.follow(win);
  win.on("close", (e) => {
    if (quiet) return;
    const does = windowClose({ platform, menuBar: settings.menuBar, quitting });
    if (does === "close") return;
    e.preventDefault();
    // Hidden, the client keeps running in the menu bar / tray, the Dock reopens it.
    if (does === "hide") win?.hide();
    else void quit();
  });
  win.on("closed", () => {
    win = null;
    // Without the tray nothing leads back here. The hidden helpers (Quick Chat, the screenshot editor, voice's
    // overlay) and the ornaments are windows too, so `window-all-closed` may never come.
    if (platform !== "darwin" && !settings.menuBar && !quitting && !quiet) app.quit();
  });
  // The bar follows the window: no room for the traffic lights in full screen, Restore when maximized.
  const w = win;
  const looks = () => {
    if (w.isDestroyed()) return;
    hub.set({ window: { fullScreen: w.isFullScreen() || flags.fullScreenLayout, maximized: w.isMaximized(), zoom: w.webContents.getZoomFactor() } });
  };
  for (const ev of ["enter-full-screen", "leave-full-screen", "maximize", "unmaximize", "restore"] as const) w.on(ev as "maximize", looks);
  // Full screen in name only: taken out of it, the window has its buttons and its earlier size again.
  if (process.platform === "darwin") {
    let settled: ReturnType<typeof setTimeout> | undefined;
    w.on("move", () => {
      clearTimeout(settled);
      settled = setTimeout(() => {
        if (w.isDestroyed() || !w.isFullScreen()) return;
        const at = w.getBounds();
        if (!strayedFromFullScreen(at, screen.getDisplayMatching(at).bounds)) return;
        say(`window: counted as full screen at ${at.x},${at.y} ${at.width}x${at.height}, outside its display: taken out of it`);
        w.setFullScreen(false);
      }, 400);
    });
    w.once("closed", () => clearTimeout(settled));
  }
  // Back to the window (from another app, Quick Chat, the browser): what changed elsewhere is read again.
  w.on("focus", () => {
    freshen(selected);
    mic.returned();
  });
  // Of its own accord this page never leaves; a panel's frame in it may.
  w.webContents.on("will-prevent-unload", (e) => {
    if (quitting || leave.now(BRAND.name, w)) e.preventDefault();
  });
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
  if (!quiet && !flags.hidden) win.once("ready-to-show", () => (apart ? win?.showInactive() : win?.show()));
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
  const spec = buildMenu({ brand: BRAND.name, platform, lang: lang(), connections: connections.all(), ...(selected ? { selected } : {}), hasSpace: !!selected, shell: !!inShell(selected), devtools: flags.devtools, extra });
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
      return { label: i.label, enabled: i.enabled, ...(i.accelerator ? { accelerator: i.accelerator } : {}), ...(i.hidden ? { visible: false, acceleratorWorksWhenHidden: true } : {}), ...(i.checked !== undefined ? { type: "checkbox" as const, checked: i.checked } : {}), click: () => runCommand(i.id) };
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

register(MIC_BLOCKED, () => sayBlocked(mic, ctx, quiet));
register("about", () => app.showAboutPanel());
// Settings… (the app menu, ⌘, , the tray): Settings at the client's own sections.
register("preferences", () => openSettings());
register("edit-connections", () => openSettings("connections"));
register("quit", () => quit());
register("close-window", () => win?.close());
register("main-window", () => showWindow());
register("back-to-space", () => showWindow("/"));
register("web-panel", () => showWindow("/"));
register("search", () => runPanel({ key: "k", mod: true }));
register("home", () => runPanel({ page: "library" }));
register("screens", () => runPanel({ page: "home" }));
register("new-screen", () => runPanel({ page: "new-screen" }));
// Over the new shell the two are Back and Forward, in whatever is in front (its page keeps one history of its own).
const turn = (page: "previous" | "next") => {
  if (!selected || !inShell(selected)) return runPanel({ page });
  if (hub.get().route === "/" || shownTab()) views.command(selected, shownTab() ?? SHELL_TAB, page === "previous" ? "back" : "forward");
};
register("previous-page", () => turn("previous"));
register("next-page", () => turn("next"));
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
  if (inShell(selected)) {
    void spaces.get(selected)?.monitor.look();
    return views.command(selected, SHELL_TAB, "reload");
  }
  hub.set({ panelEpoch: { ...hub.get().panelEpoch, [selected]: (hub.get().panelEpoch[selected] ?? 0) + 1 } });
  void spaces.get(selected)?.monitor.look();
});
register("open-in-browser", () => {
  const tab = shownTab();
  if (tab && selected) return views.command(selected, tab, "browser");
  if (selected && inShell(selected)) return views.command(selected, SHELL_TAB, "browser");
  const sp = spaces.get(selected);
  if (sp) external(sp.conn.url);
});
/** Zoom what the person reads: a page's window that has the keyboard, else the page in front (the shell, an app's tab), else the window's own. */
function zoom(by: -1 | 0 | 1): void {
  const front = BrowserWindow.getFocusedWindow();
  const wc = front && front !== win && views.isPageWindow(front) ? front.webContents : (views.frontPage() ?? win?.webContents);
  if (!wc || wc.isDestroyed()) return;
  wc.setZoomLevel(zoomLevel(wc.getZoomLevel(), by));
  // What stands over the page or beside it (the settings view, the window's top) follows, as after a pinch or Ctrl and the wheel.
  wc.emit("zoom-changed", {}, by < 0 ? "out" : "in");
  followTop();
}
register("zoom-in", () => zoom(1));
register("zoom-out", () => zoom(-1));
register("actual-size", () => zoom(0));
register("devtools", () => win?.webContents.toggleDevTools());
register("documentation", () => external("https://ai-space.me"));

// ---------------------------------------------------------------- the context features get

const ctx: Ctx = {
  brand: BRAND.name,
  version: VERSION,
  platform,
  get phone() {
    return phone;
  },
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
    empty: (id) => spaces.signOut(id),
    keepCredential: (id, url, c) => spaces.keepCredential(id, url, c),
    async signOut(id) {
      sockets.closeSpace(id);
      await spaces.signOut(id);
      views.forget(id);
      await spaces.get(id)?.monitor.look();
      if (id === selected && hub.get().route === "/") show("/");
      hub.set({ panelEpoch: { ...hub.get().panelEpoch, [id]: (hub.get().panelEpoch[id] ?? 0) + 1 } });
      publish();
    },
    shellSay: (id) => shellSays.get(id.toLowerCase()),
    live: (id) => spaces.get(id)?.monitor.live ?? EMPTY_LIVE,
    onChange(fn) {
      spaceListeners.add(fn);
      return () => spaceListeners.delete(fn);
    },
  },
  windows: { main: () => win, show: showWindow },
  nav: { route: () => hub.get().route, go, perform, openUrl, panel: runPanel, settings: (section) => openSettings(section ?? null), clientSection, back: comeBack },
  tabs: views,
  ipc: { handle: (channel, fn) => ipc.handle(channel, fn) },
  state: { get: () => hub.get(), set: (patch) => hub.set(patch), feature: (name, value) => hub.feature(name, value), onChange: (fn) => hub.onChange(fn) },
  links: { onLink: (fn) => takeLink(fn) },
  network: { onBack: (fn) => void networkBack.push(fn) },
  leave,
  quit,
  busy: { add: (under) => void busy.push(under), now: () => busy.some((under) => under()) },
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
/** The Spaces to choose from, and what is the client's own. */
function spacesMenu(window: BrowserWindow | null, x: number, y: number): void {
  const items: MenuItemConstructorOptions[] = connections.all().map((c) => ({ label: c.name, type: "checkbox", checked: c.id === selected, click: () => select(c.id) }));
  items.push({ type: "separator" }, { label: t("editConnections"), click: () => openSettings("connections") });
  // The shell's Settings open where they were left; the client's own are led to from here too.
  if (inShell(selected)) items.push({ label: t("clientSettingsMenu"), click: () => openSettings() });
  Menu.buildFromTemplate(items).popup({ ...(window ? { window } : {}), x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) });
}
ipc.handle("space.menu", (e, x, y) => spacesMenu(BrowserWindow.fromWebContents(e.sender), x, y));
ipc.handle("sheet.show", (_e, open) => hub.set({ sheet: phone && open === true }));
ipc.handle("space.select", (_e, id) => {
  if (typeof id === "string") select(id);
});
ipc.handle("space.reload", () => runCommand("reload"));
ipc.handle("space.look", () => void spaces.get(selected)?.monitor.look());
ipc.handle("space.signIn", () => signInTo(spaces.get(selected)));
ipc.handle("tabs.select", (_e, id) => {
  if (typeof id === "string") go(`/app/${encodeURIComponent(id)}`);
});
ipc.handle("tabs.command", async (_e, id, command) => {
  if (!selected || typeof id !== "string" || !["back", "forward", "reload", "browser", "close"].includes(command)) return;
  const tabs = views.list(selected);
  const i = tabs.findIndex((x) => x.id === id);
  if (command !== "close") return views.command(selected, id, command);
  const conn = selected;
  const front = shownTab() === id;
  if (!(await views.leave(conn, id))) return;
  // The tab after it, unless another was chosen while the person was asked.
  if (front && selected === conn && shownTab() === id) {
    const rest = views.list(conn);
    go(rest.length ? `/app/${encodeURIComponent(rest[Math.min(i, rest.length - 1)]!.id)}` : "/");
  }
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
ipc.handle("panel.mode", (_e, mode) => takeMode(mode));
// The language picked in a panel's own Settings › General is the client's (its bar, menus, tray,
// overlays, notifications): the panel has no "system", so the client's stays "system" while that
// is what it resolves to; with no Space, the client's own row (the window's Settings page) sets it.
ipc.handle("panel.lang", (_e, l) => takeLang(l));
ipc.handle("shell.openExternal", (_e, url) => external(String(url)));
ipc.handle("shot.ready", () => shotReady?.());
ipc.handle("clientSettings.items", (_e, items) => {
  const read = readItems(items);
  if (read) settingsView.setItems(read);
});
ipc.handle("clientSettings.open", () => settingsView.open());
ipc.handle("clientSettings.drawn", (_e, turn) => settingsView.onDrawn(turn));
ipc.handle("clientSettings.leave", (_e, edge) => settingsView.leave(edge));
// A panel's Settings page says which of the client's sections it shows (null: none), with its Space (the window's page adds it): remembered as the last one shown.
ipc.handle("clientSettings.shown", (_e, section, conn) => {
  if (typeof conn !== "string" || !spaces.get(conn)) return;
  if (section === null) clientShown.delete(conn.toLowerCase());
  else if (isClientSection(section)) {
    clientShown.set(conn.toLowerCase(), section);
    if (settings.preferencesSection !== section) void ctx.settings.set({ preferencesSection: section });
  }
});
// A panel's direct check (src/main/direct.ts), with its Space as the window's page names it.
ipc.handle("direct.confirm", async (_e, conn, targets) => {
  const sp = typeof conn === "string" ? spaces.get(conn) : undefined;
  return sp ? direct.confirm(sp.conn.id, targets) : [];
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
  // `--dictate` alone is voice's (features/voice.ts toggles a recording), `--livedesk` Live Desk's, `--quick-chat` alone opens
  // only Quick Chat, `--quick-order` only Quick Order's box: the window stays as it is.
  if (!link && !asked.route && !asked.open && !windowless(argv)) showWindow();
  for (const l of secondListeners) l(argv);
});

app.on("before-quit", (e) => {
  if (quitting) return;
  e.preventDefault();
  void quit();
});
app.on("will-quit", () => sockets.closeAll());
app.on("activate", () => showWindow());
app.on("window-all-closed", () => {
  if (platform !== "darwin" && !settings.menuBar) app.quit();
});

// ---------------------------------------------------------------- start

async function start(): Promise<void> {
  phone ||= onPhone(platform);
  if (phone) {
    app.commandLine.appendSwitch("blink-settings", FINGER_SETTINGS);
    hub.set({ phone });
  }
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
  });

  await connections.load();
  if (connections.setAside) say(`connections: unreadable, set aside as ${connections.setAside}`);
  for (const c of connections.all()) spaces.ensure(c);
  connections.onChange(() => {
    const all = connections.all();
    for (const sp of spaces.all()) {
      const c = all.find((x) => x.id.toLowerCase() === sp.conn.id.toLowerCase());
      if (!c || c.url !== sp.conn.url) {
        sockets.closeSpace(sp.conn.id);
        // Its direct sites were confirmed through that Space's panel: gone with it.
        direct.forget(sp.conn.id);
        // Its apps' pages would go on in the background, or show the address it left.
        views.forget(sp.conn.id);
        settled.delete(sp.conn.id.toLowerCase());
      }
    }
    spaces.prune(all);
    for (const c of all) spaces.ensure(c);
    if (selected && !connections.get(selected)) {
      selected = connections.default?.id;
      if (selected) select(selected);
    }
    if (!selected && connections.default) select(connections.default.id);
    if (!all.length) go("/welcome");
    publish();
  });
  selected = connections.default?.id;

  for (const f of featuresFor(phone)) await f.register(ctx);
  // The desk pet put on the desktop, or back: the shell's own goes, or comes back.
  let pet = "";
  hub.onChange((s) => {
    const now = JSON.stringify(s.features.deskPet ?? null);
    if (now === pet) return;
    pet = now;
    views.shellTake();
  });

  const back = (why: string) => {
    say(`network: ${why}`);
    for (const sp of spaces.all()) void revive(sp).catch((e) => say(`network: ${(e as Error).message}`));
    for (const fn of networkBack) fn();
  };
  powerMonitor.on("resume", () => back("the computer woke"));
  watchNetworks(networkInterfaces, () => back("another network"));

  publish();
  // With no Space saved, the first launch; a start on the client's settings still opens them (the window's own page).
  const start = connections.all().length ? (flags.route ?? "/") : flags.route && settingsRoute(flags.route) ? flags.route : "/welcome";
  // A start on the client's settings shows the panel (or the first launch) until they open where they belong.
  hub.set({ route: settingsRoute(start) ? (connections.all().length ? "/" : "/welcome") : start });
  if (selected) void spaces.get(selected)?.monitor.look();
  // Started at login (`--hidden`): the window is made but stays hidden until asked for.
  openMainWindow();
  hub.onChange(followTop);
  hub.onChange((s) => {
    push(win, "state", s);
    push(settingsView.page(), "state", s);
  });
  go(start === "/signin" ? "/" : start);
  if (start === "/signin") whenLooked(signInTo);
  if (flags.open) openKey(flags.open);
  if (flags.page === "library" || flags.page === "home" || /^\d{1,3}$/.test(flags.page ?? "")) {
    const page = flags.page!;
    whenLooked(() => setTimeout(() => runPanel(page === "library" ? { page: "library" } : page === "home" ? { page: "home" } : { screen: Number(page) }), 1500));
  }
  if (flags.screenshot) void screenshotRun(resolve(flags.screenshot));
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
    if (entry) perform(openEntry(entry, openContext(sp)), sp.conn.id);
    else say(`--open: no ${key}`);
  });
}

/** `--selftest`: the window's life, the tray, the menus, links and a second launch, checked in a visible run (src/main/drive/selftest.ts). */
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
    place: () => (selected && hub.get().route === "/" ? (views.shellPage(selected)?.getURL().split("#")[1] ?? "") : ""),
    shell: () => (selected ? views.shellPage(selected) : undefined),
    onSecondInstance: (fn) => secondListeners.add(fn),
    quit: () => runCommand("quit"),
  });
}

/** The selected Space's panel frame, as the window has it. */
const panelFrame = () => (selected && inShell(selected) ? views.shellPage(selected)?.mainFrame : selected ? win?.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`${spaceOrigin(selected!)}/`)) : undefined);

/** `--screenshot` (with `--drive=<flow>`): what a driven flow reaches of this process (src/main/drive/). */
async function screenshotRun(file: string): Promise<void> {
  await screenshot(
    {
      win: () => win,
      selected: () => selected,
      settings: () => settings,
      savedLanguage: () => savedLanguage,
      ctx,
      flags,
      platform,
      hub,
      views,
      spaces,
      sentToBrowser,
      lang,
      t,
      go,
      openUrl,
      runCommand,
      openKey,
      onLink,
      panelHash,
      panelFrame,
      onShotReady: (fn) => {
        shotReady = fn;
      },
    },
    file,
  );
}

if (flags.updateProbe) void answerProbe(VERSION);
else if (single && !quiet && !flags.selftest && !beginUpdate({ version: VERSION, platform, dirs, log: say })) app.exit(0);
else if (single) void app.whenReady().then(start);
