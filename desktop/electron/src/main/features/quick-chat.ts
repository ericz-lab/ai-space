/**
 * Quick Chat (docs/electron-desktop.md#quick-chat; the Mac's `QuickChat.swift`): a small window
 * over whatever app is in front, with one agent's chat. Its page (src/renderer/quick-chat/) is the
 * web panel's own chat (src/web/Chat.tsx) on the Space's own origin, `aispace-ui://space-<id>/`, so
 * it shares the panel's session, storage, conversations and looks; only the window is the client's.
 *
 * - 380 wide, no frame, always on top, on every desktop; it starts at the header and the field and
 *   grows upward with the replies to 420 (the page says how tall it wants to be).
 * - Opened by the global shortcut (Preferences › Quick Chat; ⌥Space / Alt+Space by default), the
 *   tray, the Space menu (Mod+K), `aispace://chat?agent=&text=` (the text goes into the field and is
 *   never sent), `--quick-chat`, and other features: `ctx.commands.run("quickChat.open", {spaceId?,
 *   agent?, text?, images?, anchor?})` (src/shared/quick-chat.ts `QuickChatOpen`).
 * - Esc, Close or a click elsewhere hides it (its own file picker does not); a reply being written
 *   goes on, and the conversation is there when it opens again.
 * - It remembers the last agent of each Space (Preferences' `features["quick-chat"].lastAgent`).
 */
import { app, BrowserWindow, globalShortcut, nativeTheme, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, screen } from "electron";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveUrl } from "../../../../linux/src/core/url.ts";
import { isString } from "../../shared/ipc.ts";
import {
  fitQuickChat,
  imageTypeOfPath,
  isAgentId,
  MAX_IMAGE_BYTES,
  parseOpen,
  parseQuickChatSettings,
  placeQuickChat,
  QC,
  QUICK_CHAT,
  QUICK_CHAT_PAGE,
  type QuickChatCommand,
  type QuickChatInfo,
  type QuickChatOpen,
  type QuickChatSettings,
  type QuickImage,
  type Rect,
  SHORTCUTS,
  type ShortcutId,
  shortcutAccelerator,
} from "../../shared/quick-chat.ts";
import { connOfUrl, pathOfSchemeUrl, spaceOrigin } from "../../shared/scheme.ts";
import type { Ctx, Feature } from "../ctx.ts";

declare module "../../shared/ipc.ts" {
  interface Invokes {
    /** Preferences › Quick Chat: the global shortcut. */
    "quickChat.setShortcut": (id: ShortcutId) => Result<true>;
    "quickChat.open": () => void;
  }
}

