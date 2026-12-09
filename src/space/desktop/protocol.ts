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

/** Viewer → host. */
export type ViewerMessage =
  | { type: "ack"; num: number; bytes: number }
  | { type: "keyframe" }
  | { type: "mode"; mode: "video" | "pictures" }
  | { type: "pointer"; x: number; y: number; buttons: number }
  | { type: "wheel"; dx: number; dy: number }
  | { type: "key"; code: string; key: string; down: boolean }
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
      /** The host can leave the pointer out of the picture and send its shape and position instead (docs/desktop.md#the-cursor). */
      cursor?: boolean;
    }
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
