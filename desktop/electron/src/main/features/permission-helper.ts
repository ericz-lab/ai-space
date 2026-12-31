/**
 * The permission helper (docs/electron-desktop.md#the-permission-helper), macOS only: a click on a
 * missing Accessibility, Screen Recording or Full Disk Access opens System Settings at its list and, beside that
 * window, a small panel with this app's icon to drag into it. The flow is
 * src/main/permission-helper.ts, the rules src/shared/permission-helper.ts, the look at System
 * Settings src/main/mac/settings-watch.ts; this is the panel's window and its page's calls.
 *
 * - Opened by other features, from a person's click only: `ctx.commands.run(PERMISSION_HELP,
 *   { kind, done })` (Settings › Voice, Quick Order's box, the browser's import from Chrome).
 * - The panel is never focused, so it never takes the keyboard from System Settings: Esc is a global
 *   shortcut only while the pointer is over the panel.
 * - What is dragged is this process's own .app bundle (Electron.app in a development run). The page
 *   asks for the drag and names nothing.
 * - A restart (Screen Recording reaches a new process only) happens on its button alone.
 *
 * A hidden `--screenshot` run opens no System Settings, looks at no window and no permission, and
 * drags nothing. `--permission-helper-shot=<state>` draws the panel beside a made-up window in a
 * state (accessibility, screen, files, left, below, allowed, restart); `drive` follows that window as it
 * moves and quits, printing `[permission-helper] …`.
 */
import { app, BrowserWindow, globalShortcut, type IpcMainEvent, ipcMain, type NativeImage, nativeImage, nativeTheme, screen, shell } from "electron";
import { closeSync, existsSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BRAND } from "../../brand.ts";
import type { Rect } from "../../shared/overlay.ts";
import { bundleName, bundleOf, HELPER, type HelpKind, helps, PERMISSION_HELP, type PermissionHelp, type PermissionHelperView, PH, type SettingsLook } from "../../shared/permission-helper.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { screenGrantOfNewProcess, watchSettings } from "../mac/settings-watch.ts";
import { type HelperShown, PermissionHelper } from "../permission-helper.ts";
import { openPane, permissions } from "../voice-system.ts";

const PARTITION = "permission-helper";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const permissionHelperFeature: Feature = {
  name: "permission-helper",
  register(ctx) {
    if (ctx.platform !== "darwin") return;
    const panel = new HelperPanel(ctx);
    ctx.commands.register(PERMISSION_HELP, (arg) => panel.help(arg as PermissionHelp));
    if (ctx.flags.permissionHelperShot && ctx.flags.screenshot) void panel.shot(ctx.flags.permissionHelperShot, ctx.flags.screenshot);
  },
};

/** Full Disk Access has no call that asks for it: only it opens this file, whose contents are not read. */
function filesGrant(): "granted" | "denied" {
  try {
    closeSync(openSync(join(homedir(), "Library/Application Support/com.apple.TCC/TCC.db"), "r"));
    return "granted";
  } catch {
    return "denied";
  }
}

class HelperPanel {
  private win: BrowserWindow | null = null;
  private loaded: Promise<void> | null = null;
  private shown: HelperShown | null = null;
  /** The page said its height; the flow said the panel may be seen. */
  private sized = false;
  private revealed = false;
  private esc = false;
  private readonly bundle = bundleOf(process.execPath);
  private name = this.bundle ? bundleName(this.bundle) : BRAND.name;
  private icon: NativeImage | null = null;
  private iconUrl: string | undefined;
  private readonly quiet: boolean;
  /** A hidden run's System Settings and permission. */
  private readonly fake: { look: SettingsLook; granted: boolean; fresh: boolean } = { look: { running: true, window: { x: 300, y: 120, width: 720, height: 620 }, onScreen: true }, granted: false, fresh: false };
  private readonly flow: PermissionHelper;

