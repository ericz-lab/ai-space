import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type { PassphraseCheck, WsAttachment, WsData } from "../terminal/service.ts";
import { CHANNEL_BITRATE_KBPS, CHANNEL_MAX_WIDTH, type DesktopConfig, type DesktopMode } from "./config.ts";
import { type HelperHandle, type HelperOptions, type HostProbe, probeHost, startHelper } from "./helper.ts";
import { type HostMessage, KIND_PICTURE, KIND_VIDEO, type ViewerMessage, encodeFrame } from "./protocol.ts";
import type { DesktopRecord, DesktopStore } from "./store.ts";

/**
 * Desktop sessions on this machine (docs/desktop.md).
 *
 * Opening one is the terminal's two steps: `create()` runs the checks and hands out a one-time ticket
 * that lives 30 s; the socket `redeem()`s it and its open starts the host helper. Frames from the helper
 * are numbered and sent to the viewer; the viewer acknowledges each, and the bytes sent and not yet
 * acknowledged stay under one second of the path's bitrate: past it the helper is told `hold` (its valve
 * drops capture frames before the encoder), below half of it `go` (docs/desktop.md#pacing).
 *
 * A session ends when the viewer leaves, when no input came for the idle limit, when the helper exits
 * (the screen locked, the portal session closed, the dialog was declined), or when the operator ends
 * it. Every session leaves one audit row.
 */

export type DesktopPath = "local" | "channel";

export type DesktopStatus = {
  enabled: boolean;
  /** Still looking at what this host has. */
  probing: boolean;
  source?: "portal" | "x11";
  encoder?: string;
  modes: DesktopMode[];
  missing: string[];
  viewOnly: boolean;
  passphrase: boolean;
  idleMs: number;
  maxSessions: number;
  active: number;
};

export type DesktopSessionView = { id: string; startedAt?: number; path: DesktopPath; mode: DesktopMode; agent: string; frames: number; bytes: number; state: "pending" | "open" };

type Session = {
  id: string;
  createdAt: number;
  startedAt?: number;
  path: DesktopPath;
  agent: string;
  ticket?: string;
  ticketExpiresAt: number;
  ws?: ServerWebSocket<WsData>;
  helper?: HelperHandle;
  mode: DesktopMode;
  modes: DesktopMode[];
  num: number;
  /** Frame number → [bytes, sent at]: sent and not yet acknowledged. */
  inflight: Map<number, [number, number]>;
  inflightBytes: number;
  budget: number;
  held: boolean;
  heldSince?: number;
  heldMs: number;
  delayMs: number | null;
  lastInputAt: number;
  frames: number;
  bytes: number;
  window: { frames: number; bytes: number };
  stats?: ReturnType<typeof setInterval>;
  ended: boolean;
};

export type DesktopServiceOptions = {
  config: DesktopConfig;
  /** `<workspace>/data`: the portal's restore token lives under it. */
  dataDir: string;
  store?: DesktopStore;
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** A fixed probe (tests); default: `probeHost()` once at construction. */
  probe?: HostProbe;
  /** The helper command (tests start a fake). */
  helperArgv?: string[];
  ticketTtlMs?: number;
  sweepMs?: number;
  log?: (m: string) => void;
};

export const DESKTOP_TICKET_TTL_MS = 30_000;
const SWEEP_MS = 15_000;
const PASSPHRASE_TRIES = 5;
const PASSPHRASE_LOCK_MS = 60_000;
/** A frame unacknowledged this long is forgotten (a viewer that stopped acknowledging must not stall forever). */
const ACK_EXPIRY_MS = 10_000;
const STATS_MS = 1000;

export class DesktopService {
  private probed: HostProbe | undefined;
  private readonly probing: Promise<HostProbe> | undefined;
  private readonly sessions = new Map<string, Session>();
  private readonly byTicket = new Map<string, Session>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private failures: number[] = [];
  private lockedUntil = 0;

  constructor(private readonly opts: DesktopServiceOptions) {
    if (!opts.config.enabled) return;
    if (opts.probe) this.probed = opts.probe;
    else {
      this.probing = probeHost(process.platform, opts.env ?? process.env).then((p) => {
        this.probed = p;
        if (!p.capture) this.log(`enabled, but no session can open: ${p.missing.join("; ")}`);
        else this.log(`host ready: ${p.source}, ${p.encoder ?? "pictures only"}${p.missing.length ? ` (${p.missing.join("; ")})` : ""}`);
        return p;
      });
    }
    this.timer = setInterval(() => this.sweep(), opts.sweepMs ?? SWEEP_MS);
    this.timer.unref?.();
  }

  /** Configured on, whatever the host turns out to have: the routes exist and the status says what is missing. */
  get configured(): boolean {
    return this.opts.config.enabled;
  }

