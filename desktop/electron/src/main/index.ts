/**
 * The desktop client's main process (docs/electron-desktop.md): the window and its shell page, each
 * saved Space's session and its panel served into the window, the tabs, the menus, the tray,
 * `aispace://` links, and the features (src/main/features/index.ts). Bundled to dist/main.cjs by
 * build.ts. The developer flags are src/shared/flags.ts.
 */
import { app, BrowserWindow, Menu, type MenuItemConstructorOptions, nativeTheme, screen, session, shell } from "electron";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveUrl } from "../../../linux/src/core/url.ts";
import { BRAND } from "../brand.ts";
import { dictateOnly, parseFlags } from "../shared/flags.ts";
import { type Key, pickLang, t as translate, type Vars } from "../shared/i18n.ts";
import { totalUnread } from "../shared/notifications.ts";
import { buildMenu, type MenuSpec } from "../shared/menu.ts";
import { isSpaceUrl, type OpenAction, openEntry, openLink } from "../shared/open.ts";
import { FILES, nativeDirs, userDataDirs } from "../shared/paths.ts";
import { asPlatform, safeExternalUrl } from "../shared/platform.ts";
import { connOfUrl, pathOfSchemeUrl, spaceOrigin } from "../shared/scheme.ts";
import { applyPatch, parseSettings, serializeSettings, type Settings } from "../shared/settings.ts";
import { EMPTY_LIVE } from "../shared/live.ts";
import type { ClientState } from "../shared/state.ts";
import { Connections } from "./connections.ts";
import type { Command, Ctx, PanelCommand } from "./ctx.ts";
import { FEATURES } from "./features/index.ts";
import { JsonFile } from "./files.ts";
import { Ipc } from "./ipc.ts";
import { FileLog } from "./log.ts";
import { AutostartLoginItem, DryLoginItem, ElectronLoginItem, type LoginItem } from "./login.ts";
import { panelScript } from "./panel-commands.ts";
import { handleScheme, registerScheme } from "./protocol.ts";
import { selftest } from "./selftest.ts";
import { guardPermissions, type Space, Spaces, useFakeMicrophone } from "./spaces.ts";
import { StateHub } from "./state.ts";
import { composeShot, SIGNIN_TAB, Views } from "./views.ts";
import { background, createMainWindow } from "./window.ts";
import { SocketBridge, trustSystemCertificates } from "./ws-bridge.ts";

declare const __VERSION__: string;

const flags = parseFlags(process.argv);
// `--dictate` alone (voice input) starts as `--hidden` does: the window is made but not shown.
if (dictateOnly(process.argv)) flags.hidden = true;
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
const settingsListeners = new Set<(s: Settings, prev: Settings) => void>();
const settingsFile = new JsonFile<Settings>(join(dirs.config, FILES.settings));
const connections = new Connections(dirs.config, FILES.connections);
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
    publish();
    for (const l of spaceListeners) l(id);
  },
  tabHome: (wc) => views.homeOf(wc),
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
  openExternal: (url) => external(url),
  onChange: () => publish(),
  onSignInPage: (connId) => void signedIn(connId),
});

function external(url: string): void {
  const safe = safeExternalUrl(url);
  if (safe) void shell.openExternal(safe);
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
  hub.set({ lang: lang(), dark: nativeTheme.shouldUseDarkColors, settings, connections: conns, selected, status, live, tabs: views.list(selected), route: s.route });
  const n = totalUnread(spaces.all().map((sp) => (sp.monitor.status.kind === "ready" ? sp.monitor.live : undefined)));
  if (!quiet) app.setBadgeCount(n);
  rebuildMenu();
}

function go(route: string): void {
  const r = connections.all().length === 0 ? (route.startsWith("/preferences") ? route : "/welcome") : route === "/welcome" ? "/" : route;
  if (r.startsWith("/app/")) views.select(selected, decodeURIComponent(r.slice(5)));
  else if (r === "/signin") views.select(selected, SIGNIN_TAB);
  else views.select(selected, null);
  hub.set({ route: r });
  publish();
}

function select(id: string): void {
  const c = connections.get(id);
  if (!c) return;
  selected = c.id;
  const sp = spaces.ensure(c);
  void sp.monitor.look();
  go("/");
}

