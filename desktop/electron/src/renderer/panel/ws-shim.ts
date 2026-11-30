/**
 * `WebSocket` for the panel's own origin (docs/electron-desktop.md#websockets). The panel opens its
 * terminal and its live voice input on `ws://<its host>/…`, built from `location`; on the client's
 * `aispace-ui` scheme no such socket exists. This stands in for `WebSocket` before the panel runs:
 * a socket to the page's own host goes over the scheme to the main process (src/main/ws-bridge.ts,
 * the wire is src/shared/ws-wire.ts), which opens it on the Space; any other URL is the browser's
 * own WebSocket. It behaves as a WebSocket does: the four states, `onopen`/`onmessage`/`onerror`/
 * `onclose` and listeners, text and binary (`binaryType` blob or arraybuffer), close codes and
 * reasons, `bufferedAmount` (what was sent and not yet taken by the Space's socket).
 */
import { encodeFrames, type Frame, frameJson, FrameReader, frameText, jsonFrame, Kind, ownSocketPath, pageCloseCode, textFrame, WS_PATH } from "../../shared/ws-wire.ts";

export type ShimEnv = {
  location: { href: string; host: string };
  fetch: typeof fetch;
  NativeWebSocket?: typeof WebSocket;
  /** How often an open socket says it is still here (the main process closes a quiet one). */
  pingMs?: number;
};

type Handler = ((this: unknown, e: Event) => unknown) | null;

const CONNECTING = 0, OPEN = 1, CLOSING = 2, CLOSED = 3;

