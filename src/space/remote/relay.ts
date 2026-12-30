import { randomBytes } from "node:crypto";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from "node:tls";
import { array, boolean, type Decoded, number, object, record, string } from "../decode.ts";
import { CONNECT_LABEL, helloKey, isSpaceLabel, PING_EVERY_MS, readLines, type Refusal, sendLine, SILENT_MS, signedChallenge, spaceLabel, type Use } from "./protocol.ts";
import { Register, type RegisterLimits } from "./register.ts";
import { serverName } from "./sni.ts";
import { Bucket, Held, Meter, type Pace, splice } from "./splice.ts";

/**
 * The relay (docs/remote.md#the-relay): one public port where Spaces wait and visitors arrive. It reads the name a
 * visitor's TLS begins with, asks that Space to dial in for it, and passes the bytes on. It holds no key of a Space, so
 * what it passes stays closed to it; it knows which Space, from which address, when and how much.
 */

/** What one Space, one address and everybody together can take; the reasons are in docs/remote.md#what-one-machine-holds. */
export type RelayLimits = RegisterLimits & {
  /** Spaces connected from one address before it gets no new one in. */
  spacesPerAddress: number;
  /** Visitors' connections: of the whole relay, to one Space, how many of them from one address, to a Space that is slowed down, and all connections of one address. */
  streams: number;
  streamsPerSpace: number;
  streamsPerVisitor: number;
  streamsWhenSlow: number;
  streamsPerAddress: number;
  /** All connections on the public port, those that did not say yet what they are among them. */
  connections: number;
  /** Networks (IPv4 /24, IPv6 /48) that may visit one Space in a day. */
  networksPerDay: number;
  /** New connections, as [a second, at once]: of one address, of one address as a visitor, for one Space, and of Spaces from one address. */
  arrivals: [number, number];
  visits: [number, number];
  visitsPerSpace: [number, number];
  knocks: [number, number];
  /** Bytes a second, both ways together, and what may pass at once: for one Space, for one that is slowed down, and for all. */
  bytesPerSecond: number;
  burstBytes: number;
  slowBytesPerSecond: number;
  slowBurstBytes: number;
  lineBytesPerSecond: number;
  /** What visitors and Spaces that do not read may leave in memory, all together, and `stillMs`: how long one may stand still. */
  heldBytes: number;
  /** No visitor gets in while the process holds more than this; the unit's MemoryMax is above it. */
  memoryBytes: number;
  stillMs: number;
  /** A connection where nothing moves for this long is closed. */
  idleMs: number;
};
const MB = 1024 ** 2, GB = 1024 ** 3;
export const RELAY_LIMITS: RelayLimits = {
  spaces: 500, spacesPerAddress: 10, newPerAddress: 3, newPerDay: 20, certificatesPerWeek: 40, awayDays: 30, forgetDays: 180,
  bytesPerMonth: 10 * GB, relayBytesPerMonth: 1000 * GB,
  streams: 2000, streamsPerSpace: 192, streamsPerVisitor: 40, streamsWhenSlow: 24, streamsPerAddress: 512, connections: 5000, networksPerDay: 300,
  arrivals: [100, 500], visits: [10, 120], visitsPerSpace: [30, 200], knocks: [0.5, 60],
  bytesPerSecond: 2 * MB, burstBytes: 8 * MB, slowBytesPerSecond: 64 * 1024, slowBurstBytes: MB, lineBytesPerSecond: 10 * MB,
  heldBytes: 64 * MB, memoryBytes: 300 * MB, stillMs: 60_000, idleMs: 5 * 60_000,
};

export type RelayOptions = {
  zone: string;
  /** The port visitors use, when it is not the one listened on. */
  publicPort?: number;
  listen: { host: string; port: number };
  /** The certificate of `connect.<zone>`. */
  tls: { key: string; cert: string };
  /** The Spaces that may connect, by their label; without it every Space may. Undefined: the list cannot be read now. */
  allows?: (label: string) => boolean | undefined;
  /** The Spaces that may not, whoever else may. */
  blocks?: (label: string) => boolean;
  /** The file the known Spaces are kept in (register.ts); without it they are forgotten with the process. */
  register?: string;
  limits?: Partial<RelayLimits>;
  log?: (line: string) => void;
  now?: () => number;
  /** Waits of the handshakes, for tests. */
  helloMs?: number;
  openMs?: number;
};

