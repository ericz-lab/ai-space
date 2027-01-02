/**
 * The voice overlay (docs/electron-desktop.md#voice-in-any-app): a window that never takes the keyboard or
 * the pointer (but for a card with corrections to look at, and there only on the card), over every app and every desktop, at the bottom of the screen under the pointer:
 * the listening card (src/renderer/voice/overlay.tsx), in the web panel's tokens. Left out of
 * screenshots (`setContentProtection`), so a note's screenshot never shows it.
 *
 * Its page also holds the microphone while a recording runs (getUserMedia at 16 kHz with the web
 * panel's own AudioWorklet, src/web/voice.ts `captureProcessor`), and hands the PCM to the main
 * process. It runs in a session of its own (`voice-overlay`, in memory) that grants the microphone
 * to that page only, once the system allows it.
 */
import { BrowserWindow, ipcMain, type IpcMainEvent, screen, session } from "electron";
import { join } from "node:path";
import { type OverlayView, type ReviewAct, reviewAct } from "../shared/dictation.ts";
import type { FloatLook } from "../shared/panel-look.ts";
import type { Platform } from "../shared/platform.ts";
import { VO } from "../shared/voice-overlay.ts";
import { microphoneAllowed } from "./microphone.ts";
import type { MicEvents } from "./voice-flow.ts";

export const OVERLAY_PARTITION = "voice-overlay";
/** The window around the card: room for its shadow. */
const WIDTH = 640;
const HEIGHT = 300;

export type OverlayMessage = FloatLook & { view: OverlayView | null; platform: Platform; shot?: boolean };

export class VoiceOverlay {
  private win: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private mic: MicEvents | null = null;
  private last: OverlayMessage | null = null;
  /** Whose the pointer is: the apps behind, those until it is on the card, or the card's. */
  private pointer: "through" | "watched" | "here" = "through";

  constructor(
    private readonly o: { distDir: string; platform: Platform; quiet: boolean; log: (line: string) => void; look(): FloatLook; act(act: ReviewAct): void },
  ) {
    ipcMain.on(VO.mic, (e: IpcMainEvent, m: unknown) => {
      if (!this.own(e) || !this.mic || !m || typeof m !== "object") return;
      const x = m as { kind?: string; detail?: unknown };
      if (x.kind === "open") this.mic.open();
      else if (x.kind === "denied" || x.kind === "missing" || x.kind === "failed") this.mic.fail(x.kind, String(x.detail ?? "").slice(0, 300));
    });
    ipcMain.on(VO.act, (e: IpcMainEvent, m: unknown) => {
      const act = this.own(e) && this.last?.view?.review ? reviewAct(m) : null;
      if (!act) return;
      if (act.kind === "hold") this.point(act.on ? "here" : "watched");
      this.o.act(act);
    });
    ipcMain.on(VO.audio, (e: IpcMainEvent, data: unknown) => {
      if (!this.own(e) || !this.mic) return;
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      if (bytes && bytes.length > 0 && bytes.length <= 64_000) this.mic.audio(bytes);
    });
  }

  private own(e: IpcMainEvent): boolean {
    return !!this.win && !this.win.isDestroyed() && e.sender === this.win.webContents;
  }

