/**
 * Quick Order's screenshot editor's window (docs/electron-desktop.md#quick-order), owned by
 * src/main/features/quick-order.ts: the screenshot at full quality, marked up on the client's own
 * page (src/renderer/shot-editor/, loaded from disk with its own preload, src/preload/shot-editor.ts),
 * then handed back flattened (a PNG at the picture's natural size) for Send to Orders, or copied to
 * the clipboard, or saved to a file. The rules are src/shared/shot-editor.ts.
 *
 * - Frameless, always on top, on every desktop; it takes the keyboard. Sized to the picture at its
 *   natural size with the toolbar, within 90 % of the work area under the pointer, centred on it.
 * - Hidden, not closed, between uses: Edit in the box shows it again with the marks kept (the same
 *   session); a new picture starts a new session, `drop()` forgets it.
 * - Every call from the page is taken only from its own top frame, and only a PNG within
 *   `MAX_FLAT` bytes is accepted from it.
 * - A hidden run (`quiet`) never shows it, never writes the clipboard and never asks for a file.
 */
import { app, BrowserWindow, ClipboardItem, clipboard, dialog, type IpcMainEvent, ipcMain, nativeImage, nativeTheme, screen } from "electron";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type EditorPicture, isFlatPng, placeEditor, SE, type ShotEditorView, shotFileName } from "../shared/shot-editor.ts";
import type { Ctx } from "./ctx.ts";

const PARTITION = "quick-order";

/** The picture to edit, as the screenshot gave it. */
export type ShotPicture = Omit<EditorPicture, "session">;

export type ShotEditorDeps = {
  ctx: Ctx;
  /** A hidden run: never shown, no clipboard, no file dialog. */
  quiet: boolean;
  /** Send to Orders: the flattened PNG (checked). The editor is hidden already. */
  onSend(png: Uint8Array): void;
  /** Cancel, Copy, or a Save that went through. The editor is hidden already. */
  onCancel(): void;
};

export class ShotEditor {
  private win: BrowserWindow | null = null;
  private loaded: Promise<void> | null = null;
  private session = 0;
  private focusSeq = 0;
  private picture: EditorPicture | null = null;
  private sample = false;
  private busy = false;

  constructor(private readonly d: ShotEditorDeps) {
    this.listen();
  }

  /** Whether there is a picture with its marks to show again (Edit). */
  has(): boolean {
    return !!this.picture;
  }

  visible(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible();
  }

  /** The picture of the current session (the drive prints its size). */
  current(): EditorPicture | null {
    return this.picture;
  }

  /** A new picture, a new session (no marks), placed on the display under the pointer and shown. */
  async open(p: ShotPicture, o: { sample?: boolean } = {}): Promise<void> {
    this.session++;
    const session = this.session;
    this.picture = { ...p, session: this.session };
    this.sample = !!o.sample;
    const win = this.ensure();
    this.pushPicture();
    await this.loaded;
    if (win.isDestroyed()) return;
    const work = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const bounds = placeEditor({ picture: p, scale: p.scale, work });
    this.d.ctx.log(`shot editor: open session ${session}: ${p.width}x${p.height} at scale ${p.scale}, at ${rect(bounds)} in work area ${rect(work)}`);
    win.setBounds(bounds);
    await this.present();
  }

  /** The same session again (Edit from the box): the marks as they were. */
  async reshow(): Promise<void> {
    if (!this.picture) return;
    this.ensure();
    await this.present();
  }

  hide(): void {
    if (this.visible()) {
      this.d.ctx.log(`shot editor: hide session ${this.session}`);
      this.win!.hide();
    }
  }

  /** The session forgotten: the page empties, the window hides. */
  drop(): void {
    this.d.ctx.log(`shot editor: drop session ${this.session}${this.picture ? "" : " (no picture)"}`);
    if (!this.picture) return this.hide();
    this.picture = null;
    this.sample = false;
    this.session++;
    this.hide();
    this.push();
    this.pushPicture();
  }

  private full(): ShotEditorView {
    return { session: this.session, focus: this.focusSeq, lang: this.d.ctx.i18n.lang(), dark: nativeTheme.shouldUseDarkColors, platform: this.d.ctx.platform, ...(this.sample ? { sample: true } : {}) };
  }