function perform(a: OpenAction, connId = selected): void {
  const sp = spaces.get(connId);
  switch (a.kind) {
    case "tab":
      if (!sp) return;
      if (connId !== selected) select(sp.conn.id);
      views.open(sp, { id: a.id, title: a.title, ...(a.icon ? { icon: a.icon } : {}), url: a.url });
      go(`/app/${encodeURIComponent(a.id)}`);
      showWindow();
      return;
    case "external":
      return external(a.url);
    case "route":
      return showWindow(a.route);
    case "panel":
      return runPanel(a.path.includes("#") ? { hash: a.path.slice(a.path.indexOf("#") + 1) } : undefined);
    case "none":
      return;
  }
}

/** A link leaving a page, or one that came from outside: its app's tab, another page of the Space in a tab, or the browser. */
function openUrl(url: string, connId = selected): void {
  const sp = spaces.get(connId);
  if (!sp) return external(url);
  const ctx = { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps, ...(sp.monitor.domain ? { domain: sp.monitor.domain } : {}) };
  const a = openLink(url, ctx);
  if (a.kind === "external" && isSpaceUrl(url, ctx)) {
    const id = `page:${url.split("#")[0]}`;
    return perform({ kind: "tab", id, title: sp.conn.name, url }, sp.conn.id);
  }
  perform(a, sp.conn.id);
}

/** A link or popup of the shell page or a panel frame. */
function openWindow(url: string, frameUrl: string | undefined): void {
  const own = connOfUrl(url);
  if (own) {
    const sp = spaces.get(own);
    if (!sp) return;
    const path = pathOfSchemeUrl(url);
    const page = /^\/\?(?:.*&)?page=([a-z]+)/.exec(path)?.[1];
    const target = resolveUrl(path, sp.conn.url);
    if (!target) return;
    // A built-in page of the panel (`/?page=store`) opens in a tab, as an app does.
    if (page) return perform({ kind: "tab", id: `builtin:${page}`, title: builtinTitle(page), url: target }, sp.conn.id);
    return openUrl(target, sp.conn.id);
  }
  if (/^https?:/i.test(url)) return openUrl(url, (frameUrl && connOfUrl(frameUrl)) || selected);
  external(url);
}

