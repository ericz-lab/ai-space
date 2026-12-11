import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The two checks in front of a socket that opens a shell or a screen (docs/terminal.md#trust-boundary):
 * the optional passphrase on the request that asks for a session, and the one-time ticket the socket then
 * carries. The web terminal and the remote desktop each hold one of each; neither keeps any state of its
 * own here, so each service's numbers (tries, lock, ticket life) are its own.
 */

export type PassphraseCheck = "ok" | "required" | "wrong" | "locked";

export type PassphraseGateOptions = {
  /** The configured passphrase, read on every check; empty means none is required. */
  expected: () => string;
  /** Wrong passphrases within `lockMs` that lock the gate. */
  tries: number;
  /** How long the lock lasts, and the window the wrong tries are counted in. */
  lockMs: number;
  now?: () => number;
  /** Told when a run of wrong passphrases locks the gate. */
  onLock?: () => void;
};

/**
 * A passphrase compared in constant time for equal lengths, with a lockout: `tries` wrong ones within
 * `lockMs` lock it for `lockMs`, for every caller, the right passphrase included. A missing one is
 * `required` and does not count; a right one clears the count. One gate per service: the count is not
 * per session, peer or client.
 */
export class PassphraseGate {
  private failures: number[] = [];
  private lockedUntil = 0;

  constructor(private readonly opts: PassphraseGateOptions) {}

  /** `given` is the header value, or null when the header is absent. */
  check(given: string | null): PassphraseCheck {
    const expected = this.opts.expected();
    if (!expected) return "ok";
    const now = this.now();
    if (now < this.lockedUntil) return "locked";
    if (given === null || given === "") return "required";
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(expected, "utf8");
    // timingSafeEqual throws on unequal lengths: those are wrong without comparing (the length is not hidden).
    if (a.length === b.length && timingSafeEqual(a, b)) {
      this.failures = [];
      return "ok";
    }
    this.failures = this.failures.filter((t) => now - t < this.opts.lockMs);
    this.failures.push(now);
    if (this.failures.length >= this.opts.tries) {
      this.lockedUntil = now + this.opts.lockMs;
      this.failures = [];
      this.opts.onLock?.();
      return "locked";
    }
    return "wrong";
  }

  /** Milliseconds until the lock lifts; 0 when the gate is not locked. */
  lockedFor(): number {
    return Math.max(0, this.lockedUntil - this.now());
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }
}

/**
 * One-time tickets: 24 random bytes, base64url, each bound to the value it was issued for (a reserved
 * session). `redeem` takes a ticket out whether or not it is still valid, so it never works twice; the
 * caller decides what an expired one means (both services drop the reservation). A ticket never redeemed
 * stays until the caller `revoke`s it, which both services do when the reservation ends or is swept.
 */
export class TicketBook<T> {
  private readonly live = new Map<string, { value: T; expiresAt: number }>();

  constructor(private readonly opts: { ttlMs: number; now?: () => number }) {}

  get ttlMs(): number {
    return this.opts.ttlMs;
  }

  /** `issuedAt`: the caller's own reading of the clock, so its reservation and the ticket expire together. */
  issue(value: T, issuedAt = this.now()): { ticket: string; expiresAt: number } {
    const ticket = randomBytes(24).toString("base64url");
    const expiresAt = issuedAt + this.opts.ttlMs;
    this.live.set(ticket, { value, expiresAt });
    return { ticket, expiresAt };
  }

  /** Undefined for an unknown or used ticket; `expired` when it was redeemed after its time (valid up to and including `expiresAt`). */
  redeem(ticket: string): { value: T; expired: boolean } | undefined {
    const t = this.live.get(ticket);
    if (!t) return undefined;
    this.live.delete(ticket);
    return { value: t.value, expired: this.now() > t.expiresAt };
  }

  revoke(ticket: string): void {
    this.live.delete(ticket);
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }
}