  /** Sends the view to the page (theme, language, a new showing). */
  push(): void {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.loaded) return;
    const v = this.full();
    void this.loaded.then(() => {
      if (!win.isDestroyed()) win.webContents.send(SE.view, v);
    });
  }

  private pushPicture(): void {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.loaded) return;
    const p = this.picture;
    void this.loaded.then(() => {
      if (!win.isDestroyed()) win.webContents.send(SE.picture, p);
    });
  }

  private async present(): Promise<void> {
    const win = this.ensure();
    this.busy = false;
    this.focusSeq++;
    this.push();
    await this.loaded;
    if (win.isDestroyed()) return;
    if (this.d.quiet) {
      win.setOpacity(0);
      win.setIgnoreMouseEvents(true);
      win.showInactive();
      return;
    }
    const { log } = this.d.ctx;
    const mac = this.d.ctx.platform === "darwin";
    const session = this.session;
    log(`shot editor: showing session ${session} (visible ${win.isVisible()}${mac ? `, app hidden ${app.isHidden()}` : ""})`);
    try {
      // Opened over another app, the client takes the keyboard, as the box does, so keys reach the tools.
      if (mac) app.focus({ steal: true });
      win.show();
      win.focus();
      win.webContents.focus();
    } catch (e) {
      log(`shot editor: show failed: ${(e as Error).message}`);
      throw e;
    }
    log(`shot editor: shown session ${session}: ${windowState(win)}, on top ${win.isAlwaysOnTop()}, all workspaces ${win.isVisibleOnAllWorkspaces()}`);
    // Only a log line: tells a window that showed and was then lost from one that never showed.
    setTimeout(() => {
      if (!win.isDestroyed() && session === this.session) log(`shot editor: session ${session} 600 ms later: ${windowState(win)}`);
    }, 600);
  }

  private ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed() && this.loaded) return this.win;
    const { ctx } = this.d;
    const mac = ctx.platform === "darwin";
    const win = new BrowserWindow({
      width: 640,
      height: 420,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: true,
      // A panel takes the keyboard without bringing the app's other windows forward (as the box).
      ...(mac ? { type: "panel" as const } : {}),
      title: ctx.i18n.t("shotEditor"),
      paintWhenInitiallyHidden: true,
      webPreferences: {
        preload: join(app.getAppPath(), "dist", "shot-editor-preload.cjs"),
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
        devTools: ctx.flags.devtools,
      },
    });
    win.setAlwaysOnTop(true, mac ? "floating" : "pop-up-menu");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-attach-webview", (e) => e.preventDefault());
    if (process.env.AI_SPACE_CONSOLE === "1") win.webContents.on("console-message", (e) => console.error(`[shot editor] ${e.level}: ${e.message}`));
    win.on("closed", () => {
      if (!this.d.quiet) ctx.log("shot editor: window closed");
      this.win = null;
      this.loaded = null;
    });
    if (!this.d.quiet) {
      win.on("show", () => ctx.log("shot editor: window show"));
      win.on("hide", () => ctx.log("shot editor: window hide"));
    }
    win.on("unresponsive", () => ctx.log("shot editor: window unresponsive"));
    win.on("responsive", () => ctx.log("shot editor: window responsive again"));
    win.webContents.on("render-process-gone", (_e, d) => ctx.log(`shot editor: page gone: ${d.reason} (exit code ${d.exitCode})`));
    ctx.log("shot editor: new window");
    this.win = win;
    this.loaded = win.loadFile(join(app.getAppPath(), "dist", "renderer", "shot-editor", "index.html")).then(
      () => undefined,
      (e: Error) => ctx.log(`shot editor: page: ${e.message}`),
    );
    return win;
  }

  /** The page's calls, taken only from the editor's own page, one at a time. */
  private listen(): void {
    const own = (e: IpcMainEvent) => !!this.win && !this.win.isDestroyed() && e.sender === this.win.webContents && e.senderFrame?.parent === null && !!this.picture;
    /** A flattened picture from the page: a PNG within the cap, else nothing (logged). */
    const flat = (e: IpcMainEvent, v: unknown, what: string): Uint8Array | null => {
      // Hidden already (a second click on its way): nothing.
      if (!own(e) || this.busy || !this.visible()) {
        this.d.ctx.log(`shot editor: ${what} dropped (${!own(e) ? "not own" : this.busy ? "busy" : "not visible"})`);
        return null;
      }
      if (!isFlatPng(v)) {
        this.d.ctx.log(`shot editor: ${what}: not a PNG within the cap`);
        return null;
      }
      this.d.ctx.log(`shot editor: ${what} (${v.length} bytes)`);
      return v;
    };
    ipcMain.on(SE.send, (e, v) => {
      const png = flat(e, v, "send");
      if (!png) return;
      this.hide();
      this.d.onSend(png);
    });
    ipcMain.on(SE.copy, (e, v) => {
      const png = flat(e, v, "copy");
      if (png) void this.copy(png);
    });
    ipcMain.on(SE.save, (e, v) => {
      const png = flat(e, v, "save");
      if (png) void this.save(png);
    });
    ipcMain.on(SE.cancel, (e) => {
      if (!own(e) || this.busy) {
        this.d.ctx.log(`shot editor: cancel dropped (${!own(e) ? "not own" : "busy"})`);
        return;
      }
      this.d.ctx.log("shot editor: cancel");
      this.hide();
      this.d.onCancel();
    });
  }

  /** Copy: the PNG onto the clipboard as an image; the editor closes as Cancel does (it stays when that failed). */
  private async copy(png: Uint8Array): Promise<void> {
    const { ctx } = this.d;
    if (nativeImage.createFromBuffer(Buffer.from(png)).isEmpty()) return;
    if (this.d.quiet) ctx.log(`shot editor: copy (${png.length} bytes; a hidden run leaves the clipboard alone)`);
    else {
      this.busy = true;
      try {
        await clipboard.write([new ClipboardItem({ "image/png": new Blob([png as Uint8Array<ArrayBuffer>], { type: "image/png" }) })]);
      } catch (e) {
        ctx.log(`shot editor: copy: ${(e as Error).message}`);
        return this.again();
      } finally {
        this.busy = false;
      }
    }
    this.hide();
    this.d.onCancel();
  }

  /** Save…: the system's dialog (Downloads, a dated name); written, the editor closes; cancelled, it stays. */
  private async save(png: Uint8Array): Promise<void> {
    const { ctx } = this.d;
    if (this.d.quiet) {
      ctx.log(`shot editor: save (${png.length} bytes; a hidden run asks for no file)`);
      return this.again();
    }
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    this.busy = true;
    try {
      const folder = ctx.flags.downloads ? resolve(ctx.flags.downloads) : app.getPath("downloads");
      const r = await dialog.showSaveDialog(win, {
        title: ctx.i18n.t("shotEditorSaveTitle"),
        defaultPath: join(folder, shotFileName(new Date(), ctx.i18n.lang())),
        filters: [{ name: ctx.i18n.t("shotEditorPngFilter"), extensions: ["png"] }],
        properties: ["createDirectory", "showOverwriteConfirmation"],
      });
      if (r.canceled || !r.filePath) return this.again();
      await writeFile(r.filePath.toLowerCase().endsWith(".png") ? r.filePath : `${r.filePath}.png`, png);
      ctx.log(`shot editor: saved ${png.length} bytes`);
      this.busy = false;
      this.hide();
      this.d.onCancel();
    } catch (e) {
      ctx.log(`shot editor: save: ${(e as Error).message}`);
      this.again();
    } finally {
      this.busy = false;
    }
  }

  /** The editor stays: the page may act again and takes the keyboard back. */
  private again(): void {
    this.busy = false;
    this.focusSeq++;
    this.push();
    if (!this.d.quiet && this.win && !this.win.isDestroyed()) this.win.webContents.focus();
  }

  // ------------------------------------------------------------ developer runs

  run(js: string): Promise<unknown> {
    const win = this.win;
    if (!win || win.isDestroyed()) return Promise.resolve(undefined);
    return win.webContents.executeJavaScript(js).catch((e: Error) => console.error(`[quick-order] editor: ${e.message}`));
  }

  async capture(file: string): Promise<{ width: number; height: number }> {
    const win = this.win!;
    const image = await win.webContents.capturePage();
    await writeFile(file, image.toPNG());
    return win.getBounds();
  }
}

/** A rectangle for the log. */
function rect(r: { x: number; y: number; width: number; height: number }): string {
  return `${r.x},${r.y} ${r.width}x${r.height}`;
}

/** A window's state for the log: shown, focused, where. */
function windowState(win: BrowserWindow): string {
  return `visible ${win.isVisible()}, focused ${win.isFocused()}, at ${rect(win.getBounds())}`;
}
