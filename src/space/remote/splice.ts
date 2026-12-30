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
  /** As good as new, so it need not be kept. */
  get full(): boolean { this.fill(); return this.level >= this.burst; }
}

function flow(from: Duplex, to: Duplex, meter?: Meter): void {
  from.on("data", (chunk: Buffer) => {
    const wait = meter?.take(chunk.length) ?? 0;
    const taken = to.write(chunk);
    if (taken && !wait) return;
    from.pause();
    let left = (taken ? 0 : 1) + (wait ? 1 : 0);
    const go = () => { if (--left === 0) from.resume(); };
    if (!taken) to.once("drain", go);
    if (wait) setTimeout(go, wait);
  });
  from.on("end", () => to.end());
}

const HALF_OPEN_MS = 30_000;

/** Joins two connections both ways, each read only as fast as the other takes it; one that fails or closes takes the other with it. */
export function splice(a: Duplex, b: Duplex, meter?: Meter, onClose?: () => void, halfOpenMs = HALF_OPEN_MS): void {
  let closed = false, quiet: ReturnType<typeof setTimeout> | undefined;
  const close = () => { if (closed) return; closed = true; clearTimeout(quiet); a.destroy(); b.destroy(); onClose?.(); };
  for (const s of [a, b]) { s.on("error", close); s.on("close", close); }
  if (a.destroyed || b.destroyed) return close();
  flow(a, b, meter); flow(b, a, meter);
  // Who hung up looks the same as who ended first and still reads; the second is given time while something comes.
  const wait = () => { clearTimeout(quiet); if (!closed) quiet = setTimeout(close, halfOpenMs); };
  for (const [s, other] of [[a, b], [b, a]] as const) s.on("end", () => { wait(); other.on("data", wait); });
  a.resume(); b.resume();
}