export function socketClass(env: ShimEnv) {
  const live = new Set<{ abandon(): void }>();
  const Native = env.NativeWebSocket;

  class DesktopWebSocket extends EventTarget {
    static readonly CONNECTING = CONNECTING;
    static readonly OPEN = OPEN;
    static readonly CLOSING = CLOSING;
    static readonly CLOSED = CLOSED;
    readonly CONNECTING = CONNECTING;
    readonly OPEN = OPEN;
    readonly CLOSING = CLOSING;
    readonly CLOSED = CLOSED;

    static override [Symbol.hasInstance](x: unknown): boolean {
      return (!!Native && x instanceof Native) || (typeof x === "object" && x !== null && DesktopWebSocket.prototype.isPrototypeOf(x));
    }

    readonly url: string = "";
    readyState: number = CONNECTING;
    protocol = "";
    extensions = "";
    bufferedAmount = 0;
    private type: BinaryType = "blob";
    onopen: Handler = null;
    onmessage: Handler = null;
    onerror: Handler = null;
    onclose: Handler = null;

    private id = "";
    private readonly abort = new AbortController();
    private queue: (Frame | Promise<Frame>)[] = [];
    private queuedBytes: number[] = [];
    private sending = false;
    private ping: ReturnType<typeof setInterval> | undefined;
    private closed = false;
    private readonly handle = { abandon: () => this.abandon() };

    constructor(url: string | URL, protocols?: string | string[]) {
      super();
      const path = ownSocketPath(String(url), env.location);
      if (path === undefined) {
        // Another site: the browser's own socket.
        if (!Native) throw new DOMException(`cannot open ${String(url)}`, "SyntaxError");
        return new Native(url, protocols) as unknown as DesktopWebSocket;
      }
      const list = protocols === undefined ? [] : Array.isArray(protocols) ? protocols : [protocols];
      if (new Set(list).size !== list.length) throw new DOMException("duplicate protocols", "SyntaxError");
      this.url = `wss://${env.location.host}${path}`;
      live.add(this.handle);
      void this.start(path, list);
    }

    get binaryType(): BinaryType {
      return this.type;
    }
    set binaryType(v: BinaryType) {
      if (v === "blob" || v === "arraybuffer") this.type = v;
    }

    private fire(e: Event): void {
      const h = (this as unknown as Record<string, Handler>)[`on${e.type}`];
      if (typeof h === "function") {
        try {
          h.call(this, e);
        } catch (err) {
          setTimeout(() => {
            throw err;
          });
        }
      }
      this.dispatchEvent(e);
    }

    private async start(path: string, protocols: string[]): Promise<void> {
      let res: Response;
      try {
        res = await env.fetch(WS_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: path, protocols }), cache: "no-store", signal: this.abort.signal });
      } catch {
        return this.fail();
      }
      if (!res.ok || !res.body) return this.fail();
      const reader = res.body.getReader();
      const frames = new FrameReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const f of frames.push(value)) this.receive(f);
          if (this.closed) break;
        }
      } catch {
        /* aborted, or the stream broke */
      }
      if (!this.closed) this.fail();
    }

    private receive(f: Frame): void {
      if (this.closed) return;
      if (f.kind === Kind.Open) {
        const o = frameJson<{ id: string; protocol?: string; extensions?: string }>(f);
        if (!o?.id) return this.fail();
        this.id = o.id;
        this.protocol = o.protocol ?? "";
        this.extensions = o.extensions ?? "";
        if (this.readyState === CONNECTING) this.readyState = OPEN;
        this.ping = setInterval(() => this.enqueue(textFrame(Kind.Ping, ""), 0), env.pingMs ?? 15_000);
        this.fire(new Event("open"));
      } else if (f.kind === Kind.Text) {
        if (this.readyState === OPEN) this.fire(new MessageEvent("message", { data: frameText(f), origin: this.originOf() }));
      } else if (f.kind === Kind.Binary) {
        if (this.readyState !== OPEN) return;
        const data = this.type === "arraybuffer" ? f.data.buffer.slice(f.data.byteOffset, f.data.byteOffset + f.data.byteLength) : new Blob([f.data as Uint8Array<ArrayBuffer>]);
        this.fire(new MessageEvent("message", { data, origin: this.originOf() }));
      } else if (f.kind === Kind.Error) {
        this.fire(new Event("error"));
      } else if (f.kind === Kind.Close) {
        const c = frameJson<{ code?: number; reason?: string; wasClean?: boolean }>(f) ?? {};
        this.end(c.code ?? 1006, c.reason ?? "", !!c.wasClean);
      }
    }

    private originOf(): string {
      return this.url.replace(/^(wss?:\/\/[^/]+).*$/, "$1");
    }

    send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
      if (this.readyState === CONNECTING) throw new DOMException("still connecting", "InvalidStateError");
      if (this.readyState !== OPEN) return;
      if (typeof data === "string") {
        const f = textFrame(Kind.Text, data);
        this.enqueue(f, f.data.byteLength);
      } else if (data instanceof Blob) {
        this.enqueue(data.arrayBuffer().then((b) => ({ kind: Kind.Binary, data: new Uint8Array(b) })), data.size);
      } else if (ArrayBuffer.isView(data)) {
        this.enqueue({ kind: Kind.Binary, data: new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) }, data.byteLength);
      } else {
        this.enqueue({ kind: Kind.Binary, data: new Uint8Array((data as ArrayBuffer).slice(0)) }, (data as ArrayBuffer).byteLength);
      }
    }

    close(code?: number, reason?: string): void {
      if (!pageCloseCode(code)) throw new DOMException(`close code ${code} is not allowed`, "InvalidAccessError");
      const why = reason ?? "";
      if (new TextEncoder().encode(why).byteLength > 123) throw new DOMException("close reason too long", "SyntaxError");
      if (this.readyState === CLOSING || this.readyState === CLOSED) return;
      if (this.readyState === CONNECTING) {
        // As a browser does: closing before it opened fails the connection.
        this.abort.abort();
        return this.fail();
      }
      this.readyState = CLOSING;
      this.enqueue(jsonFrame(Kind.Close, { code: code ?? 1000, reason: why }), 0, true);
    }

    private enqueue(f: Frame | Promise<Frame>, bytes: number, evenClosing = false): void {
      if (this.closed || (this.readyState !== OPEN && !evenClosing)) return;
      this.queue.push(f);
      this.queuedBytes.push(bytes);
      this.bufferedAmount += bytes;
      void this.flush();
    }

    /** One send in flight at a time, carrying everything queued: frames reach the Space in order. */
    private async flush(): Promise<void> {
      if (this.sending || !this.id || !this.queue.length) return;
      this.sending = true;
      try {
        while (this.queue.length && !this.closed) {
          const batch = this.queue.splice(0);
          const bytes = this.queuedBytes.splice(0).reduce((a, b) => a + b, 0);
          const frames = await Promise.all(batch);
          let ok = false;
          try {
            const r = await env.fetch(`${WS_PATH}/${this.id}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: encodeFrames(frames) as Uint8Array<ArrayBuffer>, cache: "no-store" });
            ok = r.ok;
          } catch {}
          this.bufferedAmount = Math.max(0, this.bufferedAmount - bytes);
          // Refused: the socket is closing on the Space's side, and its close comes down the stream.
          if (!ok) break;
        }
      } finally {
        this.sending = false;
      }
    }

    private end(code: number, reason: string, wasClean: boolean): void {
      if (this.closed) return;
      this.closed = true;
      this.readyState = CLOSED;
      clearInterval(this.ping);
      live.delete(this.handle);
      this.abort.abort();
      this.fire(new CloseEvent("close", { code, reason, wasClean }));
    }

    private fail(): void {
      if (this.closed) return;
      this.fire(new Event("error"));
      this.end(1006, "", false);
    }

    /** The page is going away: the stream is let go, so the Space's socket closes. */
    private abandon(): void {
      if (this.closed) return;
      this.closed = true;
      this.readyState = CLOSED;
      clearInterval(this.ping);
      this.abort.abort();
    }
  }

  return { DesktopWebSocket, abandonAll: () => [...live].forEach((s) => s.abandon()), live: () => live.size };
}

/** Puts the stand-in in place of the page's `WebSocket` (the panel's page on the client's scheme only). */
export function installSocketShim(w: Window & typeof globalThis = window): void {
  if (w.location.protocol !== "aispace-ui:") return;
  const { DesktopWebSocket, abandonAll } = socketClass({ location: w.location, fetch: w.fetch.bind(w), NativeWebSocket: w.WebSocket });
  Object.defineProperty(w, "WebSocket", { value: DesktopWebSocket, writable: true, configurable: true });
  w.addEventListener("pagehide", () => abandonAll());
}
