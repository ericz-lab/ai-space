import { array, decode, int, number, object, optional, refine, string } from "../decode.ts";
import { writeFileAtomic } from "../host-fs.ts";
import { isSpaceLabel, type Refusal } from "./protocol.ts";
import { Bucket } from "./splice.ts";

/**
 * The Spaces a relay knows (docs/remote.md#who-gets-a-place): who has a place, who waits for one, whose certificate is
 * still to come, and how much passed for each this month. A Space with a place always gets in; only new ones are
 * counted. It is kept in one small file, `spaces.json`, without any address: those are in memory alone.
 */

export type RegisterLimits = {
  /** Places. A Space keeps its own while it is away. */
  spaces: number;
  /** New Spaces a day: of one address, and of all. */
  newPerAddress: number;
  newPerDay: number;
  /** First certificates a week for all Spaces together; the authority gives a domain 50 (docs/remote.md#certificates-a-week). */
  certificatesPerWeek: number;
  /** A Space away this long gives its place up when somebody needs it; after the second it is forgotten in any case. */
  awayDays: number;
  forgetDays: number;
  /** What may pass for one Space in a month, and for all, before it is slowed down. */
  bytesPerMonth: number;
  relayBytesPerMonth: number;
};

const DAY = 86_400_000;
/** A Space that asked for no certificate by then has its share of the week's given to the next. */
const CERTIFICATE_MS = DAY;
/** A Space in the queue asks again within 13 minutes (link.ts); one silent for longer went away. */
const QUEUE_MS = 30 * 60_000, QUEUE_MOST = 500;

type Place = { since: number; seen: number; certifiedAt?: number; bytes: number };
const count = refine(number, (n) => n >= 0, "must not be negative");
const file = object({
  month: refine(string, (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m), "must be a month like 2026-01"),
  bytes: count,
  /** The week's certificates left at `at`, in parts of one. */
  certificates: object({ left: number, at: int(0) }),
  spaces: array(object({ label: refine(string, isSpaceLabel, "must be a Space's name"), since: int(0), seen: int(0), certifiedAt: optional(int(0)), bytes: count })),
});

export type RegisterOptions = { limits: RegisterLimits; path?: string; now?: () => number; log?: (line: string) => void };

export class Register {
  private readonly places = new Map<string, Place>();
  private readonly queue = new Map<string, { from: string; asked: number }>();
  private readonly fromAddress = new Map<string, Bucket>();
  private readonly today: Bucket;
  private readonly now: () => number;
  private month: string;
  private ends: number;
  private total = 0;
  private certificates: { left: number; at: number };
  private changed = false;
  private writing: Promise<void> = Promise.resolve();
  private failing = false;

  private constructor(private readonly o: RegisterOptions) {
    this.now = o.now ?? Date.now;
    this.month = monthOf(this.now()); this.ends = endOf(this.month);
    this.certificates = { left: o.limits.certificatesPerWeek, at: this.now() };
    this.today = this.perDay(o.limits.newPerDay);
  }

  /** Reads what was kept. A file that cannot be read stops it: beginning anew would give every known Space's place away. */
  static async open(o: RegisterOptions): Promise<Register> {
    const r = new Register(o);
    if (!o.path || !(await Bun.file(o.path).exists())) return r;
    const kept = decode(await Bun.file(o.path).text(), file, o.path);
    r.month = kept.month; r.ends = endOf(kept.month); r.total = kept.bytes; r.certificates = kept.certificates;
    for (const { label, ...place } of kept.spaces) r.places.set(label, place);
    return r;
  }

  get size(): number { return this.places.size; }
  get waiting(): number { return this.queue.size; }
  get passed(): number { this.turn(); return this.total; }
  all(): [string, Readonly<Place>][] { this.turn(); return [...this.places]; }
  place(label: string): Readonly<Place> | undefined { this.turn(); return this.places.get(label); }

  /**
   * Whether this Space gets in; a new one gets a place here. `listed`: whoever runs the relay named it, so neither
   * its address nor the day is counted. `here`: the Spaces connected now, whose places nobody else gets.
   */
  admit(label: string, from: string, { listed = false, here }: { listed?: boolean; here: (label: string) => boolean }): Refusal | undefined {
    const now = this.now(), known = this.places.get(label);
    if (known) { known.seen = now; this.changed = true; return undefined; }
    const full = this.places.size >= this.o.limits.spaces, oldest = full ? this.longestAway(here) : undefined;
    if (full && oldest === undefined) return { error: "full" };
    if (!listed && this.bucketOf(from).left < 1) return { error: "address" };
    this.leaveQueue(now);
    if (!this.queue.has(label)) {
      // As many wait from one address as could come in from it in a day, so it cannot fill the queue either.
      if (!listed && [...this.queue.values()].filter((q) => q.from === from).length >= this.o.limits.newPerAddress) return { error: "address" };
      if (this.queue.size >= QUEUE_MOST) return { error: "wait" };
    }
    this.queue.set(label, { from, asked: now });
    const turn = [...this.queue.keys()].indexOf(label) + 1, wait = this.waitFor(turn, listed);
    if (wait > 0) return { error: "wait", at: new Date(now + wait).toISOString() };
    this.queue.delete(label);
    if (!listed) { this.today.take(); this.bucketOf(from).take(); }
    if (oldest !== undefined) { this.forget(oldest); this.o.log?.(`[relay] ${oldest} was away for ${this.o.limits.awayDays} days or more and gave its place up`); }
    this.places.set(label, { since: now, seen: now, bytes: 0 });
    this.changed = true;
    void this.save();
    this.o.log?.(`[relay] new space ${label}: ${this.places.size} of ${this.o.limits.spaces} places taken, certificates for ${Math.max(0, this.free())} more now`);
    return undefined;
  }

