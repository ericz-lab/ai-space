/**
 * The capsule's window (capsule-listening.html of the design): small, frameless, transparent,
 * always on top, on every workspace, not in the task bar, centred 48 px above the bottom of the
 * display the pointer is on. It is shown without taking focus while it listens (macOS: a
 * non-activating panel; elsewhere `showInactive`), and focused only when the person types into it.
 *
 * It is the only window that may use the microphone: its own session (`persist:capsule`, so the
 * microphone's id stays the same across launches) grants audio capture to its own page and nothing
 * else; the main window's session grants nothing. Its page gets no network and no credential: it
 * sends PCM frames here, and the main process owns the socket (speech.ts).
 *
 * The flow (listening, typing, review, sending, errors) is capsule-flow.ts; this file is the window
 * and the page's bridge.
 */
import { BrowserWindow, clipboard, ipcMain, type IpcMainEvent, nativeTheme, screen, session as electronSession } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CapsuleView } from "../shared/capsule.ts";
import { CAPSULE_IPC, type MicDevice } from "../shared/ipc.ts";
import type { CapsuleFlow } from "./capsule-flow.ts";

export const CAPSULE_PARTITION = "persist:capsule";
/** Room around the capsule for its shadow (ui.css --shadow-float: 0 12px 40px). */
const MARGIN = { x: 44, top: 32, bottom: 56 };
/** The capsule's distance from the bottom of the work area (flow.css .as-desk__float). */
const LIFT = 48;
const MAX_W = 760;

export const capsuleUrl = (distDir: string) => pathToFileURL(join(distDir, "renderer", "capsule.html")).toString();

export class CapsuleWindow {
  private win: BrowserWindow | null = null;
  private view: CapsuleView | null = null;
  private size = { width: 420, height: 52 };
  private deviceWaiters = new Map<number, (d: MicDevice[] | null) => void>();
  private nextReq = 1;
  private flow: CapsuleFlow | null = null;

  constructor(
    private readonly distDir: string,
    private readonly opts: { devTools?: boolean; shot?: boolean } = {},
  ) {}

  /** The flow the page's actions go to (set once, after both exist). */
  attach(flow: CapsuleFlow): void {
    this.flow = flow;
  }

  get webContents() {
    return this.win?.webContents ?? null;
  }

  /** Make the window (hidden), its session's permissions and the page's bridge. */
  create(): BrowserWindow {
    if (this.win) return this.win;
    const url = capsuleUrl(this.distDir);
    const ses = electronSession.fromPartition(CAPSULE_PARTITION);
    const own = (wc: Electron.WebContents | null) => !!wc && wc === this.win?.webContents && wc.getURL().split("#")[0] === url;
    ses.setPermissionRequestHandler((wc, permission, cb, details) => {
      const media = details as { mediaTypes?: string[] };
      cb(permission === "media" && own(wc) && (media.mediaTypes ?? []).every((m) => m === "audio"));
    });
    ses.setPermissionCheckHandler((wc, permission) => permission === "media" && own(wc));
    ses.setDevicePermissionHandler(() => false);

    const mac = process.platform === "darwin";
    const win = new BrowserWindow({
      width: this.size.width + MARGIN.x * 2,
      height: this.size.height + MARGIN.top + MARGIN.bottom,
      show: false,
      frame: false,
      transparent: !this.opts.shot,
      // A screenshot draws the capsule on the design's page ground (flow.css .as-desk) instead of the desktop.
      backgroundColor: this.opts.shot ? (nativeTheme.shouldUseDarkColors ? "#0B0B0C" : "#FAFAFA") : "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      ...(mac ? { type: "panel" as const } : process.platform === "win32" ? { type: "toolbar" as const } : {}),
      webPreferences: {
        preload: join(this.distDir, "capsule-preload.cjs"),
        partition: CAPSULE_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
        devTools: this.opts.devTools ?? false,
      },
    });
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-attach-webview", (e) => e.preventDefault());
    // Typing: losing focus to another app closes an empty box (as Spotlight does), keeps one with words.
    win.on("blur", () => {
      const v = this.view;
      if (v && v.phase === "typing" && !v.text.trim()) this.flow?.cancel();
    });
    void win.loadFile(join(this.distDir, "renderer", "capsule.html"));
    this.win = win;
    this.bridge(url);
    return win;
  }

