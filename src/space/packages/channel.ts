/** Bounded, bidirectional request/response streams over an authenticated WebSocket (docs/app-packages.md#connected-space-api). */

/**
 * The frame protocol both ends must speak; the dialer sends it on the upgrade and the acceptor in its
 * `hello` (links.ts). There is no negotiation: ends of different versions refuse each other. Version 2 added
 * the separate budgets, the `503` refusal of one stream and the `peer` operation (a version-1 end would read a
 * refusal as a broken channel). Version 3 made credit a window (`credit` carries a count `n`) and moved body
 * chunks into binary frames (`DATA`); a version-2 end would read either as a broken channel.
 */
import { array, type Decoder, DecodeError, fail, fields, int, object, refine, string } from "../decode.ts";

export const CHANNEL_PROTOCOL = 3;
const CHUNK = 32 * 1024;
const MAX_MESSAGE = 64 * 1024;
/**
 * A body chunk is a binary message: byte 0 the frame kind (`DATA`), byte 1 the stream id's prefix (`a` or `b`),
 * bytes 2..17 the id's UUID as 16 raw bytes, then 1..`CHUNK` payload bytes. Every other frame is JSON text.
 */
const DATA = 0x01;
const DATA_HEADER = 18;
const STREAM_ID = /^[ab]-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * How many streams a channel carries at once, and how much of their bodies may be in flight. That leaves
 * room for what stays open for hours (a chat turn's SSE, an agent's watch stream, each open terminal and app
 * socket: a panel on three devices keeps a few dozen) next to bursts of short requests (a catalogue round,
 * icons, a model call).
 * A body moves in 32 KiB chunks, one per credit its reader gave. `window` is how many chunks one stream's
 * reader lets be in flight or buffered and not yet read (16: 512 KiB, so a stream moves up to 16 chunks per
 * round trip). Every stream may always hold one credit; the credits beyond the first come from `windowPool`,
 * shared by all the streams one side reads (64: 2 MiB). A side reads the answers of the streams it opened and
 * the requests of the ones it accepted, up to 256, so the body bytes in flight toward it are bounded by
 * 256 × 32 KiB + 2 MiB = 10 MiB, under the socket's limit (links.ts). Both ends must use the same `window`:
 * a writer refuses credit beyond it.
 * `perKind` caps the streams of one consumer (one app, or one peer scope such as `agents`) in each
 * direction, so a runaway app or a dozen forgotten chat tabs cannot take the channel: at a quarter of
 * the budget, two consumers at their cap still leave half of it to everyone else.
 * `creditIdleMs` releases a reply nobody reads: a chunk ready on the answering side whose reader gives
 * no credit for that long. A quiet stream (an SSE between events, an idle terminal) is waiting for data,
 * not for credit, and never meets it; a reader that stops for two minutes with data waiting is gone.
 */
export const STREAM_LIMITS = { opened: 128, accepted: 128, perKind: 32, creditIdleMs: 120_000, window: 16, windowPool: 64 };
export type StreamLimits = typeof STREAM_LIMITS;
/** Set on a refusal the channel itself answers (a full budget); its value says why. */
export const REFUSED_HEADER = "x-space-channel-refused";

type Wire = { kind: string; id: string; [key: string]: unknown };

/** Every JSON frame names its kind and its stream; what else it carries is read per kind. */
const envelope = object({ kind: string, id: refine(string, (id) => STREAM_ID.test(id), "must be a stream id") });
const headerPair: Decoder<[string, string]> = (raw, path) => (Array.isArray(raw) && raw.length === 2 && typeof raw[0] === "string" && typeof raw[1] === "string" ? [raw[0], raw[1]] : fail(path, "must be a [name, value] pair"));
const responseFrame = object({ status: int(200, 599), headers: array(headerPair) });
const creditFrame = object({ n: int(1) });

