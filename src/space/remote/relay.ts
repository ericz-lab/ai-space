import { randomBytes } from "node:crypto";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from "node:tls";
import { CONNECT_LABEL, helloKey, isSpaceLabel, PING_EVERY_MS, readLines, sendLine, SILENT_MS, signedChallenge, spaceLabel } from "./protocol.ts";
import { serverName } from "./sni.ts";
import { Bucket, Held, Meter, splice } from "./splice.ts";

/**
 * The relay (docs/remote.md#the-relay): one public port where Spaces wait and visitors arrive. It reads the name a
 * visitor's TLS begins with, asks that Space to dial in for it, and passes the bytes on. It holds no key of a Space, so
 * what it passes stays closed to it; it knows which Space, from which address, when and how much.
 */

export type RelayLimits = {
  spaces: number;
  /** Visitors' connections to one Space at a time, how many of them from one address, and all connections of one address. */
  streamsPerSpace: number;
  streamsPerVisitor: number;
  streamsPerAddress: number;
  /** New connections, as [a second, at once]: of one address, of one address as a visitor, and for one Space. */
  arrivals: [number, number];
  visits: [number, number];
  visitsPerSpace: [number, number];
  /** Bytes a second for one Space, both ways together, and what may pass at once. */
  bytesPerSecond: number;
  burstBytes: number;
  /** What visitors and Spaces that do not read may leave in memory, all together, and `stillMs`: how long one may stand still. */
  heldBytes: number;
  stillMs: number;
  /** A connection where nothing moves for this long is closed. */
  idleMs: number;
};
export const RELAY_LIMITS: RelayLimits = { spaces: 200, streamsPerSpace: 192, streamsPerVisitor: 40, streamsPerAddress: 512, arrivals: [100, 500], visits: [10, 120], visitsPerSpace: [30, 200], bytesPerSecond: 2_000_000, burstBytes: 8_000_000, heldBytes: 64 * 1024 ** 2, stillMs: 60_000, idleMs: 5 * 60_000 };

export type RelayOptions = {
  zone: string;
  /** The port visitors use, when it is not the one listened on. */
  publicPort?: number;
  listen: { host: string; port: number };
  /** The certificate of `connect.<zone>`. */
  tls: { key: string; cert: string };
  /** Which Spaces may connect, by their label. */
  allows: (label: string) => boolean;
  limits?: Partial<RelayLimits>;
  log?: (line: string) => void;
  /** Waits of the handshakes, for tests. */
  helloMs?: number;
  openMs?: number;
};

type Space = { label: string; control: TLSSocket; meter: Meter; visits: Bucket; streams: number; from: Map<string, number>; heardAt: number; proofs: string[] };
type Waiting = { visitor: Socket; label: string; timer: ReturnType<typeof setTimeout> };

export class Relay {
  readonly connectHost: string;
  private readonly limits: RelayLimits;
  private readonly spaces = new Map<string, Space>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly addresses = new Map<string, number>();
  private readonly arrivals = new Map<string, Bucket>();
  private readonly visits = new Map<string, Bucket>();
  private readonly open = new Set<Socket>();
  private front?: Server;
  private inner?: TlsServer;
  private innerPort = 0;
  private readonly held: Held;
  private timer?: ReturnType<typeof setInterval>;
  private count?: ReturnType<typeof setInterval>;

  constructor(private readonly o: RelayOptions) {
    this.connectHost = `${CONNECT_LABEL}.${o.zone}`;
    this.limits = { ...RELAY_LIMITS, ...o.limits };
    this.held = new Held(this.limits.heldBytes);
  }

  /** The Spaces connected now. */
  labels(): string[] { return [...this.spaces.keys()]; }
  /** The DNS proofs at `_acme-challenge.<label>.<zone>`, for the name server. */
  proofs(name: string): string[] {
    const tail = `.${this.o.zone}`, head = "_acme-challenge.";
    return name.startsWith(head) && name.endsWith(tail) ? this.spaces.get(name.slice(head.length, -tail.length))?.proofs ?? [] : [];
  }
  port(): number { return (this.front?.address() as AddressInfo | null)?.port ?? 0; }