/** Why a connection was turned away: a Space at the door, or a visitor. */
export type Turned = Refusal["error"] | "too-often" | "no-such-space" | "space-busy" | "relay-busy" | "too-many-networks";

const most = object({ now: number, most: number });
/** What `space relay status` shows. It names no address and nothing a visitor asked for. */
export const relayStatus = object({
  zone: string, startedAt: string, memoryBytes: number, heldBytes: number,
  connections: most, streams: most,
  spaces: object({ connected: number, places: number, most: number, waiting: number }),
  certificates: object({ free: number, perWeek: number }),
  month: object({ bytes: number, most: number, until: string }),
  /** By reason (`Turned`), since the start. */
  turnedAway: record(number),
  each: array(object({ label: string, connected: boolean, streams: number, networksToday: number, bytes: number, slow: boolean, since: string, seen: string, certified: boolean })),
});
export type RelayStatus = Decoded<typeof relayStatus>;

/** What a Space uses. It outlives the Space's connection, so hanging up and coming back begins nothing anew. */
type Traffic = { pace: Pace; visits: Bucket; streams: number; from: Map<string, number>; visitors: Set<Socket>; networks: Set<string>; day: number };
type Space = { label: string; from: string; control: TLSSocket; heardAt: number; proofs: string[]; traffic: Traffic };
type Waiting = { visitor: Socket; label: string; timer: ReturnType<typeof setTimeout> };

const SAVE_EVERY_MS = 5 * 60_000;
const DAY = 86_400_000;

export class Relay {
  readonly connectHost: string;
  private readonly limits: RelayLimits;
  private readonly spaces = new Map<string, Space>();
  private readonly traffic = new Map<string, Traffic>();
  private known?: Register;
  private readonly line: Meter;
  private readonly held: Held;
  private readonly turnedAway: Partial<Record<Turned, number>> = {};
  private readonly startedAt: number;
  private readonly now: () => number;
  private streams = 0;
  private savedAt = 0;
  /** Whose connection a port on the inside is: the inner server sees only this machine. */
  private readonly behind = new Map<number, string>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly addresses = new Map<string, number>();
  private readonly arrivals = new Map<string, Bucket>();
  private readonly visits = new Map<string, Bucket>();
  private readonly knocks = new Map<string, Bucket>();
  private readonly open = new Set<Socket>();
  private front?: Server;
  private inner?: TlsServer;
  private innerPort = 0;
  private timer?: ReturnType<typeof setInterval>;
  private count?: ReturnType<typeof setInterval>;
  private weigh?: ReturnType<typeof setInterval>;
  /** Too much memory in use for another visitor. */
  private heavy = false;
  private cleanedAt = 0;

  constructor(private readonly o: RelayOptions) {
    this.connectHost = `${CONNECT_LABEL}.${o.zone}`;
    this.limits = { ...RELAY_LIMITS, ...o.limits };
    this.now = o.now ?? Date.now;
    this.startedAt = this.savedAt = this.now();
    this.line = new Meter(this.limits.lineBytesPerSecond, this.limits.lineBytesPerSecond, this.now);
    this.held = new Held(this.limits.heldBytes, this.now);
  }

  /** Read by `start`, before anybody can connect. */
  private get register(): Register { return this.known!; }

  /** The Spaces connected now. */
  labels(): string[] { return [...this.spaces.keys()]; }
  /** The DNS proofs at `_acme-challenge.<label>.<zone>`, for the name server. */
  proofs(name: string): string[] {
    const tail = `.${this.o.zone}`, head = "_acme-challenge.";
    return name.startsWith(head) && name.endsWith(tail) ? this.spaces.get(name.slice(head.length, -tail.length))?.proofs ?? [] : [];
  }
  port(): number { return (this.front?.address() as AddressInfo | null)?.port ?? 0; }

