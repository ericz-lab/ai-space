import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type { PassphraseCheck, WsAttachment, WsData } from "../terminal/service.ts";
import type { DesktopConfig, DesktopMode } from "./config.ts";
import { type HelperHandle, type HelperOptions, type HostProbe, hostSupported, probeHost, startHelper } from "./helper.ts";
import { type DesktopPath, HEADER_BYTES, type HostMessage, KIND_PICTURE, KIND_VIDEO, type Quality, type ViewerMessage, encodeFrame } from "./protocol.ts";
import { HIDDEN_FPS, PICTURES_MAX_WIDTH, type RatePlan, type RateState, budgetOf, plan, qualitiesFor, qualityOf, rateStart, rateStep } from "./rate.ts";
import { type ScreenLock, screenLockFor } from "./screen-lock.ts";
import type { DesktopRecord, DesktopStore } from "./store.ts";

/**
 * Desktop sessions on this machine (docs/desktop.md).
 *
 * Opening one is the terminal's two steps: `create()` runs the checks and hands out a one-time ticket
 * that lives 30 s; the socket `redeem()`s it and its open starts the host helper, after unlocking a
 * locked screen when the host allows it (docs/desktop.md#a-locked-screen). Frames from the helper are
 * numbered and sent to the viewer; the viewer acknowledges each, and the bytes sent and not yet
 * acknowledged stay under one second of the session's target bitrate: past it the helper is told `hold`
 * (its valve drops capture frames before the encoder), below half of it `go` (docs/desktop.md#pacing).
 * The target itself moves with what the acknowledgements show of the path (rate.ts).
 *
 * A session ends when the viewer leaves, when no input came for the idle limit, when the helper exits
 * (the screen locked, the portal session closed, the dialog was declined), when the viewer locks the
 * screen, or when the operator ends it. Every session leaves one audit row. A viewer that leaves says
 * `bye` first; a socket that closes without one dropped, and a screen it unlocked stays unlocked for
 * the grace (`relockGraceMs`) so the viewer can come back (docs/desktop.md#a-locked-screen).
 *
 * While the viewer's page is hidden the helper is capped at HIDDEN_FPS (`fps` on its stdin) and the
 * bitrate does not adapt; shown again, the session's own rate comes back with a keyframe.
 */

export type { DesktopPath } from "./protocol.ts";

export type DesktopStatus = {
  enabled: boolean;
  /** Still looking at what this host has. */
  probing: boolean;
  source?: HostProbe["source"];
  encoder?: string;
  modes: DesktopMode[];
  missing: string[];
  viewOnly: boolean;
  passphrase: boolean;
  idleMs: number;
  maxSessions: number;
  active: number;
  /** The host's system, as `process.platform` names it. */
  platform: string;
  /** This system has a desktop host (Linux, macOS), whether or not it is enabled here. */
  supported: boolean;
  /** Whether the host's screen is locked; null = unknown (no graphical session found, or a system without a reading). */
  locked: boolean | null;
  /** A session unlocks a locked screen (SPACE_DESKTOP_UNLOCK). */
  unlock: boolean;
  /** The viewer's "lock and disconnect" locks this host's screen (Linux); elsewhere it is not offered. */
  lockable: boolean;
  qualities: Quality[];
};

export type DesktopSessionView = { id: string; startedAt?: number; path: DesktopPath; quality: Quality; mode: DesktopMode; agent: string; frames: number; bytes: number; state: "pending" | "open" };

