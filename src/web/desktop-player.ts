import { KIND_PICTURE, KIND_VIDEO, type HostMessage, type Quality, type ViewerMessage, codecFromAnnexB, decodeFrame } from "../space/desktop/protocol.ts";
import { clipText, mapKeyCode } from "./desktop-rules.ts";

/**
 * The desktop viewer without React (docs/desktop.md#the-viewer): one socket, one canvas.
 *
 * Video frames go to a WebCodecs `VideoDecoder` (Annex B, so no `description`; the codec string read
 * from the stream's own SPS), pictures to `createImageBitmap`; either is drawn to the canvas as it
 * comes and never queued. Every frame is acknowledged once it is drawn (or dropped), which is what
 * paces the host. A decoder that errs or falls behind drops to the next keyframe and asks for one.
 *
 * Input: pointer positions as fractions of the canvas, the wheel, and keys while the canvas has focus.
 * The scale is the page's business (CSS on the canvas): the canvas's box is the drawn picture, so
 * fractions of its bounding rect are right at any size. Input stops when the host is view-only or
 * the viewer asked for it locally (`setViewOnly`).
 */

export type PlayerInfo = {
  state: "connecting" | "open" | "closed";
  mode?: "video" | "pictures";
  modes: ("video" | "pictures")[];
  width?: number;
  height?: number;
  encoder?: string | null;
  input: boolean;
  fps?: number;
  kbps?: number;
  delayMs?: number | null;
  /** The bitrate the host aims at, when it says. */
  targetKbps?: number;
  /** Pictures drawn per second here, measured between the host's stats: what the viewer actually gets. */
  drawnFps?: number;
  /** The screen's own size before the host scaled it, when it says. */
  sourceWidth?: number;
  sourceHeight?: number;
  quality?: Quality;
  /** The path the host sees the session on: its own panel, or a channel through the hub. */
  path?: "local" | "channel";
  /** The host unlocked its screen to open this session. */
  unlocked?: boolean;
  /** Set once the first picture is on the canvas. */
  drawn?: boolean;
  /** The size of the last picture drawn (may differ from `width`/`height` after a mode change). */
  frameWidth?: number;
  frameHeight?: number;
  /** Why it closed, or an error the host sent. */
  note?: string;
  /** The host said why it ended the session (a `closed` or `error` message): an answer, not a dropped path. */
  answered?: boolean;
  /** The viewer closed it (`close()`): not a drop. */
  left?: boolean;
};

const MAX_DECODE_QUEUE = 4;

const hidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";

export const canDecodeVideo = (): boolean => typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder === "function";

export class DesktopPlayer {
  info: PlayerInfo = { state: "connecting", modes: [], input: false };
  private decoder: VideoDecoder | undefined;
  private codec = "";
  private needKey = true;
  private ctx: CanvasRenderingContext2D | null;
  private moveQueued: { x: number; y: number; buttons: number } | undefined;
  private raf = 0;
  private keysDown = new Set<string>();
  private lastAck = 0;
  private detach: (() => void)[] = [];
  private viewOnly = false;
  private metaAsCtrl = false;
  private drawn = 0;
  private drawnSince = 0;

