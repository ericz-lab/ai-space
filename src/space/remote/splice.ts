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

/** Joins two connections both ways, each read only as fast as the other takes it; one that fails or closes takes the other with it. */
export function splice(a: Duplex, b: Duplex, meter?: Meter, onClose?: () => void): void {
  let closed = false;
  const close = () => { if (closed) return; closed = true; a.destroy(); b.destroy(); onClose?.(); };
  for (const s of [a, b]) { s.on("error", close); s.on("close", close); }
  if (a.destroyed || b.destroyed) return close();
  flow(a, b, meter); flow(b, a, meter);
  a.resume(); b.resume();
}