  private ensure(): Promise<void> {
    if (this.win && !this.win.isDestroyed() && this.ready) return this.ready;
    const mac = this.o.platform === "darwin";
    const ses = session.fromPartition(OVERLAY_PARTITION);
    ses.setPermissionRequestHandler((wc, permission, cb, details) => {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      if (permission !== "media" || wc !== this.win?.webContents || !types.length || types.some((t) => t !== "audio")) return cb(false);
      void microphoneAllowed(this.o.platform).then(cb, () => cb(false));
    });
    ses.setPermissionCheckHandler((wc, permission, _origin, details) => permission === "media" && (details as { mediaType?: string }).mediaType === "audio" && wc === this.win?.webContents);
    const win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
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
      paintWhenInitiallyHidden: true,
      ...(mac ? { type: "panel" as const } : this.o.platform === "linux" ? { type: "notification" as const } : { type: "toolbar" as const }),
      webPreferences: {
        preload: join(this.o.distDir, "voice-overlay.cjs"),
        partition: OVERLAY_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
        devTools: false,
      },
    });
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setIgnoreMouseEvents(true);
    win.setContentProtection(true);
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.on("closed", () => {
      this.win = null;
      this.ready = null;
      this.pointer = "through";
    });
    this.win = win;
    this.ready = win.loadFile(join(this.o.distDir, "renderer", "voice", "overlay.html")).then(
      () => undefined,
      (e: Error) => this.o.log(`voice: overlay: ${e.message}`),
    );
    return this.ready;
  }

  /** The card takes the pointer only while it is on it; where the system does not tell of one passing through (Linux), all along. */
  private point(to: typeof this.pointer): void {
    const win = this.win;
    if (!win || win.isDestroyed() || this.pointer === to || this.o.quiet) return;
    this.pointer = to;
    if (to === "through") win.setIgnoreMouseEvents(true);
    else if (to === "here" || this.o.platform === "linux") win.setIgnoreMouseEvents(false);
    else win.setIgnoreMouseEvents(true, { forward: true });
  }

  /** Draws the card (or hides it). */
  async show(view: OverlayView | null, shot = false): Promise<void> {
    const msg: OverlayMessage = { view, ...this.o.look(), platform: this.o.platform, ...(shot ? { shot } : {}) };
    this.last = msg;
    if (!view && (!this.win || this.win.isDestroyed())) return;
    await this.ensure();
    const win = this.win;
    if (!win || win.isDestroyed() || this.last !== msg) return;
    win.webContents.send(VO.view, msg);
    if (!view?.review) this.point("through");
    else if (this.pointer === "through") this.point("watched");
    if (!view) {
      // The page fades the card out, then the window goes.
      setTimeout(() => {
        if (this.last === msg && !win.isDestroyed()) win.hide();
      }, 200);
      return;
    }
    if (!win.isVisible()) {
      this.place(win);
      if (this.o.quiet) win.setOpacity(0);
      win.showInactive();
      win.setAlwaysOnTop(true, "screen-saver");
    }
  }

  /** Centred on the display under the pointer, the card's bottom 16% of its height above the bottom. */
  private place(win: BrowserWindow): void {
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const a = d.workArea;
    const width = Math.min(WIDTH, Math.round(a.width * 0.94));
    const x = Math.round(a.x + (a.width - width) / 2);
    const y = Math.round(a.y + a.height * 0.84 - HEIGHT + 28);
    win.setBounds({ x, y, width, height: HEIGHT });
  }

  /** The microphone, in the overlay's page. */
  async startMic(e: MicEvents): Promise<void> {
    this.mic = e;
    await this.ensure();
    if (this.mic !== e) return;
    this.win?.webContents.send(VO.micStart);
  }

  stopMic(): void {
    this.mic = null;
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(VO.micStop);
  }

  /** The window as a PNG (developer screenshots). */
  async capture(): Promise<Buffer | null> {
    if (!this.win || this.win.isDestroyed()) return null;
    return (await this.win.webContents.capturePage()).toPNG();
  }

  /** The pointer moved onto a part of the card, and pressed there (the developer drive): false when it is not drawn. */
  async click(selector: string): Promise<boolean> {
    const wc = this.win?.webContents;
    if (!wc) return false;
    const at: { x: number; y: number } | null = await wc.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return r ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null; })()`);
    if (!at) return false;
    wc.sendInputEvent({ type: "mouseMove", ...at });
    for (const type of ["mouseDown", "mouseUp"] as const) wc.sendInputEvent({ type, ...at, button: "left", clickCount: 1 });
    return true;
  }

  dispose(): void {
    this.win?.destroy();
  }
}