  /** A session can open now. */
  get enabled(): boolean {
    return this.opts.config.enabled && this.probed?.capture === true && this.offered().length > 0;
  }

  /** Wait for the probe (the first status after boot). */
  async ready(): Promise<void> {
    await this.probing;
  }

  status(): DesktopStatus {
    const c = this.opts.config;
    const p = this.probed;
    return {
      enabled: this.enabled,
      probing: c.enabled && !p,
      ...(p?.source ? { source: p.source } : {}),
      ...(p?.encoder && c.modes.includes("video") ? { encoder: p.encoder } : {}),
      modes: this.offered(),
      missing: p?.missing ?? [],
      viewOnly: c.viewOnly,
      passphrase: c.passphrase.length > 0,
      idleMs: c.idleMs,
      maxSessions: c.maxSessions,
      active: this.sessions.size,
    };
  }

  checkPassphrase(given: string | null): PassphraseCheck {
    const expected = this.opts.config.passphrase;
    if (!expected) return "ok";
    const now = this.now();
    if (now < this.lockedUntil) return "locked";
    if (given === null || given === "") return "required";
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length === b.length && timingSafeEqual(a, b)) {
      this.failures = [];
      return "ok";
    }
    this.failures = this.failures.filter((t) => now - t < PASSPHRASE_LOCK_MS);
    this.failures.push(now);
    if (this.failures.length >= PASSPHRASE_TRIES) {
      this.lockedUntil = now + PASSPHRASE_LOCK_MS;
      this.failures = [];
      return "locked";
    }
    return "wrong";
  }

  create(input: { path?: DesktopPath; agent?: string }): { id: string; ticket: string; expiresIn: number; modes: DesktopMode[] } {
    if (!this.enabled) throw new Error("desktop is not available on this machine");
    this.sweep();
    if (this.sessions.size >= this.opts.config.maxSessions) throw new TooManyDesktops(this.opts.config.maxSessions);
    const now = this.now();
    const id = randomBytes(8).toString("hex");
    const ticket = randomBytes(24).toString("base64url");
    const ttl = this.opts.ticketTtlMs ?? DESKTOP_TICKET_TTL_MS;
    const modes = this.offered();
    const path = input.path === "channel" ? "channel" : "local";
    const s: Session = {
      id,
      createdAt: now,
      path,
      agent: (input.agent ?? "").slice(0, 200),
      ticket,
      ticketExpiresAt: now + ttl,
      mode: modes.includes("video") ? "video" : "pictures",
      modes,
      num: 0,
      inflight: new Map(),
      inflightBytes: 0,
      budget: Math.round((this.bitrate(path) * 1000) / 8),
      held: false,
      heldMs: 0,
      delayMs: null,
      lastInputAt: now,
      frames: 0,
      bytes: 0,
      window: { frames: 0, bytes: 0 },
      ended: false,
    };
    this.sessions.set(id, s);
    this.byTicket.set(ticket, s);
    return { id, ticket, expiresIn: ttl, modes };
  }

  redeem(ticket: string): { id: string } | undefined {
    const s = this.byTicket.get(ticket);
    if (!s) return undefined;
    this.byTicket.delete(ticket);
    s.ticket = undefined;
    if (this.now() > s.ticketExpiresAt) {
      this.drop(s);
      return undefined;
    }
    return { id: s.id };
  }

  attachment(id: string): WsAttachment {
    const s = this.sessions.get(id);
    if (!s || s.ws) throw new Error("session is not waiting for a socket");
    return {
      open: (ws) => this.open(s, ws),
      message: (_ws, m) => this.message(s, m),
      close: () => this.end(s, "closed"),
    };
  }

  kill(id: string, reason = "killed"): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (!s.ws) this.drop(s);
    else this.end(s, reason);
    return true;
  }

  list(): DesktopSessionView[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      ...(s.startedAt ? { startedAt: s.startedAt } : {}),
      path: s.path,
      mode: s.mode,
      agent: s.agent,
      frames: s.frames,
      bytes: s.bytes,
      state: s.ws ? "open" : "pending",
    }));
  }

  recent(limit = 20): DesktopRecord[] {
    return this.opts.store?.recent(limit) ?? [];
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const s of [...this.sessions.values()]) this.kill(s.id, "shutdown");
  }

  // ---------------------------------------------------------------- internals

  private offered(): DesktopMode[] {
    const c = this.opts.config;
    const p = this.probed;
    if (!p?.capture) return [];
    return c.modes.filter((m) => m === "pictures" || Boolean(p.encoder));
  }

  private bitrate(path: DesktopPath): number {
    return path === "channel" ? Math.min(CHANNEL_BITRATE_KBPS, this.opts.config.bitrateKbps) : this.opts.config.bitrateKbps;
  }

  private open(s: Session, ws: ServerWebSocket<WsData>): void {
    if (s.ended) {
      ws.close(4004, "session ended");
      return;
    }
    const now = this.now();
    s.ws = ws;
    s.startedAt = now;
    s.lastInputAt = now;
    const c = this.opts.config;
    const helperOpts: HelperOptions = {
      ...(this.opts.helperArgv ? { argv: this.opts.helperArgv } : {}),
      tokenFile: join(this.opts.dataDir, "desktop", "portal-token"),
      mode: s.mode,
      ...(s.modes.includes("video") && this.probed?.encoder ? { encoder: this.probed.encoder } : {}),
      maxWidth: s.path === "channel" ? Math.min(CHANNEL_MAX_WIDTH, c.maxWidth) : c.maxWidth,
      fps: c.fps,
      bitrateKbps: this.bitrate(s.path),
      viewOnly: c.viewOnly,
      env: this.opts.env ?? process.env,
      onFrame: (branch, key, time, data) => this.frame(s, branch, key, time, data),
      onEvent: (e) => this.helperEvent(s, e),
      onExit: (code, detail) => this.end(s, detail ? `helper: ${detail}` : `helper exited (${code ?? "signal"})`),
    };
    try {
      s.helper = startHelper(helperOpts);
    } catch (e) {
      send(ws, { type: "error", error: `cannot start the host helper: ${(e as Error).message}` });
      this.end(s, "failed");
      return;
    }
    this.opts.store?.open({ id: s.id, startedAt: now, path: s.path, mode: s.mode, agent: s.agent });
    this.log(`session ${s.id} opening (${s.path}, ${s.mode}, helper pid ${s.helper.pid})`);
    s.stats = setInterval(() => this.stats(s), STATS_MS);
  }

  private helperEvent(s: Session, e: Record<string, unknown>): void {
    if (s.ended || !s.ws) return;
    if (e.type === "ready") {
      const helperModes = Array.isArray(e.modes) ? (e.modes as string[]) : ["pictures"];
      s.modes = s.modes.filter((m) => helperModes.includes(m));
      if (!s.modes.length) {
        this.end(s, "the helper offers no mode this host allows");
        return;
      }
      if (e.mode === "video" || e.mode === "pictures") s.mode = e.mode;
      if (!s.modes.includes(s.mode)) this.setMode(s, s.modes[0]!);
      send(s.ws, {
        type: "ready",
        id: s.id,
        mode: s.mode,
        modes: s.modes,
        width: Number(e.width) || 0,
        height: Number(e.height) || 0,
        encoder: typeof e.encoder === "string" ? e.encoder : null,
        input: e.input === true && !this.opts.config.viewOnly,
        idleMs: this.opts.config.idleMs,
      });
      this.log(`session ${s.id} ready (${e.source}, ${e.width}x${e.height}, ${s.mode})`);
    } else if (e.type === "mode" && (e.mode === "video" || e.mode === "pictures")) {
      s.mode = e.mode;
      send(s.ws, { type: "mode", mode: s.mode });
    } else if (e.type === "error" || e.type === "closed") {
      const reason = String(e.error ?? e.reason ?? e.type).slice(0, 200);
      send(s.ws, e.type === "error" ? { type: "error", error: reason } : { type: "closed", reason });
      this.end(s, reason);
    }
  }

  private frame(s: Session, branch: number, key: boolean, time: number, data: Uint8Array): void {
    if (s.ended || !s.ws) return;
    const kind = branch === 1 ? KIND_VIDEO : KIND_PICTURE;
    // A frame of the other mode still in the pipeline after a switch is not shown.
    if ((kind === KIND_VIDEO) !== (s.mode === "video")) return;
    // Pictures stand alone, so one can be skipped while the path is full; video frames already encoded must all go.
    if (kind === KIND_PICTURE && s.held && s.inflight.size) return;
    const num = ++s.num;
    const now = this.now();
    s.inflight.set(num, [data.byteLength, now]);
    s.inflightBytes += data.byteLength;
    s.frames++;
    s.bytes += data.byteLength;
    s.window.frames++;
    s.window.bytes += data.byteLength;
    try {
      s.ws.send(encodeFrame({ kind, key, num, time, data }));
    } catch {
      return;
    }
    this.pace(s);
  }

  private message(s: Session, m: string | Buffer): void {
    if (s.ended || typeof m !== "string") return;
    let msg: ViewerMessage;
    try {
      msg = JSON.parse(m) as ViewerMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case "ack": {
        const now = this.now();
        // Cumulative: every frame up to this one has arrived (the socket keeps order).
        for (const [n, [bytes, sentAt]] of s.inflight) {
          if (n > msg.num) break;
          s.inflight.delete(n);
          s.inflightBytes -= bytes;
          if (n === msg.num) {
            const d = now - sentAt;
            s.delayMs = s.delayMs === null ? d : Math.round(s.delayMs * 0.8 + d * 0.2);
          }
        }
        this.pace(s);
        return;
      }
      case "keyframe":
        s.helper?.send({ type: "keyframe" });
        return;
      case "mode":
        if ((msg.mode === "video" || msg.mode === "pictures") && s.modes.includes(msg.mode) && msg.mode !== s.mode) this.setMode(s, msg.mode);
        return;
      case "ping":
        if (s.ws) send(s.ws, { type: "pong" });
        return;
      case "pointer":
      case "wheel":
      case "key":
        s.lastInputAt = this.now();
        if (this.opts.config.viewOnly) return;
        s.helper?.send(sanitizeInput(msg));
        return;
    }
  }

  private setMode(s: Session, mode: DesktopMode): void {
    s.mode = mode;
    // Frames of the old mode in flight no longer hold the new one back.
    s.inflight.clear();
    s.inflightBytes = 0;
    this.pace(s);
    s.helper?.send({ type: "mode", mode });
  }

  private pace(s: Session): void {
    const now = this.now();
    for (const [n, [bytes, sentAt]] of s.inflight) {
      if (now - sentAt < ACK_EXPIRY_MS) break;
      s.inflight.delete(n);
      s.inflightBytes -= bytes;
    }
    if (!s.held && s.inflightBytes >= s.budget) {
      s.held = true;
      s.heldSince = now;
      s.helper?.send({ type: "hold" });
    } else if (s.held && s.inflightBytes < s.budget / 2) {
      s.held = false;
      s.heldMs += now - (s.heldSince ?? now);
      s.helper?.send({ type: "go" });
    }
  }

  private stats(s: Session): void {
    if (s.ended || !s.ws) return;
    this.pace(s);
    const now = this.now();
    const held = s.heldMs + (s.held ? now - (s.heldSince ?? now) : 0);
    send(s.ws, { type: "stats", fps: s.window.frames, kbps: Math.round((s.window.bytes * 8) / 1000), delayMs: s.delayMs, held: Math.min(1, held / STATS_MS) });
    s.window = { frames: 0, bytes: 0 };
    s.heldMs = 0;
    if (s.held) s.heldSince = now;
  }

  private end(s: Session, reason: string): void {
    if (s.ended) return;
    s.ended = true;
    this.sessions.delete(s.id);
    if (s.ticket) this.byTicket.delete(s.ticket);
    if (s.stats) clearInterval(s.stats);
    s.helper?.kill();
    const ws = s.ws;
    s.ws = undefined;
    if (ws) {
      try {
        if (reason === "idle" || reason === "killed" || reason === "shutdown") send(ws, { type: "closed", reason });
        ws.close(4000, reason.slice(0, 120));
      } catch {
        /* already closed */
      }
    }
    if (s.startedAt) {
      this.opts.store?.close({ id: s.id, endedAt: this.now(), reason, mode: s.mode, frames: s.frames, bytes: s.bytes });
      this.log(`session ${s.id} ended: ${reason}`);
    }
  }

  private drop(s: Session): void {
    s.ended = true;
    this.sessions.delete(s.id);
    if (s.ticket) this.byTicket.delete(s.ticket);
  }

  private sweep(): void {
    const now = this.now();
    const idle = this.opts.config.idleMs;
    for (const s of [...this.sessions.values()]) {
      if (!s.ws) {
        if (now > s.ticketExpiresAt) this.drop(s);
      } else if (idle > 0 && now - s.lastInputAt > idle) this.end(s, "idle");
    }
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private log(m: string): void {
    (this.opts.log ?? ((x: string) => console.log(`[desktop] ${x}`)))(m);
  }
}

export class TooManyDesktops extends Error {
  constructor(readonly max: number) {
    super(`${max} desktop session${max === 1 ? "" : "s"} already open; close one first`);
  }
}

/** Only the fields the helper reads, with their types: the viewer's message is never passed on as it came. */
function sanitizeInput(m: ViewerMessage): Record<string, unknown> {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  if (m.type === "pointer") return { type: "pointer", x: Math.min(1, Math.max(0, num(m.x))), y: Math.min(1, Math.max(0, num(m.y))), buttons: num(m.buttons) & 7 };
  if (m.type === "wheel") return { type: "wheel", dx: Math.max(-5000, Math.min(5000, num(m.dx))), dy: Math.max(-5000, Math.min(5000, num(m.dy))) };
  if (m.type === "key") return { type: "key", code: String(m.code ?? "").slice(0, 32), key: String(m.key ?? "").slice(0, 8), down: m.down === true };
  return { type: "noop" };
}

function send(ws: ServerWebSocket<WsData>, msg: HostMessage): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* closed */
  }
}