  async start(): Promise<void> {
    await this.setCertificate(this.o.tls);
    this.front = createServer({ allowHalfOpen: true, noDelay: true }, (s) => this.arrive(s));
    await new Promise<void>((done, fail) => { this.front!.once("error", fail); this.front!.listen(this.o.listen.port, this.o.listen.host, done); });
    this.timer = setInterval(() => this.ping(), PING_EVERY_MS);
    this.timer.unref?.();
    // Often, because a socket that stands still has read its megabyte within a moment.
    this.count = setInterval(() => this.held.recount(), 100);
    this.count.unref?.();
  }

  /** The certificate Spaces are answered with from now on; connections already made stay. */
  async setCertificate(tls: { key: string; cert: string }): Promise<void> {
    const next = createTlsServer({ ...tls, allowHalfOpen: true, minVersion: "TLSv1.2" }, (s) => this.space(s));
    next.on("tlsClientError", () => {});
    await new Promise<void>((done, fail) => { next.once("error", fail); next.listen(0, "127.0.0.1", done); });
    const before = this.inner;
    this.inner = next; this.innerPort = (next.address() as AddressInfo).port;
    before?.close();
  }

  close(): void {
    clearInterval(this.timer); clearInterval(this.count);
    this.front?.close(); this.inner?.close();
    for (const s of this.open) s.destroy();
    for (const s of this.spaces.values()) s.control.destroy();
    for (const w of this.waiting.values()) clearTimeout(w.timer);
    this.waiting.clear(); this.spaces.clear();
  }

  private ping(): void {
    this.held.sweep(this.limits.stillMs);
    for (const buckets of [this.arrivals, this.visits]) for (const [from, b] of buckets) if (b.full) buckets.delete(from);
    for (const s of this.spaces.values()) {
      if (Date.now() - s.heardAt > SILENT_MS) s.control.destroy();
      else sendLine(s.control, { ping: 1 });
    }
  }

