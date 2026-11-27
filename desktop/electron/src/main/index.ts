/**
 * The desktop client's main process (docs/electron-desktop.md): the window, the capsule and its key,
 * the tray, the settings, the Space connection and the bridges. Bundled to dist/main.cjs by build.ts.
 *
 * Developer flags (also in a packaged build; they only change what this process shows):
 *   --route=<hash>         open on a page, e.g. --route=/all or --route=/thing/12
 *   --theme=light|dark     force the theme instead of the setting's
 *   --lang=zh|en           force the language instead of the setting's
 *   --size=<w>x<h>         the window's size
 *   --screenshot=<file>    draw the page, save a PNG of it there, quit
 *   --capsule=<state>      with --screenshot: draw the capsule in a state instead (listening, typing,
 *                          typing-nospeech, review, sending, error, not-heard, offline, unsupported)
 *   --platform=win32|linux draw the page as on that system (the drawn title bar), for screenshots
 *   --shot-steps=<base64 JSON> with --screenshot: steps run in the page before the picture, each
 *                          {"click": selector} or {"type": selector, "text": …} (a menu open, an
 *                          inline question asked, words in the composer), as the page's own events
 *   --shot-hook=<state>    with --screenshot: the key as registered, its hook running (default) or
 *                          unavailable for a reason (permission, wayland, load-failed)
 *   --devtools             allow the developer tools (View menu)
 *   --user-data=<dir>      keep settings and caches there instead of the app's folder
 *   --hidden               start in the tray, no window (launch at login passes it)
 * The Space: AI_SPACE_URL (+ AI_SPACE_TOKEN) instead of the setting's (src/main/connection.ts).
 *
 * The developer drive, only with AI_SPACE_DEV_DRIVE=1 (it acts without a person):
 *   --dev-keys=down,600,up   feed the key machine as if the key went down, 600 ms, up
 *   --dev-wav=<file.wav>     stream a 16 kHz mono WAV through the speech client as a 试一下 (sends
 *                            nothing) and print what was heard
 *   --dev-type=<text>        open the typing box with the words, press Enter in it, print the order
 *   --dev-quit=<ms>          quit that long after the drive finished
 *   --dev-app-probe          with --route=/app/<id>: once the app has loaded, click its probe links
 *                            (#same, #external, a popup each way), close the window, print what
 *                            happened and quit (--dev-app-slow=<id>: then open that app again and
 *                            close the window while it is still loading); the
 *                            system browser is a stub that prints "[external] <url>" (dev/app-view-check.ts)
 */
import { app, BrowserWindow, dialog, session as electronSession, globalShortcut, Menu, nativeTheme, safeStorage, screen, shell, systemPreferences, type MenuItemConstructorOptions } from "electron";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BRAND } from "../brand.ts";
import { FRAME_BYTES, parseWav } from "../shared/audio.ts";
import type { CapsuleView, TryView, TypingReason } from "../shared/capsule.ts";
import { pickLang, t } from "../shared/i18n.ts";
import { IPC, type MicPermission, type Place, type SettingsView, type SpaceInput, type StatusView } from "../shared/ipc.ts";
import { hotkeyLabel, parseHotkey } from "../shared/keys.ts";
import { STORE_APP } from "../shared/app-view.ts";
import { type AppTile, storeAddress } from "../shared/apps.ts";
import type { Result } from "../shared/types.ts";
import { CapsuleWindow } from "./capsule.ts";
import { CapsuleFlow } from "./capsule-flow.ts";
import { registerIpc } from "./ipc.ts";
import { type KeyWatcher, SystemKeyWatcher } from "./keys.ts";
import { FileLog } from "./log.ts";
import { AutostartLoginItem, DryLoginItem, ElectronLoginItem, HIDDEN_FLAG, type LoginItem } from "./login.ts";
import { sendOrder } from "./send.ts";
import { SpaceSession, settingsSource } from "./session.ts";
import { applyPatch, checkRemoteUrl, DEFAULTS, isDeviceCredential, type Settings, SettingsStore, speechLanguageOf, uiLanguages } from "./settings.ts";
import { platformSocket, SpeechSession, voiceStatus, type VoiceStatus } from "./speech.ts";
import { AppTray } from "./tray.ts";
import { AppViews, composeShot } from "./app-views.ts";
import { BG, createMainWindow, rendererUrl } from "./window.ts";

app.setName(BRAND.name);