/** What Preferences and the tray read of Quick Chat (`state.features["quick-chat"]`). */
export type QuickChatState = { shortcut: ShortcutId; accelerator: string | null; registered: boolean; taken: boolean; wayland: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const quickChatFeature: Feature = {
  name: "quick-chat",
  register(ctx) {
    const qc = new QuickChat(ctx);
    ctx.menu.add("space", { id: "quickChat.open", label: () => ctx.i18n.t("quickChat"), shortcut: "Mod+K" }, (arg) => qc.open(parseOpen(arg)));
    ctx.ipc.handle("quickChat.open", () => void qc.open({}));
    ctx.ipc.handle("quickChat.setShortcut", async (_e, id) => {
      if (!(SHORTCUTS as readonly string[]).includes(id as string)) return { ok: false, error: "no such shortcut" };
      await qc.save({ shortcut: id });
      qc.bindShortcut();
      return { ok: true, data: true };
    });
    qc.bindShortcut();
    if (ctx.flags.quickChatShot && ctx.flags.screenshot) void qc.shot(ctx.flags.quickChatShot, ctx.flags.screenshot);
    else if (ctx.flags.quickChat) setTimeout(() => void qc.open({}), 300);
  },
};

class QuickChat {
  private win: BrowserWindow | null = null;
  /** The Space whose page the window holds. */
  private conn: string | undefined;
  private ready = false;
  private queue: QuickChatCommand[] = [];
  private picking = false;
  private boundAccelerator: string | null = null;
  private readonly quiet: boolean;

  constructor(private readonly ctx: Ctx) {
    this.quiet = !!ctx.flags.screenshot;
    this.listen();
  }

  settings(): QuickChatSettings {
    return parseQuickChatSettings(this.ctx.settings.feature("quick-chat"));
  }

  async save(patch: Partial<QuickChatSettings>): Promise<void> {
    await this.ctx.settings.setFeature("quick-chat", { ...this.settings(), ...patch });
  }

  /** The global shortcut, registered again; whether another app holds it goes to Preferences. */
  bindShortcut(): void {
    const { shortcut } = this.settings();
    if (this.boundAccelerator) globalShortcut.unregister(this.boundAccelerator);
    this.boundAccelerator = null;
    const accelerator = shortcutAccelerator(shortcut, this.ctx.platform);
    let registered = false;
    if (accelerator && !this.quiet) {
      try {
        registered = globalShortcut.register(accelerator, () => this.toggle());
      } catch (e) {
        this.ctx.log(`quick chat: shortcut: ${(e as Error).message}`);
      }
      if (registered) {
        this.boundAccelerator = accelerator;
        this.ctx.log(`quick chat: shortcut ${accelerator} registered`);
      } else this.ctx.log(`quick chat: ${accelerator} is held by another app`);
    }
    const state: QuickChatState = { shortcut, accelerator, registered, taken: !!accelerator && !registered && !this.quiet, wayland: this.ctx.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland" };
    this.ctx.state.feature("quick-chat", state);
  }

  /** The shortcut: open, or hide when it is in front already. */
  toggle(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible() && this.win.isFocused()) return this.hide();
    void this.open({});
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) this.win.hide();
  }

  private spaceFor(o: QuickChatOpen): string | undefined {
    const all = this.ctx.connections.all();
    const asked = o.spaceId ? all.find((c) => c.id.toLowerCase() === o.spaceId!.toLowerCase()) : undefined;
    return (asked ?? this.ctx.spaces.selected()?.conn ?? this.ctx.connections.default ?? all[0])?.id;
  }

  async open(o: QuickChatOpen): Promise<void> {
    const conn = this.spaceFor(o);
    if (!conn) return this.ctx.windows.show("/welcome");
    const win = this.ensure(conn);
    const images = await this.readImages(o.images ?? []);
    if (o.agent || o.text || images.length) this.send({ ...(o.agent ? { agent: o.agent } : {}), ...(o.text ? { text: o.text } : {}), ...(images.length ? { images } : {}) });
    if (!win.isVisible() || o.anchor) win.setBounds(this.place(win.getBounds().height || QUICK_CHAT.minHeight, o.anchor));
    if (this.quiet) {
      win.setOpacity(0);
      win.setIgnoreMouseEvents(true);
      win.showInactive();
      return;
    }
    // Opened from another app (the shortcut, a link, a second launch), the client takes the focus,
    // as the Mac's panel does, so typing goes into the field at once.
    if (this.ctx.platform === "darwin") app.focus({ steal: true });
    win.show();
    win.focus();
    win.webContents.focus();
    const b = win.getBounds();
    this.ctx.log(`quick chat: shown at ${b.x},${b.y} ${b.width}x${b.height}, on top ${win.isAlwaysOnTop()}, focused ${win.isFocused()}`);
  }

  private place(height: number, anchor?: Rect): Rect {
    const point = anchor ? { x: Math.round(anchor.x + anchor.width / 2), y: Math.round(anchor.y + anchor.height / 2) } : screen.getCursorScreenPoint();
    const work = screen.getDisplayNearestPoint(point).workArea;
    return placeQuickChat({ work, height, ...(anchor ? { anchor } : {}) });
  }

  /** Pictures by their bytes, or read from a file of this computer (a picture type, 5 MB at most). */
  private async readImages(list: NonNullable<QuickChatOpen["images"]>): Promise<QuickImage[]> {
    const out: QuickImage[] = [];
    for (const i of list) {
      if (!("path" in i)) {
        out.push(i);
        continue;
      }
      try {
        const type = imageTypeOfPath(i.path);
        if (!type || (await stat(i.path)).size > MAX_IMAGE_BYTES) continue;
        out.push({ name: i.path.split(/[\\/]/).pop() || "image", mediaType: type, data: (await readFile(i.path)).toString("base64") });
      } catch (e) {
        this.ctx.log(`quick chat: picture: ${(e as Error).message}`);
      }
    }
    return out;
  }

  private send(c: QuickChatCommand): void {
    if (this.ready && this.win && !this.win.isDestroyed()) this.win.webContents.send(QC.command, c);
    else this.queue.push(c);
  }

  private pageUrl(conn: string): string {
    return `${spaceOrigin(conn)}${QUICK_CHAT_PAGE}?desktop-lang=${this.ctx.i18n.lang()}`;
  }

  /** The window, made once, showing this Space's page. */
  private ensure(conn: string): BrowserWindow {
    if (!this.win || this.win.isDestroyed()) this.win = this.make();
    if (this.conn !== conn) {
      this.conn = conn;
      this.ready = false;
      void this.win.loadURL(this.pageUrl(conn));
    }
    return this.win;
  }

  private make(): BrowserWindow {
    const mac = this.ctx.platform === "darwin";
    const win = new BrowserWindow({
      width: QUICK_CHAT.width,
      height: QUICK_CHAT.minHeight,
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
      // A panel takes the keyboard without bringing the app's other windows forward (the Mac's non-activating panel).
      ...(mac ? { type: "panel" as const } : {}),
      title: this.ctx.i18n.t("quickChat"),
      paintWhenInitiallyHidden: true,
      webPreferences: {
        preload: join(this.distDir(), "quick-chat-preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
        devTools: this.ctx.flags.devtools,
      },
    });
    win.setAlwaysOnTop(true, mac ? "floating" : "pop-up-menu");
    if (mac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    const wc = win.webContents;
    wc.on("will-navigate", (e) => {
      if (!this.isOwnPage(e.url)) e.preventDefault();
    });
    wc.on("will-frame-navigate", (e) => {
      if (e.isMainFrame) return;
      if (e.url.startsWith("aispace-ui:") || /^(about|data|blob):/i.test(e.url)) return;
      e.preventDefault();
      this.leave(e.url);
    });
    wc.setWindowOpenHandler(({ url }) => {
      this.leave(url);
      return { action: "deny" };
    });
    wc.on("will-attach-webview", (e) => e.preventDefault());
    wc.on("render-process-gone", () => {
      this.ready = false;
      if (this.conn && !win.isDestroyed()) setTimeout(() => !win.isDestroyed() && this.conn && void win.loadURL(this.pageUrl(this.conn)), 1000);
    });
    wc.on("did-start-loading", () => {
      this.ready = false;
    });
    if (process.env.AI_SPACE_CONSOLE === "1") wc.on("console-message", (e) => console.error(`[quick chat] ${e.level}: ${e.message}`));
    win.on("focus", () => {
      this.picking = false;
    });
    // A click elsewhere hides it, as a popover; its own file picker or developer tools do not.
    win.on("blur", () => {
      if (this.quiet) return;
      setTimeout(() => {
        if (win.isDestroyed() || !win.isVisible() || win.isFocused() || this.picking || wc.isDevToolsOpened()) return;
        win.hide();
      }, 150);
    });
    win.on("closed", () => {
      this.win = null;
      this.conn = undefined;
      this.ready = false;
    });
    return win;
  }

  private distDir(): string {
    return join(app.getAppPath(), "dist");
  }

  private isOwnPage(url: string): boolean {
    return !!this.conn && url.split(/[?#]/)[0] === `${spaceOrigin(this.conn)}${QUICK_CHAT_PAGE}`;
  }

  /**
   * A link or popup of the page: the chat's "open as a page" button (`/?page=chat&agent=&session=`)
   * opens that conversation as the panel's chat page in a tab of the main window; another page of
   * the Space or an app opens as from the panel; anything else goes to the browser.
   */
  private leave(url: string): void {
    const conn = this.conn ? this.ctx.connections.get(this.conn) : undefined;
    if (!conn) return;
    let target = url;
    if (connOfUrl(url)) {
      const path = pathOfSchemeUrl(url);
      const resolved = resolveUrl(path, conn.url);
      if (!resolved) return;
      if (/^\/\?(?:.*&)?page=chat(?:&|$)/.test(path)) {
        this.hide();
        if (this.ctx.spaces.selected()?.conn.id !== conn.id) this.ctx.spaces.select(conn.id);
        return this.ctx.nav.perform({ kind: "tab", id: "builtin:chat", title: this.ctx.i18n.t("chat"), icon: "💬", url: resolved }, conn.id);
      }
      target = resolved;
    }
    if (!/^https?:/i.test(target)) return;
    this.hide();
    this.ctx.nav.openUrl(target, conn.id);
  }

  /** The page's calls, taken only from the window's own page. */
  private listen(): void {
    const own = (e: IpcMainEvent | IpcMainInvokeEvent) => !!this.win && !this.win.isDestroyed() && e.sender === this.win.webContents && e.senderFrame?.parent === null && this.isOwnPage(e.senderFrame.url);
    ipcMain.handle(QC.info, (e): QuickChatInfo | null => {
      if (!own(e) || !this.conn) return null;
      const last = this.settings().lastAgent[this.conn.toLowerCase()];
      return {
        lang: this.ctx.i18n.lang(),
        platform: this.ctx.platform,
        brand: this.ctx.brand,
        spaceId: this.conn,
        spaces: this.ctx.connections.all().map((c) => ({ id: c.id, name: c.name })),
        ...(last ? { lastAgent: last } : {}),
      };
    });
    ipcMain.on(QC.ready, (e) => {
      if (!own(e)) return;
      this.ready = true;
      const q = this.queue;
      this.queue = [];
      for (const c of q) this.win!.webContents.send(QC.command, c);
    });
    ipcMain.on(QC.resize, (e, h) => {
      if (!own(e) || typeof h !== "number" || !Number.isFinite(h)) return;
      const win = this.win!;
      const cur = win.getBounds();
      const work = screen.getDisplayMatching(cur).workArea;
      const next = fitQuickChat(cur, h, work);
      if (next.height !== cur.height || next.y !== cur.y) win.setBounds(next);
    });
    ipcMain.on(QC.hide, (e) => {
      if (own(e)) this.hide();
    });
    ipcMain.on(QC.picking, (e) => {
      if (own(e)) this.picking = true;
    });
    ipcMain.on(QC.agent, (e, id) => {
      if (!own(e) || !isAgentId(id) || !this.conn) return;
      const s = this.settings();
      if (s.lastAgent[this.conn.toLowerCase()] === id) return;
      void this.save({ lastAgent: { ...s.lastAgent, [this.conn.toLowerCase()]: id } });
    });
    ipcMain.on(QC.space, (e, id) => {
      if (!own(e) || !isString(id, 64)) return;
      const c = this.ctx.connections.get(id);
      if (c) void this.open({ spaceId: c.id });
    });
    ipcMain.on(QC.showMain, (e) => {
      if (!own(e)) return;
      this.hide();
      if (this.conn && this.ctx.spaces.selected()?.conn.id.toLowerCase() !== this.conn.toLowerCase()) this.ctx.spaces.select(this.conn);
      this.ctx.windows.show();
    });
  }

  // ------------------------------------------------------------ screenshots (--quick-chat-shot)

  /** A hidden run: Quick Chat driven to a state, its picture saved, the client quits. */
  async shot(state: string, file: string): Promise<void> {
    for (let i = 0; i < 100 && !this.ctx.spaces.selected(); i++) await sleep(100);
    await this.open(state === "draft" ? { text: "Summarise what changed in my notes this week" } : {});
    for (let i = 0; i < 150 && !this.ready; i++) await sleep(100);
    await sleep(1200);
    const wc = this.win!.webContents;
    const run = (js: string) => wc.executeJavaScript(js).catch((e: Error) => console.error(`[quick chat shot] ${e.message}`));
    const type = (text: string) =>
      run(`(() => { const i = document.querySelector('.chat-input textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const sendIt = () => run(`document.querySelector('.chat-send').click()`);
    if (state === "streaming") {
      await type("Draft a short plan for the weekend, slowly please");
      await sendIt();
      await sleep(3500);
    } else if (state === "approval") {
      await type("Clean the build folder (needs approval)");
      await sendIt();
      await sleep(3000);
    } else if (state === "replied") {
      await type("Hello there");
      await sendIt();
      await sleep(3000);
    } else if (state === "picker") {
      await run(`document.querySelector('.chat-head .chat-name').click()`);
      await sleep(600);
    }
    await sleep(600);
    const image = await wc.capturePage();
    await writeFile(file, image.toPNG());
    console.log(`[screenshot] ${file} (quick chat ${state}, ${nativeTheme.shouldUseDarkColors ? "dark" : "light"}, ${this.win!.getBounds().height} px high)`);
    app.exit(0);
  }
}
