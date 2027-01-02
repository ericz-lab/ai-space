/**
 * Quick Order (docs/electron-desktop.md#quick-order): a screenshot taken over any app, marked up in
 * the screenshot editor, then a small box to write an order (口谕) for the Space's Director with the
 * picture attached. The order goes to the Space's own capture target `space/order`
 * (docs/orders.md#the-capture-target), or to another app's target picked in the box, of the Space a
 * spoken note goes to: the one on show. The
 * rules are src/shared/quick-order.ts and src/shared/shot-editor.ts; the box's page is
 * src/renderer/quick-order/, the editor's window src/main/shot-editor.ts with its page
 * src/renderer/shot-editor/ (the client's own pages, loaded from disk, not the web panel's).
 *
 * - Opened by the global shortcut (Settings › Quick Order; ⇧⌘A / Ctrl+Shift+A by default), the
 *   Space menu and the tray (Screenshot Order…), `--quick-order`, and `ctx.commands.run("quickOrder.open")`.
 * - The screenshot, at the press: on macOS the system's own selection (`screencapture -i`: drag a
 *   region, Space picks a window; Esc takes none and nothing opens), only once Screen Recording is
 *   allowed (else the box opens without a picture and says so, with a button to the permission
 *   helper, features/permission-helper.ts); on Windows and Linux the whole
 *   display under the pointer (voice's `screenImage`).
 * - The picture goes to the editor first, at full quality. Its Next hands back the marked
 *   picture, made a JPEG within the capture budget (`jpegWithin`), and only then the box shows.
 *   Cancel, Copy or a Save there bring back the box as it was when it was open, else end it all.
 * - A press while the box is open hides it, takes another screenshot into the editor, and Next
 *   shows the box again with the new picture and the words kept. Edit on the box's picture
 *   shows the editor again with its marks.
 * - The box starts on Orders every time; another target (a click, Cmd/Ctrl+1…9) lasts as long as the
 *   box, through another screenshot or Edit. It is not remembered on purpose: a bug's screenshot
 *   must not go to the last app picked.
 * - Esc or Close hides the box and drops the picture, the marks and the words; a click elsewhere does not.
 * - Every hidden `--screenshot` run registers no shortcut and reads no screen: the picture is the
 *   stand-in (`fakeScreen`). `--quick-order-shot=<state>` draws the box in a state (through the
 *   editor, untouched), or the editor with a few sample marks (`editor`);
 *   `--quick-order-drive=image|text|fallback|other` (with AI_SPACE_DEV_DRIVE=1, dev/voice-drive.ts runs
 *   it) draws a mark in the editor and sends it to the box with the editor's own button, types an
 *   order and sends it with the box's own Send button, printing `[quick-order] …`.
 */
import { app, BrowserWindow, globalShortcut, type IpcMainEvent, ipcMain, nativeImage, nativeTheme, screen } from "electron";
import { keySession } from "../../shared/key-modes.ts";
import { ownCommand } from "../own-command.ts";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CaptureTarget, ORDERS_TARGET, targetTitle } from "../../shared/dictation.ts";
import { isString } from "../../shared/ipc.ts";
import { PERMISSION_HELP, type PermissionHelp } from "../../shared/permission-helper.ts";
import {
  answerPage,
  canPick,
  canSend,
  choiceKey,
  fitQuickOrder,
  KEPT_MS,
  MAX_ORDER,
  ORDER_SHORTCUTS,
  orderAccelerator,
  orderChoices,
  orderId,
  orderTarget,
  orderTargets,
  parseQuickOrderSettings,
  placeQuickOrder,
  QUICK_ORDER,
  type QuickOrderSettings,
  type QuickOrderState,
  type QuickOrderView,
  sendOrder,
  statusOf,
  statusOfFailure,
} from "../../shared/quick-order.ts";
import { QO } from "../../shared/quick-order-channels.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { floatLook } from "../float-look.ts";
import { devDrive } from "../drive/selftest-hooks.ts";
import { ShotEditor, type ShotPicture } from "../shot-editor.ts";
import { postForm } from "../voice-space.ts";
import { ask, fakeScreen, jpegWithin, permissions, screenImage } from "../voice-system.ts";

const NAME = "quick-order";
const PARTITION = "quick-order";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const drive = devDrive();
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

