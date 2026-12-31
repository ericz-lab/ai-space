import { KIND_PICTURE, KIND_VIDEO, type HostMessage, type Quality, Reassembler, type SourceRef, type ViewerMessage, codecFromAnnexB, decodeFrame } from "../../space/desktop/protocol.ts";
import { type CursorShape, clipText, cursorBox, mapKeyCode } from "./desktop-rules.ts";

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
 *
 * The UDP path (docs/desktop.md#the-udp-path): when the host offers it, the player opens a WebRTC data
 * channel to the host (ordered, each message given up after UDP_LIFETIME_MS), offers it on the socket and
 * takes the host's answer. The host says with `via` which path carries the frames; frames come in chunks on
 * the channel, and a frame that never arrived whole on it is a broken chain for video (a keyframe is asked
 * for). Acknowledgements go back on the path the frames came on. The socket stays the fallback: the host
 * moves the frames back to it by itself, and a frame older than the last one drawn is dropped. Cursor
 * messages stay on the socket.
 *
 * The cursor (docs/desktop.md#the-cursor): a host whose `ready` says `cursor` is asked to leave the
 * pointer out of the picture and send its shape and position. The shape becomes the canvas's CSS cursor
 * (`info.shape`, drawn by the page at the viewer's own pointer, without a round trip); the host's
 * position moves `cursorEl` (an image over the canvas) when the viewer is not steering: view only, the
 * pointer outside the canvas, or the host's pointer moved by someone else since the viewer last moved.
 *
 * Sources (docs/desktop.md#sources): the host's list and the current source are kept in `info`; a
 * switch changes the picture's size, so the next keyframe sets the decoder up afresh and the canvas
 * takes the new size when it draws.
 */

export type SourcesList = Extract<HostMessage, { type: "sources" }>;
/** Something the host did by itself that the window says in a passing chip; `n` tells one from the next. */
export type Notice = { kind: "source" | "mode"; reason: string; n: number };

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
  /** The part of the last second the host held its encoder back, 0 to 1. */
  held?: number;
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
  /** What the session captures, when the host offers sources. */
  source?: SourceRef;
  /** The host's last list of sources, and when it came (performance.now()). */
  sources?: SourcesList;
  sourcesAt?: number;
  /** The host's last switch or mode change made by itself, with its reason. */
  notice?: Notice;
  /** The host said why it ended the session (a `closed` or `error` message): an answer, not a dropped path. */
  answered?: boolean;
  /** The viewer closed it (`close()`): not a drop. */
  left?: boolean;
  /** What carries the frames: the socket, or the UDP path; `viaReason` why the UDP path is not used. */
  via?: "ws" | "udp";
  viaReason?: string;
  /** The UDP path's pair of addresses, once connected ("192.168.1.9:53120 ⇄ 192.168.1.5:61234"). */
  udpRoute?: string;
  /** The host leaves the pointer out of the picture and sends its shape and position. */
  cursor?: boolean;
  /** The host's pointer shape now, once it sent one. */
  shape?: CursorShape;
};

/** How long the data channel keeps trying to deliver a message before giving it up. */
const UDP_LIFETIME_MS = 300;
/** How long the player waits for its own candidates before it offers what it has. */
const GATHER_MS = 1500;

/** A position the host reports less than this after the viewer's own pointer message is taken as old news. */
const STALE_AFTER_LOCAL_MS = 250;

const MAX_DECODE_QUEUE = 4;

/** A keyframe asked for and not here after this long was lost on the way: ask again. */
const KEY_AGAIN_MS = 1000;

/** Input moves to the direct channel this long after the last key or press on the socket, which may still be on its way. */
const INPUT_SETTLE_MS = 1500;
const isInput = (m: ViewerMessage): boolean => m.type === "pointer" || m.type === "wheel" || m.type === "key" || m.type === "keys" || m.type === "text";

const hidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";

export const canDecodeVideo = (): boolean => typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder === "function";

export class DesktopPlayer {
  info: PlayerInfo = { state: "connecting", modes: [], input: false };
  private decoder: VideoDecoder | undefined;
  private codec = "";
  /** Since when a keyframe is waited for, or last asked for. */
  private keyWaitSince: number | undefined;
  private needKey = true;
  private ctx: CanvasRenderingContext2D | null;
  private moveQueued: { x: number; y: number; buttons: number } | undefined;
  private raf = 0;
  private keysDown = new Set<string>();
  private lastAck = 0;
  private detach: (() => void)[] = [];
  private viewOnly = false;
  private metaAsCtrl = false;
  private readonly macViewer: boolean;
  private drawn = 0;
  private drawnSince = 0;
  /** The source changed: the next keyframe sets the decoder up afresh, whatever its codec string. */
  private reconfigure = false;
  private notices = 0;
  private pc: RTCPeerConnection | undefined;
  private dc: RTCDataChannel | undefined;
  /** The reliable channel for input beside the frames' one, where the host takes it. */
  private inputDc: RTCDataChannel | undefined;
  /** Input goes on `inputDc` from now on. */
  private inputDirect = false;
  /** When a key or a button last went on the socket, and whether a button is down. */
  private socketInputAt = Number.NEGATIVE_INFINITY;
  private buttonsDown = 0;
  /** The host takes `keys`: key events that belong together, in one message. */
  private groups = false;
  private chunks = new Reassembler();
  /** The newest frame number seen on either path: an older one (still on its way on the path left) is dropped. */
  private newest = 0;
  /** Cursor images by the host's id: each comes once. */
  private shapes = new Map<string, { url: string; imageWidth: number; imageHeight: number }>();
  /** Where the host's pointer is: reported by the host, or put there by this viewer (`own`). */
  private hostAt: { x: number; y: number; at: number; own: boolean } | undefined;
  /** When this viewer last moved the host's pointer, and whether its own pointer is over the canvas. */
  private localAt = 0;
  private inside = false;
  private readonly cursorEl: HTMLImageElement | null;

  constructor(
    private readonly ws: WebSocket,
    private readonly canvas: HTMLCanvasElement,
    private readonly onInfo: (info: PlayerInfo) => void,
    opts: { viewOnly?: boolean; metaAsCtrl?: boolean; macViewer?: boolean; cursorEl?: HTMLImageElement | null } = {},
  ) {
    this.viewOnly = opts.viewOnly === true;
    this.metaAsCtrl = opts.metaAsCtrl === true;
    this.macViewer = opts.macViewer === true;
    this.cursorEl = opts.cursorEl ?? null;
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
    if (isInput(m) && this.sendDirect(m)) return;
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  /**
   * Input on the direct channel, past the hub. The move off the socket waits until nothing is held and
   * no key went on the socket lately, so a release cannot overtake its press.
   */
  private sendDirect(m: ViewerMessage): boolean {
    const now = performance.now();
    if (this.inputDc?.readyState !== "open" || this.info.via !== "udp") this.inputDirect = false;
    else if (!this.inputDirect && !this.held(m) && now - this.socketInputAt > INPUT_SETTLE_MS) this.inputDirect = true;
    if (m.type === "pointer") this.buttonsDown = m.buttons;
    if (this.inputDirect) {
      try {
        this.inputDc?.send(JSON.stringify(m));
        return true;
      } catch {
        this.inputDirect = false;
      }
    }
    if (m.type !== "pointer" || m.buttons) this.socketInputAt = now;
    return false;
  }

  /** Whether a key or a button was already down before `m`. */
  private held(m: ViewerMessage): boolean {
    const keys = m.type === "key" && m.down ? this.keysDown.size - (this.keysDown.has(m.code) ? 1 : 0) : this.keysDown.size;
    return this.buttonsDown !== 0 || keys > 0 || (m.type === "key" && !m.down);
  }

  setMode(mode: "video" | "pictures"): void {
    this.send({ type: "mode", mode });
  }

  /** Ask the host for its displays and windows (`info.sources` when they come). */
  askSources(): void {
    this.send({ type: "sources" });
  }

  /** Watch another display or one window; `info.source` follows when the host has switched. */
  pickSource(ref: SourceRef): void {
    this.send(ref.window !== undefined ? { type: "source", window: ref.window } : { type: "source", display: ref.display });
  }

  /** Press and release keys the browser keeps to itself (the Super key, Ctrl+Alt+Delete…), as given: no ⌘ mapping. */
  combo(codes: string[]): void {
    if (!this.usable()) return;
    const keys = [...codes.map((code) => ({ code, key: "", down: true })), ...[...codes].reverse().map((code) => ({ code, key: "", down: false }))];
    if (this.groups) this.send({ type: "keys", keys });
    else for (const k of keys) this.send({ type: "key", ...k });
  }

  /** Stop or resume sending input, on the viewer's side only; keys and buttons held are let go first. */
  setViewOnly(on: boolean): void {
    if (on) {
      this.releaseKeys();
      this.releaseButtons();
    }
    this.viewOnly = on;
    this.placeCursor();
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
    try {
      this.pc?.close();
    } catch {
      /* closed */
    }
    this.pc = undefined;
    this.dc = undefined;
    this.inputDc = undefined;
    if (this.cursorEl) this.cursorEl.style.display = "none";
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
        ...(typeof m.window === "number" ? { source: { window: m.window } } : typeof m.display === "number" ? { source: { display: m.display } } : {}),
      });
      this.update({ via: "ws" });
      this.groups = m.keys === true;
      if (m.udp) void this.offerUdp(m.udp.iceServers, m.udp.input === true);
      // The host can leave its pointer out of the picture: this viewer draws it.
      if (m.cursor === true) {
        this.update({ cursor: true });
        this.send({ type: "cursor", local: true });
      }
      // A browser that cannot decode video watches pictures.
      if (m.mode === "video" && !canDecodeVideo() && m.modes.includes("pictures")) this.setMode("pictures");
    } else if (m.type === "mode") {
      this.needKey = true;
      this.update({ mode: m.mode, ...(m.reason ? { notice: { kind: "mode", reason: m.reason, n: ++this.notices } } : {}) });
    } else if (m.type === "source") {
      // A new size: what is still in flight of the old source is dropped, the keyframe that follows
      // reconfigures the decoder, and the canvas takes the new size when it draws.
      this.needKey = true;
      this.reconfigure = true;
      this.update({
        source: typeof m.window === "number" ? { window: m.window } : { display: m.display! },
        width: m.width,
        height: m.height,
        ...(m.sourceWidth && m.sourceHeight ? { sourceWidth: m.sourceWidth, sourceHeight: m.sourceHeight } : {}),
        ...(m.reason ? { notice: { kind: "source", reason: m.reason, n: ++this.notices } } : {}),
      });
    } else if (m.type === "rtc") {
      this.pc?.setRemoteDescription({ type: "answer", sdp: m.sdp }).catch(() => {});
    } else if (m.type === "via") {
      // The host moved the frames: video restarts from the keyframe the host sends next.
      if (m.via === "udp") void this.readRoute();
      this.update({ via: m.via, viaReason: m.reason, ...(m.via === "ws" ? { udpRoute: undefined } : {}) });
    } else if (m.type === "sources") {
      this.update({ sources: m, sourcesAt: performance.now() });
    } else if (m.type === "cursor") {
      if (m.image && m.imageWidth && m.imageHeight && !this.shapes.has(m.id)) this.shapes.set(m.id, { url: `data:image/png;base64,${m.image}`, imageWidth: m.imageWidth, imageHeight: m.imageHeight });
      const img = this.shapes.get(m.id);
      if (!img) return;
      this.update({ shape: { ...img, width: m.width, height: m.height, hotX: m.hotX, hotY: m.hotY } });
      this.placeCursor();
    } else if (m.type === "cursorAt") {
      this.hostAt = { x: m.x, y: m.y, at: performance.now(), own: false };
      this.placeCursor();
    } else if (m.type === "stats") {
      const now = performance.now();
      const drawnFps = this.drawnSince ? Math.round((this.drawn * 1000) / Math.max(1, now - this.drawnSince)) : undefined;
      this.drawn = 0;
      this.drawnSince = now;
      this.update({ fps: m.fps, kbps: m.kbps, delayMs: m.delayMs, held: m.held, ...(typeof m.targetKbps === "number" ? { targetKbps: m.targetKbps } : {}), ...(drawnFps !== undefined ? { drawnFps } : {}) });
    } else if (m.type === "closed") this.update({ note: m.reason, answered: true });
    else if (m.type === "error") this.update({ note: m.error, answered: true });
  }

  private ack(num: number, bytes: number): void {
    if (num <= this.lastAck) return;
    this.lastAck = num;
    const m: ViewerMessage = { type: "ack", num, bytes };
    // On the path the frames come on, so the delay it measures is that path's.
    if (this.info.via === "udp" && this.dc?.readyState === "open") {
      try {
        this.dc.send(JSON.stringify(m));
        return;
      } catch {
        /* the socket instead */
      }
    }
    this.send(m);
  }

  /**
   * Offer the host a data channel; the host's answer (`rtc`) completes it. Whatever fails here leaves
   * the session on the socket, where it already is.
   */
  private async offerUdp(iceServers: RTCIceServer[], input: boolean): Promise<void> {
    if (typeof RTCPeerConnection !== "function" || this.pc) return;
    try {
      const pc = new RTCPeerConnection({ iceServers });
      this.pc = pc;
      const dc = pc.createDataChannel("desktop", { ordered: true, maxPacketLifeTime: UDP_LIFETIME_MS });
      dc.binaryType = "arraybuffer";
      dc.onmessage = (e) => {
        if (typeof e.data === "string") return;
        const r = this.chunks.push(new Uint8Array(e.data as ArrayBuffer));
        // A video frame that never arrived whole broke the chain: wait for a keyframe and ask for one.
        if (r.lost && this.info.mode === "video" && !this.needKey) this.reset();
        if (r.frame) this.frame(r.frame);
      };
      this.dc = dc;
      if (input) this.inputDc = pc.createDataChannel("input", { ordered: true });
      await pc.setLocalDescription(await pc.createOffer());
      if (pc.iceGatheringState !== "complete")
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, GATHER_MS);
          pc.addEventListener("icegatheringstatechange", () => {
            if (pc.iceGatheringState === "complete") {
              clearTimeout(t);
              resolve();
            }
          });
        });
      if (this.pc !== pc || !pc.localDescription) return;
      this.send({ type: "rtc", sdp: pc.localDescription.sdp });
    } catch {
      this.pc?.close();
      this.pc = undefined;
      this.dc = undefined;
      this.inputDc = undefined;
    }
  }

  /** The addresses the UDP path uses, from the browser's own statistics, for the connection info. */
  private async readRoute(): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    try {
      const stats = await pc.getStats();
      let route: string | undefined;
      stats.forEach((r: { type: string; selected?: boolean; nominated?: boolean; state?: string; localCandidateId?: string; remoteCandidateId?: string }) => {
        if (r.type !== "candidate-pair" || route || !(r.selected || (r.nominated && r.state === "succeeded"))) return;
        const at = (id?: string) => {
          const c = id ? (stats.get(id) as { address?: string; ip?: string; port?: number; candidateType?: string } | undefined) : undefined;
          return c ? `${c.address ?? c.ip ?? "?"}:${c.port ?? "?"}${c.candidateType && c.candidateType !== "host" ? ` (${c.candidateType})` : ""}` : "?";
        };
        route = `${at(r.localCandidateId)} ⇄ ${at(r.remoteCandidateId)}`;
      });
      if (route && this.pc === pc) this.update({ udpRoute: route });
    } catch {
      /* no statistics: the path is still said */
    }
  }

  private frame(buf: ArrayBuffer | Uint8Array): void {
    const f = decodeFrame(buf);
    if (!f) return;
    // A frame older than the newest seen was still on its way on the path the host left.
    if (f.num <= this.newest) return;
    this.newest = f.num;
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
      this.keyWaitSince ??= performance.now();
      if (performance.now() - this.keyWaitSince > KEY_AGAIN_MS) this.askKey();
      this.ack(f.num, f.data.byteLength);
      return;
    }
    if (f.key) {
      const codec = codecFromAnnexB(f.data) ?? "avc1.42E01F";
      if (!this.decoder || this.decoder.state === "closed" || codec !== this.codec || this.reconfigure) this.configure(codec);
      this.reconfigure = false;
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
    this.keyWaitSince = undefined;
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
    this.askKey();
  }

  private askKey(): void {
    this.keyWaitSince = performance.now();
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
    if (resized || !this.info.drawn) {
      this.update({ drawn: true, frameWidth: w, frameHeight: h });
      this.placeCursor();
    }
  }

  /**
   * The host's pointer drawn over the canvas at the host's position, when the viewer is not the one
   * steering it: view only, its own pointer outside the canvas, or someone at the host moved it since.
   * While the viewer steers, the canvas's CSS cursor is the pointer and this image stays hidden.
   */
  private placeCursor(): void {
    const el = this.cursorEl;
    if (!el) return;
    const s = this.info.shape;
    const at = this.hostAt;
    const stage = this.canvas.parentElement;
    const steering = this.usable() && this.inside && (!at || at.own || at.at < this.localAt + STALE_AFTER_LOCAL_MS);
    if (!s || !at || !stage || !this.info.drawn || !this.info.width || steering || at.x < 0 || at.x > 1 || at.y < 0 || at.y > 1) {
      el.style.display = "none";
      return;
    }
    const r = this.canvas.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const b = cursorBox(s, r.width / this.info.width);
    if (el.getAttribute("src") !== s.url) el.setAttribute("src", s.url);
    el.style.width = `${b.w}px`;
    el.style.height = `${b.h}px`;
    // In the stage's scrolled content, so it scrolls with the picture at 1:1.
    const left = r.left - sr.left - stage.clientLeft + stage.scrollLeft + at.x * r.width - b.hotX;
    const top = r.top - sr.top - stage.clientTop + stage.scrollTop + at.y * r.height - b.hotY;
    el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    el.style.display = "block";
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

    // Where the viewer put the host's pointer: the host does not report it back.
    const moved = (p: { x: number; y: number }) => {
      this.localAt = performance.now();
      this.hostAt = { ...p, at: this.localAt, own: true };
    };
    on("pointerenter", () => {
      this.inside = true;
      this.placeCursor();
    });
    on("pointerleave", () => {
      this.inside = false;
      this.placeCursor();
    });
    on("pointermove", (e) => {
      if (!this.inside) {
        this.inside = true;
        this.placeCursor();
      }
      if (!usable()) return;
      // Coalesced to one message per animation frame.
      this.moveQueued = { ...this.point(e), buttons: e.buttons };
      if (!this.raf)
        this.raf = requestAnimationFrame(() => {
          this.raf = 0;
          if (this.moveQueued) {
            this.send({ type: "pointer", ...this.moveQueued });
            moved(this.moveQueued);
            this.placeCursor();
          }
          this.moveQueued = undefined;
        });
    });
    const button = (e: PointerEvent) => {
      if (!usable()) return;
      e.preventDefault();
      c.focus();
      if (e.type === "pointerdown") c.setPointerCapture?.(e.pointerId);
      this.moveQueued = undefined;
      const p = this.point(e);
      this.send({ type: "pointer", ...p, buttons: e.buttons });
      moved(p);
      this.placeCursor();
    };
    on("pointerdown", button);
    on("pointerup", button);
    // The system took the touch over (an edge swipe, a call): no pointerup comes, and the event has no place of its own.
    on("pointercancel", () => this.releaseButtons());
    on("lostpointercapture", () => this.releaseButtons());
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
      // A Mac browser reports Caps Lock once per press, "down" for on and "up" for off: the lock's state is what counts.
      const caps = code === "CapsLock" && this.macViewer ? { caps: e.getModifierState("CapsLock") } : {};
      if (down) this.keysDown.add(code);
      else this.keysDown.delete(code);
      this.send({ type: "key", code, key: e.key.length === 1 ? e.key : "", down, ...(down ? { repeats: true } : {}), ...caps });
      // A Mac browser sends no keyup for a key released while ⌘ is down, whatever ⌘ is sent as: ⌘C would
      // leave C held on the machine. Letting go of ⌘ lets go of every key but the other modifiers, whose
      // keyup does come (⇧ kept down between two ⌘Z).
      if (!down && (e.code === "MetaLeft" || e.code === "MetaRight")) this.releaseKeys(true);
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
    // A new scale or window size moves the picture under the host's pointer.
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => this.placeCursor());
      ro.observe(c);
      this.detach.push(() => ro.disconnect());
    }
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    this.detach.push(() => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    });
  }

  /** Lets go of the buttons held on the machine, where its pointer was put last. */
  private releaseButtons(): void {
    const at = this.moveQueued ?? this.hostAt;
    this.moveQueued = undefined;
    if (!this.buttonsDown || !at) return;
    this.send({ type: "pointer", x: at.x, y: at.y, buttons: 0 });
  }

  private releaseKeys(keepModifiers = false): void {
    for (const code of this.keysDown) {
      if (keepModifiers && /^(Shift|Control|Alt|Meta)(Left|Right)$/.test(code)) continue;
      this.send({ type: "key", code, key: "", down: false });
      this.keysDown.delete(code);
    }
  }
}
