/**
 * Live Desk's overlay (docs/electron-desktop.md#live-desk): one transparent window over the whole
 * display, above every app and full-screen app, never focused, the pointer passing through it
 * everywhere, left out of screen capture, out of the Dock and the taskbar. Its page
 * (src/renderer/livedesk/overlay.tsx) draws the state pill, the captions, the pointer and boxes
 * of actions, the notes and the confirm card, in the web panel's tokens as the voice overlay does
 * (src/main/voice-overlay.ts, whose window this follows).
 *
 * The page also holds the microphone and the speaker: both in one page, so the browser's echo
 * cancellation hears what the speaker plays (the model's voice comes out of this machine's
 * speakers; without it the model would interrupt itself). It runs in a session of its own
 * (`livedesk-overlay`, in memory) that grants the microphone to that page only, once the system
 * allows it.
 *
 * Content protection: macOS `NSWindowSharingNone`, Windows `WDA_EXCLUDEFROMCAPTURE`. Electron has
 * none on Linux, where the helper's frames do show the overlay. Settings › Live Desk's
 * `recordable` (or `--livedesk-recordable`) turns it off, at once while the window is open, so a
 * screen recording shows the overlay; the macOS helper's capture excludes no window of its own, so
 * the model's frames then show it too.
 */
import { BrowserWindow, type IpcMainEvent, ipcMain, nativeTheme, screen, session } from "electron";
import { join } from "node:path";
import { applyRecordable, LD, pickDisplay } from "../shared/livedesk.ts";
import type { DeskInput, DeskPush, DeskWords } from "../shared/livedesk-view.ts";
import type { Platform } from "../shared/platform.ts";
import { microphoneAllowed } from "./microphone.ts";
import type { MicEvents } from "./voice-flow.ts";

export const LIVEDESK_PARTITION = "livedesk-overlay";

export class LiveDeskOverlay {
  private win: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private mic: MicEvents | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private hello: Extract<DeskPush, { kind: "hello" }> | null = null;

  constructor(private readonly o: { distDir: string; platform: Platform; quiet: boolean; log: (line: string) => void; words: () => DeskWords; recordable: () => boolean }) {
    ipcMain.on(LD.mic, (e: IpcMainEvent, m: unknown) => {
      if (!this.own(e) || !this.mic || !m || typeof m !== "object") return;
      const x = m as { kind?: unknown; detail?: unknown };
      if (x.kind === "open") this.mic.open();
      else if (x.kind === "denied" || x.kind === "missing" || x.kind === "failed") this.mic.fail(x.kind, String(x.detail ?? "").slice(0, 300));
    });
    ipcMain.on(LD.micAudio, (e: IpcMainEvent, data: unknown) => {
      if (!this.own(e) || !this.mic) return;
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      // 100 ms at 16 kHz is 3200 bytes; anything far larger is not the worklet's.
      if (bytes && bytes.length > 0 && bytes.length <= 64_000) this.mic.audio(bytes);
    });
    nativeTheme.on("updated", () => {
      if (this.visible()) this.sendHello();
    });
  }

  private own(e: IpcMainEvent): boolean {
    return !!this.win && !this.win.isDestroyed() && e.sender === this.win.webContents;
  }

  private visible(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible();
  }