  push(view: CapsuleView): void {
    this.view = view;
    this.win?.webContents.send(CAPSULE_IPC.view, view);
  }

  show(focus: boolean): void {
    const win = this.create();
    this.place();
    if (focus) {
      win.show();
      win.focus();
      win.webContents.focus();
    } else if (!win.isVisible()) win.showInactive();
  }

  hide(): void {
    this.win?.hide();
  }

  /** The microphones the page can see (labels need the microphone permission). */
  async devices(): Promise<MicDevice[] | null> {
    const win = this.create();
    if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once("did-finish-load", () => r(undefined)));
    const id = this.nextReq++;
    return new Promise((res) => {
      const t = setTimeout(() => {
        this.deviceWaiters.delete(id);
        res(null);
      }, 3_000);
      this.deviceWaiters.set(id, (d) => {
        clearTimeout(t);
        res(d);
      });
      win.webContents.send(CAPSULE_IPC.listDevices, id);
    });
  }

  destroy(): void {
    this.win?.destroy();
    this.win = null;
  }

  /** Bottom centre of the display the pointer is on, the window just big enough for the capsule and its shadow. */
  private place(): void {
    if (!this.win) return;
    if (this.opts.shot) {
      this.win.setBounds({ width: 880, height: 160 });
      this.win.center();
      return;
    }
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const wa = display.workArea;
    const width = Math.min(this.size.width, MAX_W, wa.width - 32) + MARGIN.x * 2;
    const height = this.size.height + MARGIN.top + MARGIN.bottom;
    const x = Math.round(wa.x + (wa.width - width) / 2);
    const y = Math.round(wa.y + wa.height - LIFT - this.size.height - MARGIN.top);
    this.win.setBounds({ x, y, width, height });
  }

  private bridge(url: string): void {
    const trusted = (e: IpcMainEvent) => !!this.win && e.sender === this.win.webContents && (e.senderFrame?.url ?? "").split("#")[0] === url;
    const on = (channel: string, fn: (e: IpcMainEvent, ...args: unknown[]) => void) =>
      ipcMain.on(channel, (e, ...args) => {
        if (trusted(e)) fn(e, ...args);
      });
    on(CAPSULE_IPC.ready, (e) => {
      if (this.view) e.sender.send(CAPSULE_IPC.view, this.view);
    });
    on(CAPSULE_IPC.frame, (_e, data) => {
      if (data instanceof Uint8Array && data.length > 0 && data.length <= 3_200) this.flow?.frame(data);
    });
    on(CAPSULE_IPC.level, (_e, v) => {
      if (typeof v === "number" && v >= 0 && v <= 1) this.flow?.level(v);
    });
    on(CAPSULE_IPC.submit, (_e, text) => {
      if (typeof text === "string" && text.length <= 20_000) void this.flow?.submit(text);
    });
    on(CAPSULE_IPC.cancel, () => this.flow?.cancel());
    on(CAPSULE_IPC.typing, () => this.flow?.openTyping(this.view?.text ?? "", "asked"));
    on(CAPSULE_IPC.micError, (_e, kind) => this.flow?.micFailed(kind === "denied" ? "denied" : "missing"));
    on(CAPSULE_IPC.copy, (_e, text) => {
      if (typeof text === "string" && text.length <= 20_000) clipboard.writeText(text);
    });
    on(CAPSULE_IPC.size, (_e, w, h) => {
      if (typeof w !== "number" || typeof h !== "number" || !(w > 0 && w < 2000 && h > 0 && h < 400)) return;
      const next = { width: Math.ceil(w), height: Math.ceil(h) };
      if (next.width === this.size.width && next.height === this.size.height) return;
      this.size = next;
      if (this.win?.isVisible()) this.place();
    });
    on(CAPSULE_IPC.devices, (_e, id, list) => {
      const waiter = typeof id === "number" ? this.deviceWaiters.get(id) : undefined;
      if (!waiter) return;
      this.deviceWaiters.delete(id as number);
      const ok = Array.isArray(list) ? list.filter((d): d is MicDevice => !!d && typeof d.deviceId === "string" && typeof d.label === "string").slice(0, 32) : null;
      waiter(ok);
    });
    on(CAPSULE_IPC.rendered, () => this.onRendered?.());
  }

  /** The screenshot dev mode waits for the page to draw a state. */
  onRendered: (() => void) | null = null;
}
