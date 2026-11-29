/**
 * The panel's WebSockets over the `aispace-ui` scheme (docs/electron-desktop.md#websockets). A
 * custom scheme has no WebSocket of its own, so the panel's page (src/renderer/panel/ws-shim.ts)
 * stands in for `WebSocket` on its own origin and the main process (src/main/ws-bridge.ts) opens the
 * real socket to the Space, with that Space's cookies and `Origin`. Between them, plain requests to
 * the panel's own origin:
 *
 *   POST /_desktop/ws              {url, protocols}   opens; the answer is a stream of frames
 *   POST /_desktop/ws/<id>         frames             sends (answered once the Space's socket took them)
 *
 * A frame is one byte of kind, four bytes of length (big-endian) and the payload. Pure: used by both
 * sides and the tests.
 */
export const WS_PATH = "/_desktop/ws";

export const Kind = {
  /** Down: the socket opened; JSON {id, protocol, extensions}. */
  Open: 1,
  Text: 2,
  Binary: 3,
  /** Both ways: JSON {code, reason} (down also `wasClean`). */
  Close: 4,
  /** Down: the socket failed; JSON {message}. A Close follows. */
  Error: 5,
  /** Up: still here (the page sends it while a socket is open; one gone quiet is closed). */
  Ping: 6,
} as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

export type Frame = { kind: Kind; data: Uint8Array };

const enc = new TextEncoder();
const dec = new TextDecoder();

export const textFrame = (kind: Kind, s: string): Frame => ({ kind, data: enc.encode(s) });
export const jsonFrame = (kind: Kind, v: unknown): Frame => textFrame(kind, JSON.stringify(v));
export const frameText = (f: Frame) => dec.decode(f.data);
export function frameJson<T>(f: Frame): T | undefined {
  try {
    return JSON.parse(frameText(f)) as T;
  } catch {
    return undefined;
  }
}

export function encodeFrames(frames: readonly Frame[]): Uint8Array {
  const out = new Uint8Array(frames.reduce((n, f) => n + 5 + f.data.byteLength, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const f of frames) {
    out[at] = f.kind;
    view.setUint32(at + 1, f.data.byteLength);
    out.set(f.data, at + 5);
    at += 5 + f.data.byteLength;
  }
  return out;
}

/** Reads frames from chunks as they arrive (a frame may span chunks). */
export class FrameReader {
  private buf = new Uint8Array(0);
  push(chunk: Uint8Array): Frame[] {
    if (chunk.byteLength) {
      const next = new Uint8Array(this.buf.byteLength + chunk.byteLength);
      next.set(this.buf);
      next.set(chunk, this.buf.byteLength);
      this.buf = next;
    }
    const out: Frame[] = [];
    let at = 0;
    while (this.buf.byteLength - at >= 5) {
      const len = new DataView(this.buf.buffer, this.buf.byteOffset + at).getUint32(1);
      if (this.buf.byteLength - at - 5 < len) break;
      out.push({ kind: this.buf[at] as Kind, data: this.buf.slice(at + 5, at + 5 + len) });
      at += 5 + len;
    }
    if (at) this.buf = this.buf.slice(at);
    return out;
  }
  get pending(): number {
    return this.buf.byteLength;
  }
}

/** All frames of a whole body; undefined when it does not end on a frame. */
export function decodeFrames(body: Uint8Array): Frame[] | undefined {
  const r = new FrameReader();
  const frames = r.push(body);
  return r.pending ? undefined : frames;
}

/**
 * The path and query a socket URL names on the panel's own origin, or undefined for another site:
 * `ws://<host>/…` and `wss://<host>/…` (what the panel builds from `location`), the scheme's own URL
 * (a `ws:` protocol cannot be set on it), and http(s) on the same host.
 */
export function ownSocketPath(url: string, page: { href: string; host: string }): string | undefined {
  let u: URL;
  try {
    u = new URL(url, page.href);
  } catch {
    return undefined;
  }
  if (u.host !== page.host || !/^(wss?|https?|aispace-ui):$/.test(u.protocol)) return undefined;
  return (u.pathname || "/") + u.search;
}

/** A close code a page may send (1000, or 3000–4999), as `WebSocket.close` allows. */
export const pageCloseCode = (code: number | undefined) => code === undefined || code === 1000 || (Number.isInteger(code) && code >= 3000 && code <= 4999);