  private ensure(): Promise<void> {
    if (this.win && !this.win.isDestroyed() && this.ready) return this.ready;
    const p = this.o.platform;
    const ses = session.fromPartition(LIVEDESK_PARTITION);
    ses.setPermissionRequestHandler((wc, permission, cb, details) => {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      if (permission !== "media" || wc !== this.win?.webContents || !types.length || types.some((t) => t !== "audio")) return cb(false);
      void microphoneAllowed(p).then(cb, () => cb(false));
    });
    ses.setPermissionCheckHandler((wc, permission, _origin, details) => permission === "media" && (details as { mediaType?: string }).mediaType === "audio" && wc === this.win?.webContents);
    const win = new BrowserWindow({
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      enableLargerThanScreen: true,
      roundedCorners: false,
      paintWhenInitiallyHidden: true,
      title: "",
      // macOS: a non-activating panel; Windows: a tool window (no taskbar button, not in Alt+Tab); Linux: as the voice overlay.
      ...(p === "darwin" ? { type: "panel" as const } : p === "linux" ? { type: "notification" as const } : { type: "toolbar" as const }),
      webPreferences: {
        preload: join(this.o.distDir, "livedesk-overlay.cjs"),
        partition: LIVEDESK_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // The speaker and the microphone run while the window is behind nothing (it is never focused).
        backgroundThrottling: false,
        // The speaker starts with no click in the page (it is never clicked).
        autoplayPolicy: "no-user-gesture-required",
        spellcheck: false,
        devTools: false,
      },
    });
    // Above full-screen apps and the menu bar: the screen-saver level, as the voice overlay.
    win.setAlwaysOnTop(true, "screen-saver");
    if (p === "darwin") {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setHiddenInMissionControl(true);
    } else win.setVisibleOnAllWorkspaces(true);
    // Nothing here is ever clicked: every click and move goes to the app under it.
    win.setIgnoreMouseEvents(true);
    // The model watches this screen: it must never read its own captions (docs/livedesk.md#interrupts-and-safety),
    // unless the person asked for recordings that show the overlay (`recordable`).
    applyRecordable(win, this.o.recordable());
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.on("closed", () => {
      this.win = null;
      this.ready = null;
    });
    this.win = win;
    this.ready = win.loadFile(join(this.o.distDir, "renderer", "livedesk", "overlay.html")).then(
      () => undefined,
      (e: Error) => this.o.log(`livedesk: overlay: ${e.message}`),
    );
    return this.ready;
  }

  private sendHello(shot = false): void {
    this.hello = { kind: "hello", words: this.o.words(), dark: nativeTheme.shouldUseDarkColors, platform: this.o.platform, ...(shot ? { shot } : {}) };
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(LD.push, this.hello);
  }

  /** The switch changed: the open window follows it now (a window made later reads it itself). */
  recordableChanged(): void {
    applyRecordable(this.win, this.o.recordable());
  }

  /** Shown over the display under the pointer, any pending hide cancelled. */
  async open(shot = false): Promise<void> {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    await this.ensure();
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    this.sendHello(shot);
    if (!win.isVisible()) {
      this.cover(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id);
      if (this.o.quiet) win.setOpacity(0);
      win.showInactive();
      win.setAlwaysOnTop(true, "screen-saver");
    }
  }

  /** The whole display (its bounds, not its work area: captions may sit over the Dock). */
  private cover(id: number): void {
    const d = screen.getAllDisplays().find((x) => x.id === id);
    if (d && this.win && !this.win.isDestroyed()) this.win.setBounds(d.bounds);
  }

  /** Over the display the helper captures: `ready.display`, else told from `ready.screen`. */
  place(size: { width: number; height: number }, display?: number): void {
    const pointer = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
    this.cover(pickDisplay(screen.getAllDisplays(), pointer, size, display));
  }

  async push(input: DeskInput): Promise<void> {
    await this.ensure();
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(LD.push, { kind: "input", input } satisfies DeskPush);
  }

  /** A piece of the model's speech for the page's speaker. */
  speaker(pcm: Uint8Array): void {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(LD.speaker, pcm);
  }

  hide(afterMs: number): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (this.win && !this.win.isDestroyed()) this.win.hide();
    }, afterMs);
  }

  async startMic(e: MicEvents): Promise<void> {
    this.mic = e;
    await this.ensure();
    if (this.mic !== e) return;
    this.win?.webContents.send(LD.micStart);
  }

  stopMic(): void {
    this.mic = null;
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(LD.micStop);
  }

  /** The window as a PNG (developer screenshots). */
  async capture(): Promise<Buffer | null> {
    if (!this.win || this.win.isDestroyed()) return null;
    return (await this.win.webContents.capturePage()).toPNG();
  }

  /** A screenshot run: the window at a fixed size, so the pictures are comparable. */
  setSize(width: number, height: number): void {
    if (this.win && !this.win.isDestroyed()) this.win.setBounds({ x: 0, y: 0, width, height });
  }

  dispose(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.win?.destroy();
  }
}
