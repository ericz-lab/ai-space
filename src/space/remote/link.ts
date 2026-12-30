import { type KeyObject, sign } from "node:crypto";
import { connect as connectSocket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { CONNECT_LABEL, challengeText, type RelayAddress, readLines, sendLine, SILENT_MS, spaceLabel } from "./protocol.ts";
import { NO_CERTIFICATE } from "./trouble.ts";
import { splice } from "./splice.ts";

/**
 * This Space's side of the relay (docs/remote.md#the-relay): one connection it dials and keeps, and one more for each
 * visitor the relay announces, joined to the remote entry's own socket on this machine (entry.ts). The Space opens no
 * port; nothing the relay sends reaches anything but that socket.
 */

export type LinkState = { state: "connecting" } | { state: "connected"; host: string; port: number } | { state: "refused"; reason: string; at?: string };

export type LinkOptions = {
  relay: RelayAddress;
  key: KeyObject;
  /** The public key as the hello sends it. */
  publicDer: Uint8Array;
  /** The remote entry's socket, while it listens. */
  entry: () => string | undefined;
  onState: (s: LinkState) => void;
  /** Told with every ping: until when the relay slows this Space down, undefined when it does not. */
  onSlow?: (until: string | undefined) => void;
  log?: (line: string) => void;
  /** For tests: where the relay really is, and the authority its certificate comes from. */
  dial?: { host: string; port: number; ca?: string };
  retryMs?: number;
};

/** A refusal the Space cannot mend by asking again soon. */
const REFUSED_RETRY_MS = 10 * 60_000;
const DIAL_MS = 15_000;
/** What this Space dials for visitors, whatever the relay asks: open at once, and not yet standing. */
const MAX_VISITORS = 256, MAX_DIALS = 48;

/** From a ping's `Use`; a relay from before it says none. */
function slowUntil(use: unknown): string | undefined {
  const { slow, until } = (use ?? {}) as { slow?: unknown; until?: unknown };
  return slow === true && typeof until === "string" && Number.isFinite(Date.parse(until)) ? new Date(until).toISOString() : undefined;
}

export class RelayLink {
  private control?: TLSSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly visitors = new Set<TLSSocket>();
  private dials = 0;
  private stopped = true;
  private failures = 0;
  private heardAt = 0;
  private watch?: ReturnType<typeof setInterval>;
  private proofWaiters: ((refused?: Error) => void)[] = [];
  private connected = false;

  constructor(private readonly o: LinkOptions) {}

  private get connectHost(): string { return `${CONNECT_LABEL}.${this.o.relay.zone}`; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.watch = setInterval(() => { if (this.control && Date.now() - this.heardAt > SILENT_MS) this.control.destroy(); }, 10_000);
    this.watch.unref?.();
    this.dialIn();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer); clearInterval(this.watch);
    this.control?.destroy();
    this.cut();
  }

  /** Ends every visitor's connection now. Who may still come in connects again by itself. */
  cut(): void { for (const v of this.visitors) v.destroy(); this.visitors.clear(); }
  /** @public How many visitors' connections are open; read by the tests. */
  open(): number { return this.visitors.size; }

  /** Has the relay's name server show `values` as this Space's DNS proofs; resolves once it does. */
  prove(values: string[]): Promise<void> {
    const c = this.control;
    if (!c || !this.connected) return Promise.reject(new Error("not connected to the relay"));
    return new Promise((done, fail) => {
      const late = setTimeout(() => fail(new Error("the relay did not take the DNS proof")), DIAL_MS);
      this.proofWaiters.push((refused) => { clearTimeout(late); if (refused) fail(refused); else done(); });
      sendLine(c, { txt: values });
    });
  }

  private tls(): TLSSocket {
    const { host, port, ca } = this.o.dial ?? { host: this.connectHost, port: this.o.relay.port, ca: undefined };
    const s = connectTls({ host, port, servername: this.connectHost, ...(ca ? { ca } : {}) });
    // A visitor may end its side first and still read the answer.
    s.allowHalfOpen = true;
    s.setNoDelay(true);
    s.on("error", () => s.destroy());
    const late = setTimeout(() => s.destroy(), DIAL_MS);
    s.once("secureConnect", () => clearTimeout(late));
    s.once("close", () => clearTimeout(late));
    return s;
  }

  private dialIn(): void {
    if (this.stopped) return;
    this.o.onState({ state: "connecting" });
    const c = this.tls();
    this.control = c; this.heardAt = Date.now(); this.connected = false;
    let refused: string | undefined;
    c.once("end", () => c.destroy());
    c.once("secureConnect", () => sendLine(c, { hello: "control", key: Buffer.from(this.o.publicDer).toString("base64url") }));
    readLines(c, (m) => {
      this.heardAt = Date.now();
      if (typeof m.challenge === "string") sendLine(c, { sig: sign(null, challengeText(this.connectHost, m.challenge), this.o.key).toString("base64url") });
      else if (m.ok === true && typeof m.host === "string" && typeof m.port === "number") {
        // The name is this key's own; the relay has none to give.
        const mine = `${spaceLabel(this.o.publicDer)}.${this.o.relay.zone}`;
        if (m.host !== mine || !Number.isInteger(m.port) || m.port < 1 || m.port > 65_535) return void c.destroy();
        this.connected = true; this.failures = 0;
        this.o.onState({ state: "connected", host: m.host, port: m.port });
      } else if (typeof m.error === "string") { refused = m.error.slice(0, 80); this.o.onState({ state: "refused", reason: refused, ...(typeof m.at === "string" && Number.isFinite(Date.parse(m.at)) ? { at: new Date(m.at).toISOString() } : {}) }); }
      else if (m.ping) { sendLine(c, { pong: 1 }); this.o.onSlow?.(slowUntil(m.use)); }
      else if (m.txt === "ok") { for (const done of this.proofWaiters.splice(0)) done(); }
      else if (m.txt === "wait") { for (const done of this.proofWaiters.splice(0)) done(new Error(NO_CERTIFICATE)); }
      else if (typeof m.open === "string") this.visitor(m.open);
    });
    c.once("close", () => {
      if (this.control !== c) return;
      this.control = undefined; this.connected = false;
      if (this.stopped) return;
      if (!refused) this.o.onState({ state: "connecting" });
      const wait = refused ? REFUSED_RETRY_MS : Math.min(60_000, (this.o.retryMs ?? 1000) * 2 ** Math.min(6, this.failures++)) * (0.75 + Math.random() / 2);
      this.timer = setTimeout(() => this.dialIn(), wait);
      this.timer.unref?.();
    });
  }

  private visitor(token: string): void {
    const path = this.o.entry();
    if (!path || this.visitors.size >= MAX_VISITORS || this.dials >= MAX_DIALS) return;
    const s = this.tls();
    this.visitors.add(s); this.dials++;
    let dialling = true;
    const dialled = () => { if (dialling) { dialling = false; this.dials--; } };
    s.once("close", () => { this.visitors.delete(s); dialled(); });
    s.once("secureConnect", () => {
      dialled();
      sendLine(s, { hello: "data", token });
      splice(s, connectSocket({ path, allowHalfOpen: true }));
    });
  }
}