  async start(): Promise<void> {
    this.known = await Register.open({ limits: this.limits, now: this.now, ...(this.o.register ? { path: this.o.register } : {}), ...(this.o.log ? { log: this.o.log } : {}) });
    await this.setCertificate(this.o.tls);
    this.front = createServer({ allowHalfOpen: true, noDelay: true }, (s) => this.arrive(s));
    await new Promise<void>((done, fail) => { this.front!.once("error", fail); this.front!.listen(this.o.listen.port, this.o.listen.host, done); });
    this.timer = setInterval(() => this.ping(), PING_EVERY_MS);
    this.timer.unref?.();
    // Often, because a socket that stands still has read its megabyte within a moment.
    this.count = setInterval(() => this.held.recount(), 100);
    this.count.unref?.();
    this.weigh = setInterval(() => this.look(), 1000);
    this.weigh.unref?.();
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

  /** Ends every connection; resolves once what is known of the Spaces is written. */
  close(): Promise<void> {
    clearInterval(this.timer); clearInterval(this.count); clearInterval(this.weigh);
    this.front?.close(); this.inner?.close();
    for (const s of this.open) s.destroy();
    for (const s of this.spaces.values()) s.control.destroy();
    for (const w of this.waiting.values()) clearTimeout(w.timer);
    this.known?.tidy((label) => this.spaces.has(label));
    this.waiting.clear(); this.spaces.clear();
    return this.known?.save() ?? Promise.resolve();
  }

  status(): RelayStatus {
    const { limits: l, register } = this, iso = (ms: number) => new Date(ms).toISOString();
    return {
      zone: this.o.zone, startedAt: iso(this.startedAt), memoryBytes: process.memoryUsage.rss(), heldBytes: this.held.bytes,
      connections: { now: this.open.size, most: l.connections }, streams: { now: this.streams, most: l.streams },
      spaces: { connected: this.spaces.size, places: register.size, most: l.spaces, waiting: register.waiting },
      certificates: { free: Math.max(0, register.free()), perWeek: l.certificatesPerWeek },
      month: { bytes: register.passed, most: l.relayBytesPerMonth, until: register.until() },
      turnedAway: { ...this.turnedAway },
      each: register.all().map(([label, p]) => {
        const t = this.traffic.get(label);
        return { label, connected: this.spaces.has(label), streams: t?.streams ?? 0, networksToday: t && t.day === this.today() ? t.networks.size : 0, bytes: p.bytes, slow: register.slow(label), since: iso(p.since), seen: iso(p.seen), certified: p.certifiedAt !== undefined };
      }),
    };
  }

  /** Lets go of every Space that is blocked by now, or no longer on the list. A list that cannot be read changes nothing. */
  recheck(): void {
    for (const [label, t] of this.traffic) {
      const error = this.barred(label, true), s = this.spaces.get(label);
      if (!error || (!s && t.streams === 0)) continue;
      this.o.log?.(`[relay] ${label} is ${error === "blocked" ? "blocked" : "no longer on the list"}: let go`);
      this.turn(error);
      if (s) this.refuse(s.control, label, { error });
      for (const v of t.visitors) v.destroy();
      this.spaces.delete(label);
    }
  }
  private barred(label: string, inside = false): "blocked" | "not-allowed" | undefined {
    if (this.o.blocks?.(label)) return "blocked";
    const allowed = this.o.allows ? this.o.allows(label) ?? inside : true;
    return allowed ? undefined : "not-allowed";
  }
  private refuse(control: TLSSocket, label: string, refusal: Refusal): void { sendLine(control, { ...refusal, label }); control.end(); }
  private turn(why: Turned): void { this.turnedAway[why] = (this.turnedAway[why] ?? 0) + 1; }
  private today(): number { return Math.floor(this.now() / DAY); }

  /** The last guard: whatever the other limits missed, nobody new comes in while the process is this big. */
  private look(): void {
    this.heavy = process.memoryUsage.rss() > this.limits.memoryBytes;
    if (this.heavy && Date.now() - this.cleanedAt > 10_000) { this.cleanedAt = Date.now(); Bun.gc(true); }
  }

  private ping(): void {
    const here = (label: string) => this.spaces.has(label);
    this.held.sweep(this.limits.stillMs);
    this.register.tidy(here);
    if (this.now() - this.savedAt >= SAVE_EVERY_MS) { this.savedAt = this.now(); void this.register.save(); }
    for (const [label, t] of this.traffic) if (!here(label) && t.streams === 0 && t.day !== this.today()) this.traffic.delete(label);
    for (const buckets of [this.arrivals, this.visits, this.knocks]) for (const [from, b] of buckets) if (b.full) buckets.delete(from);
    for (const s of this.spaces.values()) {
      if (Date.now() - s.heardAt > SILENT_MS) s.control.destroy();
      else sendLine(s.control, { ping: 1, use: this.use(s.label) });
    }
  }

  private use(label: string): Use {
    return { bytes: this.register.place(label)?.bytes ?? 0, of: this.limits.bytesPerMonth, slow: this.register.slow(label), until: this.register.until() };
  }

  /** A connection on the public port: a Space for `connect.<zone>`, a visitor for any other name of the zone. */
  private arrive(socket: Socket): void {
    const from = addressKey(socket.remoteAddress ?? "");
    const count = this.addresses.get(from) ?? 0;
    socket.on("error", () => socket.destroy());
    const why = this.open.size >= this.limits.connections ? "relay-busy" : count >= this.limits.streamsPerAddress || !this.may(this.arrivals, from, this.limits.arrivals) ? "too-often" : undefined;
    if (why) { this.turn(why); socket.destroy(); return; }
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
        const inner = connect({ host: "127.0.0.1", port: this.innerPort, allowHalfOpen: true, noDelay: true });
        let port: number | undefined;
        inner.once("connect", () => { port = inner.localPort; if (port !== undefined) this.behind.set(port, from); });
        splice(socket, inner, { held: this.held, onClose: () => { if (port !== undefined) this.behind.delete(port); } });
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
    if (!space) { this.turn("no-such-space"); socket.destroy(); return; }
    const t = space.traffic, mine = t.from.get(from) ?? 0, network = networkOf(from);
    if (t.day !== this.today()) { t.day = this.today(); t.networks.clear(); }
    // The address before the Space: one that knocks too often must not use up what the Space takes from everybody.
    const why: Turned | undefined = this.heavy || this.streams >= this.limits.streams ? "relay-busy"
      : t.streams >= (this.register.slow(label) ? this.limits.streamsWhenSlow : this.limits.streamsPerSpace) || mine >= this.limits.streamsPerVisitor ? "space-busy"
      : !t.networks.has(network) && t.networks.size >= this.limits.networksPerDay ? "too-many-networks"
      : !this.may(this.visits, from, this.limits.visits) || !t.visits.take() ? "too-often" : undefined;
    if (why) { this.turn(why); socket.destroy(); return; }
    this.streams++; t.streams++; t.from.set(from, mine + 1); t.visitors.add(socket); t.networks.add(network);
    const token = randomBytes(24).toString("base64url"), openMs = this.o.openMs ?? 10_000;
    const timer = setTimeout(() => { this.waiting.delete(token); socket.destroy(); }, openMs);
    // A visitor that says nothing after its first message never finished the handshake and only holds a place.
    const hello = socket.bytesRead;
    const silent = setTimeout(() => { if (socket.bytesRead <= hello) socket.destroy(); }, openMs * 1.5);
    socket.on("close", () => {
      clearTimeout(timer); clearTimeout(silent);
      this.waiting.delete(token);
      this.streams--; t.streams--; t.visitors.delete(socket);
      const n = (t.from.get(from) ?? 1) - 1;
      if (n > 0) t.from.set(from, n); else t.from.delete(from);
    });
    this.waiting.set(token, { visitor: socket, label, timer });
    socket.setTimeout(this.limits.idleMs);
    sendLine(space.control, { open: token });
  }

  /** A Space's connection, once its TLS stands: what its first line says it is. */
  private space(socket: TLSSocket): void {
    const from = this.behind.get(socket.remotePort ?? 0) ?? "";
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
        queueMicrotask(() => splice(w.visitor, socket, { pace: owner.traffic.pace, held: this.held }));
        return;
      }
      if (m.hello === "control" && !key) {
        // Looking at a key and a signature costs time, so an address gets to ask only so often.
        if (!this.may(this.knocks, from, this.limits.knocks)) { this.turn("too-often"); socket.destroy(); return; }
        key = helloKey(m.key);
        if (!key) { socket.destroy(); return; }
        nonce = randomBytes(24).toString("base64url");
        sendLine(socket, { challenge: nonce });
        return;
      }
      if (key && signedChallenge(key.key, this.connectHost, nonce, m.sig)) {
        clearTimeout(late);
        me = this.welcome(socket, spaceLabel(key.der), from);
        // Told why, and heard no more: asking again on the same connection would pass by the count of knocks.
        if (!me) { lines.stop(); setTimeout(() => socket.destroy(), 2000).unref?.(); }
        return;
      }
      socket.destroy();
    });
  }

  private welcome(control: TLSSocket, label: string, from: string): Space | undefined {
    const refusal = this.refusal(label, from);
    if (refusal) { this.turn(refusal.error); this.refuse(control, label, refusal); return undefined; }
    this.spaces.get(label)?.control.destroy();
    const me: Space = { label, from, control, heardAt: Date.now(), proofs: [], traffic: this.trafficOf(label) };
    this.spaces.set(label, me);
    control.on("end", () => control.destroy());
    control.on("close", () => { if (this.spaces.get(label) === me) this.spaces.delete(label); });
    sendLine(control, { ok: true, host: `${label}.${this.o.zone}`, port: this.o.publicPort ?? this.port() });
    return me;
  }

  private refusal(label: string, from: string): Refusal | undefined {
    if (!isSpaceLabel(label)) return { error: "not-allowed" };
    const error = this.barred(label), listed = this.o.allows !== undefined;
    if (error) return { error };
    if (!listed && !this.register.place(label) && [...this.spaces.values()].filter((s) => s.from === from).length >= this.limits.spacesPerAddress) return { error: "address" };
    return this.register.admit(label, from, { listed, here: (l) => this.spaces.has(l) });
  }

  private trafficOf(label: string): Traffic {
    let t = this.traffic.get(label);
    if (t) return t;
    const { limits: l, register, line } = this;
    const meter = new Meter(l.bytesPerSecond, l.burstBytes, this.now), slow = new Meter(l.slowBytesPerSecond, l.slowBurstBytes, this.now);
    const pace: Pace = { take: (bytes) => { register.used(label, bytes); return Math.max((register.slow(label) ? slow : meter).take(bytes), line.take(bytes)); } };
    this.traffic.set(label, (t = { pace, visits: new Bucket(...l.visitsPerSpace, this.now), streams: 0, from: new Map(), visitors: new Set(), networks: new Set(), day: this.today() }));
    return t;
  }

  private told(s: Space, m: Record<string, unknown>): void {
    s.heardAt = Date.now();
    if (Array.isArray(m.txt)) {
      const values = m.txt.filter((v): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v));
      if (values.length !== m.txt.length || values.length > 4) return void s.control.destroy();
      if (values.length && !this.register.certify(s.label)) return void sendLine(s.control, { txt: "wait" });
      s.proofs = values;
      sendLine(s.control, { txt: "ok" });
    }
  }
}

/** Who an address is counted as: an IPv6 network of one line (/64) is one. */
export function addressKey(address: string): string { return address.includes(":") && !address.includes(".") ? ipv6(address, 4) : address.replace(/^::ffff:/i, ""); }
/** The network an address belongs to, by which a Space's visitors are counted: a phone changes its address within one. */
export function networkOf(address: string): string { return address.includes(":") ? ipv6(address, 3) : address.split(".").slice(0, 3).join("."); }
function ipv6(address: string, groups: number): string {
  const [head = "", tail] = address.split("%")[0]!.split("::") as [string, string?], a = head ? head.split(":") : [], b = tail ? tail.split(":") : [];
  const all = tail === undefined ? a : [...a, ...Array<string>(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return `${all.slice(0, groups).map((g) => Number.parseInt(g, 16).toString(16)).join(":")}::`;
}