type Session = {
  id: string;
  createdAt: number;
  startedAt?: number;
  path: DesktopPath;
  quality: Quality;
  plan: RatePlan;
  rate: RateState;
  /** This session unlocked the screen. */
  unlocked: boolean;
  /** The viewer said `bye`: its socket's close is a deliberate leave, not a drop. */
  bye: boolean;
  /** The viewer's page is hidden: the helper runs at HIDDEN_FPS. */
  hidden: boolean;
  /** The page was hidden at some point of the current stats tick: the tick does not move the bitrate. */
  hiddenInTick: boolean;
  /** A video frame was too big to send: the deltas after it are dropped until a keyframe. */
  awaitKey: boolean;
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
  /** The screen lock (tests inject a fake); default: loginctl on Linux, nothing elsewhere. */
  screen?: ScreenLock;
  /** The host's system for the status (tests); default `process.platform`. */
  platform?: string;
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
/**
 * The largest frame sent on each path, header included: a channel's socket carries at most 1 MiB per
 * message (packages/socket.ts), the panel's own socket 4 MB. A bigger frame is never sent.
 */
export const MAX_FRAME_BYTES: Record<DesktopPath, number> = { local: 4 * 1024 * 1024, channel: 1024 * 1024 };
/** How long a reading of the screen lock is reused, so the status poll does not run loginctl every time. */
const LOCK_CACHE_MS = 5000;
/** Reasons the viewer maps to its own words (docs/desktop.md#the-socket). */
export const REASON_LOCKED = "screen locked";
export const REASON_UNLOCK_FAILED = "screen locked: unlock failed";
export const REASON_LOCKED_BY_VIEWER = "locked by the viewer";
/** The viewer's socket closed without `bye`: a dropped connection, not a leave. */
export const REASON_DROPPED = "dropped";
/** A pasted text is typed key by key; more than this is not a paste for a remote screen. */
export const MAX_TEXT_CHARS = 2000;

export class DesktopService {
  private probed: HostProbe | undefined;
  private readonly probing: Promise<HostProbe> | undefined;
  private readonly sessions = new Map<string, Session>();
  private readonly byTicket = new Map<string, Session>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private failures: number[] = [];
  private lockedUntil = 0;
  private readonly screen: ScreenLock;
  /** The last reading of the screen lock and when it was taken. */
  private lockReading: { at: number; locked: boolean | null } | undefined;
  /** A session of ours unlocked the screen and it has not been locked since: the last session out locks it. */
  private weUnlocked = false;
  /** The lock waiting out the grace after the last session dropped. */
  private relockTimer: ReturnType<typeof setTimeout> | undefined;
  /** The screen's own size: from the probe (macOS) or the last session's helper. */
  private screenSize: { width: number; height: number } | undefined;

  constructor(private readonly opts: DesktopServiceOptions) {
    this.screen = opts.screen ?? screenLockFor(opts.platform ?? process.platform);
    if (!opts.config.enabled) return;
    if (opts.probe) this.setProbe(opts.probe);
    else {
      this.probing = probeHost(process.platform, opts.env ?? process.env).then((p) => {
        this.setProbe(p);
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

  /** Wait for the probe (the first status after boot) and a fresh enough reading of the screen lock. */
  async ready(): Promise<void> {
    await this.probing;
    await this.screenLocked();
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
      platform: this.opts.platform ?? process.platform,
      supported: hostSupported(this.opts.platform ?? process.platform),
      locked: this.lockReading?.locked ?? null,
      unlock: c.unlock,
      lockable: this.screen.canLock,
      qualities: qualitiesFor(this.screenSize?.width, c),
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

  create(input: { path?: DesktopPath; agent?: string; quality?: unknown }): { id: string; ticket: string; expiresIn: number; modes: DesktopMode[]; quality: Quality } {
    if (!this.enabled) throw new Error("desktop is not available on this machine");
    this.sweep();
    if (this.sessions.size >= this.opts.config.maxSessions) throw new TooManyDesktops(this.opts.config.maxSessions);
    const now = this.now();
    const id = randomBytes(8).toString("hex");
    const ticket = randomBytes(24).toString("base64url");
    const ttl = this.opts.ticketTtlMs ?? DESKTOP_TICKET_TTL_MS;
    const modes = this.offered();
    const path = input.path === "channel" ? "channel" : "local";
    const quality = qualityOf(input.quality);
    const p = plan(quality, path, this.opts.config);
    // A session about to open: the screen a dropped one left unlocked stays so (relockIfLast looks again when this one ends).
    this.cancelRelock();
    const s: Session = {
      id,
      createdAt: now,
      path,
      quality,
      plan: p,
      rate: rateStart(p),
      unlocked: false,
      bye: false,
      hidden: false,
      hiddenInTick: false,
      awaitKey: false,
      agent: (input.agent ?? "").slice(0, 200),
      ticket,
      ticketExpiresAt: now + ttl,
      mode: modes.includes("video") ? "video" : "pictures",
      modes,
      num: 0,
      inflight: new Map(),
      inflightBytes: 0,
      budget: budgetOf(p.startKbps),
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
    return { id, ticket, expiresIn: ttl, modes, quality };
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
      // Without `bye` the viewer did not choose to leave: its network dropped, or a bridge on the way failed.
      close: () => this.end(s, s.bye ? "closed" : REASON_DROPPED),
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
      quality: s.quality,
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

  /** Ends every session; a screen a session unlocked is locked again at once, a grace that was running included. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const s of [...this.sessions.values()]) this.kill(s.id, "shutdown");
    this.relockIfLast(true);
  }

  /** Whether the screen is locked, read at most every few seconds; null = unknown. Only read while the desktop is configured. */
  async screenLocked(): Promise<boolean | null> {
    if (!this.opts.config.enabled) return null;
    const now = this.now();
    if (this.lockReading && now - this.lockReading.at < LOCK_CACHE_MS) return this.lockReading.locked;
    const st = await this.screen.state().catch(() => null);
    this.lockReading = { at: this.now(), locked: st ? st.locked : null };
    return this.lockReading.locked;
  }

  // ---------------------------------------------------------------- internals

  private setProbe(p: HostProbe): void {
    this.probed = p;
    if (p.screenWidth && p.screenHeight) this.screenSize = { width: p.screenWidth, height: p.screenHeight };
  }

  private offered(): DesktopMode[] {
    const c = this.opts.config;
    const p = this.probed;
    if (!p?.capture) return [];
    return c.modes.filter((m) => m === "pictures" || Boolean(p.encoder));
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
    this.opts.store?.open({ id: s.id, startedAt: now, path: s.path, mode: s.mode, agent: s.agent });
    // The lock is read (and maybe lifted) before the helper starts; the viewer may leave meanwhile, which
    // ends the session through the socket's close as usual, and every step below checks for that.
    void this.begin(s, ws);
  }

  private async begin(s: Session, ws: ServerWebSocket<WsData>): Promise<void> {
    const c = this.opts.config;
    // A fresh reading: the cached one may be seconds old, and a session refused for nothing is worse than one loginctl call.
    this.lockReading = undefined;
    const locked = await this.screenLocked();
    if (s.ended) return;
    if (locked === true) {
      if (!c.unlock) {
        send(ws, { type: "error", error: "the screen on this machine is locked; unlock it there, or turn on SPACE_DESKTOP_UNLOCK" });
        this.end(s, REASON_LOCKED);
        return;
      }
      const ok = await this.screen.unlock().catch(() => false);
      this.lockReading = undefined;
      if (!ok) {
        if (!s.ended) {
          send(ws, { type: "error", error: "the screen on this machine is locked and unlocking it failed" });
          this.end(s, REASON_UNLOCK_FAILED);
        }
        return;
      }
      s.unlocked = true;
      this.weUnlocked = true;
      this.log(`session ${s.id} unlocked the screen`);
      // The viewer left while the screen was unlocking: nobody is watching it now (a drop waits out the grace).
      if (s.ended) {
        this.relockIfLast(s.bye);
        return;
      }
    }
    const helperOpts: HelperOptions = {
      ...(this.opts.helperArgv ? { argv: this.opts.helperArgv } : {}),
      tokenFile: join(this.opts.dataDir, "desktop", "portal-token"),
      mode: s.mode,
      ...(s.modes.includes("video") && this.probed?.encoder ? { encoder: this.probed.encoder } : {}),
      maxWidth: s.plan.maxWidth,
      picturesMaxWidth: Math.min(s.plan.maxWidth, PICTURES_MAX_WIDTH),
      fps: s.hidden ? Math.min(s.plan.fps, HIDDEN_FPS) : s.plan.fps,
      bitrateKbps: s.rate.targetKbps,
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
    this.log(`session ${s.id} opening (${s.path}, ${s.quality}, ${s.mode}, helper pid ${s.helper.pid})`);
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
      // The screen's own size (a helper that predates the fields says nothing): it decides whether `full` is offered.
      const sw = Number(e.sourceWidth) || 0;
      const sh = Number(e.sourceHeight) || 0;
      if (sw > 0 && sh > 0) this.screenSize = { width: sw, height: sh };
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
        quality: s.quality,
        path: s.path,
        unlocked: s.unlocked,
        ...(sw > 0 && sh > 0 ? { sourceWidth: sw, sourceHeight: sh } : {}),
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
    if (kind === KIND_VIDEO && s.awaitKey) {
      if (!key) return;
      s.awaitKey = false;
    }
    if (HEADER_BYTES + data.byteLength > MAX_FRAME_BYTES[s.path]) {
      this.oversized(s, kind, data.byteLength);
      return;
    }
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
      case "text": {
        s.lastInputAt = this.now();
        if (this.opts.config.viewOnly) return;
        const clean = sanitizeInput(msg);
        if (clean.type !== "noop") s.helper?.send(clean);
        return;
      }
      case "visible":
        this.setVisible(s, msg.visible !== false);
        return;
      case "bye":
        s.bye = true;
        return;
      case "lock":
        // Where nothing can lock the screen, ending the session as "locked by the viewer" would be a lie.
        if (this.opts.config.viewOnly || !this.screen.canLock) return;
        // Locked on purpose: nothing for the last session's end to lock again.
        this.weUnlocked = false;
        this.lockReading = undefined;
        void this.screen.lock();
        this.log(`session ${s.id}: the viewer locked the screen`);
        this.end(s, REASON_LOCKED_BY_VIEWER);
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

  /**
   * Hidden: the helper is capped at HIDDEN_FPS (a helper that does not know `fps` ignores it and keeps
   * its rate). Shown again: the session's own rate, and a keyframe so the picture is current at once.
   */
  private setVisible(s: Session, visible: boolean): void {
    if (visible === !s.hidden) return;
    s.hidden = !visible;
    if (s.hidden) s.hiddenInTick = true;
    s.helper?.send({ type: "fps", fps: s.hidden ? Math.min(s.plan.fps, HIDDEN_FPS) : s.plan.fps });
    if (!s.hidden && s.mode === "video") s.helper?.send({ type: "keyframe" });
  }

  /**
   * A frame over the path's limit is never sent (the channel would end the socket). A picture is just
   * skipped; a video frame breaks the chain, so the deltas after it are dropped too, the bitrate steps
   * down and a keyframe is asked for.
   */
  private oversized(s: Session, kind: number, bytes: number): void {
    this.log(`session ${s.id}: a ${kind === KIND_VIDEO ? "video frame" : "picture"} of ${bytes} bytes is over the ${s.path} limit; not sent`);
    if (kind !== KIND_VIDEO) return;
    s.awaitKey = true;
    const lower = Math.max(300, Math.round(s.rate.targetKbps * 0.5));
    if (lower < s.rate.targetKbps) {
      s.rate = { ...s.rate, targetKbps: lower, lastStepAt: this.now(), calm: 0 };
      s.budget = budgetOf(lower);
      s.helper?.send({ type: "bitrate", kbps: lower });
    }
    s.helper?.send({ type: "keyframe" });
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
    const held = Math.min(1, (s.heldMs + (s.held ? now - (s.heldSince ?? now) : 0)) / STATS_MS);
    // Video only: pictures are skipped while the path is full and have no encoder bitrate to move. A tick
    // with the page hidden says nothing about the path (two frames a second fill nothing).
    const hiddenTick = s.hidden || s.hiddenInTick;
    s.hiddenInTick = false;
    if (s.mode === "video" && !hiddenTick) {
      const before = s.rate.targetKbps;
      s.rate = rateStep(s.rate, { held, delayMs: s.delayMs, now });
      if (s.rate.targetKbps !== before) {
        s.budget = budgetOf(s.rate.targetKbps);
        s.helper?.send({ type: "bitrate", kbps: s.rate.targetKbps });
        this.pace(s);
      }
    }
    send(s.ws, { type: "stats", fps: s.window.frames, kbps: Math.round((s.window.bytes * 8) / 1000), delayMs: s.delayMs, held, targetKbps: s.rate.targetKbps });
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
        if (reason === "idle" || reason === "killed" || reason === "shutdown" || reason === REASON_LOCKED_BY_VIEWER) send(ws, { type: "closed", reason });
        ws.close(4000, reason.slice(0, 120));
      } catch {
        /* already closed */
      }
    }
    if (s.startedAt) {
      this.opts.store?.close({ id: s.id, endedAt: this.now(), reason, mode: s.mode, frames: s.frames, bytes: s.bytes });
      this.log(`session ${s.id} ended: ${reason}`);
    }
    this.relockIfLast(reason !== REASON_DROPPED);
  }

  /**
   * Lock the screen again once no session is open or about to open, when one of ours unlocked it. A
   * ticket not yet redeemed counts: a viewer changing the quality asks for the new session before it
   * closes the old one, and the screen should not lock and unlock in between; an unredeemed ticket
   * expires within `DESKTOP_TICKET_TTL_MS`, and its drop locks then. A screen that was unlocked when the session
   * came (someone at the machine) is never locked by us.
   *
   * `now` false (the last session dropped): the lock waits `relockGraceMs`, and a session asked for in
   * the meantime (`create`) cancels it; when that one ends, this runs again.
   */
  private relockIfLast(now = true): void {
    if (!this.weUnlocked) return;
    for (const o of this.sessions.values()) if (!o.ended) return;
    const grace = this.opts.config.relockGraceMs ?? 0;
    if (!now && grace > 0) {
      if (this.relockTimer) return;
      this.log(`the last session dropped; the screen locks again in ${Math.round(grace / 1000)} s unless the viewer comes back`);
      this.relockTimer = setTimeout(() => {
        this.relockTimer = undefined;
        this.relockIfLast(true);
      }, grace);
      this.relockTimer.unref?.();
      return;
    }
    this.cancelRelock();
    this.weUnlocked = false;
    this.lockReading = undefined;
    this.log("locking the screen again: the last session that needed it unlocked has ended");
    void this.screen.lock().catch(() => {});
  }

  private cancelRelock(): void {
    if (this.relockTimer) clearTimeout(this.relockTimer);
    this.relockTimer = undefined;
  }

  private drop(s: Session): void {
    s.ended = true;
    this.sessions.delete(s.id);
    if (s.ticket) this.byTicket.delete(s.ticket);
    this.relockIfLast();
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
  if (m.type === "text") {
    const text = cleanText(m.text);
    return text ? { type: "text", text } : { type: "noop" };
  }
  return { type: "noop" };
}

/**
 * A paste as the helper types it: line ends as newlines, tabs kept, every other control character
 * (C0, DEL, C1) dropped, at most MAX_TEXT_CHARS characters counted by code point.
 */
export function cleanText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
  return [...text].slice(0, MAX_TEXT_CHARS).join("");
}

function send(ws: ServerWebSocket<WsData>, msg: HostMessage): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* closed */
  }
}