const flag = (name: string) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  return hit === undefined ? undefined : hit.includes("=") ? hit.slice(name.length + 3) : "";
};
const route = flag("route");
const forcedTheme = flag("theme") === "dark" ? "dark" : flag("theme") === "light" ? "light" : undefined;
const forcedLang = flag("lang");
const size = /^(\d{3,4})x(\d{3,4})$/.exec(flag("size") ?? "");
const screenshot = flag("screenshot");
const capsuleShot = flag("capsule");
const platform = flag("platform") === "win32" ? "win32" : flag("platform") === "linux" ? "linux" : undefined;
const devTools = flag("devtools") !== undefined || !app.isPackaged;
const userData = flag("user-data");
const drive = process.env.AI_SPACE_DEV_DRIVE === "1";
const shotMode = screenshot !== undefined;
const shotHook = flag("shot-hook");
const shotSteps = flag("shot-steps");
/** Screenshots and developer drives are invisible to the person at the computer: no window shown, no focus, no Dock icon. */
const quiet = shotMode || drive;

if (quiet) {
  // An automated run never shows the native "JavaScript error" dialog: it says what broke and exits non-zero.
  const fail = (e: unknown) => {
    console.error(`[fatal] ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    app.exit(1);
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  if (process.platform === "darwin") app.dock?.hide();
}

if (userData) {
  app.setPath("userData", resolve(userData));
  // A throwaway user-data folder keeps the log too (screenshots and the developer drive leave nothing behind).
  app.setAppLogsPath(join(resolve(userData), "logs"));
}
if (forcedTheme) nativeTheme.themeSource = forcedTheme;

// The bundles' folder: <app>/dist (the package's `main` is dist/main.cjs); the tray icons: <app>/assets.
const DIST = join(app.getAppPath(), "dist");
const ASSETS = join(app.getAppPath(), "assets");

const log = new FileLog(app.getPath("logs"));
const settingsFile = join(app.getPath("userData"), "settings.json");
const store = new SettingsStore({
  read: () => readFile(settingsFile, "utf8"),
  // Atomic: a crash mid-write leaves the old file, never half a file.
  write: async (text) => {
    await mkdir(dirname(settingsFile), { recursive: true });
    const tmp = `${settingsFile}.${process.pid}.tmp`;
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, settingsFile);
  },
});

// ---------------------------------------------------------------- the device credential

/** Linux without a keyring stores "encrypted" text with a fixed key: not a place for a credential. */
const canStoreCredential = () => {
  if (process.platform !== "linux") return true;
  try {
    return safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend() !== "basic_text";
  } catch {
    return false;
  }
};
const seal = (secret: string) => safeStorage.encryptString(secret).toString("base64");
const unseal = (sealed: string): string | undefined => {
  try {
    return safeStorage.decryptString(Buffer.from(sealed, "base64"));
  } catch {
    log.line("credential: could not be decrypted (the system's key changed?)");
    return undefined;
  }
};

// ---------------------------------------------------------------- the Space

let win: BrowserWindow | null = null;
const session = new SpaceSession(
  settingsSource({ space: () => store.get().space, decrypt: unseal }),
  () => win?.webContents.send(IPC.changed),
);

// ---------------------------------------------------------------- apps inside the window

/** The system browser; the developer drive only prints what would open. */
const openExternal = (url: string) => {
  if (drive) console.log(`[external] ${url}`);
  else void shell.openExternal(url);
};

const appViews = new AppViews({
  platform: process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux",
  openExternal,
  onState: (s) => {
    win?.webContents.send(IPC.appViewState, s);
    if (drive) console.log(`[app-state] ${JSON.stringify(s)}`);
  },
  background: () => (nativeTheme.shouldUseDarkColors ? BG.dark : BG.light),
  downloads: () => app.getPath("downloads"),
  devTools,
  quiet,
  log: (line) => log.line(line),
});

async function openAppView(id: string, target: BrowserWindow | null): Promise<Result<AppTile>> {
  const { catalog, connection } = await session.get();
  const found: Result<{ tile: AppTile; address: string }> =
    id === STORE_APP ? { ok: true, data: { tile: { id, title: t(lang(), "apps.store"), openable: true }, address: storeAddress(connection.baseUrl) } } : await catalog.app(id, lang());
  if (!found.ok) return found;
  const w = target ?? win;
  if (!w) return { ok: false, problem: { kind: "error", message: "no window" } };
  appViews.open(w, id, found.data.address, { origin: new URL(connection.baseUrl).origin, bearer: connection.bearer });
  log.line(`app view: ${id}`);
  return { ok: true, data: found.data.tile };
}

const languages = () => (forcedLang ? [forcedLang] : uiLanguages(store.get(), app.getPreferredSystemLanguages()));
const lang = () => pickLang(languages());

let voiceCache: { at: number; value: VoiceStatus } | null = null;
async function voice(fresh = false): Promise<VoiceStatus> {
  if (!fresh && voiceCache && Date.now() - voiceCache.at < 60_000) return voiceCache.value;
  const value = await voiceStatus((await session.get()).client);
  voiceCache = { at: Date.now(), value };
  return value;
}

function micPermission(): MicPermission {
  if (process.platform !== "darwin" && process.platform !== "win32") return "unknown";
  try {
    const s = systemPreferences.getMediaAccessStatus("microphone");
    return s === "granted" || s === "denied" || s === "restricted" || s === "not-determined" ? s : "unknown";
  } catch {
    return "unknown";
  }
}

/** Why the capsule should type instead of listening, or null when speech can work. */
async function speechBlocked(micOff = false): Promise<TypingReason | null> {
  // The audio comes from elsewhere (the developer drive): the microphone's permission does not matter.
  const mic = micOff ? "granted" : micPermission();
  if (mic === "denied" || mic === "restricted") return "mic-denied";
  if (mic === "not-determined" && process.platform === "darwin") {
    const ok = await systemPreferences.askForMediaAccess("microphone").catch(() => false);
    if (!ok) return "mic-denied";
  }
  const v = await voice();
  if ("problem" in v) return v.problem.kind === "signin" || v.problem.kind === "unsupported" ? "no-speech" : "space-offline";
  return v.transcribe ? null : "no-speech";
}

// ---------------------------------------------------------------- the main window

let quitting = false;
let currentThing: { id: number; title: string } | null = null;

const mainShowing = () => !!win && win.isVisible() && !win.isMinimized();

function openWindow(hash?: string): void {
  if (win) {
    if (hash) win.webContents.send(IPC.navigate, hash);
    if (quiet) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  win = createMainWindow(DIST, {
    ...(size ? { width: Number(size[1]), height: Number(size[2]) } : {}),
    ...(hash ?? route ? { hash: hash ?? route } : {}),
    devTools,
    quiet,
  });
  const w = win;
  appViews.keys(w.webContents);
  w.on("show", () => session.setWatching(true));
  w.on("hide", () => session.setWatching(false));
  w.on("minimize", () => session.setWatching(false));
  w.on("restore", () => session.setWatching(true));
  // Windows and Linux: closing the window keeps the client in the tray (the key keeps working).
  w.on("close", (e) => {
    if (quitting || quiet || process.platform === "darwin") return;
    if (store.get().keepInTray && tray?.shown) {
      e.preventDefault();
      w.hide();
    } else {
      quitting = true;
      app.quit();
    }
  });
  w.on("closed", () => {
    session.setWatching(false);
    appViews.windowClosed(w);
    if (win === w) win = null;
    currentThing = null;
  });
}

const broadcastInfo = () => win?.webContents.send(IPC.infoChanged);

// ---------------------------------------------------------------- the capsule and its key

const capsule = new CapsuleWindow(DIST, { devTools, shot: shotMode && capsuleShot !== undefined });
let keys: KeyWatcher | null = null;
let tray: AppTray | null = null;
let recordingKey = false;

const flow: CapsuleFlow = new CapsuleFlow({
  push: (v) => {
    capsule.push({ ...v, lang: lang() });
    if (app.isReady() && !shotMode) escWhileShown(v.phase !== "hidden");
    if (drive) console.log(`[capsule] ${v.phase}${v.error ? ` ${v.error}` : ""}${v.typingReason ? ` (${v.typingReason})` : ""}`);
  },
  show: (focus) => capsule.show(focus),
  hide: () => capsule.hide(),
  speech: (language, events) => {
    // Built per thing, on the Space connected now.
    let s: SpeechSession | null = null;
    const pending: Uint8Array[] = [];
    let cancelled = false;
    const ready = session.get().then(({ client }) => {
      s = new SpeechSession(client, language, platformSocket, events);
      for (const f of pending.splice(0)) s.frame(f);
      if (cancelled) s.cancel();
      return s;
    });
    return {
      start: async () => void (await ready).start(),
      frame: (d) => (s ? s.frame(d) : pending.push(d)),
      finish: async () => (await ready).finish(),
      cancel: () => {
        cancelled = true;
        s?.cancel();
      },
    };
  },
  voice: (): Promise<TypingReason | null> => speechBlocked(!!flow.state.micOff),
  send: async (req) => sendOrder((await session.get()).client, req),
  followUp: () => (mainShowing() && currentThing ? { topic: currentThing.id, title: currentThing.title } : null),
  settings: () => {
    const s = store.get();
    return {
      reviewBeforeSend: s.reviewBeforeSend,
      pressMode: keys?.effectiveMode ?? s.pressMode,
      keyLabel: hotkeyLabel(process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux", s.hotkey),
      speechLanguage: speechLanguageOf(s, lang()),
      microphone: s.microphone,
    };
  },
  onSent: (sent) => {
    log.line(`sent: ${sent.label}${sent.created ? "" : " (already there)"}`);
    if (drive) console.log(`[sent] order ${sent.orderId} ${sent.label} topic ${sent.topic ?? "-"} created ${sent.created}`);
    win?.webContents.send(IPC.changed);
  },
  onTry: (v: TryView) => {
    win?.webContents.send(IPC.tryView, v);
    if (drive && v.done) console.log(`[heard] ${JSON.stringify(v.text)}${v.error ? ` (${v.error})` : ""}`);
  },
  resetKeys: () => keys?.reset(),
  uuid: () => randomUUID(),
  log: (line) => log.line(line),
});
capsule.attach(flow);

/** Esc reaches the capsule even when it does not have focus (it listens without taking it). */
function escWhileShown(on: boolean): void {
  if (on && !globalShortcut.isRegistered("Escape")) globalShortcut.register("Escape", () => flow.cancel());
  else if (!on && globalShortcut.isRegistered("Escape")) globalShortcut.unregister("Escape");
}

function startKeys(): void {
  const s = store.get();
  keys = new SystemKeyWatcher(s.pressMode, (effect) => {
    if (recordingKey) return;
    // The developer drive never opens the microphone: it proves the key, not the voice.
    if (effect === "start") flow.start(drive ? { micOff: true } : {});
    else if (effect === "finish") void flow.finish();
    else if (effect === "type") flow.tap();
    else flow.cancel();
  }, (line) => log.line(line));
  const r = keys.register(s.hotkey);
  if (!r.ok) log.line(`key: ${s.hotkey} not registered (${r.reason})`);
}

// ---------------------------------------------------------------- settings

const loginItem: LoginItem = (() => {
  if (!app.isPackaged || process.env.AI_SPACE_LOGIN_DRY === "1") return new DryLoginItem(false, (l) => log.line(l));
  if (process.platform === "linux") {
    const fs = {
      write: async (p: string, text: string) => {
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, text);
      },
      remove: (p: string) => rm(p, { force: true }),
      exists: (p: string) => stat(p).then(() => true, () => false),
    };
    return new AutostartLoginItem({ configHome: process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), executable: BRAND.executable, name: BRAND.name, exec: process.env.APPIMAGE || process.execPath }, fs);
  }
  return new ElectronLoginItem(app, process.platform);
})();

function settingsView(): SettingsView {
  const s = store.get();
  return {
    launchAtLogin: s.launchAtLogin,
    launchAtLoginDry: loginItem.dry,
    language: s.language,
    keepInTray: s.keepInTray,
    hotkey: s.hotkey,
    pressMode: s.pressMode,
    reviewBeforeSend: s.reviewBeforeSend,
    microphone: s.microphone,
    speechLanguage: s.speechLanguage,
    theme: s.theme,
    space: s.space.kind === "remote" ? { kind: "remote", url: s.space.url, hasCredential: !!s.space.credential } : { kind: "local" },
    ...(process.env.AI_SPACE_URL ? { spaceFromEnv: process.env.AI_SPACE_URL } : {}),
    canStoreCredential: canStoreCredential(),
  };
}

/** What a settings change does beyond the file. */
function applySettings(s: Settings, prev: Settings): void {
  if (!forcedTheme && s.theme !== prev.theme) nativeTheme.themeSource = s.theme;
  if (s.pressMode !== prev.pressMode) keys?.setMode(s.pressMode);
  if (s.keepInTray !== prev.keepInTray || s.language !== prev.language) syncTray();
  if (JSON.stringify(s.space) !== JSON.stringify(prev.space)) {
    session.reset();
    appViews.reset();
    voiceCache = null;
    if (win?.isVisible()) session.setWatching(true);
  }
  if (s.language !== prev.language || s.hotkey !== prev.hotkey || s.pressMode !== prev.pressMode || JSON.stringify(s.space) !== JSON.stringify(prev.space)) {
    menu();
    broadcastInfo();
  }
}

function syncTray(): void {
  if (shotMode) return;
  // macOS keeps the app in the Dock anyway; the menu bar icon is the setting's.
  if (store.get().keepInTray) tray?.show(lang());
  else tray?.hide();
}

async function setSpace(input: SpaceInput): Promise<Result<SettingsView>> {
  const s = store.get();
  if (input.kind === "local") {
    await store.set({ ...s, space: { kind: "local" } });
    return { ok: true, data: settingsView() };
  }
  const url = checkRemoteUrl(input.url);
  if (!url.ok) return { ok: false, problem: { kind: "error", message: url.reason } };
  let credential: string | undefined;
  if (input.credential) {
    if (!isDeviceCredential(input.credential)) return { ok: false, problem: { kind: "error", message: "credential-format" } };
    if (!canStoreCredential()) return { ok: false, problem: { kind: "error", message: "no-safe-storage" } };
    credential = seal(input.credential.trim());
  } else if (input.keepCredential && s.space.kind === "remote" && s.space.url === url.url) credential = s.space.credential;
  await store.set({ ...s, space: { kind: "remote", url: url.url, ...(credential ? { credential } : {}) } });
  return { ok: true, data: settingsView() };
}

async function status(): Promise<StatusView> {
  const { client, connection } = await session.get();
  const s = store.get();
  const platformName = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  const id = await client.json<{ product?: unknown; version?: unknown; name?: unknown }>("GET", "/api/space", undefined, { timeoutMs: 5_000 });
  const space: StatusView["space"] = !id.ok
    ? { state: "problem", problem: id.problem.kind, ...(id.problem.message ? { message: id.problem.message } : {}) }
    : id.data.product !== "ai-space"
      ? { state: "problem", problem: "not-a-space" }
      : { state: "ok", ...(typeof id.data.name === "string" ? { name: id.data.name } : {}), ...(typeof id.data.version === "string" ? { version: id.data.version } : {}) };
  let speech: StatusView["speech"] = { state: "unknown" };
  if (space.state === "ok") {
    const v = await voice(true);
    speech = "problem" in v ? { state: "problem", problem: v.problem.kind } : { state: v.transcribe ? "ready" : "unavailable" };
  }
  // A screenshot has no key watcher: it draws the key as registered, with the hook as asked.
  const shotKey = shotMode
    ? shotHook === "permission" || shotHook === "wayland" || shotHook === "load-failed"
      ? { registered: true, effectiveMode: "toggle" as const, hook: { state: "unavailable" as const, reason: shotHook as "permission" | "wayland" | "load-failed" } }
      : { registered: true, effectiveMode: s.pressMode, hook: { state: "running" as const } }
    : null;
  return {
    key: {
      accelerator: s.hotkey,
      label: hotkeyLabel(platform ?? platformName, s.hotkey),
      registered: shotKey?.registered ?? keys?.registered ?? false,
      chosenMode: s.pressMode,
      effectiveMode: shotKey?.effectiveMode ?? keys?.effectiveMode ?? s.pressMode,
      hook: shotKey?.hook ?? keys?.hook ?? { state: "off" },
    },
    mic: micPermission(),
    speech,
    space,
    baseUrl: connection.baseUrl,
    local: connection.local,
  };
}

function openPlace(place: Place): void {
  if (place === "accessibility" && process.platform === "darwin") {
    // Adds the app to the list (and shows the system's own prompt), then opens the pane.
    systemPreferences.isTrustedAccessibilityClient(true);
    void shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
  } else if (place === "microphone") {
    if (process.platform === "darwin") void shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone");
    else if (process.platform === "win32") void shell.openExternal("ms-settings:privacy-microphone");
  } else if (place === "logs") {
    void mkdir(log.dir, { recursive: true }).then(() => shell.openPath(log.dir));
  } else if (place === "console" || place === "store") {
    void session.get().then(({ connection }) => shell.openExternal(place === "store" ? storeAddress(connection.baseUrl) : `${connection.baseUrl}/`));
  } else if (place === "licence") {
    void shell.openExternal("https://github.com/ericz-lab/ai-space/blob/main/LICENSE");
  }
}

// ---------------------------------------------------------------- app lifecycle

const single = shotMode || app.requestSingleInstanceLock();
if (!single) app.quit();

app.on("second-instance", () => openWindow());
app.on("before-quit", () => {
  quitting = true;
});
app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  keys?.dispose();
});

function menu(): void {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  const l = lang();
  const template: MenuItemConstructorOptions[] = [
    {
      label: BRAND.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { label: t(l, "tray.settings"), accelerator: "Command+,", click: () => openWindow("#/settings") },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { label: "View", submenu: [{ label: t(l, "menu.reload"), accelerator: "Command+R", click: () => (appViews.activeId ? appViews.command("reload") : win?.webContents.reload()) }, ...(devTools ? [{ role: "toggleDevTools" as const }] : []), { type: "separator" }, { role: "togglefullscreen" }] },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let rendered: (() => void) | null = null;

async function takeScreenshot(file: string, target: () => BrowserWindow | null): Promise<void> {
  await new Promise<void>((res) => {
    const t = setTimeout(res, 10_000);
    rendered = () => {
      clearTimeout(t);
      res();
    };
  });
  await new Promise((res) => setTimeout(res, 1500));
  const w = target()!;
  if (shotSteps) {
    const steps = JSON.parse(Buffer.from(shotSteps, "base64").toString("utf8")) as ({ click: string } | { type: string; text: string })[];
    for (const st of steps) {
      const js =
        "click" in st
          ? `(() => { const el = document.querySelector(${JSON.stringify(st.click)}); if (!el) throw new Error("no " + ${JSON.stringify(st.click)}); el.dispatchEvent(new MouseEvent("click", { bubbles: true })); })()`
          : `(() => { const el = document.querySelector(${JSON.stringify(st.type)}); const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set; set.call(el, ${JSON.stringify(st.text)}); el.dispatchEvent(new Event("input", { bubbles: true })); })()`;
      await w.webContents.executeJavaScript(js);
      await new Promise((res) => setTimeout(res, 400));
    }
    await new Promise((res) => setTimeout(res, 600));
  }
  let image = await w.webContents.capturePage();
  // The window's picture leaves out an app view: draw it over where it sits. A view in a hidden
  // window has no surface to capture, so the window is shown fully transparent (opacity set before
  // it shows), inactive and letting every click through: nothing appears and nothing takes focus.
  if (w === win && appViews.showsView()) {
    w.setOpacity(0);
    w.setIgnoreMouseEvents(true);
    w.showInactive();
    await new Promise((res) => setTimeout(res, 1200));
    image = await w.webContents.capturePage();
  }
  const shown = w === win ? await appViews.capture() : null;
  if (shown) image = composeShot(image, shown.image, shown.rect, screen.getDisplayMatching(w.getBounds()).scaleFactor);
  await writeFile(file, image.toPNG());
  console.log(`[screenshot] ${file}`);
  app.exit(0);
}

/** The capsule drawn in one state for a screenshot (no microphone, no Space). */
function capsuleDemo(state: string): CapsuleView {
  const l = lang();
  const base: CapsuleView = { phase: "listening", text: "", tentative: "", key: hotkeyLabel(platform ?? (process.platform === "darwin" ? "darwin" : "linux"), store.get().hotkey), pressMode: "hold", session: 1, micOff: true };
  const heard = l === "zh" ? "查一下下周五去杭州的高铁，" : "Find trains to Hangzhou next Friday, ";
  const said = l === "zh" ? "查一下下周五去杭州的高铁，列个表" : "Find trains to Hangzhou next Friday and make a table";
  switch (state) {
    case "typing":
      return { ...base, phase: "typing", typingReason: "tap" };
    case "typing-nospeech":
      return { ...base, phase: "typing", typingReason: "no-speech" };
    case "typing-mic":
      return { ...base, phase: "typing", typingReason: "mic-denied" };
    case "review":
      return { ...base, phase: "review", text: said };
    case "sending":
      return { ...base, phase: "sending", text: said };
    case "error":
      return { ...base, phase: "error", error: "send-failed", text: said, detail: "database is locked" };
    case "offline":
      return { ...base, phase: "error", error: "offline", text: said };
    case "unsupported":
      return { ...base, phase: "error", error: "unsupported", text: said };
    case "not-heard":
      return { ...base, phase: "error", error: "not-heard" };
    case "toggle":
      return { ...base, pressMode: "toggle", text: heard, tentative: l === "zh" ? "列个…" : "and make…" };
    default:
      return { ...base, text: heard, tentative: l === "zh" ? "列个…" : "and make…" };
  }
}

async function devDrive(): Promise<void> {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await wait(1500);
  console.log(`[drive] tray icon: ${tray?.shown ? "shown" : "not shown"}; capsule window: ${capsule.webContents ? "created" : "none"}`);
  const keysScript = flag("dev-keys");
  if (keysScript && keys) {
    console.log(`[drive] key registered: ${keys.registered} (${keys.accelerator}); hook: ${JSON.stringify(keys.hook)}; mode: ${keys.effectiveMode}`);
    for (const step of keysScript.split(",")) {
      if (/^\d+$/.test(step)) await wait(Number(step));
      else if (step === "down" || step === "up" || step === "esc") {
        console.log(`[drive] key ${step}`);
        keys.feed({ type: step });
      }
    }
  }
  const wav = flag("dev-wav");
  if (wav) {
    const parsed = parseWav(new Uint8Array(await readFile(wav)));
    if (!parsed || parsed.sampleRate !== 16_000 || parsed.channels !== 1 || parsed.bitsPerSample !== 16) {
      console.log("[drive] the WAV must be 16 kHz mono PCM16");
    } else {
      console.log(`[drive] streaming ${wav} (${(parsed.data.length / 32_000).toFixed(1)} s) through the speech client`);
      flow.start({ trying: true, micOff: true });
      for (let off = 0; off < parsed.data.length; off += FRAME_BYTES) {
        flow.frame(parsed.data.slice(off, Math.min(off + FRAME_BYTES, parsed.data.length - ((parsed.data.length - off) % 2))));
        await wait(100);
      }
      await flow.finish();
    }
  }
  const typed = flag("dev-type");
  if (typed) {
    flow.openTyping(typed, "asked");
    await wait(800);
    const wc = capsule.webContents;
    if (wc) {
      console.log("[drive] pressing Enter in the capsule's box");
      wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
      wc.sendInputEvent({ type: "char", keyCode: "\r" });
      wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    }
    for (let i = 0; i < 100 && flow.state.phase !== "hidden" && flow.state.phase !== "error"; i++) await wait(200);
    if (flow.state.phase === "error") console.log(`[drive] send failed: ${flow.state.error} ${flow.state.detail ?? ""}`);
  }
  const quitAfter = flag("dev-quit");
  if (quitAfter !== undefined) {
    await wait(Number(quitAfter) || 0);
    app.quit();
  }
}

/** The developer drive's app probe (dev/app-view-check.ts reads what it prints). */
async function devAppProbe(): Promise<void> {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const contents = async () => {
    for (let i = 0; i < 100; i++) {
      const wc = appViews.activeContents();
      if (wc && !wc.isLoading() && wc.getURL()) return wc;
      await wait(100);
    }
    return appViews.activeContents();
  };
  const report = async (label: string) => {
    const wc = await contents();
    console.log(`[app] ${label} ${wc?.getURL() ?? "-"}`);
    return wc;
  };
  const js = async (code: string) => {
    const wc = await contents();
    try {
      return await wc?.executeJavaScript(code, true);
    } catch (e) {
      return `error: ${(e as Error).message}`;
    }
  };
  await wait(1500);
  await report("loaded");
  console.log(`[app] globals ${await js("JSON.stringify({ space: typeof window.space, require: typeof require, process: typeof process, ipcRenderer: typeof window.ipcRenderer, electron: typeof window.electron })")}`);
  await wait(1500);
  console.log(`[app] log ${JSON.stringify(await js("document.getElementById('log') ? document.getElementById('log').textContent : ''"))}`);
  if (await js("!!document.getElementById('same')")) {
    await js("document.getElementById('same').click()");
    await wait(800);
    await report("after-same");
    appViews.command("back");
    await wait(800);
    await report("after-back");
    await js("document.getElementById('external').click()");
    await wait(800);
    await report("after-external");
    await js("window.open('https://example.com/popup', '_blank'); true");
    await wait(800);
    await report("after-popup-external");
    await js("window.open('page2?popup=1', '_blank'); true");
    await wait(800);
    await report("after-popup-same");
  }
  // Close the window while the app is shown, then again while another is still loading: the
  // teardown must not touch what the window's closing already destroyed.
  win?.close();
  await wait(600);
  console.log(`[app] closed-shown ok (window ${win ? "still there" : "gone"})`);
  const slow = flag("dev-app-slow");
  if (slow) {
    openWindow(`#/app/${encodeURIComponent(slow)}`);
    let loading = false;
    for (let i = 0; i < 100 && !loading; i++) {
      await wait(50);
      loading = !!appViews.activeContents()?.isLoading();
    }
    console.log(`[app] slow loading ${loading}`);
    win?.close();
    await wait(600);
    console.log(`[app] closed-loading ok (window ${win ? "still there" : "gone"})`);
  }
  app.quit();
}

app.whenReady().then(async () => {
  await store.load();
  store.onChange(applySettings);
  if (!forcedTheme) nativeTheme.themeSource = store.get().theme;
  menu();
  // The main window's session grants nothing (the capsule has its own, capsule.ts).
  electronSession.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  electronSession.defaultSession.setPermissionCheckHandler(() => false);
  // Apps inside the window: their own partition and its rules (app-views.ts).
  appViews.setup();
  nativeTheme.on("updated", () => appViews.retheme());

  registerIpc({
    session,
    rendererUrl: rendererUrl(DIST),
    ctl: {
      info: async () => {
        const { connection } = await session.get();
        const s = store.get();
        const p = platform ?? (process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux");
        return {
          platform: p,
          languages: languages(),
          brand: BRAND.name,
          version: app.getVersion(),
          baseUrl: connection.baseUrl,
          local: connection.local,
          ...(forcedTheme ? { theme: forcedTheme } : {}),
          hotkey: hotkeyLabel(p, s.hotkey),
          pressMode: keys?.effectiveMode ?? s.pressMode,
        };
      },
      languages,
      lang,
      settings: async () => settingsView(),
      setSettings: async (patch) => {
        const next = applyPatch(store.get(), patch);
        if (!next) return { ok: false, problem: { kind: "error", message: "bad request" } };
        if (next.launchAtLogin !== store.get().launchAtLogin) {
          const r = await loginItem.set(next.launchAtLogin);
          if (!r.ok) return { ok: false, problem: { kind: "error", message: r.message } };
        }
        await store.set(next);
        return { ok: true, data: settingsView() };
      },
      setKey: async (acc) => {
        const h = parseHotkey(acc);
        if (!h || !keys) return { ok: false, reason: "invalid" };
        keys.suspend(false);
        const r = keys.register(acc);
        if (r.ok) await store.set({ ...store.get(), hotkey: acc });
        return r;
      },
      setSpace,
      resetSettings: async (w) => {
        const l = lang();
        const opts = { type: "warning" as const, title: BRAND.name, message: t(l, "settings.reset.confirm"), buttons: [t(l, "settings.reset.do"), t(l, "action.cancel")], defaultId: 1, cancelId: 1, noLink: true };
        const { response } = w ? await dialog.showMessageBox(w, opts) : await dialog.showMessageBox(opts);
        if (response !== 0) return { ok: true, data: false };
        if (store.get().launchAtLogin) await loginItem.set(false);
        if (keys && keys.accelerator !== DEFAULTS.hotkey) keys.register(DEFAULTS.hotkey);
        await store.set({ ...DEFAULTS });
        return { ok: true, data: true };
      },
      status,
      devices: () => capsule.devices(),
      openPlace,
      recording: (on) => {
        recordingKey = on;
        keys?.suspend(on);
      },
      route: (thing) => {
        currentThing = thing;
      },
      capsuleOpen: (text) => flow.openTyping(text ?? "", "asked"),
      capsuleTry: () => flow.start({ trying: true }),
      // The composer's microphone: a click starts listening into the thing shown, the next finishes it.
      capsuleListen: () => {
        if (flow.state.phase === "listening") void flow.finish();
        else flow.start({ press: "toggle", ...(drive ? { micOff: true } : {}) });
      },
      openApp: (id) => {
        void session.get().then(({ catalog }) => {
          const address = catalog.addressOf(id);
          if (address) void shell.openExternal(address);
        });
      },
      appViewOpen: openAppView,
      appViewBounds: (rect) => appViews.setBounds(rect),
      appViewCommand: (c) => appViews.command(c),
      appViewClose: () => appViews.hide(),
      onRendered: () => rendered?.(),
    },
  });

  if (shotMode && capsuleShot !== undefined) {
    capsule.onRendered = () => rendered?.();
    capsule.create();
    capsule.push({ ...capsuleDemo(capsuleShot), lang: lang() });
    capsule.show(false);
    void takeScreenshot(resolve(screenshot!), () => BrowserWindow.getAllWindows().find((w) => w.webContents === capsule.webContents) ?? null);
    return;
  }

  const hidden = process.argv.includes(HIDDEN_FLAG) || (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin);
  if (!hidden || shotMode) openWindow();
  if (shotMode) {
    void takeScreenshot(resolve(screenshot!), () => win);
    return;
  }

  // The app probe proves the app view only: no key, no capsule, no tray.
  if (drive && flag("dev-app-probe") !== undefined) {
    void devAppProbe();
    return;
  }
  capsule.create();
  startKeys();
  tray = new AppTray(ASSETS, { open: () => openWindow(), settings: () => openWindow("#/settings"), quit: () => app.quit() });
  syncTray();
  // The login item follows the setting (a packaged app moved to another folder registers again).
  if (store.get().launchAtLogin && !loginItem.dry) void loginItem.set(true);
  app.on("activate", () => openWindow());
  if (drive) void devDrive();
});

app.on("window-all-closed", () => {
  // The capsule's window is never closed, so this runs only when the app is quitting.
  session.stop();
});