  /** A Space asks for a certificate. False when its share went to another and the week has none left. */
  certify(label: string): boolean {
    const p = this.places.get(label);
    if (!p) return false;
    // The same names again are a renewal, which the authority does not count.
    if (p.certifiedAt !== undefined) return true;
    if (!this.reserved(p) && this.free() < 1) return false;
    this.refill(); this.certificates.left--;
    p.certifiedAt = this.now(); this.changed = true;
    void this.save();
    return true;
  }

  /** First certificates that can be promised now. */
  free(): number {
    this.refill();
    let promised = 0;
    for (const p of this.places.values()) if (this.reserved(p)) promised++;
    return Math.floor(this.certificates.left + 1e-6) - promised;
  }

  /** Counts what passed for a Space. */
  used(label: string, bytes: number): void {
    this.turn();
    this.total += bytes; this.changed = true;
    const p = this.places.get(label);
    if (p) p.bytes += bytes;
  }
  /** Whether a Space is slowed down: its month's amount passed, or the relay's. */
  slow(label: string): boolean {
    this.turn();
    return this.total >= this.o.limits.relayBytesPerMonth || (this.places.get(label)?.bytes ?? 0) >= this.o.limits.bytesPerMonth;
  }
  /** When the month's amounts begin again. */
  until(): string { this.turn(); return new Date(this.ends).toISOString(); }

  /** To be called now and then: who is here is noted, who is away too long is forgotten. */
  tidy(here: (label: string) => boolean): void {
    const now = this.now();
    this.leaveQueue(now);
    for (const [from, b] of this.fromAddress) if (b.full) this.fromAddress.delete(from);
    for (const [label, p] of this.places) {
      if (here(label)) { p.seen = now; this.changed = true; }
      // One that came, asked for nothing and left was never set up.
      else if (now - p.seen > (p.certifiedAt === undefined ? CERTIFICATE_MS : this.o.limits.forgetDays * DAY)) this.forget(label);
    }
  }
  forget(label: string): void { if (this.places.delete(label)) this.changed = true; }

  /** Writes what changed. A disk that is full costs the counts since the last write, not the relay. */
  save(): Promise<void> {
    const { path } = this.o;
    if (!path) return Promise.resolve();
    return (this.writing = this.writing.then(async () => {
      if (!this.changed) return;
      this.changed = false; this.refill();
      const text = JSON.stringify({ month: this.month, bytes: this.total, certificates: this.certificates, spaces: [...this.places].map(([label, p]) => ({ label, ...p })) });
      try { await writeFileAtomic(path, text, { mode: 0o600 }); this.failing = false; }
      catch (e) { this.changed = true; if (!this.failing) this.o.log?.(`[relay] ${path} was not written: ${(e as Error).message}`); this.failing = true; }
    }));
  }

  private reserved(p: Place): boolean { return p.certifiedAt === undefined && this.now() - p.since < CERTIFICATE_MS; }
  private perDay(n: number): Bucket { return new Bucket(n / 86_400, n, this.now); }
  private bucketOf(from: string): Bucket {
    let b = this.fromAddress.get(from);
    if (!b) this.fromAddress.set(from, (b = this.perDay(this.o.limits.newPerAddress)));
    return b;
  }
  /** How long the `turn`th in the queue waits for both a certificate and its place in the day. */
  private waitFor(turn: number, listed: boolean): number {
    const { certificatesPerWeek, newPerDay } = this.o.limits;
    const certificate = this.free() >= turn ? 0 : ((turn - (this.free() + (this.certificates.left % 1))) / certificatesPerWeek) * 7 * DAY;
    return Math.ceil(Math.max(certificate, listed ? 0 : ((turn - this.today.left) / newPerDay) * DAY, 0));
  }
  /** Certificates come back one by one, as the authority counts them. */
  private refill(): void {
    const { certificatesPerWeek: most } = this.o.limits, now = this.now(), c = this.certificates;
    this.certificates = { left: Math.min(most, c.left + (Math.max(0, now - c.at) / (7 * DAY)) * most), at: now };
  }
  private leaveQueue(now: number): void { for (const [label, q] of this.queue) if (now - q.asked > QUEUE_MS) this.queue.delete(label); }
  /** The Space whose place a new one may have when all are taken. */
  private longestAway(here: (label: string) => boolean): string | undefined {
    let oldest: string | undefined, seen = this.now() - this.o.limits.awayDays * DAY;
    for (const [label, p] of this.places) if (p.seen < seen && !here(label)) { oldest = label; seen = p.seen; }
    return oldest;
  }
  /** Begins the amounts anew with the calendar month (UTC). */
  private turn(): void {
    if (this.now() < this.ends) return;
    this.month = monthOf(this.now()); this.ends = endOf(this.month); this.total = 0; this.changed = true;
    for (const p of this.places.values()) p.bytes = 0;
  }
}

const monthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7);
const endOf = (month: string): number => { const [y, m] = month.split("-").map(Number) as [number, number]; return Date.UTC(y, m, 1); };
