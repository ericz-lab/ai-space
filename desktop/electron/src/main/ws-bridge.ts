/**
 * The panel's WebSockets, opened by the main process against the Space (docs/electron-desktop.md
 * #websockets; the wire is src/shared/ws-wire.ts). The panel's page stands in for `WebSocket` on its
 * own origin (src/renderer/panel/ws-shim.ts) and asks its origin, which the scheme handler answers
 * here (src/main/protocol.ts). This opens the real socket to the same path on the Space, with what a
 * browser on the Space's own page would send: the Space's origin as `Origin`, that Space session's
 * cookies (an access layer's and the Space's own sign-in) and the client's user agent.
 *
 * - The page gets a stream of what the Space says (open, text, binary, close with its code).
 * - What the page sends is answered once the Space's socket took it and holds less than
 *   `maxBuffered`: the page's `bufferedAmount` then follows the real socket's.
 * - A socket belongs to the Space whose origin opened it; another origin cannot send on it.
 * - It closes when the page lets go of its stream, when the page goes quiet for `idleMs` (it pings
 *   while open), when its Space is signed out or removed, and when the client quits.
 *
 * No Electron here: `connect` is the runtime's WebSocket (Node's in the main process, Bun's in tests).
 */
import * as tls from "node:tls";
import { origin } from "../../../linux/src/core/url.ts";
import { decodeFrames, encodeFrames, type Frame, frameJson, frameText, jsonFrame, Kind, textFrame, WS_PATH } from "../shared/ws-wire.ts";

/** What this uses of a WebSocket (the WHATWG one: Node's, Bun's). */
export type SocketLike = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  readonly protocol: string;
  readonly extensions: string;
  binaryType: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null;
};
export type Connect = (url: string, init: { headers: Record<string, string>; protocols: string[] }) => SocketLike;

/** The Space a request of the panel's origin belongs to. */
export type BridgeSpace = {
  connId: string;
  /** The Space's panel URL. */
  space: string;
  /** The Cookie header that Space's session would send to `url`. */
  cookies: (url: string) => Promise<string>;
  userAgent: string;
  /** The Space refused or could not be reached (it may want a sign-in): the client looks again. */
  onFailed?: () => void;
};

export type BridgeOptions = {
  connect?: Connect;
  log?: (line: string) => void;
  idleMs?: number;
  /** What the Space's socket may hold before a send is answered. */
  maxBuffered?: number;
  /** What may wait unread in a page's stream before the socket is closed. */
  maxQueued?: number;
  now?: () => number;
};

type Entry = {
  id: string;
  connId: string;
  socket: SocketLike;
  down: ReadableStreamDefaultController<Uint8Array>;
  seen: number;
  done: boolean;
};

const OPEN = 1;
const PROTOCOL = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const defaultConnect: Connect = (url, init) => new (globalThis.WebSocket as unknown as new (u: string, o: unknown) => SocketLike)(url, init);

/**
 * Node's own sockets (these) trust the certificates the system trusts, as Chromium's requests do: a
 * Space behind a company's or a local CA answers the panel's sockets as it answers its pages.
 */
export function trustSystemCertificates(log?: (line: string) => void): void {
  const t = tls as unknown as { getCACertificates?: (kind: string) => string[]; setDefaultCACertificates?: (certs: string[]) => void };
  if (typeof t.getCACertificates !== "function" || typeof t.setDefaultCACertificates !== "function") return;
  try {
    t.setDefaultCACertificates([...new Set([...t.getCACertificates("default"), ...t.getCACertificates("system")])]);
  } catch (e) {
    log?.(`ws: system certificates: ${(e as Error).message}`);
  }
}

/** `ws(s)://<the Space's origin><path>`. */
export function spaceSocketUrl(space: string, path: string): string | undefined {
  const o = origin(space);
  if (!o || !path.startsWith("/")) return undefined;
  return o.replace(/^http/i, "ws") + path;
}