  /** A connection on the public port: a Space for `connect.<zone>`, a visitor for any other name of the zone. */
  private arrive(socket: Socket): void {
    const from = socket.remoteAddress ?? "";
    const count = this.addresses.get(from) ?? 0;
    socket.on("error", () => socket.destroy());
    if (count >= this.limits.streamsPerAddress || !this.may(this.arrivals, from, this.limits.arrivals)) { socket.destroy(); return; }
    this.addresses.set(from, count + 1);
    this.open.add(socket);
    socket.on("close", () => {
      this.open.delete(socket);
      const n = (this.addresses.get(from) ?? 1) - 1;
      if (n > 0) this.addresses.set(from, n); else this.addresses.delete(from);
    });
    socket.setTimeout(this.o.helloMs ?? 5000, () => socket.destroy());
    let held: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      held = held.length ? Buffer.concat([held, chunk]) : chunk;
      const name = serverName(held);
      if (name === "more" && held.length < 40_000) return;
      socket.pause(); socket.off("data", onData);
      if (!name || name === "more") { socket.destroy(); return; }
      socket.unshift(held);
      if (name === this.connectHost) {
        socket.setTimeout(this.limits.idleMs);
        splice(socket, connect({ host: "127.0.0.1", port: this.innerPort, allowHalfOpen: true, noDelay: true }), { held: this.held });
      } else this.visitor(socket, name, from);
    };
    socket.on("data", onData);
  }

  private may(buckets: Map<string, Bucket>, from: string, [rate, burst]: [number, number]): boolean {
    let b = buckets.get(from);
    if (!b) buckets.set(from, (b = new Bucket(rate, burst)));
    return b.take();
  }

  private visitor(socket: Socket, name: string, from: string): void {
    const tail = `.${this.o.zone}`;
    const label = name.endsWith(tail) ? name.slice(0, -tail.length).split(".").at(-1)! : "";
    const space = this.spaces.get(label);
    const mine = space?.from.get(from) ?? 0;
    // The address before the Space: one that knocks too often must not use up what the Space takes from everybody.
    if (!space || space.streams >= this.limits.streamsPerSpace || mine >= this.limits.streamsPerVisitor || !this.may(this.visits, from, this.limits.visits) || !space.visits.take()) { socket.destroy(); return; }
    space.streams++; space.from.set(from, mine + 1);
    const token = randomBytes(24).toString("base64url"), openMs = this.o.openMs ?? 10_000;
    const timer = setTimeout(() => { this.waiting.delete(token); socket.destroy(); }, openMs);
    // A visitor that says nothing after its first message never finished the handshake and only holds a place.
    const hello = socket.bytesRead;
    const silent = setTimeout(() => { if (socket.bytesRead <= hello) socket.destroy(); }, openMs * 1.5);
    socket.on("close", () => {
      clearTimeout(timer); clearTimeout(silent);
      this.waiting.delete(token);
      space.streams--;
      const n = (space.from.get(from) ?? 1) - 1;
      if (n > 0) space.from.set(from, n); else space.from.delete(from);
    });
    this.waiting.set(token, { visitor: socket, label, timer });
    socket.setTimeout(this.limits.idleMs);
    sendLine(space.control, { open: token });
  }

  /** A Space's connection, once its TLS stands: what its first line says it is. */
  private space(socket: TLSSocket): void {
    socket.on("error", () => socket.destroy());
    const late = setTimeout(() => socket.destroy(), this.o.helloMs ?? 5000);
    socket.on("close", () => clearTimeout(late));
    let key: ReturnType<typeof helloKey>, nonce = "", me: Space | undefined;
    const lines = readLines(socket, (m) => {
      if (me) return this.told(me, m);
      if (m.hello === "data" && typeof m.token === "string") {
        clearTimeout(late); lines.stop();
        const w = this.waiting.get(m.token);
        this.waiting.delete(m.token);
        const owner = w && this.spaces.get(w.label);
        if (!w || !owner) { socket.destroy(); w?.visitor.destroy(); return; }
        clearTimeout(w.timer);
        // After the microtask in which `stop` puts back what followed the line.
        queueMicrotask(() => splice(w.visitor, socket, { pace: owner.meter, held: this.held }));
        return;
      }
      if (m.hello === "control" && !key) {
        key = helloKey(m.key);
        if (!key) { socket.destroy(); return; }
        nonce = randomBytes(24).toString("base64url");
        sendLine(socket, { challenge: nonce });
        return;
      }
      if (key && signedChallenge(key.key, this.connectHost, nonce, m.sig)) {
        clearTimeout(late);
        me = this.welcome(socket, spaceLabel(key.der));
        return;
      }
      socket.destroy();
    });
  }

  private welcome(control: TLSSocket, label: string): Space | undefined {
    const before = this.spaces.get(label);
    const refusal = !isSpaceLabel(label) || !this.o.allows(label) ? "not-allowed" : !before && this.spaces.size >= this.limits.spaces ? "full" : undefined;
    if (refusal) { sendLine(control, { error: refusal, label }); control.end(); return undefined; }
    before?.control.destroy();
    const me: Space = { label, control, meter: before?.meter ?? new Meter(this.limits.bytesPerSecond, this.limits.burstBytes), visits: before?.visits ?? new Bucket(...this.limits.visitsPerSpace), streams: 0, from: new Map(), heardAt: Date.now(), proofs: [] };
    this.spaces.set(label, me);
    control.on("end", () => control.destroy());
    control.on("close", () => { if (this.spaces.get(label) === me) { this.spaces.delete(label); this.o.log?.(`[relay] ${label} left`); } });
    sendLine(control, { ok: true, host: `${label}.${this.o.zone}`, port: this.o.publicPort ?? this.port() });
    this.o.log?.(`[relay] ${label} is here`);
    return me;
  }

  private told(s: Space, m: Record<string, unknown>): void {
    s.heardAt = Date.now();
    if (Array.isArray(m.txt)) {
      const values = m.txt.filter((v): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v));
      if (values.length !== m.txt.length || values.length > 4) return void s.control.destroy();
      s.proofs = values;
      sendLine(s.control, { txt: "ok" });
    }
  }
}
