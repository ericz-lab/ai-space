/**
 * The desktop socket's binary frame (docs/desktop.md#the-socket), shared by the host and the viewer:
 *
 *   1 byte kind (1 H.264 access unit, 2 JPEG) · 1 byte flags (bit 0 keyframe) · 4 bytes frame number
 *   · 8 bytes capture time in host milliseconds (float64) · the payload; big-endian.
 *
 * Text frames are JSON control messages; their shapes are below.
 */

export const KIND_VIDEO = 1;
export const KIND_PICTURE = 2;
export const HEADER_BYTES = 14;

export type Frame = { kind: number; key: boolean; num: number; time: number; data: Uint8Array };

export function encodeFrame(f: Frame): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + f.data.byteLength);
  const v = new DataView(out.buffer);
  v.setUint8(0, f.kind);
  v.setUint8(1, f.key ? 1 : 0);
  v.setUint32(2, f.num >>> 0);
  v.setFloat64(6, f.time);
  out.set(f.data, HEADER_BYTES);
  return out;
}

export function decodeFrame(buf: ArrayBuffer | Uint8Array): Frame | undefined {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < HEADER_BYTES) return undefined;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { kind: v.getUint8(0), key: (v.getUint8(1) & 1) === 1, num: v.getUint32(2), time: v.getFloat64(6), data: bytes.subarray(HEADER_BYTES) };
}

/** The viewer's choice of picture size and bitrate, capped by the host (docs/desktop.md#bitrate). */
export type Quality = "auto" | "full" | "sharp" | "balanced" | "smooth";

/** How the viewer reaches the host: the host's own panel, or through a hub over the connection channel. */
export type DesktopPath = "local" | "channel";

/** A display the host can show (docs/desktop.md#sources): its size in points and in pixels. */
export type SourceDisplay = { id: number; name: string; width: number; height: number; pixelWidth: number; pixelHeight: number; main: boolean };
/** A window the host can show; its title is sent only to a viewer that asked for the list, never logged. */
export type SourceWindow = { id: number; app: string; title: string; width: number; height: number; onScreen: boolean };
/** What a session captures: a display or one window, by the host's ids. */
export type SourceRef = { display: number; window?: undefined } | { window: number; display?: undefined };

/** One key event of a `keys` message. */
export type KeyStroke = { code: string; key: string; down: boolean };

/** Viewer → host. */
export type ViewerMessage =
  | { type: "ack"; num: number; bytes: number }
  | { type: "keyframe" }
  | { type: "mode"; mode: "video" | "pictures" }
  | { type: "pointer"; x: number; y: number; buttons: number }
  | { type: "wheel"; dx: number; dy: number }
  /**
   * `repeats`: the viewer sends a held key again and again (a browser does), so the host may let go of a key
   * it has not heard of for a moment instead of holding it until a late release (docs/desktop.md#keys-on-a-slow-path).
   * `caps`: only with CapsLock, whether the viewer's lock is on after this event: the host sets its lock to it.
   * Without it each press toggles the host's, which is right only where the browser reports every press: on a
   * Mac it says "down" when the lock goes on and "up" when it goes off.
   */
  | { type: "key"; code: string; key: string; down: boolean; repeats?: boolean; caps?: boolean }
  /** Key events that belong together (a key pressed and let go, a combination), applied at once; only to a host whose `ready` says `keys`. */
  | { type: "keys"; keys: KeyStroke[] }
  /** Typed on the host as keystrokes (a paste); at most 2000 characters, control characters other than newline and tab dropped. */
  | { type: "text"; text: string }
  /** Lock the host's screen now and end the session. */
  | { type: "lock" }
  /** The viewer's page is shown or hidden: hidden, the host drops to a background frame rate. */
  | { type: "visible"; visible: boolean }
  /** The viewer is leaving on purpose (Disconnect, the page closed): a screen it unlocked locks at once. */
  | { type: "bye" }
  /** Ask for the displays and windows the host offers (`sources` answers; at most one a second). */
  | { type: "sources" }
  /** Watch another display or one window, by an id from `sources`. */
  | ({ type: "source" } & SourceRef)
  /** An offer for the UDP path (docs/desktop.md#the-udp-path): the viewer's SDP with its candidates gathered. */
  | { type: "rtc"; sdp: string }
  /**
   * The viewer draws the host's pointer itself (`local`), so the host leaves it out of the picture and
   * sends `cursor` and `cursorAt`; false puts it back into the picture. Only to a host whose `ready` says `cursor`.
   */
  | { type: "cursor"; local: boolean }
  | { type: "ping" };

