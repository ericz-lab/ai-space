/**
 * One pairing of this computer with a Space, from the pasted link to the credential
 * (docs/remote.md#pairing; the iPhone's is mobile/ios/AISpace/Live/PairingSession.swift). It makes its
 * own claim, so an answer the network lost is asked for again without a new code. A try ends early and
 * the next one goes over a new connection (docs/remote.md#a-phones-network). It says nothing in the
 * log: what it holds are secrets. No Electron here: `ask` is src/main/features/pairing.ts's.
 */
import { claimAnswer, type Credential, makeClaim, type PairingAnswer, type PairingEnd, type PairingLink, type PairingState, waitAnswer } from "../core/pairing.ts";

export type PairingReply = { status: number; body: string; credential: Credential | null };
/** One request over a connection of its own, given up after `endMs`. */
export type PairingAsk = (path: string, body: Record<string, string>, endMs: number) => Promise<PairingReply>;

/** How long each try may take, and the wait before the next. */
export const ENDS_MS = [4_000, 5_000, 6_000, 6_000, 6_000, 6_000];
export const WAITS_MS = [500, 500, 1_000, 1_000, 2_000];
/** Between two questions whether Allow was clicked. */
export const PAUSE_MS = 1_500;
/** So many questions in a row without an answer, and it says that nobody answers. */
export const PATIENCE = 10;

/** The certificate of what answered is not the Space's (Chromium's `ERR_CERT_*` and the refusals of its TLS). */
export const isUntrusted = (e: unknown) => /ERR_(?:CERT_|SSL_|BAD_SSL|INSECURE_RESPONSE)/.test(e instanceof Error ? e.message : String(e));

const isOver = (s: PairingState) => s.kind !== "connecting" && s.kind !== "allow";

type Options = {
  link: PairingLink;
  ask: PairingAsk;
  /** Takes the credential; false when it could not be kept. */
  keep: (c: Credential) => Promise<boolean>;
  onChange: () => void;
  sleep?: (ms: number) => Promise<void>;
  claim?: string;
};

export class Pairing {
  state: PairingState = { kind: "connecting" };
  /** The last try brought no answer, and it is tried again. */
  retrying = false;
  private readonly claim: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private number: string | null = null;
  /** Counts the starts: what an earlier one still brings is dropped. */
  private turn = 0;

  constructor(private readonly o: Options) {
    this.claim = o.claim ?? makeClaim();
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get host(): string {
    return this.o.link.host;
  }

  /** Begins, or goes on after nobody answered: with the claim it has, and the number once there is one. */
  start(): Promise<void> {
    const turn = ++this.turn;
    this.set(this.number ? { kind: "allow", number: this.number } : { kind: "connecting" }, false);
    return this.run(turn);
  }

  stop(): void {
    this.turn++;
  }

  /** The computer woke, or its network changed: what hung on the old connection does not come any more. */
  wake(): void {
    if (!isOver(this.state) || this.state.kind === "unreachable") void this.start();
  }

  private set(state: PairingState, retrying: boolean): void {
    this.state = state;
    this.retrying = retrying;
    this.o.onChange();
  }

  private async run(turn: number): Promise<void> {
    const now = () => turn === this.turn;
    const end = (kind: PairingEnd | "done") => {
      if (now()) this.set({ kind }, false);
    };
    if (!this.number) {
      const said = await this.handIn(now);
      if (!now()) return;
      if ("end" in said) return end(said.end);
      this.number = said.number;
      this.set({ kind: "allow", number: said.number }, false);
    }
    for (let lost = 0; ; ) {
      await this.sleep(lost ? WAITS_MS[0]! : PAUSE_MS);
      if (!now()) return;
      const r = await this.once("/pair/wait", { claim: this.claim }, lost, waitAnswer);
      if (!now()) return;
      if (r === "untrusted") return end(r);
      switch (r.answer.kind) {
        case "approved":
          return end(r.credential && (await this.o.keep(r.credential).catch(() => false)) ? "done" : "notKept");
        case "refused":
          return end("refused");
        case "over":
          return end("expired");
        case "waiting":
          lost = 0;
          if (this.retrying) this.set(this.state, false);
          break;
        default:
          if (++lost >= PATIENCE) return end("unreachable");
          if (!this.retrying) this.set(this.state, true);
      }
    }
  }

  private async handIn(now: () => boolean): Promise<{ number: string } | { end: PairingEnd }> {
    for (let i = 0; i < ENDS_MS.length; i++) {
      if (i) {
        if (!this.retrying) this.set(this.state, true);
        await this.sleep(WAITS_MS[i - 1]!);
      }
      if (!now()) break;
      const r = await this.once("/pair/claim", { code: this.o.link.code, claim: this.claim }, i, claimAnswer);
      if (!now()) break;
      if (r === "untrusted") return { end: r };
      if (r.answer.kind === "number") return { number: r.answer.number };
      if (r.answer.kind === "away") continue;
      return { end: r.answer.kind === "over" ? "expired" : "notASpace" };
    }
    return { end: "unreachable" };
  }

  private async once(path: string, body: Record<string, string>, tried: number, read: (status: number, body: string) => PairingAnswer): Promise<"untrusted" | { answer: PairingAnswer; credential: Credential | null }> {
    try {
      const r = await this.o.ask(path, body, ENDS_MS[Math.min(tried, ENDS_MS.length - 1)]!);
      return { answer: read(r.status, r.body), credential: r.credential };
    } catch (e) {
      return isUntrusted(e) ? "untrusted" : { answer: { kind: "away" }, credential: null };
    }
  }
}
