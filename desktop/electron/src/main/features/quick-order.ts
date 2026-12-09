/**
 * Quick Order (docs/electron-desktop.md#quick-order): a screenshot taken over any app, then a small
 * box to write an order (口谕) for the Space's Director with the picture attached. The order goes to
 * the Space's own capture target `space/order` (docs/orders.md#the-capture-target), the same Space a
 * spoken note goes to: the one on show. The rules are src/shared/quick-order.ts; the box's page is
 * src/renderer/quick-order/ (the client's own page, loaded from disk, not the web panel's chat).
 *
 * - Opened by the global shortcut (Settings › Quick Order; ⇧⌘A / Ctrl+Shift+A by default), the
 *   Space menu and the tray (Screenshot Order…), `--quick-order`, and `ctx.commands.run("quickOrder.open")`.
 * - The screenshot, at the press, before the box shows: on macOS the system's own selection
 *   (`screencapture -i`: drag a region, Space picks a window; Esc takes none and nothing opens),
 *   only once Screen Recording is allowed (else the box opens without a picture and says so); on
 *   Windows and Linux the whole display under the pointer (voice's `screenShot`). It is a JPEG
 *   within the capture budget (`jpegWithin`).
 * - A press while the box is open hides it, takes another screenshot, and shows it again with the
 *   new picture and the words kept.
 * - Esc or Close hides it and drops the picture and the words; a click elsewhere does not.
 * - Every hidden `--screenshot` run registers no shortcut and reads no screen: the picture is the
 *   stand-in (`fakeScreen`). `--quick-order-shot=<state>` draws the box in a state;
 *   `--quick-order-drive=image|text|fallback` (with AI_SPACE_DEV_DRIVE=1, dev/voice-drive.ts runs
 *   it) types an order and sends it with the page's own Send button, printing `[quick-order] …`.
 */
import { app, BrowserWindow, globalShortcut, type IpcMainEvent, ipcMain, nativeImage, nativeTheme, screen } from "electron";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveUrl } from "../../core/url.ts";
import type { CaptureTarget } from "../../shared/dictation.ts";
import { isString, type Result } from "../../shared/ipc.ts";
import {
  canSend,
  fitQuickOrder,
  KEPT_MS,
  MAX_ORDER,
  ORDER_SHORTCUTS,
  orderAccelerator,
  type OrderShortcutId,
  ordersTarget,
  parseQuickOrderSettings,
  placeQuickOrder,
  QO,
  QUICK_ORDER,
  type QuickOrderSettings,
  type QuickOrderView,
  sendOrder,
  statusOf,
  statusOfFailure,
} from "../../shared/quick-order.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { postForm } from "../voice-space.ts";
import { ask, fakeScreen, jpegWithin, openPane, permissions, screenShot } from "../voice-system.ts";

declare module "../../shared/ipc.ts" {
  interface Invokes {
    /** Settings › Quick Order: the global shortcut. */
    "quickOrder.setShortcut": (id: OrderShortcutId) => Result<true>;
    "quickOrder.open": () => void;
  }
}

/** What Settings and the tray read of Quick Order (`state.features["quick-order"]`). */
export type QuickOrderState = { shortcut: OrderShortcutId; accelerator: string | null; registered: boolean; taken: boolean; wayland: boolean };

const NAME = "quick-order";
const PARTITION = "quick-order";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const drive = process.env.AI_SPACE_DEV_DRIVE === "1";
const argValue = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

export const quickOrderFeature: Feature = {
  name: NAME,
  register(ctx) {
    const qo = new QuickOrder(ctx);
    ctx.menu.add("space", { id: "quickOrder.open", label: () => ctx.i18n.t("quickOrderMenu") }, () => qo.press());
    ctx.ipc.handle("quickOrder.open", () => void qo.press());
    ctx.ipc.handle("quickOrder.setShortcut", async (_e, id) => {
      if (!(ORDER_SHORTCUTS as readonly string[]).includes(id as string)) return { ok: false, error: "no such shortcut" };
      await qo.save({ shortcut: id });
      qo.bindShortcut();
      return { ok: true, data: true };
    });
    qo.bindShortcut();
    nativeTheme.on("updated", () => qo.push());
    ctx.settings.onChange((s, prev) => {
      if (s.language !== prev.language) qo.push();
    });
    const driveFlow = drive && ctx.flags.screenshot ? argValue("quick-order-drive") : undefined;
    if (ctx.flags.quickOrderShot && ctx.flags.screenshot) void qo.shot(ctx.flags.quickOrderShot, ctx.flags.screenshot);
    else if (driveFlow) void qo.drive(driveFlow);
    else if (ctx.flags.quickOrder) setTimeout(() => void qo.press(), 300);
  },
};