  constructor(
    private readonly ws: WebSocket,
    private readonly canvas: HTMLCanvasElement,
    private readonly onInfo: (info: PlayerInfo) => void,
    opts: { viewOnly?: boolean; metaAsCtrl?: boolean } = {},
  ) {
    this.viewOnly = opts.viewOnly === true;
    this.metaAsCtrl = opts.metaAsCtrl === true;
    this.ctx = canvas.getContext("2d", { alpha: false });
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      this.update({ state: "open" });
      // A page opened in the background says so at once: the host starts at its background rate.
      if (hidden()) this.send({ type: "visible", visible: false });
    };
    ws.onmessage = (e) => (typeof e.data === "string" ? this.control(e.data) : this.frame(e.data as ArrayBuffer));
    ws.onclose = (e) => {
      this.update({ state: "closed", ...(e.reason && !this.info.note ? { note: e.reason } : {}) });
      this.dispose();
    };
    this.listen();
  }

  send(m: ViewerMessage): void {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  setMode(mode: "video" | "pictures"): void {
    this.send({ type: "mode", mode });
  }

  /** Press and release keys the browser keeps to itself (the Super key, Ctrl+Alt+Delete…), as given: no ⌘ mapping. */
  combo(codes: string[]): void {
    if (!this.usable()) return;
    for (const code of codes) this.send({ type: "key", code, key: "", down: true });
    for (const code of [...codes].reverse()) this.send({ type: "key", code, key: "", down: false });
  }

  /** Stop or resume sending input, on the viewer's side only; keys held are let go first. */
  setViewOnly(on: boolean): void {
    if (on) this.releaseKeys();
    this.viewOnly = on;
  }

  /** Send the Command keys as the Control keys (a Mac viewer on a Linux or Windows host). */
  setMetaAsCtrl(on: boolean): void {
    this.releaseKeys();
    this.metaAsCtrl = on;
  }

  /** Have the host type text (the clipboard's); false when input is off. Cut at the host's limit. */
  typeText(text: string): { sent: boolean; cut: boolean } {
    const c = clipText(text);
    if (!this.usable() || !c.text) return { sent: false, cut: false };
    this.send({ type: "text", text: c.text });
    return { sent: true, cut: c.cut };
  }

  /** Lock the host's screen; the host ends the session (`locked by the viewer`). */
  lock(): boolean {
    if (!this.usable()) return false;
    this.send({ type: "lock" });
    return true;
  }

  /** Whether input reaches the host now. */
  usable(): boolean {
    return this.info.input && !this.viewOnly && this.ws.readyState === 1;
  }

  /** Leave on purpose: `bye` first, so the host locks a screen it unlocked at once instead of waiting for a reconnection. */
  close(): void {
    this.info = { ...this.info, left: true };
    this.send({ type: "bye" });
    try {
      this.ws.close(1000, "closed");
    } catch {
      /* already closed */
    }
    this.dispose();
  }

  private dispose(): void {
    for (const off of this.detach) off();
    this.detach = [];
    cancelAnimationFrame(this.raf);
    try {
      if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    } catch {
      /* closed */
    }
    this.decoder = undefined;
  }

  private update(patch: Partial<PlayerInfo>): void {
    this.info = { ...this.info, ...patch };
    this.onInfo(this.info);
  }

  private control(text: string): void {
    let m: HostMessage;
    try {
      m = JSON.parse(text) as HostMessage;
    } catch {
      return;
    }
    if (m.type === "ready") {
      this.update({
        mode: m.mode,
        modes: m.modes,
        width: m.width,
        height: m.height,
        encoder: m.encoder,
        input: m.input,
        ...(m.quality ? { quality: m.quality } : {}),
        ...(m.path ? { path: m.path } : {}),
        ...(m.unlocked !== undefined ? { unlocked: m.unlocked } : {}),
        ...(m.sourceWidth && m.sourceHeight ? { sourceWidth: m.sourceWidth, sourceHeight: m.sourceHeight } : {}),
      });
      // A browser that cannot decode video watches pictures.
      if (m.mode === "video" && !canDecodeVideo() && m.modes.includes("pictures")) this.setMode("pictures");
    } else if (m.type === "mode") {
      this.needKey = true;
      this.update({ mode: m.mode });
    } else if (m.type === "stats") {
      const now = performance.now();
      const drawnFps = this.drawnSince ? Math.round((this.drawn * 1000) / Math.max(1, now - this.drawnSince)) : undefined;
      this.drawn = 0;
      this.drawnSince = now;
      this.update({ fps: m.fps, kbps: m.kbps, delayMs: m.delayMs, ...(typeof m.targetKbps === "number" ? { targetKbps: m.targetKbps } : {}), ...(drawnFps !== undefined ? { drawnFps } : {}) });
    } else if (m.type === "closed") this.update({ note: m.reason, answered: true });
    else if (m.type === "error") this.update({ note: m.error, answered: true });
  }

  private ack(num: number, bytes: number): void {
    if (num <= this.lastAck) return;
    this.lastAck = num;
    this.send({ type: "ack", num, bytes });
  }

  private frame(buf: ArrayBuffer): void {
    const f = decodeFrame(buf);
    if (!f) return;
    if (f.kind === KIND_PICTURE) {
      void createImageBitmap(new Blob([f.data as BlobPart], { type: "image/jpeg" }))
        .then((bmp) => {
          this.draw(bmp, bmp.width, bmp.height);
          bmp.close();
        })
        .catch(() => {})
        .finally(() => this.ack(f.num, f.data.byteLength));
      return;
    }
    if (f.kind !== KIND_VIDEO || !canDecodeVideo()) {
      this.ack(f.num, f.data.byteLength);
      return;
    }
    if (this.needKey && !f.key) {
      this.ack(f.num, f.data.byteLength);
      return;
    }
    if (f.key) {
      const codec = codecFromAnnexB(f.data) ?? "avc1.42E01F";
      if (!this.decoder || this.decoder.state === "closed" || codec !== this.codec) this.configure(codec);
    }
    const d = this.decoder;
    if (!d || d.state !== "configured") {
      this.ack(f.num, f.data.byteLength);
      return;
    }
    if (d.decodeQueueSize > MAX_DECODE_QUEUE) {
      // Behind: drop what is queued, wait for a keyframe, ask for one.
      this.reset();
      this.ack(f.num, f.data.byteLength);
      return;
    }
    this.needKey = false;
    try {
      // The frame number rides as the timestamp, so the output knows what to acknowledge.
      d.decode(new EncodedVideoChunk({ type: f.key ? "key" : "delta", timestamp: f.num, data: f.data }));
    } catch {
      this.reset();
      this.ack(f.num, f.data.byteLength);
    }
  }

  private configure(codec: string): void {
    try {
      if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    } catch {
      /* closed */
    }
    this.codec = codec;
    const d = new VideoDecoder({
      output: (frame) => {
        this.draw(frame, frame.displayWidth, frame.displayHeight);
        const num = frame.timestamp;
        frame.close();
        this.ack(num, 0);
      },
      error: () => this.reset(),
    });
    d.configure({ codec, optimizeForLatency: true, hardwareAcceleration: "no-preference" });
    this.decoder = d;
  }

  private reset(): void {
    this.needKey = true;
    try {
      if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    } catch {
      /* closed */
    }
    this.decoder = undefined;
    this.send({ type: "keyframe" });
  }

  private draw(src: CanvasImageSource, w: number, h: number): void {
    if (!this.ctx) return;
    const resized = this.canvas.width !== w || this.canvas.height !== h;
    if (resized) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.drawImage(src, 0, 0, w, h);
    this.drawn++;
    if (resized || !this.info.drawn) this.update({ drawn: true, frameWidth: w, frameHeight: h });
  }

  // ---------------------------------------------------------------- input

  private point(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: r.width ? (e.clientX - r.left) / r.width : 0, y: r.height ? (e.clientY - r.top) / r.height : 0 };
  }

  private listen(): void {
    const c = this.canvas;
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      c.addEventListener(type, fn as EventListener, opts);
      this.detach.push(() => c.removeEventListener(type, fn as EventListener, opts));
    };
    const usable = () => this.usable();

    on("pointermove", (e) => {
      if (!usable()) return;
      // Coalesced to one message per animation frame.
      this.moveQueued = { ...this.point(e), buttons: e.buttons };
      if (!this.raf)
        this.raf = requestAnimationFrame(() => {
          this.raf = 0;
          if (this.moveQueued) this.send({ type: "pointer", ...this.moveQueued });
          this.moveQueued = undefined;
        });
    });
    const button = (e: PointerEvent) => {
      if (!usable()) return;
      e.preventDefault();
      c.focus();
      if (e.type === "pointerdown") c.setPointerCapture?.(e.pointerId);
      this.moveQueued = undefined;
      this.send({ type: "pointer", ...this.point(e), buttons: e.buttons });
    };
    on("pointerdown", button);
    on("pointerup", button);
    on("contextmenu", (e) => e.preventDefault());
    on(
      "wheel",
      (e) => {
        if (!usable()) return;
        e.preventDefault();
        const scale = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
        this.send({ type: "wheel", dx: e.deltaX * scale, dy: e.deltaY * scale });
      },
      { passive: false },
    );
    const key = (e: KeyboardEvent) => {
      if (!usable()) return;
      e.preventDefault();
      const down = e.type === "keydown";
      const code = mapKeyCode(e.code, this.metaAsCtrl);
      if (down) this.keysDown.add(code);
      else this.keysDown.delete(code);
      this.send({ type: "key", code, key: e.key.length === 1 ? e.key : "", down });
      // A Mac browser sends no keyup for a key released while ⌘ is down: ⌘C as Ctrl+C would leave C
      // held on the machine. Letting go of ⌘ lets go of everything.
      if (!down && this.metaAsCtrl && (e.code === "MetaLeft" || e.code === "MetaRight")) this.releaseKeys();
    };
    on("keydown", key);
    on("keyup", key);
    // Leaving the canvas with a key held would leave it pressed on the machine.
    on("blur", () => this.releaseKeys());
    // A hidden page (a background tab, a minimised window) needs no full-rate video; the host slows down
    // and comes back with a fresh picture when it shows again.
    const onVisibility = () => this.send({ type: "visible", visible: !hidden() });
    // The page going away is a deliberate leave too (best effort: the socket may already be gone).
    const onPageHide = () => this.close();
    if (typeof document === "undefined" || typeof window === "undefined") return;
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    this.detach.push(() => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    });
  }

  private releaseKeys(): void {
    for (const code of this.keysDown) this.send({ type: "key", code, key: "", down: false });
    this.keysDown.clear();
  }
}
