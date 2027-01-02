import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { type PassphraseCheck, PassphraseGate, TicketBook } from "../auth/passphrase.ts";
import type { WsAttachment, WsData } from "../terminal/service.ts";
import type { DesktopConfig, DesktopMode, SourceKind } from "./config.ts";
import { type HelperHandle, type HelperOptions, type HostProbe, hostSupported, probeHost, startHelper } from "./helper.ts";
import { type DesktopPath, HEADER_BYTES, type HostMessage, type KeyStroke, KIND_PICTURE, KIND_VIDEO, type Quality, type SourceDisplay, type SourceRef, type SourceWindow, type ViewerMessage, chunkFrame, encodeFrame } from "./protocol.ts";
import { MAX_SDP, type UdpEvents, type UdpLink, answerUdp } from "./udp.ts";
import { HIDDEN_FPS, PICTURES_MAX_WIDTH, RATE_FLOOR_KBPS, type RatePlan, type RateState, budgetOf, plan, qualitiesFor, qualityOf, rateStart, rateStep } from "./rate.ts";
import { HELPER_APP_NAME } from "./macos.ts";
import { type ScreenLock, type SeatType, screenLockFor } from "./screen-lock.ts";
import type { DesktopRecord, DesktopStore } from "./store.ts";
import { type VirtualScreen, seatEnv, virtualScreen } from "./virtual.ts";
import { type Fields, fieldsOrNull } from "../decode.ts";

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
 *
 * Where the helper can switch what it captures (macOS), the viewer may pick among the displays and
 * windows the host offers (`SPACE_DESKTOP_SOURCES`, docs/desktop.md#sources): its `sources` and
 * `source` messages are checked here and passed on, the helper's answers bounded on the way back.
 *
 * With `SPACE_DESKTOP_VIRTUAL` (Linux) each session looks at who is there: a person logged in at the
 * machine has their own screen shown, as without the setting; with nobody the screen is a headless GNOME
 * Shell's virtual monitor, started on the first session that needs it and left running (virtual.ts). That
 * one has no lock, so nothing is unlocked or locked around its sessions (docs/desktop.md#a-virtual-desktop).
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
  /** A session shows the lock screen and the viewer types the password there (X11); false where a locked screen cannot be shown. */
  lockShown: boolean;
  /** The viewer's "lock and disconnect" locks this host's screen (Linux); elsewhere it is not offered. */
  lockable: boolean;
  qualities: Quality[];
  /** What a viewer may pick to watch besides the main display; absent where the helper cannot switch (Linux) or the operator offers nothing. */
  sources?: SourceKind[];
  /** macOS: the program the owner grants Screen Recording and Accessibility to, as System Settings lists it. */
  program?: string;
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
  /** It shows the virtual screen, which has no lock. */
  virtual?: boolean;
  /** The viewer said `bye`: its socket's close is a deliberate leave, not a drop. */
  bye: boolean;
  /** The viewer's page is hidden: the helper runs at HIDDEN_FPS. */
  hidden: boolean;
  /** The page was hidden at some point of the current stats tick: the tick does not move the bitrate. */
  hiddenInTick: boolean;
  /** A video frame was too big to send: the deltas after it are dropped until a keyframe. */
  awaitKey: boolean;
  /** Frames in a row too big for the path: pictures that keep failing end the session. */
  oversizedRun: number;
  /** Why the host is about to change the mode by itself: said with the helper's `mode` event. */
  modeReason?: string;
  /** What to capture first (the viewer's remembered display, or the source kept through a reconnection). */
  capture?: SourceRef;
  /** The main display's id, once the helper said it: the one display a host that offers windows only still allows. */
  mainDisplay?: number;
  /** The helper sends the pointer's shape and position (its `ready` said `cursor`): the viewer may draw it. */
  cursor?: boolean;
  /** When the viewer last asked for the list, and last switched: both are bounded. */
  sourcesAt: number;
  switchedAt: number;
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
  /** What carries the frames now: the session's socket, or the UDP path once its channel opened (docs/desktop.md#the-udp-path). */
  via: "ws" | "udp";
  /** The viewer asked for the UDP path (once per session), and the path when it is up or coming up. */
  udpAsked: boolean;
  udp?: UdpLink;
  /** Keys the helper holds down now. */
  keysDown: Set<string>;
  /** Keys watched for a late release: the timer that lets go, or `let go` once it did and the viewer's own release is still to come. */
  watched: Map<string, ReturnType<typeof setTimeout> | "let go">;
};

export type DesktopServiceOptions = {
  config: DesktopConfig;
  /** `<workspace>/data`: the portal's restore token lives under it. */
  dataDir: string;
  store?: DesktopStore;
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** A fixed probe, or one still to answer (tests); default: `probeHost()` once at construction. */
  probe?: HostProbe | Promise<HostProbe>;
  /** The helper command (tests start a fake). */
  helperArgv?: string[];
  /** The screen lock (tests inject a fake); default: loginctl on Linux, nothing elsewhere. */
  screen?: ScreenLock;
  /** The virtual screen (tests inject a fake); default: the headless GNOME Shell unit, when `config.virtual`. */
  virtual?: VirtualScreen;
  /** The environment that reaches the display of the person logged in (tests inject a fake); default `seatEnv` (virtual.ts). */
  seatEnv?: typeof seatEnv;
  /** The host's system for the status (tests); default `process.platform`. */
  platform?: string;
  ticketTtlMs?: number;
  sweepMs?: number;
  /** How often a session's stats go to the viewer and its bitrate adapts; default STATS_MS. */
  statsMs?: number;
  /** The UDP path's answerer (tests inject a fake); default `answerUdp` (werift). */
  udp?: (offerSdp: string, stun: string[], ev: UdpEvents) => Promise<UdpLink>;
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
/**
 * How long a request waits for the check of the host at boot before it is answered `probing`. On a Mac the check
 * may compile the helper and wait for the keychain (minutes); a hub gives a peer's status 8 seconds.
 */
const PROBE_WAIT_MS = 2000;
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
/** Even at the lowest bitrate a video frame, and then pictures in a row, did not fit the path. */
export const REASON_TOO_LARGE = "frames too large for the path";
/** Pictures in a row over the path's limit before the session ends (about five seconds of them). */
const MAX_OVERSIZED_PICTURES = 25;
/** The viewer asks for the list at most this often, and switches at most this often. */
const SOURCES_GAP_MS = 1000;
const SWITCH_GAP_MS = 250;
/**
 * A key a viewer that repeats held keys itself has not mentioned for this long is let go: shorter than
 * the 500 ms after which a desktop starts repeating a held key by itself (docs/desktop.md#keys-on-a-slow-path).
 */
export const KEY_WATCH_MS = 400;
/** The most key events one `keys` message carries. */
const MAX_KEYS = 256;
const MODIFIER_KEY = /^(Shift|Control|Alt|Meta)(Left|Right)$/;
/** Bounds on the helper's list as it is passed to the viewer. */
const MAX_DISPLAYS = 16;
const MAX_WINDOWS = 200;
/**
 * On the UDP path a frame unacknowledged this long, or more queued in the data channel than this many
 * budgets, means the path stalled: the frames go back to the socket (docs/desktop.md#the-udp-path).
 */
const UDP_STALL_MS = 2500;
const UDP_STALL_BUDGETS = 4;

export class DesktopService {
  private probed: HostProbe | undefined;
  private readonly probing: Promise<HostProbe> | undefined;
  private readonly sessions = new Map<string, Session>();
  private readonly tickets: TicketBook<Session>;
  private readonly gate: PassphraseGate;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly screen: ScreenLock;
  /** The last reading of the screen lock and when it was taken. */
  private lockReading: { at: number; locked: boolean | null } | undefined;
  /** The display server of the person logged in at the machine, from the same reading; undefined = nobody, or unknown. */
  private seat: SeatType | undefined;
  /** A session of ours unlocked the screen, or opened on its lock screen for the viewer to, and it has not been locked since: the last session out locks it. */
  private weUnlocked = false;
  /** The lock waiting out the grace after the last session dropped. */
  private relockTimer: ReturnType<typeof setTimeout> | undefined;
  /** The screen's own size: from the probe (macOS) or the last session's helper. */
  private screenSize: { width: number; height: number } | undefined;
  /** The virtual screen sessions show while nobody is logged in (SPACE_DESKTOP_VIRTUAL); undefined = always the machine's own screen. */
  private readonly virtual: VirtualScreen | undefined;

  constructor(private readonly opts: DesktopServiceOptions) {
    this.tickets = new TicketBook({ ttlMs: opts.ticketTtlMs ?? DESKTOP_TICKET_TTL_MS, now: () => this.now() });
    // Unlike the terminal's, a lock is not logged (kept as it was).
    this.gate = new PassphraseGate({ expected: () => this.opts.config.passphrase, tries: PASSPHRASE_TRIES, lockMs: PASSPHRASE_LOCK_MS, now: () => this.now() });
    this.screen = opts.screen ?? screenLockFor(opts.platform ?? process.platform);
    this.virtual = opts.config.virtual ? (opts.virtual ?? virtualScreen({ size: opts.config.virtualSize })) : undefined;
    if (!opts.config.enabled) return;
    if (opts.probe && !(opts.probe instanceof Promise)) this.setProbe(opts.probe);
    else {
      const probe = opts.probe ?? probeHost(process.platform, opts.env ?? process.env, {}, { virtual: opts.config.virtual });
      // A probe that throws (the helper's directory not writable, the disk full) is a host that cannot be shown, not the end of the Server.
      this.probing = probe.catch((e): HostProbe => ({ capture: false, missing: [`the check of this machine's screen failed: ${(e as Error).message ?? String(e)}`] })).then((p) => {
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

  /** Wait a little for the probe (the first status after boot) and for a fresh enough reading of the screen lock. */
  async ready(): Promise<void> {
    if (this.probing && !this.probed) await Promise.race([this.probing, Bun.sleep(PROBE_WAIT_MS)]);
    await this.screenLocked();
  }

  status(): DesktopStatus {
    const c = this.opts.config;
    const p = this.probed;
    const virtual = this.showsVirtual();
    // What the probe found is the virtual screen; a person logged in has their own.
    const source = p?.source === "virtual" && !virtual ? (this.seat === "x11" ? "x11" : "portal") : p?.source;
    return {
      enabled: this.enabled,
      probing: c.enabled && !p,
      ...(source ? { source } : {}),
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
      unlock: c.unlock && !virtual,
      lockShown: this.lockShown(),
      lockable: this.screen.canLock && !virtual,
      qualities: qualitiesFor(this.screenSize?.width, c),
      ...(this.offeredSources().length ? { sources: this.offeredSources() } : {}),
      // The probe's answer; on a Mac that has not probed (the desktop is off) the program this version asks for.
      ...(p?.program ? { program: p.program } : (this.opts.platform ?? process.platform) === "darwin" ? { program: HELPER_APP_NAME } : {}),
    };
  }

  checkPassphrase(given: string | null): PassphraseCheck {
    return this.gate.check(given);
  }

  /**
   * `display` or `window`: what to capture first, honoured where the host offers that kind (a viewer's
   * remembered display; the source kept through a reconnection). An id that no longer exists falls back
   * to the main display in the helper.
   */
  create(input: { path?: DesktopPath; agent?: string; quality?: unknown; display?: unknown; window?: unknown }): { id: string; ticket: string; expiresIn: number; modes: DesktopMode[]; quality: Quality } {
    if (!this.enabled) throw new Error("desktop is not available on this machine");
    this.sweep();
    if (this.sessions.size >= this.opts.config.maxSessions) throw new TooManyDesktops(this.opts.config.maxSessions);
    const now = this.now();
    const id = randomBytes(8).toString("hex");
    const ttl = this.tickets.ttlMs;
    const modes = this.offered();
    const path = input.path === "channel" ? "channel" : "local";
    const quality = qualityOf(input.quality);
    const p = plan(quality, path, this.opts.config);
    const capture = this.sourceOf(input, undefined);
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
      oversizedRun: 0,
      ...(capture ? { capture } : {}),
      sourcesAt: 0,
      switchedAt: 0,
      agent: (input.agent ?? "").slice(0, 200),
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
      via: "ws",
      udpAsked: false,
      keysDown: new Set(),
      watched: new Map(),
    };
    const { ticket } = this.tickets.issue(s, now);
    s.ticket = ticket;
    this.sessions.set(id, s);
    return { id, ticket, expiresIn: ttl, modes, quality };
  }

  redeem(ticket: string): { id: string } | undefined {
    const t = this.tickets.redeem(ticket);
    if (!t) return undefined;
    const s = t.value;
    s.ticket = undefined;
    if (t.expired) {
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
    this.seat = st?.type;
    return this.lockReading.locked;
  }

  /** A session now would show the virtual screen: the setting is on and, by the last reading, nobody is logged in at the machine. */
  private showsVirtual(): boolean {
    return this.virtual !== undefined && !this.seat;
  }

  /** An X server shows its lock screen and takes input there (linux_x11.py); a viewer that only watches could not get past it. */
  private lockShown(): boolean {
    return this.seat === "x11" && !this.opts.config.viewOnly;
  }

  // ---------------------------------------------------------------- internals

  private setProbe(p: HostProbe): void {
    this.probed = p;
    if (p.screenWidth && p.screenHeight) this.screenSize = { width: p.screenWidth, height: p.screenHeight };
  }

  /** The kinds of source a viewer may pick: the operator's list, where the helper can switch at all. */
  private offeredSources(): SourceKind[] {
    return this.probed?.sources ? this.opts.config.sources : [];
  }

  /**
   * A viewer's `{ display }` or `{ window }` as the helper gets it, or undefined: ids are whole numbers,
   * and only of a kind the host offers. A host that offers windows but not displays still lets the
   * viewer go back to the main display.
   */
  private sourceOf(m: { display?: unknown; window?: unknown }, s: Session | undefined): SourceRef | undefined {
    const kinds = this.offeredSources();
    const w = sourceId(m.window);
    if (w !== undefined) return kinds.includes("windows") ? { window: w } : undefined;
    const d = sourceId(m.display);
    if (d === undefined) return undefined;
    if (kinds.includes("displays") || (kinds.includes("windows") && s?.mainDisplay === d)) return { display: d };
    return undefined;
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
    const seat = this.seat;
    const virtual = this.showsVirtual() ? this.virtual : undefined;
    if (locked === true && !c.unlock && this.lockShown()) {
      // The password typed there is the viewer's own unlocking: the last session out leaves the screen locked as it was.
      this.weUnlocked = true;
      this.log(`session ${s.id} shows the lock screen`);
    } else if (locked === true) {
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
    if (virtual) {
      s.virtual = true;
      // The virtual screen comes up on the first session that needs it and stays up after (virtual.ts).
      const v = await virtual.ensure();
      if (s.ended) return;
      if (!v.ok) {
        this.log(`session ${s.id}: no virtual screen: ${v.error}`);
        send(ws, { type: "error", error: v.error });
        this.end(s, v.error.slice(0, 200));
        return;
      }
      if (v.started) this.log(`session ${s.id} started the virtual screen (${c.virtualSize.width}x${c.virtualSize.height})`);
    }
    const env = this.opts.env ?? process.env;
    const reach = seat ? await (this.opts.seatEnv ?? seatEnv)(seat, env) : env;
    if (s.ended) return;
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
      ...(s.capture ? { capture: s.capture } : {}),
      ...(virtual ? { virtual: true } : {}),
      env: reach,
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
    s.stats = setInterval(() => this.stats(s), this.opts.statsMs ?? STATS_MS);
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
      // The screen's own size (a helper that predates the fields says nothing): it decides whether `full` is
      // offered. Not from a session that began on a window or another display: that size is not the screen's.
      const sw = Number(e.sourceWidth) || 0;
      const sh = Number(e.sourceHeight) || 0;
      if (sw > 0 && sh > 0 && (!s.capture || typeof e.sourceReason === "string")) this.screenSize = { width: sw, height: sh };
      const at = this.offeredSources().length ? capturedOf(e) : undefined;
      if (at?.display !== undefined && (!s.capture || typeof e.sourceReason === "string")) s.mainDisplay = at.display;
      s.cursor = e.cursor === true;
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
        ...(at ?? {}),
        ...(this.opts.config.udp ? { udp: { iceServers: this.opts.config.stun.map((urls) => ({ urls })), input: true } } : {}),
        keys: true,
        ...(s.cursor ? { cursor: true } : {}),
      });
      this.log(`session ${s.id} ready (${e.source}, ${e.width}x${e.height}, ${s.mode})`);
    } else if (e.type === "mode" && (e.mode === "video" || e.mode === "pictures")) {
      s.mode = e.mode;
      send(s.ws, { type: "mode", mode: s.mode, ...(s.modeReason ? { reason: s.modeReason } : {}) });
      s.modeReason = undefined;
    } else if (e.type === "source") {
      // The helper switched (asked, or by itself: a window closed). Pacing and the bitrate carry on; the
      // helper's next frame is a keyframe of the new size, which the viewer's decoder is set up for.
      const at = capturedOf(e);
      if (!at || !this.offeredSources().length) return;
      const reason = typeof e.reason === "string" ? clean(e.reason, 120) : "";
      this.log(`session ${s.id}: now ${at.window !== undefined ? `window ${at.window}` : `display ${at.display}`}${reason ? ` (${reason})` : ""}`);
      send(s.ws, { type: "source", ...at, width: whole(e.width), height: whole(e.height), sourceWidth: whole(e.sourceWidth), sourceHeight: whole(e.sourceHeight), ...(reason ? { reason } : {}) });
    } else if (e.type === "cursor" || e.type === "cursorAt") {
      const m = s.cursor ? cursorEvent(e) : undefined;
      if (m) send(s.ws, m);
    } else if (e.type === "sources") {
      const list = boundSources(e, this.offeredSources());
      const main = list.displays.find((d) => d.main);
      if (main) s.mainDisplay = main.id;
      send(s.ws, list);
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
    s.oversizedRun = 0;
    const num = ++s.num;
    const now = this.now();
    s.inflight.set(num, [data.byteLength, now]);
    s.inflightBytes += data.byteLength;
    s.frames++;
    s.bytes += data.byteLength;
    s.window.frames++;
    s.window.bytes += data.byteLength;
    const bytes = encodeFrame({ kind, key, num, time, data });
    try {
      if (s.via === "udp" && s.udp) {
        for (const chunk of chunkFrame(num, bytes)) if (!s.udp.send(chunk)) break;
      } else s.ws.send(bytes);
    } catch {
      return;
    }
    this.pace(s);
  }

  private message(s: Session, m: string | Buffer): void {
    if (s.ended || typeof m !== "string") return;
    let raw: Fields | null;
    try {
      raw = fieldsOrNull(JSON.parse(m));
    } catch {
      return;
    }
    if (!raw || typeof raw.type !== "string") return;
    // Every field a case reads is checked or sanitised where it is read (sanitizeInput, sourceOf, cleanText).
    const msg = raw as ViewerMessage;
    switch (msg.type) {
      case "ack": {
        // A number that is not one would read as an ack of every frame in flight.
        if (typeof msg.num !== "number" || !Number.isFinite(msg.num)) return;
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
      case "rtc":
        this.openUdp(s, msg.sdp);
        return;
      case "key":
      case "keys": {
        s.lastInputAt = this.now();
        if (this.opts.config.viewOnly) return;
        // A lock's state is no key held: nothing to watch, repeat or let go.
        if (msg.type === "key" && msg.code === "CapsLock" && typeof msg.caps === "boolean") s.helper?.send({ type: "key", ...strokeOf(msg), caps: msg.caps });
        else if (msg.type === "key") this.key(s, strokeOf(msg), msg.repeats === true);
        else if (Array.isArray(msg.keys)) for (const k of msg.keys.slice(0, MAX_KEYS)) this.key(s, strokeOf(fieldsOrNull(k) ?? {}), false);
        return;
      }
      case "pointer":
      case "wheel":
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
      case "sources": {
        // The list is the helper's to make (windows need Screen Recording); asking is bounded.
        const now = this.now();
        if (!s.helper || !this.offeredSources().length || now - s.sourcesAt < SOURCES_GAP_MS) return;
        s.sourcesAt = now;
        s.helper.send({ type: "sources" });
        return;
      }
      case "source": {
        const to = this.sourceOf(msg, s);
        const now = this.now();
        if (!to || !s.helper || now - s.switchedAt < SWITCH_GAP_MS) return;
        s.switchedAt = now;
        s.helper.send({ type: "source", ...to });
        return;
      }
      case "cursor":
        // Whether the picture carries the pointer: the viewer's to say, for a helper that can leave it out.
        if (s.cursor) s.helper?.send({ type: "cursor", local: msg.local === true });
        return;
      case "lock":
        // Where nothing can lock the screen, ending the session as "locked by the viewer" would be a lie.
        if (this.opts.config.viewOnly || !this.screen.canLock || s.virtual) return;
        // Locked on purpose: nothing for the last session's end to lock again.
        this.weUnlocked = false;
        this.lockReading = undefined;
        void this.screen.lock();
        this.log(`session ${s.id}: the viewer locked the screen`);
        this.end(s, REASON_LOCKED_BY_VIEWER);
        return;
    }
  }

  /**
   * A key for the helper. The release of a key is a message of its own, and on a path that loses packets
   * it can come a second after the press: the desktop would take the key for held and repeat it. A viewer
   * that repeats held keys itself (`repeats`) is heard from while the key is down, so across a channel a
   * key it has gone silent about is let go, and each repeat after that is one more press.
   */
  private key(s: Session, k: KeyStroke, repeats: boolean): void {
    const press = (down: boolean) => {
      if (down) s.keysDown.add(k.code);
      else s.keysDown.delete(k.code);
      s.helper?.send({ type: "key", ...k, down });
    };
    const watch = s.watched.get(k.code);
    if (watch !== undefined && watch !== "let go") clearTimeout(watch);
    if (!k.down) {
      s.watched.delete(k.code);
      if (watch !== "let go") press(false);
      return;
    }
    if (watch === "let go" && repeats) {
      press(true);
      press(false);
      return;
    }
    press(true);
    if (!repeats || s.path !== "channel" || !k.code || MODIFIER_KEY.test(k.code)) {
      s.watched.delete(k.code);
      return;
    }
    s.watched.set(
      k.code,
      setTimeout(() => {
        if (s.ended) return;
        s.watched.set(k.code, "let go");
        press(false);
      }, KEY_WATCH_MS),
    );
  }

  /** Lets go of every key the helper holds: the channel their releases were to come on is gone. */
  private releaseKeys(s: Session): void {
    for (const t of s.watched.values()) if (t !== "let go") clearTimeout(t);
    s.watched.clear();
    for (const code of s.keysDown) s.helper?.send({ type: "key", code, key: "", down: false });
    s.keysDown.clear();
  }

  /**
   * The viewer's offer for the UDP path, once per session and only where the host offers the path. The
   * answer goes back on the socket; the frames move to the data channel when it opens and back to the
   * socket when it closes or stalls, each time from a keyframe (docs/desktop.md#the-udp-path).
   */
  private openUdp(s: Session, sdp: unknown): void {
    if (!this.opts.config.udp || s.udpAsked || !s.ws || typeof sdp !== "string" || !sdp || sdp.length > MAX_SDP) return;
    s.udpAsked = true;
    const answer = this.opts.udp ?? answerUdp;
    let link: UdpLink | undefined;
    let opened = false;
    answer(sdp, this.opts.config.stun, {
      onOpen: () => {
        if (s.ended || !link || s.udp !== link) return;
        opened = true;
        this.log(`session ${s.id}: video on the UDP path (${link.route() ?? "udp"})`);
        this.carry(s, "udp");
      },
      onClosed: (why) => {
        if (s.ended || (link && s.udp !== link)) return;
        s.udp = undefined;
        this.releaseKeys(s);
        if (s.via === "udp") {
          this.log(`session ${s.id}: back on the socket (${why})`);
          this.carry(s, "ws", `udp: ${why}`);
        } else if (!opened && s.ws) {
          this.log(`session ${s.id}: no UDP path (${why})`);
          send(s.ws, { type: "via", via: "ws", reason: `udp: ${why}` });
        }
      },
      onText: (text) => {
        // Only acknowledgements come this way; everything else stays on the socket.
        if (text.length < 200 && text.includes('"ack"')) this.message(s, text);
      },
      onInput: (text) => {
        if (s.udp && isInput(text)) this.message(s, text);
      },
    })
      .then((l) => {
        link = l;
        if (s.ended || !s.ws) {
          l.close();
          return;
        }
        s.udp = l;
        send(s.ws, { type: "rtc", sdp: l.answer });
      })
      .catch((e) => {
        if (s.ended || !s.ws) return;
        this.log(`session ${s.id}: no UDP path (${(e as Error).message ?? e})`);
        send(s.ws, { type: "via", via: "ws", reason: "udp: the offer was refused" });
      });
  }

  /**
   * Frames go on `via` from now on. What was in flight on the other path is written off (the next
   * acknowledgement covers it), and video restarts from a keyframe, so a frame still on its way on the old
   * path cannot break the decoder's chain.
   */
  private carry(s: Session, via: "ws" | "udp", reason?: string): void {
    if (s.ended || !s.ws) return;
    s.via = via;
    s.inflight.clear();
    s.inflightBytes = 0;
    // The new path has a delay of its own.
    s.delayMs = null;
    s.rate = { ...s.rate, minDelayMs: null };
    if (s.mode === "video") s.awaitKey = true;
    s.helper?.send({ type: "keyframe" });
    send(s.ws, { type: "via", via, ...(reason ? { reason } : {}) });
    if (via === "ws") {
      const udp = s.udp;
      s.udp = undefined;
      udp?.close();
      this.releaseKeys(s);
    }
    this.pace(s);
  }

  /** On the UDP path: an old unacknowledged frame or a growing queue in the channel means it stalled. */
  private udpStalled(s: Session): void {
    if (s.via !== "udp" || !s.udp) return;
    const oldest = s.inflight.values().next().value;
    const now = this.now();
    if (oldest && now - oldest[1] > UDP_STALL_MS) this.carry(s, "ws", "udp: stalled");
    else if (s.udp.buffered() > UDP_STALL_BUDGETS * s.budget) this.carry(s, "ws", "udp: the channel backed up");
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
   * down and a keyframe is asked for. A keyframe still too big at the lowest bitrate switches the session
   * to pictures (narrower, and each one stands alone), and where there are none, or pictures keep failing
   * too, the session ends saying so: never a session that sends nothing and asks for keyframes forever.
   */
  private oversized(s: Session, kind: number, bytes: number): void {
    this.log(`session ${s.id}: a ${kind === KIND_VIDEO ? "video frame" : "picture"} of ${bytes} bytes is over the ${s.path} limit; not sent`);
    s.oversizedRun++;
    if (kind !== KIND_VIDEO) {
      if (s.oversizedRun >= MAX_OVERSIZED_PICTURES) this.end(s, REASON_TOO_LARGE);
      return;
    }
    if (s.rate.targetKbps <= RATE_FLOOR_KBPS) {
      if (s.modes.includes("pictures")) {
        this.log(`session ${s.id}: video frames do not fit the ${s.path} even at ${RATE_FLOOR_KBPS} kbit/s; switching to pictures`);
        s.awaitKey = false;
        s.oversizedRun = 0;
        s.modeReason = REASON_TOO_LARGE;
        this.setMode(s, "pictures");
      } else this.end(s, REASON_TOO_LARGE);
      return;
    }
    s.awaitKey = true;
    const lower = Math.max(RATE_FLOOR_KBPS, Math.round(s.rate.targetKbps * 0.5));
    if (lower < s.rate.targetKbps) {
      s.rate = { ...s.rate, targetKbps: lower, lastStepAt: this.now(), calm: 0 };
      s.budget = budgetOf(lower, s.rate.minDelayMs);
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
    this.udpStalled(s);
    this.pace(s);
    const now = this.now();
    const held = Math.min(1, (s.heldMs + (s.held ? now - (s.heldSince ?? now) : 0)) / (this.opts.statsMs ?? STATS_MS));
    // Video only: pictures are skipped while the path is full and have no encoder bitrate to move. A tick
    // with the page hidden says nothing about the path (two frames a second fill nothing).
    const hiddenTick = s.hidden || s.hiddenInTick;
    s.hiddenInTick = false;
    if (s.mode === "video" && !hiddenTick) {
      const before = s.rate.targetKbps;
      s.rate = rateStep(s.rate, { held, delayMs: s.delayMs, now });
      s.budget = budgetOf(s.rate.targetKbps, s.rate.minDelayMs);
      if (s.rate.targetKbps !== before) {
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
    if (s.ticket) this.tickets.revoke(s.ticket);
    if (s.stats) clearInterval(s.stats);
    for (const t of s.watched.values()) if (t !== "let go") clearTimeout(t);
    s.watched.clear();
    const udp = s.udp;
    s.udp = undefined;
    udp?.close();
    s.helper?.kill();
    const ws = s.ws;
    s.ws = undefined;
    if (ws) {
      try {
        if (reason === "idle" || reason === "killed" || reason === "shutdown" || reason === REASON_LOCKED_BY_VIEWER || reason === REASON_TOO_LARGE) send(ws, { type: "closed", reason });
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
    if (s.ticket) this.tickets.revoke(s.ticket);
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
/** A key event as the helper takes it. */
function strokeOf(m: { code?: unknown; key?: unknown; down?: unknown }): KeyStroke {
  return { code: String(m.code ?? "").slice(0, 32), key: String(m.key ?? "").slice(0, 8), down: m.down === true };
}

/** Whether a message on the input channel is input: nothing else is taken there. */
function isInput(text: string): boolean {
  if (text.length > 64 * 1024) return false;
  try {
    return /^(pointer|wheel|key|keys|text)$/.test(String(fieldsOrNull(JSON.parse(text))?.type));
  } catch {
    return false;
  }
}

function sanitizeInput(m: ViewerMessage): Record<string, unknown> {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  if (m.type === "pointer") return { type: "pointer", x: Math.min(1, Math.max(0, num(m.x))), y: Math.min(1, Math.max(0, num(m.y))), buttons: num(m.buttons) & 7 };
  if (m.type === "wheel") return { type: "wheel", dx: Math.max(-5000, Math.min(5000, num(m.dx))), dy: Math.max(-5000, Math.min(5000, num(m.dy))) };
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

/** A whole number of pixels from the helper, 0 when it is not one. */
const whole = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(100_000, Math.round(v))) : 0);
/** A helper's string as the viewer gets it: no control characters, at most `max` characters. */
const clean = (v: unknown, max: number): string => (typeof v === "string" ? [...v.replace(/[\u0000-\u001F\u007F-\u009F]/g, "")].slice(0, max).join("") : "");
const sourceId = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffffff ? v : undefined);

/** The largest cursor image passed on (base64 of a PNG; a 64×64 cursor at 2x is a few kilobytes). */
const MAX_CURSOR_IMAGE = 128 * 1024;

/**
 * The helper's `cursor` or `cursorAt` event as the viewer gets it: finite numbers in range, an id of hex
 * digits, an image only as base64 under MAX_CURSOR_IMAGE; anything else is dropped.
 */
export function cursorEvent(e: Record<string, unknown>): Extract<HostMessage, { type: "cursor" | "cursorAt" }> | undefined {
  const num = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);
  if (e.type === "cursorAt") {
    const x = num(e.x, -10, 10);
    const y = num(e.y, -10, 10);
    return x !== undefined && y !== undefined ? { type: "cursorAt", x, y } : undefined;
  }
  const id = typeof e.id === "string" && /^[0-9a-f]{1,32}$/.test(e.id) ? e.id : undefined;
  const width = num(e.width, 0.5, 1024);
  const height = num(e.height, 0.5, 1024);
  const hotX = num(e.hotX, 0, 1024);
  const hotY = num(e.hotY, 0, 1024);
  if (!id || width === undefined || height === undefined || hotX === undefined || hotY === undefined) return undefined;
  const out: Extract<HostMessage, { type: "cursor" }> = { type: "cursor", id, width, height, hotX, hotY };
  const iw = num(e.imageWidth, 1, 512);
  const ih = num(e.imageHeight, 1, 512);
  if (typeof e.image === "string" && e.image.length <= MAX_CURSOR_IMAGE && /^[A-Za-z0-9+/]+=*$/.test(e.image) && iw && ih) {
    out.image = e.image;
    out.imageWidth = Math.round(iw);
    out.imageHeight = Math.round(ih);
  }
  return out;
}

/** What a helper's `ready` or `source` says is captured: a display or a window, by id. */
function capturedOf(e: Record<string, unknown>): SourceRef | undefined {
  const w = sourceId(e.window);
  if (w !== undefined) return { window: w };
  const d = sourceId(e.display);
  return d !== undefined ? { display: d } : undefined;
}

/**
 * The helper's `sources` answer as the viewer gets it: only the kinds the host offers (with windows
 * only, the main display stays, to go back to), whole numbers, bounded counts and strings. Window titles
 * pass through to the viewer that asked and nowhere else.
 */
export function boundSources(e: Record<string, unknown>, kinds: SourceKind[]): Extract<HostMessage, { type: "sources" }> {
  const rows = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : []);
  const displays: SourceDisplay[] = [];
  for (const d of rows(e.displays)) {
    const id = sourceId(d.id);
    if (id === undefined || displays.some((x) => x.id === id)) continue;
    displays.push({ id, name: clean(d.name, 80) || `Display ${id}`, width: whole(d.width), height: whole(d.height), pixelWidth: whole(d.pixelWidth), pixelHeight: whole(d.pixelHeight), main: d.main === true });
    if (displays.length >= MAX_DISPLAYS) break;
  }
  const out: Extract<HostMessage, { type: "sources" }> = { type: "sources", displays: kinds.includes("displays") ? displays : displays.filter((d) => d.main) };
  if (!kinds.includes("windows")) return out;
  const windows: SourceWindow[] = [];
  for (const w of rows(e.windows)) {
    const id = sourceId(w.id);
    if (id === undefined || windows.some((x) => x.id === id)) continue;
    windows.push({ id, app: clean(w.app, 80), title: clean(w.title, 200), width: whole(w.width), height: whole(w.height), onScreen: w.onScreen !== false });
    if (windows.length >= MAX_WINDOWS) break;
  }
  out.windows = windows;
  if (e.windowsNeed === "screen") out.windowsNeed = "screen";
  if (typeof e.windowsError === "string" && e.windowsError) out.windowsError = clean(e.windowsError, 200);
  return out;
}

function send(ws: ServerWebSocket<WsData>, msg: HostMessage): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* closed */
  }
}