type Shot = { picture: Uint8Array } | { cancelled: true } | { denied: true } | { failed: true };

class QuickOrder {
  private win: BrowserWindow | null = null;
  private loaded: Promise<void> | null = null;
  private boundAccelerator: string | null = null;
  /** A hidden run: no shortcut, no real screen, the window never shown. */
  private readonly quiet: boolean;
  private capturing = false;
  private askedScreen = false;
  private session = 0;
  private focusSeq = 0;
  private id = "";
  private conn: string | undefined;
  private target: CaptureTarget | undefined;
  private picture: Uint8Array | null = null;
  private url: string | undefined;
  private keptTimer: ReturnType<typeof setTimeout> | null = null;
  /** The last send's route and picture size (the drive prints them). */
  private last = "";
  private view: Omit<QuickOrderView, "lang" | "dark" | "platform"> = { session: 0, focus: 0, status: "checking", phase: "idle" };

  constructor(private readonly ctx: Ctx) {
    this.quiet = !!ctx.flags.screenshot || drive;
    this.listen();
  }

  settings(): QuickOrderSettings {
    return parseQuickOrderSettings(this.ctx.settings.feature(NAME));
  }

  async save(patch: Partial<QuickOrderSettings>): Promise<void> {
    await this.ctx.settings.setFeature(NAME, { ...this.settings(), ...patch });
  }