export class SocketBridge {
  private readonly sockets = new Map<string, Entry>();
  private readonly connect: Connect;
  private readonly idleMs: number;
  private readonly maxBuffered: number;
  private readonly maxQueued: number;
  private readonly now: () => number;
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly o: BridgeOptions = {}) {
    this.connect = o.connect ?? defaultConnect;
    this.idleMs = o.idleMs ?? 60_000;
    this.maxBuffered = o.maxBuffered ?? 1 << 20;
    this.maxQueued = o.maxQueued ?? 16 << 20;
    this.now = o.now ?? Date.now;
  }

  get count(): number {
    return this.sockets.size;
  }

  /** A request of a panel's origin under WS_PATH. */
  async handle(req: Request, sp: BridgeSpace): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (req.method !== "POST") return new Response(null, { status: 405 });
    if (path === WS_PATH) return this.open(req, sp);
    const id = path.startsWith(`${WS_PATH}/`) ? path.slice(WS_PATH.length + 1) : "";
    return this.send(id, req, sp);
  }

  private async open(req: Request, sp: BridgeSpace): Promise<Response> {
    const ask = (await req.json().catch(() => null)) as { url?: unknown; protocols?: unknown } | null;
    const path = typeof ask?.url === "string" && ask.url.length < 8192 ? ask.url : "";
    const protocols = Array.isArray(ask?.protocols) ? ask.protocols : [];
    if (!protocols.every((p): p is string => typeof p === "string" && PROTOCOL.test(p))) return new Response("bad protocols", { status: 400 });
    const url = spaceSocketUrl(sp.space, path);
    if (!url) return new Response("bad url", { status: 400 });
    const headers: Record<string, string> = { Origin: origin(sp.space)!, "User-Agent": sp.userAgent };
    const cookie = await sp.cookies(url.replace(/^ws/i, "http")).catch(() => "");
    if (cookie) headers.Cookie = cookie;

    const id = crypto.randomUUID();
    let entry: Entry | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: (down) => {
        let socket: SocketLike;
        try {
          socket = this.connect(url, { headers, protocols: protocols as string[] });
        } catch (e) {
          down.enqueue(encodeFrames([jsonFrame(Kind.Error, { message: (e as Error).message }), jsonFrame(Kind.Close, { code: 1006, reason: "", wasClean: false })]));
          down.close();
          return;
        }
        socket.binaryType = "arraybuffer";
        const e: Entry = (entry = { id, connId: sp.connId, socket, down, seen: this.now(), done: false });
        this.sockets.set(id, e);
        this.sweep();
        let opened = false;
        socket.onopen = () => {
          opened = true;
          this.push(e, [jsonFrame(Kind.Open, { id, protocol: socket.protocol ?? "", extensions: socket.extensions ?? "" })]);
        };
        socket.onmessage = (m) => {
          const d = m.data;
          const frame = typeof d === "string" ? textFrame(Kind.Text, d) : { kind: Kind.Binary, data: d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(0) };
          this.push(e, [frame as Frame]);
        };
        socket.onerror = () => {
          if (!opened) sp.onFailed?.();
          this.push(e, [jsonFrame(Kind.Error, { message: opened ? "socket error" : "the Space refused the socket" })]);
        };
        socket.onclose = (c) => {
          // As a browser tells a page: a socket that never opened closed abnormally, and why is not said.
          const close = opened ? { code: c.code || 1006, reason: c.reason ?? "", wasClean: !!c.wasClean } : { code: 1006, reason: "", wasClean: false };
          this.push(e, [jsonFrame(Kind.Close, close)]);
          this.finish(e);
        };
      },
      cancel: () => {
        // The page let go (closed it, went away): the Space's socket goes too.
        if (entry) this.drop(entry, 1001, "going away");
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  }

  private async send(id: string, req: Request, sp: BridgeSpace): Promise<Response> {
    const e = this.sockets.get(id);
    if (!e || e.connId !== sp.connId) return new Response("no such socket", { status: 404 });
    const frames = decodeFrames(new Uint8Array(await req.arrayBuffer()));
    if (!frames) return new Response("bad frames", { status: 400 });
    e.seen = this.now();
    for (const f of frames) {
      if (e.done || e.socket.readyState !== OPEN) return new Response("closed", { status: 409 });
      try {
        if (f.kind === Kind.Text) e.socket.send(frameText(f));
        else if (f.kind === Kind.Binary) e.socket.send(f.data);
        else if (f.kind === Kind.Close) {
          const c = frameJson<{ code?: number; reason?: string }>(f) ?? {};
          e.socket.close(typeof c.code === "number" ? c.code : 1000, typeof c.reason === "string" ? c.reason.slice(0, 123) : "");
        }
      } catch (err) {
        this.o.log?.(`ws: send: ${(err as Error).message}`);
        return new Response("send failed", { status: 409 });
      }
    }
    // Backpressure: the page's send is done when the Space's socket has room again.
    for (let waited = 0; !e.done && e.socket.readyState === OPEN && e.socket.bufferedAmount > this.maxBuffered && waited < 30_000; waited += 10) await new Promise((r) => setTimeout(r, 10));
    return new Response(null, { status: 204 });
  }

  private push(e: Entry, frames: Frame[]): void {
    if (e.done) return;
    try {
      e.down.enqueue(encodeFrames(frames));
    } catch {
      return this.drop(e, 1001, "going away");
    }
    if ((e.down.desiredSize ?? 0) < -this.maxQueued) {
      this.o.log?.("ws: the page does not read its socket; closing it");
      try {
        e.down.enqueue(encodeFrames([jsonFrame(Kind.Close, { code: 1009, reason: "too much unread", wasClean: false })]));
      } catch {}
      this.drop(e, 1000, "too much unread");
    }
  }

  private finish(e: Entry): void {
    if (e.done) return;
    e.done = true;
    this.sockets.delete(e.id);
    try {
      e.down.close();
    } catch {}
  }

  /** Closes the Space's socket and ends the page's stream. */
  private drop(e: Entry, code: number, reason: string): void {
    if (e.done) return;
    try {
      e.down.enqueue(encodeFrames([jsonFrame(Kind.Close, { code, reason, wasClean: false })]));
    } catch {}
    this.finish(e);
    try {
      // A page's code (1000, 3000–4999) is all a client may send.
      e.socket.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, reason);
    } catch {}
  }

  /** A Space signed out, removed or moved: its sockets close. */
  closeSpace(connId: string): void {
    const key = connId.toLowerCase();
    for (const e of [...this.sockets.values()]) if (e.connId.toLowerCase() === key) this.drop(e, 1001, "going away");
  }

  closeAll(): void {
    for (const e of [...this.sockets.values()]) this.drop(e, 1001, "going away");
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** Closes the sockets whose page went quiet (a page that went away without letting go of its stream). */
  reap(): void {
    const now = this.now();
    for (const e of [...this.sockets.values()]) if (now - e.seen > this.idleMs) this.drop(e, 1001, "the page went quiet");
    if (!this.sockets.size && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  private sweep(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.reap(), Math.max(1000, this.idleMs / 4));
    (this.sweeper as { unref?: () => void }).unref?.();
  }
}