/** A frame read with `decoder`; a bad one is the protocol error `refusal`, which closes the channel. */
function read<T>(decoder: Decoder<T>, raw: unknown, refusal: string): T {
  try {
    return decoder(raw, "frame");
  } catch (e) {
    throw e instanceof DecodeError ? new Error(refusal) : e;
  }
}
type Body = { stream: ReadableStream<Uint8Array>; data: (bytes: Uint8Array) => void; end: () => void; fail: (error: Error) => void };
type State = {
  abort: AbortController;
  /** The body this side reads: the response for a stream it opened, the request for one it accepted. */
  body?: Body;
  resolve?: (response: Response) => void;
  reject?: (error: Error) => void;
  /** Wakes the writer waiting for credit. */
  credit?: () => void;
  /** Chunks the other side's reader has granted this side's writer and it has not sent yet. */
  credits: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Whether the other side opened it (counted against `accepted`, not `opened`). */
  accepted: boolean;
  /**
   * The consumer the stream belongs to (`classify`: `app:<name>`, `scope:<name>`), for the per-kind cap and so
   * a revoked grant or scope ends its streams alone.
   */
  kind?: string;
  /** What else it rests on (`restsOn`): taken away, it ends too. No cap of its own. */
  rest?: string;
};
/** How long a request waits for its answer to start; a caller whose work takes longer (a forwarded model call) says so. */
const RESPONSE_TIMEOUT_MS = 30_000;
export type RequestOptions = { responseTimeoutMs?: number };
export type ChannelOptions = {
  /** Who a request belongs to, from its metadata; undefined = no consumer (a catalogue round), counted in the totals only. */
  classify?: (meta: unknown) => string | undefined;
  /** A second grant a stream needs beside its kind's, for `cancelKinds`. */
  restsOn?: (meta: unknown) => string | undefined;
  limits?: Partial<StreamLimits>;
};

