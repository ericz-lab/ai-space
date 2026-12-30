import type { Duplex } from "node:stream";

/** Holds one Space's traffic to `rate` bytes a second, with `burst` bytes at once. */
export class Meter {
  private level: number;
  private at: number;
  constructor(private readonly rate: number, private readonly burst: number, private readonly now: () => number = Date.now) { this.level = burst; this.at = now(); }
  /** Counts `bytes` and says how long to wait before reading more. */
  take(bytes: number): number {
    const now = this.now();
    this.level = Math.min(this.burst, this.level + ((now - this.at) / 1000) * this.rate) - bytes;
    this.at = now;
    return this.level >= 0 ? 0 : Math.ceil((-this.level / this.rate) * 1000);
  }
}

/** Lets `burst` through at once and `rate` a second after that. */
export class Bucket {
  private level: number;
  private at: number;
  constructor(private readonly rate: number, private readonly burst: number, private readonly now: () => number = Date.now) { this.level = burst; this.at = now(); }
  private fill(): void { const now = this.now(); this.level = Math.min(this.burst, this.level + ((now - this.at) / 1000) * this.rate); this.at = now; }
  take(): boolean { this.fill(); if (this.level < 1) return false; this.level--; return true; }
  /** How many `take` would let through now, in parts of one. */
  get left(): number { this.fill(); return this.level; }
  /** As good as new, so it need not be kept. */
  get full(): boolean { this.fill(); return this.level >= this.burst; }
}

/** Says how long to wait before reading more after `bytes` passed. */
export type Pace = { take(bytes: number): number };

/**
 * What was read and not passed on yet, over all connections of a relay. One that stands still keeps up to a megabyte,
 * most of it read by its socket after the pause, so together they get `limit` bytes: past it, whoever has stood still
 * longest is closed.
 */
export class Held {
  private readonly still = new Map<object, { size: () => number; bytes: number; since: number; close: () => void }>();
  private total = 0;
  constructor(private readonly limit: number, private readonly now: () => number = Date.now) {}
  get bytes(): number { return this.total; }
  add(by: object, size: () => number, close: () => void): void {
    this.drop(by);
    const bytes = size();
    this.still.set(by, { size, bytes, since: this.now(), close }); this.total += bytes;
    this.shrink();
  }
  drop(by: object): void { const h = this.still.get(by); if (h) { this.still.delete(by); this.total -= h.bytes; } }
  /** Looks again at what each one holds by now; called every second. */
  recount(): void {
    this.total = 0;
    for (const h of this.still.values()) this.total += h.bytes = h.size();
    this.shrink();
  }
  /** Closes what has not moved for `ms`. */
  sweep(ms: number): void {
    for (const [by, h] of this.still) { if (this.now() - h.since < ms) return; this.drop(by); h.close(); }
  }
  private shrink(): void {
    for (const [oldest, h] of this.still) { if (this.total <= this.limit) return; this.drop(oldest); h.close(); }
  }
}

function flow(from: Duplex, to: Duplex, close: () => void, pace?: Pace, held?: Held): void {
  const waits = () => from.readableLength + to.writableLength;
  from.on("data", (chunk: Buffer) => {
    const wait = pace?.take(chunk.length) ?? 0;
    const taken = to.write(chunk);
    if (taken && !wait) return;
    from.pause();
    held?.add(from, waits, close);
    let left = (taken ? 0 : 1) + (wait ? 1 : 0);
    const go = () => { if (--left === 0) { held?.drop(from); from.resume(); } };
    if (!taken) to.once("drain", go);
    if (wait) setTimeout(go, wait);
  });
  from.on("end", () => to.end());
}

const HALF_OPEN_MS = 30_000;

export type SpliceOptions = { pace?: Pace; held?: Held; onClose?: () => void; halfOpenMs?: number };

/** Joins two connections both ways, each read only as fast as the other takes it; one that fails or closes takes the other with it. */
export function splice(a: Duplex, b: Duplex, { pace, held, onClose, halfOpenMs = HALF_OPEN_MS }: SpliceOptions = {}): void {
  let closed = false, quiet: ReturnType<typeof setTimeout> | undefined;
  const close = () => { if (closed) return; closed = true; clearTimeout(quiet); held?.drop(a); held?.drop(b); a.destroy(); b.destroy(); onClose?.(); };
  for (const s of [a, b]) { s.on("error", close); s.on("close", close); }
  if (a.destroyed || b.destroyed) return close();
  flow(a, b, close, pace, held); flow(b, a, close, pace, held);
  // Who hung up looks the same as who ended first and still reads; the second is given time while something comes.
  const wait = () => { clearTimeout(quiet); if (!closed) quiet = setTimeout(close, halfOpenMs); };
  for (const [s, other] of [[a, b], [b, a]] as const) s.on("end", () => { wait(); other.on("data", wait); });
  a.resume(); b.resume();
}
