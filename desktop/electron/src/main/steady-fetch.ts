/**
 * Requests to a Space over a network that loses connections without a word
 * (docs/remote.md#a-phones-network): `on` for a paired Space, whose way in is one long wire through a
 * relay; every other Space's requests pass as they are.
 *
 * - A GET without an answer in a few seconds is given up and asked again over a new connection. The
 *   last try has no end of its own: the Space may only be slow, and the caller's signal ends it.
 * - A write is sent once, and over a connection nothing was sent on before: Chromium by itself sends
 *   any request again, a POST too, when the kept connection it went out on ends without an answer, and
 *   the first may have arrived.
 *
 * No Electron here: `renew` is the session's `closeAllConnections`, which lets go of the kept
 * connections, ends those just being made and takes no further request on those in use (it does not end
 * what waits on them); `write` is session-fetch.ts's `writeFetch`.
 */
import type { ProxyFetch } from "./proxy.ts";

/** How long the first tries of a GET may take for their headers. */
export const GET_ENDS_MS = [4_000, 5_000];

type Options = {
  fetch: ProxyFetch;
  /** Sends once, over a new connection. */
  write: ProxyFetch;
  on: () => boolean;
  renew: () => Promise<void>;
  /** A connection died: an answer came only over a new one. */
  onLost?: () => void;
  endsMs?: readonly number[];
};

export class SteadyFetch {
  private readonly waiting = new Set<() => void>();
  /** Counts the renewals. */
  private renewals = 0;

  constructor(private readonly o: Options) {}

  /** What waits for an answer is asked again now: the network it went out on is gone. */
  again(): void {
    for (const give of [...this.waiting]) give();
  }

  /**
   * New connections from here on. `since`: the count of renewals when what failed began; one made after
   * that is enough. Each also ends the connections just being made, so that a renewal for every request
   * that waits would keep a slow network from ever making one.
   */
  async renew(since = this.renewals): Promise<void> {
    if (since !== this.renewals) return;
    this.renewals++;
    await this.o.renew().catch(() => {});
  }

  get generation(): number {
    return this.renewals;
  }

  readonly fetch: ProxyFetch = async (url, init) => {
    if (!this.o.on()) return this.o.fetch(url, init);
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return this.o.write(url, init);
    const ends = this.o.endsMs ?? GET_ENDS_MS;
    for (let i = 0, lost = false; ; i++) {
      const signal = init.signal ?? undefined;
      const began = this.renewals;
      const ctrl = new AbortController();
      let given = false;
      const giveUp = () => {
        given = true;
        ctrl.abort(new Error("no answer in time"));
      };
      const stop = () => ctrl.abort(signal?.reason);
      if (signal?.aborted) stop();
      // Stays for the body: the caller's end is the answer's too.
      else signal?.addEventListener("abort", stop, { once: true });
      const late = ends[i] === undefined ? undefined : setTimeout(giveUp, ends[i]);
      this.waiting.add(giveUp);
      try {
        const r = await this.o.fetch(url, { ...init, signal: ctrl.signal });
        if (lost) this.o.onLost?.();
        return r;
      } catch (e) {
        signal?.removeEventListener("abort", stop);
        if (!given || signal?.aborted) throw e;
        lost = true;
        await this.renew(began);
      } finally {
        clearTimeout(late);
        this.waiting.delete(giveUp);
      }
    }
  };
}

/**
 * Pools for the writes, one write in each at a time, and no more pools than there ever were writes at once.
 * A write has its pool until its answer is over: `go` calls `ended` when the body ends, fails or is let go;
 * an answer with no body, or none at all, frees it at once.
 */
export class WriteLanes<S> {
  private readonly lanes: { pool: S; busy: boolean }[] = [];

  constructor(private readonly make: (n: number) => S) {}

  async send(go: (pool: S, ended: () => void) => Promise<Response>): Promise<Response> {
    let lane = this.lanes.find((l) => !l.busy);
    if (!lane) this.lanes.push((lane = { pool: this.make(this.lanes.length), busy: false }));
    const mine = lane;
    mine.busy = true;
    let over = false;
    const ended = () => {
      // Once: the pool may be another write's by the time a second end is told.
      if (!over) mine.busy = false;
      over = true;
    };
    try {
      const r = await go(mine.pool, ended);
      if (!r.body) ended();
      return r;
    } catch (e) {
      ended();
      throw e;
    }
  }
}

/** The events of Electron's `IncomingMessage` this reads. */
type Incoming = {
  on(event: "data", cb: (chunk: Buffer) => void): unknown;
  on(event: "end" | "aborted", cb: () => void): unknown;
  on(event: "error", cb: (e: Error) => void): unknown;
};

/**
 * An answer's body as a stream, taken off the network as it comes, read or not: `ended` is told when the
 * network is done with it, so a caller that never reads its answer holds nothing.
 */
export function answerBody(res: Incoming, abort: () => void, ended?: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      res.on("data", (chunk) => c.enqueue(new Uint8Array(chunk)));
      res.on("end", () => (ended?.(), c.close()));
      res.on("error", (e) => (ended?.(), c.error(e)));
      res.on("aborted", () => (ended?.(), c.error(new Error("aborted"))));
    },
    cancel() {
      ended?.();
      abort();
    },
  });
}
