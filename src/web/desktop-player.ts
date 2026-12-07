import { KIND_PICTURE, KIND_VIDEO, type HostMessage, type ViewerMessage, codecFromAnnexB, decodeFrame } from "../space/desktop/protocol.ts";

/**
 * The desktop viewer without React (docs/desktop.md#the-viewer): one socket, one canvas.
 *
 * Video frames go to a WebCodecs `VideoDecoder` (Annex B, so no `description`; the codec string read
 * from the stream's own SPS), pictures to `createImageBitmap`; either is drawn to the canvas as it
 * comes and never queued. Every frame is acknowledged once it is drawn (or dropped), which is what
 * paces the host. A decoder that errs or falls behind drops to the next keyframe and asks for one.
 *
 * Input: pointer positions as fractions of the canvas, the wheel, and keys while the canvas has focus.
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
  /** Why it closed, or an error the host sent. */
  note?: string;
};

const MAX_DECODE_QUEUE = 4;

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

  constructor(
    private readonly ws: WebSocket,
    private readonly canvas: HTMLCanvasElement,
    private readonly onInfo: (info: PlayerInfo) => void,
  ) {
    this.ctx = canvas.getContext("2d", { alpha: false });
    ws.binaryType = "arraybuffer";
    ws.onopen = () => this.update({ state: "open" });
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

  /** Press and release keys the browser keeps to itself (the Super key, Ctrl+Alt+Delete…). */
  combo(codes: string[]): void {
    for (const code of codes) this.send({ type: "key", code, key: "", down: true });
    for (const code of [...codes].reverse()) this.send({ type: "key", code, key: "", down: false });
  }

  close(): void {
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
      this.update({ mode: m.mode, modes: m.modes, width: m.width, height: m.height, encoder: m.encoder, input: m.input });
      // A browser that cannot decode video watches pictures.
      if (m.mode === "video" && !canDecodeVideo() && m.modes.includes("pictures")) this.setMode("pictures");
    } else if (m.type === "mode") {
      this.needKey = true;
      this.update({ mode: m.mode });
    } else if (m.type === "stats") this.update({ fps: m.fps, kbps: m.kbps, delayMs: m.delayMs });
    else if (m.type === "closed") this.update({ note: m.reason });
    else if (m.type === "error") this.update({ note: m.error });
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
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.drawImage(src, 0, 0, w, h);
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
    const usable = () => this.info.input && this.ws.readyState === 1;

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
      if (down) this.keysDown.add(e.code);
      else this.keysDown.delete(e.code);
      this.send({ type: "key", code: e.code, key: e.key.length === 1 ? e.key : "", down });
    };
    on("keydown", key);
    on("keyup", key);
    // Leaving the canvas with a key held would leave it pressed on the machine.
    on("blur", () => {
      for (const code of this.keysDown) this.send({ type: "key", code, key: "", down: false });
      this.keysDown.clear();
    });
  }
}