  constructor(private readonly ctx: Ctx) {
    this.quiet = !!ctx.flags.screenshot;
    this.flow = new PermissionHelper({
      now: () => Date.now(),
      every: (ms, fn) => {
        const id = setInterval(fn, ms);
        return () => clearInterval(id);
      },
      after: (ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      openPane: (kind) => {
        if (!this.quiet) this.pane(kind);
      },
      grant: (kind) => (this.quiet ? (this.fake.granted ? "granted" : "denied") : kind === "files" ? filesGrant() : permissions(ctx.platform)[kind]),
      fresh: () => (this.quiet ? Promise.resolve(this.fake.fresh) : screenGrantOfNewProcess()),
      watch: (onLook) => {
        if (!this.quiet) return watchSettings(onLook, ctx.log);
        const id = setInterval(() => onLook(this.fake.look), 100);
        return () => clearInterval(id);
      },
      work: (near) => (near ? screen.getDisplayMatching(near) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea,
      panel: {
        bounds: () => (this.live() ? this.win!.getBounds() : null),
        show: (v) => {
          this.shown = v;
          this.ensure();
          this.push();
        },
        move: ({ x, y }) => {
          if (this.live()) this.win!.setBounds({ ...this.win!.getBounds(), x, y });
        },
        reveal: () => {
          this.revealed = true;
          this.appear();
        },
        close: () => this.gone(),
      },
      log: ctx.log,
    });
    this.listen();
    nativeTheme.on("updated", () => this.push());
    ctx.settings.onChange((s, prev) => {
      if (s.language !== prev.language) this.push();
    });
    app.on("will-quit", () => this.flow.dispose());
  }

  /** Another feature's click. Without a bundle to drag (src/shared/permission-helper.ts `bundleOf`) only the pane opens. */
  help({ kind, done }: PermissionHelp): void {
    if (!helps(this.ctx.platform, kind)) return;
    if (!this.bundle) {
      this.ctx.log(`permission helper: no app bundle to drag (${process.execPath})`);
      if (!this.quiet) this.pane(kind);
      done?.(false);
      return;
    }
    void this.readIcon(this.bundle);
    this.flow.open(kind, done);
  }

  private pane(kind: HelpKind): void {
    if (kind === "files") void shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
    else openPane(this.ctx.platform, kind);
  }

  private async readIcon(bundle: string): Promise<void> {
    if (this.icon) return;
    const icon = await nativeImage.createThumbnailFromPath(bundle, { width: 256, height: 256 }).catch(() => app.getFileIcon(bundle));
    this.setIcon(icon);
  }

  private setIcon(icon: NativeImage): void {
    this.icon = icon;
    this.iconUrl = icon.toDataURL();
    this.push();
  }

  // ------------------------------------------------------------ the window

  private live(): boolean {
    return !!this.win && !this.win.isDestroyed();
  }

  private push(): void {
    const { win, loaded, shown } = this;
    if (!win || win.isDestroyed() || !loaded || !shown) return;
    const v: PermissionHelperView = { ...shown, lang: this.ctx.i18n.lang(), dark: nativeTheme.shouldUseDarkColors, app: this.name, ...(this.iconUrl ? { icon: this.iconUrl } : {}) };
    void loaded.then(() => {
      if (!win.isDestroyed()) win.webContents.send(PH.view, v);
    });
  }

  private ensure(): void {
    if (this.live()) return;
    this.sized = this.revealed = false;
    const win = new BrowserWindow({
      width: HELPER.width,
      height: HELPER.minHeight,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // Never the keyboard's: System Settings keeps it, with its password sheet.
      focusable: false,
      acceptFirstMouse: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: true,
      type: "panel",
      title: this.ctx.i18n.t("permissionHelper"),
      paintWhenInitiallyHidden: true,
      webPreferences: {
        preload: join(app.getAppPath(), "dist", "permission-helper-preload.cjs"),
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
        devTools: this.ctx.flags.devtools,
      },
    });
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-attach-webview", (e) => e.preventDefault());
    if (process.env.AI_SPACE_CONSOLE === "1") win.webContents.on("console-message", (e) => console.error(`[permission helper] ${e.level}: ${e.message}`));
    win.on("closed", () => {
      if (this.win !== win) return;
      this.win = null;
      this.loaded = null;
    });
    this.win = win;
    this.loaded = win.loadFile(join(app.getAppPath(), "dist", "renderer", "permission-helper", "index.html")).then(
      () => undefined,
      (e: Error) => this.ctx.log(`permission helper: page: ${e.message}`),
    );
  }

  /** On screen once the page has its height and the flow its place; the app in front keeps the keyboard. */
  private appear(): void {
    if (!this.live() || !this.sized || !this.revealed || this.win!.isVisible()) return;
    if (this.quiet) {
      this.win!.setOpacity(0);
      this.win!.setIgnoreMouseEvents(true);
    }
    this.win!.showInactive();
  }

  private gone(): void {
    this.holdEsc(false);
    const win = this.win;
    this.win = null;
    this.loaded = null;
    this.shown = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  private holdEsc(on: boolean): void {
    if (on === this.esc || this.quiet) return;
    if (on) this.esc = globalShortcut.register("Escape", () => this.flow.close());
    else {
      globalShortcut.unregister("Escape");
      this.esc = false;
    }
  }

  // ------------------------------------------------------------ the page's calls

  /** Taken only from the panel's own page. */
  private listen(): void {
    const own = (e: IpcMainEvent) => this.live() && e.sender === this.win!.webContents && e.senderFrame?.parent === null;
    ipcMain.on(PH.resize, (e, h) => {
      if (!own(e) || typeof h !== "number" || !Number.isFinite(h)) return;
      const height = Math.round(Math.max(HELPER.minHeight, Math.min(h, HELPER.maxHeight)));
      this.win!.setBounds({ ...this.win!.getBounds(), width: HELPER.width, height });
      this.sized = true;
      this.flow.resized();
      this.appear();
    });
    ipcMain.on(PH.drag, (e) => {
      if (own(e)) this.drag();
    });
    ipcMain.on(PH.over, (e, on) => {
      if (own(e)) this.holdEsc(on === true);
    });
    ipcMain.on(PH.close, (e) => {
      if (own(e)) this.flow.close();
    });
    ipcMain.on(PH.restart, (e) => {
      if (own(e) && this.flow.phase === "restart") this.restart();
    });
  }

  /** The bundle as a file from Finder, under the pointer. */
  private drag(): void {
    if (!this.bundle || !this.icon || this.flow.phase !== "drag") return;
    if (this.quiet) return this.out(`would drag ${bundleName(this.bundle)}.app`);
    this.ctx.log(`permission helper: drag ${this.bundle}`);
    this.win!.webContents.startDrag({ file: this.bundle, icon: this.icon.resize({ width: 64, height: 64, quality: "best" }) });
  }

  private restart(): void {
    if (this.quiet) return this.out("would restart");
    this.ctx.log("permission helper: restart");
    this.ctx.commands.run("restart");
  }

  // ------------------------------------------------------------ developer runs

  private out(line: string): void {
    console.log(`[permission-helper] ${line}`);
  }

  private async until(fn: () => boolean, ms = 8000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end && !fn()) await sleep(50);
    return fn();
  }

  private where(): string {
    if (!this.live()) return "closed";
    const { x, y, width, height } = this.win!.getBounds();
    return `${width}×${height} at ${x},${y} (${this.shown?.side ?? "alone"})`;
  }

  /** A hidden run (`--permission-helper-shot=<state>`): the panel in a state, its picture saved, the client quits. */
  async shot(state: string, file: string): Promise<void> {
    const work = screen.getPrimaryDisplay().workArea;
    const at = (x: number, y = 80, width = 720, height = 620): Rect => ({ x: work.x + x, y: work.y + y, width, height });
    this.fake.look = { running: true, onScreen: true, window: state === "left" ? at(work.width - 760) : state === "below" ? at(20, 20, work.width - 40, 400) : at(60) };
    // A development run is Electron.app: the pictures show the product's name and icon instead.
    const own = join(app.getAppPath(), "..", "..", "src", "web", "public", "icon-512.png");
    if (!app.isPackaged && existsSync(own) && state !== "drive") {
      this.name = BRAND.name;
      this.setIcon(nativeImage.createFromPath(own).resize({ width: 256, height: 256, quality: "best" }));
    }
    let told: string | undefined;
    this.help({ kind: state === "accessibility" || state === "left" || state === "allowed" ? "accessibility" : state === "files" ? "files" : "screen", done: (granted) => (told = granted ? "allowed" : "not allowed") });
    if (!(await this.until(() => !!this.win?.isVisible() && !!this.icon))) this.out("fail: the panel did not show");
    if (state === "drive") await this.drive(at, () => told);
    if (state === "allowed") this.fake.granted = true;
    if (state === "restart") this.fake.fresh = true;
    if (state === "allowed" || state === "restart") await this.until(() => this.flow.phase === state);
    await sleep(state === "allowed" ? 600 : 1000);
    if (this.live()) {
      const win = this.win!;
      await writeFile(file, (await win.webContents.capturePage()).toPNG());
      console.log(`[screenshot] ${file} (permission helper ${state}, ${nativeTheme.shouldUseDarkColors ? "dark" : "light"}, ${this.where()}, focusable ${win.isFocusable()}, on top ${win.isAlwaysOnTop()})`);
    }
    app.exit(0);
  }

  /** The panel follows the made-up window, starts its drag from the page's own event, turns to the other permission, and leaves with System Settings. */
  private async drive(at: (x: number, y?: number) => Rect, told: () => string | undefined): Promise<void> {
    this.out(`beside the window: ${this.where()}, icon ${this.icon!.getSize().width} px, focused ${this.win!.isFocused()}`);
    this.fake.look = { ...this.fake.look, window: at(160, 140) };
    await sleep(400);
    this.out(`the window moved by 100,60: ${this.where()}`);
    await this.win!.webContents.executeJavaScript(`document.querySelector('.ph-app').dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true }))`);
    await sleep(200);
    const [x, y] = this.win!.getPosition() as [number, number];
    this.win!.setPosition(x + 30, y - 50);
    this.fake.look = { ...this.fake.look, window: at(180, 140) };
    await sleep(400);
    this.out(`moved by hand by 30,-50, then the window by 20,0: ${this.where()}`);
    // The other permission, as Settings › Voice's button asks for it.
    await this.ctx.windows.main()?.webContents.executeJavaScript(`window.space.invoke("voice.permission", "accessibility", "open")`);
    await sleep(300);
    this.out(`Settings › Voice asked for the other permission: ${this.shown?.kind}, ${this.where()}, the first was told ${told()}, ${BrowserWindow.getAllWindows().filter((w) => w.getTitle() === this.win?.getTitle()).length} panel`);
    this.fake.look = { running: false, window: null, onScreen: false };
    await this.until(() => !this.live());
    this.out(`System Settings quit: ${this.where()}`);
  }
}