type Shot = { picture: ShotPicture } | { cancelled: true } | { denied: true } | { failed: true };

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
  /** One id per target (`orderId`), of this box. */
  private readonly ids = new Map<string, string>();
  private conn: string | undefined;
  /** Whom this box can be sent to, and the one picked in it (none: the first). */
  private targets: CaptureTarget[] = [];
  private picked: string | undefined;
  private picture: Uint8Array | null = null;
  private url: string | undefined;
  private keptTimer: ReturnType<typeof setTimeout> | null = null;
  /** The screenshot editor; whether its Cancel brings the box back (it was open, or Edit came from it). */
  private readonly editor: ShotEditor;
  private backToBox = false;
  /** The last send's route and picture size (the drive prints them). */
  private last = "";
  /** The last picture from the editor: its PNG's and its JPEG's bytes (the drive prints them). */
  private flat: { png: number; jpeg: number; width: number; height: number } | null = null;
  /** `--quick-order-shot=editor`: the stand-in screen is a mock app, and the editor places sample marks. */
  private sampleRun = false;
  private view: Omit<QuickOrderView, "lang" | "dark" | "look" | "platform"> = { session: 0, focus: 0, status: "checking", phase: "idle" };

  constructor(private readonly ctx: Ctx) {
    this.quiet = !!ctx.flags.screenshot || drive;
    this.editor = new ShotEditor({ ctx, quiet: this.quiet, onSend: (png) => void this.fromEditor(png), onCancel: () => this.editorClosed() });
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
    const state: QuickOrderState = { shortcut, accelerator, registered, taken: !!accelerator && !registered && !this.quiet, wayland: keySession(this.ctx.platform, process.env) === "wayland", command: ownCommand() };
    this.ctx.state.feature(NAME, state);
  }

  private visible(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible();
  }

  /**
   * The shortcut, the menu, the tray: a screenshot, then the editor with it (the box once the editor
   * sends it on). While the box is open the screenshot is taken again (the box hidden for it) and,
   * sent on from the editor, replaces the picture, the words kept. While the editor is open it gets
   * the new screenshot instead of the one it has.
   */
  async press(): Promise<void> {
    this.ctx.log(`quick order: press (${this.editor.visible() ? "editor" : this.visible() ? "box" : "nothing"} on show, phase ${this.view.phase})`);
    if (this.capturing || this.view.phase === "sending") {
      this.ctx.log(`quick order: press ignored (${this.capturing ? "capturing" : "sending"})`);
      return;
    }
    this.capturing = true;
    try {
      if (this.editor.visible()) {
        this.editor.hide();
        await sleep(200);
        const shot = await this.capture();
        this.ctx.log(`quick order: screenshot: ${shotLine(shot)}`);
        if ("picture" in shot) await this.editor.open(shot.picture, { sample: this.sampleRun });
        else await this.editor.reshow();
        return;
      }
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
      this.ctx.log(`quick order: screenshot: ${shotLine(shot)}`);
      if ("cancelled" in shot) {
        // Esc in the system's selection: nothing opens (the box that was open comes back as it was).
        if (open) await this.present();
        return;
      }
      if ("picture" in shot) {
        // Marked up first; the box (back as it was, or new) follows the editor's Next.
        this.backToBox = open;
        await this.editor.open(shot.picture, { sample: this.sampleRun });
        return;
      }
      this.editor.drop();
      this.setPicture(null);
      const { error: _e, ...rest } = this.view;
      this.view = { ...rest, screenDenied: "denied" in shot, shotFailed: "failed" in shot, phase: "idle" };
      await this.present();
    } catch (e) {
      this.ctx.log(`quick order: press failed: ${(e as Error).message}`);
      throw e;
    } finally {
      this.capturing = false;
    }
  }

  /** The editor's Next: its picture, made a JPEG within the budget, is the box's; the box shows, its words kept. */
  private async fromEditor(png: Uint8Array): Promise<void> {
    const img = nativeImage.createFromBuffer(Buffer.from(png));
    const jpeg = img.isEmpty() ? null : jpegWithin(img);
    this.flat = { png: png.length, jpeg: jpeg?.length ?? 0, ...img.getSize() };
    this.ctx.log(`quick order: from the editor: ${this.flat.width}x${this.flat.height}, ${png.length} bytes PNG, ${this.flat.jpeg} bytes JPEG`);
    if (!jpeg) this.ctx.log("quick order: the edited picture could not be made a JPEG");
    this.backToBox = false;
    this.setPicture(jpeg);
    const { error: _e, screenDenied: _d, shotFailed: _f, ...rest } = this.view;
    this.view = { ...rest, ...(jpeg ? {} : { shotFailed: true }), phase: "idle" };
    await this.present();
  }

  /** The editor's Cancel, Copy, or a Save: the box as it was when it was open, else nothing at all. */
  private editorClosed(): void {
    this.ctx.log(`quick order: editor closed, ${this.backToBox ? "back to the box" : "dismissed"}`);
    if (this.backToBox) {
      this.backToBox = false;
      void this.present();
    } else this.dismiss();
  }

  /** A new box: a new id, no picture, the field emptied, the Space asked again. */
  private fresh(): void {
    this.clearKept();
    this.session++;
    this.forgetTargets();
    this.picture = null;
    this.url = undefined;
    this.view = { session: this.session, focus: this.focusSeq, status: "checking", phase: "idle" };
    void this.check(this.session);
  }

  private forgetTargets(): void {
    this.ids.clear();
    this.targets = [];
    this.picked = undefined;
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

  /** The Space on show, and whom it offers to send to (`GET /api/capture`). */
  private async check(session: number): Promise<void> {
    const sp = this.ctx.spaces.selected();
    this.conn = sp?.conn.id;
    let status = statusOf(sp ? { status: sp.monitor.status.kind } : undefined);
    const { space: _s, ...rest } = this.view;
    this.view = { ...rest, ...(sp ? { space: sp.conn.name } : {}), status };
    this.push();
    if (status !== "checking" || !sp) return;
    try {
      const targets = orderTargets(await sp.client.get("/api/capture"));
      if (session !== this.session) return;
      this.targets = targets;
      status = targets.length ? "ready" : "no-orders";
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
      if (this.sampleRun) return { picture: sampleScreen() };
      const p = fakeScreen();
      const size = p ? nativeImage.createFromBuffer(Buffer.from(p)).getSize() : null;
      return p && size ? { picture: { data: p, type: "image/jpeg", ...size, scale: 1 } } : { failed: true };
    }
    const platform = this.ctx.platform;
    if (platform === "darwin") {
      const grant = permissions(platform).screen;
      if (grant !== "granted") {
        this.ctx.log(`quick order: screen recording ${grant}`);
        // Asked once, as voice asks: the system's prompt; until it is allowed the box says so.
        if (grant === "not-determined" && !this.askedScreen) {
          this.askedScreen = true;
          void ask(platform, "screen");
        }
        return { denied: true };
      }
      return this.macSelection();
    }
    const shot = await screenImage(this.ctx.log);
    return shot ? { picture: { data: new Uint8Array(shot.image.toPNG()), type: "image/png", ...shot.image.getSize(), scale: shot.scale } } : { failed: true };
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
      if (!png?.length) {
        this.ctx.log("quick order: screencapture left no picture (taken as cancelled)");
        return { cancelled: true };
      }
      // The PNG as it is, at full quality, for the editor; its scale is the display's under the pointer.
      const img = nativeImage.createFromBuffer(png);
      if (img.isEmpty()) {
        this.ctx.log(`quick order: the screenshot could not be read (${png.length} bytes)`);
        return { failed: true };
      }
      const scale = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).scaleFactor || 1;
      return { picture: { data: new Uint8Array(png), type: "image/png", ...img.getSize(), scale } };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // ------------------------------------------------------------ the window

  private target(): CaptureTarget | undefined {
    return orderTarget(this.targets, this.picked);
  }

  /** Another target, the words and the picture kept; what a failed try to the last one said is gone. */
  private pick(id: string): void {
    if (!canPick(this.view) || !this.targets.some((t) => t.id === id) || this.target()?.id === id) return;
    this.picked = id;
    const { error: _e, ...rest } = this.view;
    this.view = { ...rest, phase: "idle" };
    this.push();
  }

  /** The view as the page gets it, with the client's language and appearance, the targets, and whether the editor can show the picture again. */
  private full(): QuickOrderView {
    const choices = orderChoices(this.targets, this.ctx.i18n.lang());
    const to = choices.find((c) => c.id === this.target()?.id);
    const targets = { ...(to ? { to: { ...to, orders: to.id === ORDERS_TARGET } } : {}), ...(choices.length > 1 ? { choices } : {}) };
    return { ...this.view, ...targets, ...(this.view.picture && this.editor.has() ? { editable: true } : {}), lang: this.ctx.i18n.lang(), ...floatLook(this.ctx), platform: this.ctx.platform };
  }

  /** Sends the view to the page (nothing before its window was made), and the editor's to its page. */
  push(): void {
    this.editor.push();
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
    this.ctx.log(`quick order: box shown: ${windowState(win)}`);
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
    // Before the page and the menu, whose Cmd/Ctrl+1…9 pick a Space: here they pick a target while there is a choice.
    win.webContents.on("before-input-event", (e, input) => {
      const n = this.targets.length > 1 ? choiceKey(input, this.ctx.platform) : null;
      if (n === null) return;
      e.preventDefault();
      const t = this.targets[n];
      if (t) this.pick(t.id);
    });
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

  /** Hides the box and drops the picture, the editor's marks and the words (Esc, Close, a kept order's end). */
  private dismiss(): void {
    this.clearKept();
    this.backToBox = false;
    this.editor.drop();
    this.forgetTargets();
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
    const target = this.target();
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
        refused: target.id === ORDERS_TARGET ? this.ctx.i18n.t("quickOrderRefused") : this.ctx.i18n.t("quickOrderRefusedBy", { target: targetTitle(target, this.ctx.i18n.lang()) }),
        log: this.ctx.log,
      },
      { text: text.slice(0, MAX_ORDER), picture, id: orderId(this.ids, target.id), target },
    );
    if (session !== this.session) return;
    if (r.ok) {
      this.last = `${r.route}${r.route === "image" && picture ? `, ${picture.length} bytes` : ""}`;
      this.url = answerPage(r.url, target, { space: sp.conn.url, apps: sp.monitor.apps, lang: this.ctx.i18n.lang() });
      this.ctx.log(`quick order: kept by ${sp.conn.name} (${target.id})${r.label ? ` as ${r.label}` : ""} (${this.last})`);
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

  /**
   * macOS: the permission helper (features/permission-helper.ts) for Screen Recording. The box, which
   * would stand over System Settings, is hidden meanwhile and comes back with its words when the
   * helper is gone, without the notice once it is allowed: the next press takes the screenshot.
   */
  private allowScreen(): void {
    if (this.view.phase === "sending") return;
    const session = this.session;
    this.win!.hide();
    const done = (granted: boolean) => {
      if (session !== this.session || this.capturing || this.visible() || this.editor.visible()) return;
      if (granted) this.view = { ...this.view, screenDenied: false };
      void this.present();
    };
    this.ctx.commands.run(PERMISSION_HELP, { kind: "screen", done } satisfies PermissionHelp);
  }

  /** Kept: the order (`/#order=12`) in the main window's Orders tab, as an Orders notification's link opens; an app's page in the app's tab. */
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
    ipcMain.on(QO.pick, (e, id) => {
      if (own(e) && isString(id, 256)) this.pick(id);
    });
    ipcMain.on(QO.remove, (e) => {
      if (!own(e) || this.view.phase === "sending") return;
      this.editor.drop();
      this.setPicture(null);
      this.view = { ...this.view, focus: ++this.focusSeq };
      this.push();
    });
    ipcMain.on(QO.edit, (e) => {
      if (!own(e) || this.capturing || this.view.phase === "sending" || this.view.phase === "kept" || !this.view.picture || !this.editor.has()) return;
      this.backToBox = true;
      this.win!.hide();
      void this.editor.reshow();
    });
    ipcMain.on(QO.close, (e) => {
      if (own(e)) this.dismiss();
    });
    ipcMain.on(QO.open, (e) => {
      if (own(e)) this.openOrder();
    });
    ipcMain.on(QO.screen, (e) => {
      if (own(e)) this.allowScreen();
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

  /**
   * The editor in a hidden run: waits for its page to have the picture, draws a rectangle on its
   * canvas with pointer events (`draw`), types words with the text tool into its field and commits
   * them with Mod+Enter (`words`), clicks its own Next, and waits for the box. Prints
   * `[quick-order] editor: …` when `out` is given; false when a step did not happen.
   */
  private async throughEditor(draw: boolean, out?: (l: string) => void, words?: string): Promise<boolean> {
    const ready = () => this.editor.run(`document.body.dataset.ready === String(${this.editor.current()?.session ?? -1})`);
    if (!(await this.until(() => this.editor.visible(), 8000))) return false;
    const end = Date.now() + 8000;
    while (Date.now() < end && (await ready()) !== true) await sleep(100);
    if ((await ready()) !== true) return false;
    if (draw)
      await this.editor.run(
        `(() => { const c = document.querySelector('.se-canvas'); const r = c.getBoundingClientRect(); const at = (t, fx, fy) => c.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: t === 'pointerup' ? 0 : 1, clientX: r.left + r.width * fx, clientY: r.top + r.height * fy })); at('pointerdown', 0.2, 0.25); at('pointermove', 0.35, 0.4); at('pointermove', 0.55, 0.6); at('pointerup', 0.55, 0.6); })()`,
      );
    if (words)
      await this.editor.run(
        `(async () => { const frame = () => new Promise((r) => requestAnimationFrame(() => r())); window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true })); await frame(); await frame(); const c = document.querySelector('.se-canvas'); const r = c.getBoundingClientRect(); c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 2, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: r.left + r.width * 0.62, clientY: r.top + r.height * 0.2 })); await frame(); await frame(); const f = document.querySelector('.se-text'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(f, ${JSON.stringify(words)}); f.dispatchEvent(new Event('input', { bubbles: true })); await frame(); f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true })); await frame(); await frame(); })()`,
      );
    const shapes = await this.editor.run(`Number(document.body.dataset.shapes || 0)`);
    const pic = this.editor.current();
    this.flat = null;
    await this.editor.run(`document.querySelector('.se-send')?.click()`);
    const sent = await this.until(() => !!this.flat && this.visible(), 8000);
    const f = this.flat as { png: number; jpeg: number; width: number; height: number } | null;
    out?.(`editor: picture ${pic?.width}×${pic?.height} ${pic?.type} at scale ${pic?.scale}, ${shapes} shape${shapes === 1 ? "" : "s"}, flattened ${f ? `${f.width}×${f.height}, ${f.png} bytes PNG → ${f.jpeg} bytes JPEG` : "nothing"}`);
    return sent;
  }

  /** A hidden run (`--quick-order-shot=<state>`): the box in a state (or the editor), its picture saved, the client quits. */
  async shot(named: string, file: string): Promise<void> {
    // `<state>-other`: the second target picked.
    const other = named.endsWith("-other");
    const state = other ? named.slice(0, -"-other".length) : named;
    const zh = this.ctx.i18n.lang() === "zh";
    await this.until(() => !!this.ctx.spaces.selected() && this.ctx.spaces.selected()!.monitor.status.kind === "ready", 10_000);
    if (state === "editor") {
      this.sampleRun = true;
      await this.press();
      await this.until(() => this.editor.visible(), 8000);
      const end = Date.now() + 8000;
      while (Date.now() < end && (await this.editor.run(`document.body.dataset.ready === String(${this.editor.current()?.session ?? -1})`)) !== true) await sleep(100);
      await sleep(1200);
      const b = await this.editor.capture(file);
      console.log(`[screenshot] ${file} (quick order editor, ${nativeTheme.shouldUseDarkColors ? "dark" : "light"}, ${b.width}×${b.height})`);
      return app.exit(0);
    }
    await this.press();
    if (!(await this.throughEditor(false))) console.error("[quick-order] the editor did not send the picture on");
    await this.until(() => this.view.status !== "checking", 8000);
    if (other && this.targets[1]) this.pick(this.targets[1].id);
    const draft = zh ? "把这个按钮的颜色改成和标题一致，再检查一下深色模式" : "Make this button the same colour as the title, and check it in dark mode too";
    if (state === "denied") {
      this.editor.drop();
      this.setPicture(null);
      this.view = { ...this.view, screenDenied: true };
    } else if (state === "sending") this.view = { ...this.view, phase: "sending" };
    else if (state === "kept") this.view = { ...this.view, phase: "kept", label: other ? "Look #12" : zh ? "口谕 #12" : "Order #12", canOpen: true };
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
   * `other`: the second target picked with its key, kept through Edit and another screenshot; a try
   * the fake Space refuses, then the first target and the second again with clicks on the page.
   */
  private async driveOther(words: string, out: (l: string) => void): Promise<void> {
    const pressed = () => this.run(`[...document.querySelectorAll('.qo-choice')].map((b) => (b.getAttribute('aria-pressed') === 'true' ? '*' : '') + b.querySelector('.qo-choice-title').textContent).join(', ')`);
    const typed = async () => (await this.run(`document.querySelector('.qo-field')?.value`)) === words;
    const line = async (what: string) => out(`${what}: ${this.target()?.id} (${await pressed()}), the words kept: ${await typed()}, a picture: ${!!this.picture}`);
    await line("starts on");
    this.win!.webContents.sendInputEvent({ type: "keyDown", keyCode: "2", modifiers: [this.ctx.platform === "darwin" ? "meta" : "control"] });
    await this.until(() => this.target()?.id === this.targets[1]?.id, 2000);
    await sleep(200);
    await line("the second one's key");
    await this.run(`document.querySelector('.qo-edit')?.click()`);
    await this.throughEditor(true);
    await line("after Edit");
    void this.press();
    await this.throughEditor(true);
    await line("after another screenshot");
    await this.run(`document.querySelector('.qo-send')?.click()`);
    await this.until(() => this.view.phase === "failed", 20_000);
    out(`${this.view.phase}: ${this.view.error ?? ""}`);
    const id = this.ids.get(this.targets[1]!.id);
    for (const i of [0, 1]) {
      await this.run(`document.querySelectorAll('.qo-choice')[${i}]?.click()`);
      await this.until(() => this.target()?.id === this.targets[i]?.id, 2000);
      await sleep(200);
      await line(`clicked, ${this.view.phase}`);
    }
    out(`the id of the failed try: ${id && this.ids.get(this.targets[1]!.id) === id ? "kept" : "lost"}`);
  }

  /**
   * The developer drive (`--quick-order-drive=image|text|fallback|other`): the editor opened on the stand-in
   * screen, a rectangle drawn on its canvas, its Next clicked; then in the box words typed,
   * the picture removed for `text`, another target picked for `other`, Send clicked on the page; it prints what was kept and exits 0
   * only when the order was kept.
   */
  async drive(flow: string): Promise<void> {
    const out = (l: string) => console.log(`[quick-order] ${l}`);
    const ready = await this.until(() => this.ctx.spaces.selected()?.monitor.status.kind === "ready", 15_000);
    if (!ready) {
      out("fail: the Space is not ready");
      return app.exit(1);
    }
    await this.press();
    if (!(await this.throughEditor(true, out))) {
      out("fail: the editor did not send the picture on");
      return app.exit(1);
    }
    if (!(await this.until(() => this.view.status !== "checking", 8000)) || this.view.status !== "ready") {
      out(`fail: the box says ${this.view.status}`);
      return app.exit(1);
    }
    await sleep(500);
    out(`box: ${this.view.space}, picture ${this.picture?.length ?? 0} bytes, Edit offered: ${!!this.full().editable}`);
    const words = `Drive ${flow}: make the header match the title`;
    await this.type(words);
    if (flow === "image") {
      // Edit from the box: the editor with its mark, another drawn, sent on; the words stay.
      await this.run(`document.querySelector('.qo-edit')?.click()`);
      if (!(await this.throughEditor(true, (l) => out(`edit again: ${l}`), "标注 words\n第二行"))) {
        out("fail: Edit did not go through the editor");
        return app.exit(1);
      }
      out(`edit again: the words kept: ${(await this.run(`document.querySelector('.qo-field')?.value`)) === words}`);
      // A press while the box is open, then Cancel in the editor: the box as it was.
      const before = this.picture?.length;
      void this.press();
      const fresh = await this.until(() => this.editor.visible(), 8000);
      await sleep(600);
      const marks = await this.editor.run(`Number(document.body.dataset.shapes || 0)`);
      await this.editor.run(`document.querySelector('.se-x')?.click()`);
      const back = await this.until(() => this.visible() && !this.editor.visible(), 8000);
      out(`retake, then Cancel: editor ${fresh ? "opened" : "did not open"} with ${marks} marks; the box back: ${back}, the same picture: ${this.picture?.length === before}, the words kept: ${(await this.run(`document.querySelector('.qo-field')?.value`)) === words}`);
    }
    if (flow === "other") await this.driveOther(words, out);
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
    if (flow === "other" && this.view.phase === "kept") {
      // Open, on the page: the app's tab, at the page of what was kept. Then a new box, on the first target again.
      const url = this.url;
      await this.run(`document.querySelector('.qo-kept button')?.click()`);
      await this.until(() => this.ctx.nav.route().startsWith("/app/"), 8000);
      out(`open: ${url ? new URL(url).pathname + new URL(url).search : "no page"} at ${decodeURIComponent(this.ctx.nav.route())}`);
      await this.press();
      const again = await this.throughEditor(false);
      await this.until(() => this.view.status !== "checking", 8000);
      out(`a new box: ${again ? "open" : "not open"}, to ${this.target()?.id}`);
      return app.exit(url && again && this.target()?.id === this.targets[0]?.id ? 0 : 1);
    }
    app.exit(this.view.phase === "kept" ? 0 : 1);
  }
}

/** A screenshot's outcome for the log: its size and bytes, never its contents. */
function shotLine(s: Shot): string {
  if ("picture" in s) return `${s.picture.width}x${s.picture.height} at scale ${s.picture.scale}, ${s.picture.data.length} bytes`;
  return "cancelled" in s ? "cancelled" : "denied" in s ? "denied" : "failed";
}

/** A window's state for the log: shown, focused, where. */
function windowState(win: BrowserWindow): string {
  const b = win.getBounds();
  return `visible ${win.isVisible()}, focused ${win.isFocused()}, at ${b.x},${b.y} ${b.width}x${b.height}`;
}

/**
 * `--quick-order-shot=editor`'s stand-in screen: a mock app window (a title bar, a sidebar, a
 * heading, lines of text, an e-mail field, a button) at 1800 × 1100 pixels, scale 2, so the sample
 * marks have something to point at. The marks' places are in src/renderer/shot-editor/sample.ts.
 */
function sampleScreen(): ShotPicture {
  const width = 1800;
  const height = 1100;
  const px = Buffer.alloc(width * height * 4);
  // BGRA, as nativeImage takes a bitmap.
  const fill = (x: number, y: number, w: number, h: number, [r, g, b]: [number, number, number]) => {
    for (let j = Math.max(0, y); j < Math.min(height, y + h); j++)
      for (let i = Math.max(0, x); i < Math.min(width, x + w); i++) {
        const o = (j * width + i) * 4;
        px[o] = b;
        px[o + 1] = g;
        px[o + 2] = r;
        px[o + 3] = 255;
      }
  };
  fill(0, 0, width, height, [246, 247, 250]);
  fill(0, 0, width, 72, [232, 234, 240]);
  for (const [i, c] of ([[255, 95, 87], [254, 188, 46], [40, 200, 64]] as const).entries()) fill(28 + i * 40, 26, 22, 22, [...c]);
  fill(0, 72, 360, height - 72, [236, 238, 244]);
  for (let i = 0; i < 7; i++) fill(40, 120 + i * 64, i === 1 ? 280 : 200 - (i % 3) * 30, 22, i === 1 ? [99, 102, 241] : [196, 200, 212]);
  fill(440, 130, 760, 52, [40, 44, 56]);
  for (let i = 0; i < 4; i++) fill(440, 230 + i * 46, 1220 - (i % 2) * 260 - i * 40, 20, [178, 183, 196]);
  fill(440, 470, 1240, 300, [255, 255, 255]);
  fill(480, 510, 300, 22, [120, 126, 140]);
  fill(480, 556, 620, 56, [242, 244, 248]);
  fill(500, 574, 400, 20, [90, 96, 112]);
  fill(480, 650, 220, 72, [249, 115, 22]);
  fill(530, 676, 120, 20, [255, 255, 255]);
  for (let i = 0; i < 3; i++) fill(440, 830 + i * 46, 1100 - i * 120, 20, [178, 183, 196]);
  const img = nativeImage.createFromBitmap(px, { width, height });
  return { data: new Uint8Array(img.toPNG()), type: "image/png", width, height, scale: 2 };
}