  /** The global shortcut, registered again; whether another app holds it goes to Settings. */
  bindShortcut(): void {
    const { shortcut } = this.settings();
    if (this.boundAccelerator) globalShortcut.unregister(this.boundAccelerator);
    this.boundAccelerator = null;
    const accelerator = orderAccelerator(shortcut, this.ctx.platform);
    let registered = false;
    if (accelerator && !this.quiet) {
      try {
        registered = globalShortcut.register(accelerator, () => void this.press());
      } catch (e) {
        this.ctx.log(`quick order: shortcut: ${(e as Error).message}`);
      }
      if (registered) {
        this.boundAccelerator = accelerator;
        this.ctx.log(`quick order: shortcut ${accelerator} registered`);
      } else this.ctx.log(`quick order: ${accelerator} is held by another app`);
    }
    const state: QuickOrderState = { shortcut, accelerator, registered, taken: !!accelerator && !registered && !this.quiet, wayland: this.ctx.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland" };
    this.ctx.state.feature(NAME, state);
  }

  private visible(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible();
  }

  /**
   * The shortcut, the menu, the tray: a screenshot, then the box with it. While the box is open the
   * screenshot is taken again (the box hidden for it) and replaces the picture, the words kept.
   */
  async press(): Promise<void> {
    if (this.capturing || this.view.phase === "sending") return;
    this.capturing = true;
    try {
      const shown = this.visible();
      // The box is never in its own screenshot: hidden first, a moment for the system to take it away.
      if (shown) {
        this.win!.hide();
        await sleep(200);
      }
      const open = shown && this.view.phase !== "kept";
      if (open) {
        if (this.view.status !== "ready") void this.check(this.session);
      } else this.fresh();
      const shot = await this.capture();
      if ("cancelled" in shot) {
        // Esc in the system's selection: nothing opens (the box that was open comes back as it was).
        if (open) await this.present();
        return;
      }
      this.setPicture("picture" in shot ? shot.picture : null);
      const { error: _e, ...rest } = this.view;
      this.view = { ...rest, screenDenied: "denied" in shot, shotFailed: "failed" in shot, phase: "idle" };
      await this.present();
    } finally {
      this.capturing = false;
    }
  }

  /** A new box: a new id, no picture, the field emptied, the Space asked again. */
  private fresh(): void {
    this.clearKept();
    this.session++;
    this.id = crypto.randomUUID();
    this.picture = null;
    this.url = undefined;
    this.target = undefined;
    this.view = { session: this.session, focus: this.focusSeq, status: "checking", phase: "idle" };
    void this.check(this.session);
  }

  private setPicture(data: Uint8Array | null): void {
    this.picture = data;
    const { picture: _gone, ...rest } = this.view;
    if (!data) {
      this.view = rest;
      return;
    }
    const size = nativeImage.createFromBuffer(Buffer.from(data)).getSize();
    this.view = { ...rest, picture: { src: `data:image/jpeg;base64,${Buffer.from(data).toString("base64")}`, width: size.width, height: size.height } };
  }

  /** The Space on show, and whether it offers `space/order` (`GET /api/capture`). */
  private async check(session: number): Promise<void> {
    const sp = this.ctx.spaces.selected();
    this.conn = sp?.conn.id;
    let status = statusOf(sp ? { status: sp.monitor.status.kind } : undefined);
    const { space: _s, ...rest } = this.view;
    this.view = { ...rest, ...(sp ? { space: sp.conn.name } : {}), status };
    this.push();
    if (status !== "checking" || !sp) return;
    try {
      const target = ordersTarget(await sp.client.get("/api/capture"));
      if (session !== this.session) return;
      this.target = target;
      status = target ? "ready" : "no-orders";
    } catch (e) {
      if (session !== this.session) return;
      this.ctx.log(`quick order: ${sp.conn.name}: ${(e as Error).message}`);
      status = statusOfFailure(e);
    }
    this.view = { ...this.view, status };
    this.push();
  }

  // ------------------------------------------------------------ the screenshot

  private async capture(): Promise<Shot> {
    if (this.quiet) {
      const p = fakeScreen();
      return p ? { picture: p } : { failed: true };
    }
    const platform = this.ctx.platform;
    if (platform === "darwin") {
      const grant = permissions(platform).screen;
      if (grant !== "granted") {
        // Asked once, as voice asks: the system's prompt; until it is allowed the box says so.
        if (grant === "not-determined" && !this.askedScreen) {
          this.askedScreen = true;
          void ask(platform, "screen");
        }
        return { denied: true };
      }
      return this.macSelection();
    }
    const p = await screenShot(this.ctx.log);
    return p ? { picture: p } : { failed: true };
  }

  /** macOS: the system's own selection into a temporary PNG, read and removed; no file is Esc. */
  private async macSelection(): Promise<Shot> {
    const dir = await mkdtemp(join(tmpdir(), "ai-space-order-"));
    const file = join(dir, "shot.png");
    try {
      await new Promise<void>((res) => {
        execFile("/usr/sbin/screencapture", ["-i", "-x", "-t", "png", file], (err) => {
          if (err) this.ctx.log(`quick order: screencapture: ${err.message}`);
          res();
        });
      });
      const png = await readFile(file).catch(() => null);
      if (!png?.length) return { cancelled: true };
      const img = nativeImage.createFromBuffer(png);
      const jpeg = img.isEmpty() ? null : jpegWithin(img);
      return jpeg ? { picture: jpeg } : { failed: true };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // ------------------------------------------------------------ the window

  /** The view as the page gets it, with the client's language and appearance. */
  private full(): QuickOrderView {
    return { ...this.view, lang: this.ctx.i18n.lang(), dark: nativeTheme.shouldUseDarkColors, platform: this.ctx.platform };
  }

  /** Sends the view to the page (nothing before its window was made). */
  push(): void {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.loaded) return;
    const v = this.full();
    void this.loaded.then(() => {
      if (!win.isDestroyed()) win.webContents.send(QO.view, v);
    });
  }

  private async present(): Promise<void> {
    const win = this.ensure();
    this.view = { ...this.view, focus: ++this.focusSeq };
    this.push();
    await this.loaded;
    if (win.isDestroyed()) return;
    if (!win.isVisible()) {
      const work = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      win.setBounds(placeQuickOrder({ work, height: win.getBounds().height || QUICK_ORDER.minHeight }));
    }
    if (this.quiet) {
      win.setOpacity(0);
      win.setIgnoreMouseEvents(true);
      win.showInactive();
      return;
    }
    // Opened over another app, the client takes the keyboard, as Quick Chat does, so typing goes into the field.
    if (this.ctx.platform === "darwin") app.focus({ steal: true });
    win.show();
    win.focus();
    win.webContents.focus();
  }

  private ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed() && this.loaded) return this.win;
    const mac = this.ctx.platform === "darwin";
    const win = new BrowserWindow({
      width: QUICK_ORDER.width,
      height: QUICK_ORDER.minHeight,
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
      // A panel takes the keyboard without bringing the app's other windows forward.
      ...(mac ? { type: "panel" as const } : {}),
      title: this.ctx.i18n.t("quickOrder"),
      paintWhenInitiallyHidden: true,
      webPreferences: {
        preload: join(app.getAppPath(), "dist", "quick-order-preload.cjs"),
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
    win.setAlwaysOnTop(true, mac ? "floating" : "pop-up-menu");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-attach-webview", (e) => e.preventDefault());
    if (process.env.AI_SPACE_CONSOLE === "1") win.webContents.on("console-message", (e) => console.error(`[quick order] ${e.level}: ${e.message}`));
    win.on("closed", () => {
      this.win = null;
      this.loaded = null;
    });
    this.win = win;
    this.loaded = win.loadFile(join(app.getAppPath(), "dist", "renderer", "quick-order", "index.html")).then(
      () => undefined,
      (e: Error) => this.ctx.log(`quick order: page: ${e.message}`),
    );
    return win;
  }

  /** Hides the box and drops the picture and the words (Esc, Close, a kept order's end). */
  private dismiss(): void {
    this.clearKept();
    this.target = undefined;
    if (this.visible()) this.win!.hide();
    this.session++;
    this.picture = null;
    this.url = undefined;
    this.view = { session: this.session, focus: this.focusSeq, status: this.view.status, phase: "idle" };
    this.push();
  }

  private clearKept(): void {
    if (this.keptTimer) clearTimeout(this.keptTimer);
    this.keptTimer = null;
  }

  // ------------------------------------------------------------ sending

  private async send(text: string): Promise<void> {
    const sp = this.conn ? this.ctx.spaces.get(this.conn) : undefined;
    const target = this.target;
    if (!sp || !target || !canSend({ status: this.view.status, phase: this.view.phase, text })) return;
    const session = this.session;
    const { error: _e, ...rest } = this.view;
    this.view = { ...rest, phase: "sending" };
    this.push();
    const picture = this.picture;
    const r = await sendOrder(
      {
        postJson: (path, body) => sp.client.send("POST", path, body),
        postForm: (path, fields, file) => postForm(sp.fetch, sp.conn.url, path, fields, file),
        refused: this.ctx.i18n.t("quickOrderRefused"),
        log: this.ctx.log,
      },
      { text: text.slice(0, MAX_ORDER), picture, id: this.id, target },
    );
    if (session !== this.session) return;
    if (r.ok) {
      this.last = `${r.route}${r.route === "image" && picture ? `, ${picture.length} bytes` : ""}`;
      this.url = r.url ? resolveUrl(r.url, sp.conn.url) : undefined;
      this.ctx.log(`quick order: kept by ${sp.conn.name}${r.label ? ` as ${r.label}` : ""} (${this.last})`);
      this.view = { ...this.view, phase: "kept", ...(r.label ? { label: r.label } : {}), canOpen: !!this.url };
      this.push();
      this.clearKept();
      this.keptTimer = setTimeout(() => this.dismiss(), KEPT_MS);
    } else {
      this.last = r.reason;
      this.ctx.log(`quick order: not kept: ${r.reason}`);
      this.view = { ...this.view, phase: "failed", error: this.ctx.i18n.t("quickOrderFailed", { reason: r.reason }) };
      this.push();
    }
  }

  /** Kept: the order's page (`/#order=12`) in the main window, as an Orders notification's link opens. */
  private openOrder(): void {
    const url = this.url;
    const conn = this.conn;
    this.dismiss();
    if (!url || !conn) return;
    if (this.ctx.spaces.selected()?.conn.id !== conn) this.ctx.spaces.select(conn);
    this.ctx.windows.show();
    this.ctx.nav.openUrl(url, conn);
  }

  /** The page's calls, taken only from the box's own page. */
  private listen(): void {
    const own = (e: IpcMainEvent) => !!this.win && !this.win.isDestroyed() && e.sender === this.win.webContents && e.senderFrame?.parent === null;
    ipcMain.on(QO.resize, (e, h) => {
      if (!own(e) || typeof h !== "number" || !Number.isFinite(h)) return;
      const win = this.win!;
      const cur = win.getBounds();
      const next = fitQuickOrder(cur, h, screen.getDisplayMatching(cur).workArea);
      if (next.height !== cur.height || next.y !== cur.y) win.setBounds(next);
    });
    ipcMain.on(QO.send, (e, text) => {
      if (own(e) && isString(text, MAX_ORDER * 2)) void this.send(text);
    });
    ipcMain.on(QO.remove, (e) => {
      if (!own(e) || this.view.phase === "sending") return;
      this.setPicture(null);
      this.view = { ...this.view, focus: ++this.focusSeq };
      this.push();
    });
    ipcMain.on(QO.close, (e) => {
      if (own(e)) this.dismiss();
    });
    ipcMain.on(QO.open, (e) => {
      if (own(e)) this.openOrder();
    });
    ipcMain.on(QO.screen, (e) => {
      if (own(e)) openPane(this.ctx.platform, "screen");
    });
    ipcMain.on(QO.showMain, (e) => {
      if (!own(e)) return;
      this.dismiss();
      this.ctx.windows.show();
    });
  }

  // ------------------------------------------------------------ developer runs

  private async until(fn: () => boolean, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return true;
      await sleep(100);
    }
    return fn();
  }

  private run(js: string): Promise<unknown> {
    return this.win!.webContents.executeJavaScript(js).catch((e: Error) => console.error(`[quick-order] ${e.message}`));
  }

  /** The words typed into the field as a person would (React reads the input event). */
  private type(text: string): Promise<unknown> {
    return this.run(
      `(() => { const i = document.querySelector('.qo-field'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
  }

  /** A hidden run (`--quick-order-shot=<state>`): the box in a state, its picture saved, the client quits. */
  async shot(state: string, file: string): Promise<void> {
    const zh = this.ctx.i18n.lang() === "zh";
    await this.until(() => !!this.ctx.spaces.selected() && this.ctx.spaces.selected()!.monitor.status.kind === "ready", 10_000);
    await this.press();
    await this.until(() => this.view.status !== "checking", 8000);
    const draft = zh ? "把这个按钮的颜色改成和标题一致，再检查一下深色模式" : "Make this button the same colour as the title, and check it in dark mode too";
    if (state === "denied") {
      this.setPicture(null);
      this.view = { ...this.view, screenDenied: true };
    } else if (state === "sending") this.view = { ...this.view, phase: "sending" };
    else if (state === "kept") this.view = { ...this.view, phase: "kept", label: zh ? "口谕 #12" : "Order #12", canOpen: true };
    else if (state === "failed") this.view = { ...this.view, phase: "failed", error: this.ctx.i18n.t("quickOrderFailed", { reason: "database is locked" }) };
    else if (state === "no-orders") this.view = { ...this.view, status: "no-orders" };
    else if (state === "empty") this.view = { ...this.view };
    if (state !== "empty" && state !== "no-orders") this.view = { ...this.view, draft };
    this.push();
    await sleep(1200);
    const image = await this.win!.webContents.capturePage();
    await writeFile(file, image.toPNG());
    console.log(`[screenshot] ${file} (quick order ${state}, ${nativeTheme.shouldUseDarkColors ? "dark" : "light"}, ${this.win!.getBounds().height} px high)`);
    app.exit(0);
  }

  /**
   * The developer drive (`--quick-order-drive=image|text|fallback`): the box opened on the stand-in
   * screen, words typed, the picture removed for `text`, Send clicked on the page; it prints what was
   * kept and exits 0 only when the order was kept.
   */
  async drive(flow: string): Promise<void> {
    const out = (l: string) => console.log(`[quick-order] ${l}`);
    const ready = await this.until(() => this.ctx.spaces.selected()?.monitor.status.kind === "ready", 15_000);
    if (!ready) {
      out("fail: the Space is not ready");
      return app.exit(1);
    }
    await this.press();
    if (!(await this.until(() => this.view.status !== "checking", 8000)) || this.view.status !== "ready") {
      out(`fail: the box says ${this.view.status}`);
      return app.exit(1);
    }
    await sleep(500);
    out(`box: ${this.view.space}, picture ${this.picture?.length ?? 0} bytes`);
    await this.type(`Drive ${flow}: make the header match the title`);
    if (flow === "text") {
      await this.run(`document.querySelector('.qo-remove')?.click()`);
      await this.until(() => !this.picture, 2000);
    }
    await sleep(200);
    const disabled = await this.run(`document.querySelector('.qo-send')?.disabled`);
    out(`send button disabled: ${disabled}`);
    await this.run(`document.querySelector('.qo-send')?.click()`);
    await this.until(() => this.view.phase === "kept" || this.view.phase === "failed", 20_000);
    out(`${this.view.phase}: ${this.view.label ?? this.view.error ?? ""} (${this.last})`);
    app.exit(this.view.phase === "kept" ? 0 : 1);
  }
}