function builtinTitle(page: string): string {
  const keys: Record<string, Key> = { store: "appStore", inbox: "inbox", shortcuts: "shortcuts", terminal: "terminal", settings: "settings", chat: "chat" };
  return keys[page] ? t(keys[page]!) : page;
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

async function signedIn(connId: string): Promise<void> {
  const sp = spaces.get(connId);
  if (!sp) return;
  await sp.monitor.look();
  if (sp.monitor.status.kind !== "ready") return;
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
register("preferences", () => showWindow(`/preferences/${settings.preferencesSection}`));
register("edit-connections", () => showWindow("/preferences/connections"));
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
register("previous-page", () => runPanel({ page: "previous" }));
register("next-page", () => runPanel({ page: "next" }));
register("space-settings", () => runPanel({ hash: "settings" }));
register("inbox", () => runPanel({ hash: "inbox" }));
register("chat", () => runPanel({ hash: "chat" }));
register("terminal", () => runPanel({ hash: "terminal" }));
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
  nav: { route: () => hub.get().route, go, perform, openUrl, panel: runPanel },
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
  items.push({ type: "separator" }, { label: t("editConnections"), click: () => go("/preferences/connections") });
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
ipc.handle("window.control", (e, action) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return;
  if (action === "minimize") w.minimize();
  else if (action === "maximize") w.isMaximized() ? w.unmaximize() : w.maximize();
  else if (action === "close") w.close();
});
ipc.handle("shell.openExternal", (_e, url) => external(String(url)));
ipc.handle("shot.ready", () => shotReady?.());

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
  // `--dictate` alone is voice's (features/voice.ts toggles a recording), `--quick-chat` alone opens
  // only Quick Chat: the window stays as it is.
  if (!link && !asked.route && !asked.open && !asked.quickChat && !dictateOnly(argv)) showWindow();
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
  if (!flags.theme) nativeTheme.themeSource = settings.appearance;
  settingsListeners.add((s, prev) => {
    if (s.appearance !== prev.appearance && !flags.theme) nativeTheme.themeSource = s.appearance;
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
    onWrite: (id) => void spaces.get(id)?.monitor.look(),
    sockets,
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
  const start = connections.all().length ? (flags.route ?? "/") : "/welcome";
  hub.set({ route: start });
  if (selected) void spaces.get(selected)?.monitor.look();
  // Started at login (`--hidden`): the window is made but stays hidden until asked for.
  openMainWindow();
  hub.onChange((s) => {
    if (win && !win.isDestroyed()) win.webContents.send("state", s);
  });
  go(start === "/signin" ? "/" : start);
  if (start === "/signin") whenLooked((sp) => (views.signIn(sp), go("/signin")));
  if (flags.open) openKey(flags.open);
  if (flags.page === "library" || flags.page === "home") {
    const page = flags.page;
    whenLooked(() => setTimeout(() => runPanel({ page: page === "library" ? "library" : "home" }), 1500));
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
    onSecondInstance: (fn) => secondListeners.add(fn),
    quit: () => runCommand("quit"),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The selected Space's panel frame, as the window has it. */
const panelFrame = () => (selected ? win?.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`${spaceOrigin(selected!)}/`)) : undefined);
const panelText = async () => String((await panelFrame()?.executeJavaScript("document.body.innerText").catch(() => "")) ?? "");

/** A developer flow, run in the window as a person would (`--drive`), with what it found. */
async function drive(name: string): Promise<{ ok: boolean; detail: string }> {
  const sp = spaces.get(selected);
  if (!sp) return { ok: false, detail: "no Space" };
  if (name === "signin-builtin") {
    const before: string = sp.monitor.status.kind;
    const now = () => sp.monitor.status.kind as string;
    await panelFrame()?.executeJavaScript(`(() => { const i = document.querySelector('.auth-overlay input[type=password]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-overlay button[type=submit]').click(), 100); })()`);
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
  if (name === "panel-commands") {
    const out: string[] = [];
    runCommand("inbox");
    await sleep(800);
    const inbox = await panelFrame()?.executeJavaScript("!!document.querySelector('.overlay:not(.off) [aria-label=Inbox]')");
    out.push(`inbox ${inbox}`);
    await panelFrame()?.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await sleep(400);
    runCommand("home");
    await sleep(1200);
    const lib = await panelFrame()?.executeJavaScript("!!document.querySelector('.shell.wide')");
    out.push(`library ${lib}`);
    runCommand("screens");
    await sleep(1200);
    const home = await panelFrame()?.executeJavaScript("!document.querySelector('.shell.wide')");
    out.push(`home ${home}`);
    return { ok: !!inbox && !!lib && !!home, detail: out.join(", ") };
  }
  if (name === "terminal") {
    // The panel's own terminal window: a session, its socket (through ws-bridge.ts), typing, the echo.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    runCommand("terminal");
    await sleep(1500);
    await js(`document.querySelector('.term .task-head .chat-hbtn')?.click()`);
    await sleep(2000);
    const open = await js(`!!document.querySelector('.term-tab.open')`);
    const during = sockets.count;
    await js(`(() => { const t = document.querySelector('.term-pane:not([hidden]) .xterm-helper-textarea') || [...document.querySelectorAll('.xterm-helper-textarea')].pop(); t.focus(); t.dispatchEvent(new InputEvent('input', { data: 'echo hello-desktop', inputType: 'insertText', bubbles: true })); })()`);
    await sleep(1200);
    const screen = String((await js(`[...document.querySelectorAll('.xterm-rows')].map((r) => r.innerText).join('\\n')`)) ?? "");
    // Aborting the page's stream lets go of the Space's socket (Electron cancels the handler's stream).
    const before = sockets.count;
    await js(`(async () => { const a = (window.__driveAbort = new AbortController()); const t = await (await fetch('/api/terminal/sessions', { method: 'POST', body: '{}' })).json(); const r = await fetch('/_desktop/ws', { method: 'POST', body: JSON.stringify({ url: '/api/terminal/ws?ticket=' + t.ticket }), signal: a.signal }); await r.body.getReader().read(); })()`);
    const peak = sockets.count;
    await js(`window.__driveAbort.abort()`);
    await sleep(1000);
    const afterAbort = sockets.count;
    // A panel loaded again (Reload): its sockets go with the page.
    runCommand("reload");
    await sleep(2500);
    const afterReload = sockets.count;
    const echoed = screen.includes("echo hello-desktop");
    return {
      ok: !!open && during === 1 && echoed && peak === before + 1 && afterAbort === before && afterReload === 0,
      detail: `tab open ${open}; sockets ${during}; echo on screen ${echoed}; aborted stream ${before}→${peak}→${afterAbort}; after reload ${afterReload}`,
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
  return { ok: false, detail: "unknown flow" };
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