export class PackageChannel {
  private readonly states = new Map<string, State>();
  private closed = false;
  private readonly limits: StreamLimits;
  /** Credits beyond each stream's first that this side's readers hold (outstanding or buffered), out of `windowPool`. */
  private poolUsed = 0;
  /** Whether a reader was given less than its window because the pool was short; a release then offers it again. */
  private poolShort = false;
  /** The readers that have started and not ended, each by its credit check. */
  private readonly readers = new Set<() => void>();
  constructor(private readonly sendWire: (frame: string | Uint8Array) => void, private readonly handler: (meta: unknown, body: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<Response>, private readonly prefix: "a" | "b", private readonly onClose?: () => void, private readonly options: ChannelOptions = {}) {
    this.limits = { ...STREAM_LIMITS, ...options.limits };
  }

  /**
   * Send one request. A full budget on either side answers `503` with `REFUSED_HEADER` (this side's at
   * once, the other side's when its refusal arrives) and the channel stays up; a closed channel throws.
   */
  async request(meta: unknown, body: ReadableStream<Uint8Array> | null = null, signal?: AbortSignal, opts: RequestOptions = {}): Promise<Response> {
    if (this.closed) throw new Error("connection unavailable");
    if (signal?.aborted) throw new Error("request aborted");
    const kind = this.options.classify?.(meta);
    const full = this.full(false, kind);
    if (full) { await body?.cancel().catch(() => {}); return refused(full); }
    const id = `${this.prefix}-${crypto.randomUUID()}`;
    const s: State = { abort: new AbortController(), credits: 0, accepted: false, ...(kind ? { kind } : {}) };
    this.states.set(id, s);
    const response = new Promise<Response>((resolve, reject) => { s.resolve = resolve; s.reject = reject; });
    s.body = this.body(id);
    s.timer = setTimeout(() => this.cancel(id, new Error("remote response timed out")), opts.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS);
    const onAbort = () => this.cancel(id, new Error("request aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    s.abort.signal.addEventListener("abort", () => signal?.removeEventListener("abort", onAbort), { once: true });
    try { this.send({ kind: "open", id, meta }); }
    catch (e) { this.cancel(id, e as Error); }
    void this.pump(id, s, body);
    return response;
  }

  receive(frame: string | Uint8Array): void {
    try {
      if (this.closed) throw new Error("channel closed");
      if (typeof frame !== "string") { this.receiveData(frame); return; }
      if (frame.length > MAX_MESSAGE) throw new Error("oversized channel frame");
      const doc = read(fields, JSON.parse(frame), "invalid channel frame");
      const m = read(envelope, doc, "invalid channel frame");
      if (m.kind === "open") {
        if (m.id.startsWith(this.prefix) || this.states.has(m.id)) throw new Error("invalid stream open");
        const kind = this.options.classify?.(doc.meta);
        const full = this.full(true, kind);
        // A full budget refuses this one request and keeps no state for it: later frames for the id are dropped.
        if (full) { this.send({ kind: "response", id: m.id, status: 503, headers: [["content-type", "application/json"], [REFUSED_HEADER, full]] }); this.send({ kind: "end", id: m.id }); return; }
        const rest = this.options.restsOn?.(doc.meta);
        const s: State = { abort: new AbortController(), credits: 0, accepted: true, ...(kind ? { kind } : {}), ...(rest ? { rest } : {}) };
        this.states.set(m.id, s); s.body = this.body(m.id);
        void this.respond(m.id, s, doc.meta);
        return;
      }
      const s = this.states.get(m.id);
      if (!s) return; // Late credit/cancel after a stream completed, or frames of a refused one.
      switch (m.kind) {
        case "response": {
          if (!s.resolve) throw new Error("invalid response frame");
          const { status, headers } = read(responseFrame, doc, "invalid response frame");
          clearTimeout(s.timer);
          const why = status === 503 ? headers.find(([name]) => name === REFUSED_HEADER)?.[1] : undefined;
          // The other side's refusal: its `end` follows and finishes the stream.
          if (why !== undefined) { s.resolve(refused(String(why).slice(0, 200))); s.resolve = undefined; s.reject = undefined; break; }
          const noBody = [204, 205, 304].includes(status);
          s.resolve(new Response(noBody ? null : s.body!.stream, { status, headers }));
          s.resolve = undefined; s.reject = undefined;
          if (noBody) void s.body!.stream.cancel();
          break;
        }
        case "end": s.body!.end(); if (!m.id.startsWith(this.prefix)) break; this.finish(m.id); break;
        case "credit": {
          const { n } = read(creditFrame, doc, "invalid stream credit");
          if (s.credits + n > this.limits.window) throw new Error("stream credit beyond the window");
          s.credits += n; s.credit?.(); s.credit = undefined; break;
        }
        case "cancel": this.cancel(m.id, new Error("remote cancelled request"), false); break;
        default: throw new Error("unknown channel frame");
      }
    } catch (e) { this.close((e as Error).message); }
  }

  /**
   * End every stream the other side opened for one of `kinds` (`app:<name>`, `scope:<name>`: a revoked grant
   * or scope): its handler is aborted, the other side is told, and frames arriving for it later are dropped.
   * The channel and other streams stay.
   */
  cancelKinds(kinds: readonly string[], reason = "access revoked"): number {
    let n = 0;
    for (const [id, s] of [...this.states]) {
      if (!s.accepted || ![s.kind, s.rest].some((k) => k !== undefined && kinds.includes(k))) continue;
      this.cancel(id, new Error(reason)); n++;
    }
    return n;
  }

  cancelApps(apps: readonly string[], reason = "application access revoked"): number { return this.cancelKinds(apps.map((a) => `app:${a}`), reason); }

  /** Streams open now, by who opened them; for tests and the status of a connection. */
  counts(): { opened: number; accepted: number } {
    let accepted = 0;
    for (const s of this.states.values()) if (s.accepted) accepted++;
    return { opened: this.states.size - accepted, accepted };
  }

  /** Credits beyond each stream's first that this side's readers hold now; for tests. */
  pool(): number { return this.poolUsed; }

  close(reason = "connection closed"): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of [...this.states.keys()]) this.cancel(id, new Error(reason), false);
    this.onClose?.();
  }

  /** Why one more stream in this direction (and of this kind) does not fit, or undefined when it does. */
  private full(accepted: boolean, kind: string | undefined): string | undefined {
    let total = 0, same = 0;
    for (const s of this.states.values()) {
      if (s.accepted !== accepted) continue;
      total++;
      if (kind !== undefined && s.kind === kind) same++;
    }
    const limit = accepted ? this.limits.accepted : this.limits.opened;
    if (total >= limit) return `stream limit reached (${limit} ${accepted ? "accepted" : "opened"})`;
    if (kind !== undefined && same >= this.limits.perKind) return `stream limit reached for ${kind} (${this.limits.perKind})`;
    return undefined;
  }

  private async respond(id: string, s: State, meta: unknown): Promise<void> {
    try {
      const response = await this.handler(meta, s.body!.stream, s.abort.signal);
      if (s.abort.signal.aborted) { await response.body?.cancel().catch(() => {}); return; }
      const headers = [...response.headers].filter(([name]) => name !== "set-cookie" && name !== REFUSED_HEADER);
      for (const cookie of response.headers.getSetCookie()) headers.push(["set-cookie", cookie]);
      this.send({ kind: "response", id, status: response.status, headers });
      await this.pump(id, s, response.body, this.limits.creditIdleMs);
      this.finish(id);
    } catch (e) { this.cancel(id, e as Error); }
  }

  /** A binary body chunk: the stream's id from its header, the payload to the stream's reader. */
  private receiveData(frame: Uint8Array): void {
    if (frame.length <= DATA_HEADER || frame.length > DATA_HEADER + CHUNK || frame[0] !== DATA || (frame[1] !== 0x61 && frame[1] !== 0x62)) throw new Error("invalid body frame");
    const hex = Buffer.from(frame.subarray(2, DATA_HEADER)).toString("hex");
    const id = `${String.fromCharCode(frame[1]!)}-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    // Late data after a stream completed or was cancelled, or for a refused one. The payload is copied: a
    // chunk may wait in the reader's queue, and `slice` on a Buffer (what a server socket hands over) is a view.
    this.states.get(id)?.body?.data(new Uint8Array(frame.subarray(DATA_HEADER)));
  }

  /**
   * The body this side reads for one stream. No credit goes out before its consumer first reads; from then on
   * the reader keeps up to its window granted (one credit of its own, the rest from the shared pool), and
   * grants again once at least half of that has been read, so a fast stream sends a credit frame per half
   * window and a stream left only its own credit works one chunk per round trip. A chunk counts against the
   * window from its credit until the consumer takes it; the end, a cancel or a failure gives everything back.
   */
  private body(id: string): Body {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let waiting: (() => void) | undefined;
    const queue: Uint8Array[] = [];
    // `ended`: the writer said `end` (what is queued is still read); `closed`: nothing more is read.
    let outstanding = 0, pooled = 0, started = false, ended = false, closed = false;
    const settle = () => {
      const now = ended || closed ? 0 : Math.max(0, outstanding + queue.length - 1);
      this.poolUsed += now - pooled; pooled = now;
    };
    const grant = () => {
      if (!started || ended || closed) return;
      const wide = this.limits.window - 1;
      const extra = Math.min(wide, Math.max(0, this.limits.windowPool - this.poolUsed + pooled));
      if (extra < wide) this.poolShort = true;
      const target = 1 + extra, n = target - outstanding - queue.length;
      if (n < Math.ceil(target / 2)) return;
      outstanding += n; settle();
      try { this.send({ kind: "credit", id, n }); }
      catch (e) { fail(e as Error); this.cancel(id, e as Error); }
    };
    /** After this reader took less from the pool: another reader the pool cut short may take it, else this one goes on. */
    const released = () => { settle(); if (this.poolShort) this.offer(); else grant(); };
    const stop = () => {
      closed = true; queue.length = 0; outstanding = 0; this.readers.delete(grant);
      waiting?.(); waiting = undefined; released();
    };
    const fail = (e: Error) => { if (closed || ended) return; controller.error(e); stop(); };
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => { controller = c; },
      pull: () => {
        if (closed) return;
        if (!started) { started = true; this.readers.add(grant); }
        const next = queue.shift();
        if (next) {
          controller.enqueue(next);
          if (ended && !queue.length) { closed = true; controller.close(); } else released();
          return;
        }
        if (ended) { closed = true; controller.close(); return; }
        return new Promise<void>((resolve) => { waiting = resolve; grant(); });
      },
      cancel: () => { if (closed) return; stop(); this.cancel(id, new Error("body cancelled")); },
    }, { highWaterMark: 0 });
    return {
      stream,
      data: (bytes) => {
        if (closed) return;
        if (ended || outstanding === 0) throw new Error("body arrived without credit");
        outstanding--;
        if (!waiting) { queue.push(bytes); return; }
        controller.enqueue(bytes); const resolve = waiting; waiting = undefined; resolve();
        released();
      },
      end: () => {
        if (closed || ended) return;
        ended = true; outstanding = 0; this.readers.delete(grant);
        if (!queue.length) { closed = true; controller.close(); waiting?.(); waiting = undefined; }
        settle(); if (this.poolShort) this.offer();
      },
      fail,
    };
  }

  /** Pool credits came back: every started reader checks whether it may grant more. */
  private offer(): void {
    this.poolShort = false;
    for (const grant of [...this.readers]) grant();
  }

  /** Send `stream` as data frames, one per credit; with `idleMs`, a chunk left waiting that long for credit cancels the stream. */
  private async pump(id: string, s: State, stream: ReadableStream<Uint8Array> | null, idleMs?: number): Promise<void> {
    const reader = stream?.getReader();
    const abort = () => { void reader?.cancel().catch(() => {}); s.credit?.(); s.credit = undefined; };
    s.abort.signal.addEventListener("abort", abort, { once: true });
    try {
      if (reader) for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let at = 0; at < value.length; at += CHUNK) {
          if (s.credits === 0 && !s.abort.signal.aborted) {
            const stalled = idleMs ? setTimeout(() => this.cancel(id, new Error("remote reader stalled")), idleMs) : undefined;
            await new Promise<void>((resolve) => { s.credit = resolve; });
            clearTimeout(stalled);
          }
          if (s.abort.signal.aborted) return;
          s.credits--;
          this.sendData(id, value.subarray(at, at + CHUNK));
        }
      }
      if (!s.abort.signal.aborted) this.send({ kind: "end", id });
    } catch (e) { this.cancel(id, e as Error); }
    finally { s.abort.signal.removeEventListener("abort", abort); reader?.releaseLock(); }
  }

  private send(m: Wire): void {
    if (this.closed) throw new Error("connection closed");
    const text = JSON.stringify(m);
    if (text.length > MAX_MESSAGE) throw new Error("oversized channel frame");
    this.sendWire(text);
  }
  private sendData(id: string, bytes: Uint8Array): void {
    if (this.closed) throw new Error("connection closed");
    const frame = new Uint8Array(DATA_HEADER + bytes.length);
    frame[0] = DATA; frame[1] = id.charCodeAt(0);
    frame.set(Buffer.from(id.slice(2).replaceAll("-", ""), "hex"), 2);
    frame.set(bytes, DATA_HEADER);
    this.sendWire(frame);
  }
  private finish(id: string): void {
    const s = this.states.get(id);
    if (!s) return;
    this.states.delete(id); clearTimeout(s.timer); s.abort.abort(); s.credit?.();
    // A body not read to its end by now never gets more data (frames for the id are dropped): fail it, which gives its credits back.
    s.body?.fail(new Error("stream finished"));
  }
  private cancel(id: string, error: Error, notify = true): void {
    const s = this.states.get(id);
    if (!s) return;
    if (notify && !this.closed) { try { this.send({ kind: "cancel", id }); } catch { /* transport gone */ } }
    s.reject?.(error); s.body?.fail(error); this.finish(id);
  }
}

/** The answer to a request that did not fit: JSON like every other refusal, with the reason in `REFUSED_HEADER` too. */
function refused(reason: string): Response {
  return Response.json({ ok: false, error: reason }, { status: 503, headers: { [REFUSED_HEADER]: reason, "cache-control": "no-store" } });
}