/** Host → viewer. */
export type HostMessage =
  | {
      type: "ready";
      id: string;
      mode: "video" | "pictures";
      modes: ("video" | "pictures")[];
      width: number;
      height: number;
      encoder: string | null;
      input: boolean;
      idleMs: number;
      quality: Quality;
      path: DesktopPath;
      /** This session unlocked the host's screen; it locks again when the last such session ends. */
      unlocked: boolean;
      /** The screen's own size before scaling, when the helper says it. */
      sourceWidth?: number;
      sourceHeight?: number;
      /** What is captured, by id, when the host offers sources. */
      display?: number;
      window?: number;
      /** The host offers the video a UDP path: the STUN servers to use, from its configuration. */
      udp?: { iceServers: { urls: string }[]; /** Input may come on a second data channel, `input` (reliable, ordered). */ input?: boolean };
      /** The host takes `keys`. */
      keys?: boolean;
      /** The host can leave the pointer out of the picture and send its shape and position instead (docs/desktop.md#the-cursor). */
      cursor?: boolean;
    }
  /** The host's answer to `rtc`. */
  | { type: "rtc"; sdp: string }
  /** What carries the frames from now on; `reason` when the UDP path did not come up or was left. */
  | { type: "via"; via: "ws" | "udp"; reason?: string }
  /**
   * The pointer's shape, once the viewer asked for `cursor` and whenever it changes: its size and hot spot
   * in the picture's pixels; `image` (a PNG, base64, `imageWidth` by `imageHeight` pixels) only the first
   * time this `id` is sent, the viewer keeps it.
   */
  | { type: "cursor"; id: string; width: number; height: number; hotX: number; hotY: number; image?: string; imageWidth?: number; imageHeight?: number }
  /** Where the host's pointer is, as fractions of the picture (outside 0 to 1: not on it); not sent when the viewer's own pointer message put it there. */
  | { type: "cursorAt"; x: number; y: number }
  /** `reason`: why the host changed the mode by itself (`frames too large for the path`). */
  | { type: "mode"; mode: "video" | "pictures"; reason?: string }
  /** The host's displays and windows: windows only where it offers them; `windowsNeed: "screen"` when listing them needs Screen Recording. */
  | { type: "sources"; displays: SourceDisplay[]; windows?: SourceWindow[]; windowsNeed?: "screen"; windowsError?: string }
  /**
   * What is captured now, after a switch the viewer asked for or one the host made (`reason`: `window
   * closed`, `no window 12`, `resized`…), and the picture's new size; a keyframe of that size follows.
   */
  | ({ type: "source"; width: number; height: number; sourceWidth: number; sourceHeight: number; reason?: string } & SourceRef)
  | { type: "stats"; fps: number; kbps: number; delayMs: number | null; held: number; targetKbps: number }
  | { type: "closed"; reason: string }
  | { type: "error"; error: string }
  | { type: "pong" };

/**
 * The WebCodecs codec string (`avc1.PPCCLL`) of an H.264 access unit, read from its SPS; undefined when
 * the unit carries none. The viewer configures its decoder with it, so the level is the stream's own.
 */
export function codecFromAnnexB(data: Uint8Array): string | undefined {
  for (let i = 0; i + 4 < data.length; i++) {
    // A start code 00 00 01 (the 4-byte form ends the same way).
    if (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 1) continue;
    const nal = data[i + 3]!;
    if ((nal & 0x1f) === 7 && i + 6 < data.length) {
      const hex = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
      return `avc1.${hex(data[i + 4]!)}${hex(data[i + 5]!)}${hex(data[i + 6]!)}`;
    }
    i += 2;
  }
  return undefined;
}

/**
 * On the UDP path (docs/desktop.md#the-udp-path) a frame, as encodeFrame makes it, travels in chunks small
 * enough for every browser's data channel: 4 bytes frame number, 2 bytes chunk index, 2 bytes chunk count,
 * then that part of the frame; big-endian.
 */
export const CHUNK_HEADER_BYTES = 8;
export const CHUNK_BYTES = 60_000;

export function chunkFrame(num: number, frame: Uint8Array, max = CHUNK_BYTES): Uint8Array[] {
  const count = Math.max(1, Math.ceil(frame.byteLength / max));
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const part = frame.subarray(i * max, Math.min(frame.byteLength, (i + 1) * max));
    const c = new Uint8Array(CHUNK_HEADER_BYTES + part.byteLength);
    const v = new DataView(c.buffer);
    v.setUint32(0, num >>> 0);
    v.setUint16(4, i);
    v.setUint16(6, count);
    c.set(part, CHUNK_HEADER_BYTES);
    out.push(c);
  }
  return out;
}

/**
 * Puts chunks back together. Chunks come in order but may be missing (the path drops what it could not
 * deliver in time): a chunk of a later frame abandons the one being built, and `lost` says how many frames
 * never arrived whole, so a video decoder knows its reference chain is broken.
 */
export class Reassembler {
  private num = -1;
  private parts: Uint8Array[] = [];
  private got = 0;
  private count = 0;
  /** The last frame number completed or abandoned. */
  private last = 0;

  push(chunk: Uint8Array): { frame?: Uint8Array; lost: number } {
    if (chunk.byteLength < CHUNK_HEADER_BYTES) return { lost: 0 };
    const v = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const num = v.getUint32(0);
    const index = v.getUint16(4);
    const count = v.getUint16(6);
    if (num <= this.last || !count || index >= count) return { lost: 0 };
    let lost = 0;
    if (num !== this.num) {
      // Whatever was being built, and every number between, did not make it.
      lost = num - this.last - 1;
      this.num = num;
      this.parts = new Array(count);
      this.got = 0;
      this.count = count;
    }
    if (count !== this.count || this.parts[index]) return { lost };
    this.parts[index] = chunk.subarray(CHUNK_HEADER_BYTES);
    if (++this.got < count) return { lost };
    this.last = num;
    this.num = -1;
    const size = this.parts.reduce((n, p) => n + p.byteLength, 0);
    const frame = new Uint8Array(size);
    let off = 0;
    for (const p of this.parts) {
      frame.set(p, off);
      off += p.byteLength;
    }
    this.parts = [];
    return { frame, lost };
  }
}
