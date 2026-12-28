import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { type PassphraseCheck, PassphraseGate, TicketBook } from "../auth/passphrase.ts";
import { type TerminalConfig, sessionEnv } from "./config.ts";
import { type PtyBackend, type PtyHandle, clamp, detectPtyBackend, spawnPty } from "./pty.ts";
import { RecentOutput } from "./output.ts";
import type { SessionRecord, TerminalStore } from "./store.ts";
import { type Fields, fieldsOrNull } from "../decode.ts";

/**
 * Terminal sessions on this machine.
 *
 * Opening one is two steps, so that the WebSocket (which a browser cannot
 * send headers on) never carries the decision: `create()` runs the checks and
 * hands out a one-time ticket that lives 30 s; the socket then `redeem()`s it
 * and `attach()` spawns the shell. A ticket left unredeemed is swept and
 * counts against the session cap until then. The shell is the configured
 * one, in the workspace root, with credentials stripped from its environment;
 * nothing about it comes from the client except the window size.
 *
 * A session ends when the shell exits, when its page ends it, when no keystroke
 * arrived for the idle limit, or when the operator kills it. When its socket is
 * only lost, a client that asked for it (`keep`) finds the shell again: it is
 * kept for `keepMs` with its recent output (output.ts), and `resume()` hands
 * out a new one-time ticket to the same caller with the session's key. For any
 * other client the end of the socket is the end of the shell. Every session
 * leaves one audit row. docs/terminal.md has the protocol.
 */

export type WsAttachment = {
  open(ws: ServerWebSocket<WsData>): void;
  message(ws: ServerWebSocket<WsData>, message: string | Buffer): void;
  close(ws: ServerWebSocket<WsData>, code: number, reason: string): void;
  drain?(ws: ServerWebSocket<WsData>): void;
  /** A ping or a pong came in (a liveness watch counts them as heard; Bun answers pings itself). */
  alive?(ws: ServerWebSocket<WsData>): void;
};

/** What a terminal socket carries: who handles its events (a local session or a bridge to a peer), and its keepalive timer. */
export type WsData = { attachment: WsAttachment; pinger?: ReturnType<typeof setInterval> };

export type SessionView = {
  id: string;
  startedAt?: number;
  cols: number;
  rows: number;
  agent: string;
  bytesIn: number;
  bytesOut: number;
  /** `pending` until the socket arrives, then `open`; `kept` while the shell runs with its connection lost. */
  state: "pending" | "open" | "kept";
  /** When a kept shell is ended unless it is taken up again. */
  keptUntil?: number;
};

export type TerminalStatus = {
  enabled: boolean;
  /** Which PTY implementation this runtime offers; undefined = none, sessions cannot open. */
  backend?: PtyBackend;
  shell: string;
  passphrase: boolean;
  idleMs: number;
  /** How long a shell whose connection was lost is kept; 0 = not. */
  keepMs: number;
  maxSessions: number;
  /** Everything that counts against `maxSessions`: open sessions, kept shells and unredeemed tickets. */
  active: number;
};

/** What a socket that takes a session up again asks for: the first output byte it has not read, if it has a screen, and its size. */
export type ResumeAt = { offset?: number; cols?: number; rows?: number };
export type Ticket = { id: string; ticket: string; expiresIn: number };

/** The socket a session is shown on, and how far it got. */
type Viewer = {
  ws: ServerWebSocket<WsData>;
  /** The output offset the next bytes sent to it have. */
  sent: number;
  /** The output it says it drew; unset until it says so. */
  drawn?: number;
  /** Too far behind: it gets nothing until it caught up, then the recent output. */
  behind: boolean;
  /** When something was last heard from it, and whether it answers pings at all (a bridge over a connection does not). */
  heard: number;
  pongs: boolean;
};

type Session = {
  id: string;
  createdAt: number;
  startedAt?: number;
  cols: number;
  rows: number;
  agent: string;
  ticket?: string;
  ticketExpiresAt: number;
  pty?: PtyHandle;
  viewer?: Viewer;
  lastInputAt: number;
  /** Set for a client that can take the session up again: the key it was given and who it is (auth/caller.ts `callerName`). */
  keep?: { key: string; caller: string; output: RecentOutput };
  /** The connection was lost: since when, and until when the shell waits. */
  lost?: { at: number; until: number };
  /** Where the shell starts when it is not the workspace root: a Develop session's directory, as the Space resolved it. */
  cwd?: string;
  // Develop: chat or CLI (docs/develop.md#chat-or-cli)
  /** The command instead of the shell: a Develop session's CLI launcher, made by the Space. */
  cmd?: string[];
  /** Told once when the session ends or is dropped, with how and the exit code. */
  onEnd?: (reason: string, code: number | null) => void;
  bytesIn: number;
  bytesOut: number;
  ended: boolean;
  /** How it ended, for a client that comes back only afterwards. */
  over?: { reason: string; code: number | null; detail?: string; until: number };
};

export type TerminalServiceOptions = {
  config: TerminalConfig;
  /** Working directory of every session: the workspace root. */
  cwd: string;
  store?: TerminalStore;
  /** Base environment for sessions; default: the process's. */
  env?: Record<string, string | undefined>;
  /** Extra variables every session gets (SPACE_HOME and the like). */
  extraEnv?: Record<string, string>;
  now?: () => number;
  /** Force a backend; default: detect. */
  backend?: PtyBackend;
  ticketTtlMs?: number;
  /** How often idle sessions and stale tickets are checked. */
  sweepMs?: number;
  log?: (m: string) => void;
};

export const TICKET_TTL_MS = 30_000;
const SWEEP_MS = 15_000;
/** Wrong passphrases before a lockout, and how long the lockout lasts. */
export const PASSPHRASE_TRIES = 5;
export const PASSPHRASE_LOCK_MS = 60_000;
/** Bytes buffered towards a slow browser before output is dropped for it, for a client that cannot be told what it missed. */
const MAX_BACKLOG = 4 * 1024 * 1024;
/** Output kept per session for a client that can take it up again: about the 5000 lines its scrollback holds. */
export const KEPT_OUTPUT = 512 * 1024;
/** A viewer this many bytes behind gets no more until it is at a quarter of it. */
export const BEHIND_BYTES = 512 * 1024;
const CATCH_UP_MS = 200;
/** Replayed output goes out in frames of this size. */
const FRAME_BYTES = 64 * 1024;
/** Three pings (terminal/api.ts, every 25 s) unanswered: the socket is dead, whatever TCP says. */
const SILENT_MS = 80_000;
/** The ends a `closed` message names. */
const SAID = new Set(["idle", "killed", "shutdown", "dropped", "replaced"]);
/** The screen is repainted by a program that hears of a new size: one row less, then the right one after this. */
const REPAINT_MS = 80;

export class TerminalService {
  readonly backend: PtyBackend | undefined;
  private readonly sessions = new Map<string, Session>();
  /** Ended sessions whose client may still come back for their last output. */
  private readonly over = new Map<string, Session>();
  private readonly tickets: TicketBook<{ s: Session; resume?: ResumeAt }>;
  private readonly gate: PassphraseGate;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly opts: TerminalServiceOptions) {
    this.tickets = new TicketBook({ ttlMs: opts.ticketTtlMs ?? TICKET_TTL_MS, now: () => this.now() });
    this.gate = new PassphraseGate({
      expected: () => this.opts.config.passphrase,
      tries: PASSPHRASE_TRIES,
      lockMs: PASSPHRASE_LOCK_MS,
      now: () => this.now(),
      onLock: () => this.log(`passphrase locked for ${PASSPHRASE_LOCK_MS / 1000}s after ${PASSPHRASE_TRIES} failures`),
    });
    this.backend = opts.backend ?? (opts.config.enabled ? detectPtyBackend(opts.env ?? process.env) : undefined);
    if (opts.config.enabled) {
      this.timer = setInterval(() => this.sweep(), opts.sweepMs ?? SWEEP_MS);
      this.timer.unref?.();
    }
  }

  get enabled(): boolean {
    return this.opts.config.enabled && this.backend !== undefined;
  }

  get config(): TerminalConfig {
    return this.opts.config;
  }

  status(): TerminalStatus {
    const c = this.opts.config;
    return {
      enabled: this.enabled,
      ...(this.backend ? { backend: this.backend } : {}),
      shell: c.shell.join(" "),
      passphrase: c.passphrase.length > 0,
      idleMs: c.idleMs,
      keepMs: c.keepMs,
      maxSessions: c.maxSessions,
      active: this.sessions.size,
    };
  }

  /** Constant-time passphrase check with a lockout after repeated failures; `given` is the header value or null. */
  checkPassphrase(given: string | null): PassphraseCheck {
    return this.gate.check(given);
  }

  /**
   * Reserve a session and issue its ticket. Throws `TooManySessions` at the cap. `cwd` is for the
   * Space's own callers only (the route passes a Develop session's directory it resolved itself);
   * nothing a browser sends becomes a path. `keep` names the caller of a client that can take the session
   * up again: it is answered the key to do so with (`resume`), unless this machine keeps no shells.
   */
  create(input: { cols?: number; rows?: number; agent?: string; cwd?: string; cmd?: string[]; keep?: { caller: string }; onEnd?: (reason: string, code: number | null) => void }): Ticket & { resume?: string; keepMs?: number } {
    if (!this.enabled) throw new Error("terminal is not enabled");
    this.sweep();
    if (this.sessions.size >= this.opts.config.maxSessions) throw new TooManySessions(this.opts.config.maxSessions, this.list().filter((s) => s.state === "kept").length);
    const now = this.now();
    const id = randomBytes(8).toString("hex");
    const ttl = this.tickets.ttlMs;
    const s: Session = {
      id,
      createdAt: now,
      cols: clamp(input.cols ?? 80),
      rows: clamp(input.rows ?? 24),
      agent: (input.agent ?? "").slice(0, 200),
      ticketExpiresAt: now + ttl,
      lastInputAt: now,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.cmd?.length ? { cmd: input.cmd } : {}),
      ...(input.onEnd ? { onEnd: input.onEnd } : {}),
      bytesIn: 0,
      bytesOut: 0,
      ended: false,
    };
    const keepMs = this.opts.config.keepMs;
    if (input.keep && keepMs > 0) s.keep = { key: randomBytes(24).toString("base64url"), caller: input.keep.caller, output: new RecentOutput(KEPT_OUTPUT) };
    const { ticket } = this.tickets.issue({ s }, now);
    s.ticket = ticket;
    this.sessions.set(id, s);
    return { id, ticket, expiresIn: ttl, ...(s.keep ? { resume: s.keep.key, keepMs } : {}) };
  }

  /**
   * A new ticket for a session that runs, or that ended while its client was away: for the caller who
   * opened it, with the key it was given. Undefined for everyone else and for a session that is not there,
   * without saying which. A session whose old socket still seems open is taken over once the ticket is used:
   * the client knows of a dead connection long before the Server does.
   */
  resume(id: string, input: { key: string; caller: string } & ResumeAt): Ticket | undefined {
    this.sweep();
    const s = this.sessions.get(id) ?? this.over.get(id);
    if (!s?.keep || (!s.pty && !s.over) || !sameKey(input.key, s.keep.key) || input.caller !== s.keep.caller) return undefined;
    if (s.ticket) this.tickets.revoke(s.ticket);
    const { ticket, expiresAt } = this.tickets.issue({ s, resume: { offset: input.offset, cols: input.cols, rows: input.rows } }, this.now());
    s.ticket = ticket;
    s.ticketExpiresAt = expiresAt;
    return { id, ticket, expiresIn: this.tickets.ttlMs };
  }

  /** Exchange a ticket for its session, once; `resume` when it takes one up again. Undefined for an unknown, used or expired ticket. */
  redeem(ticket: string): { id: string; resume?: ResumeAt } | undefined {
    const t = this.tickets.redeem(ticket);
    if (!t) return undefined;
    const { s, resume } = t.value;
    s.ticket = undefined;
    if (t.expired) {
      // A reservation goes with its ticket; a shell that was to be taken up again has its own time.
      if (!resume) this.drop(s, "expired");
      return undefined;
    }
    return { id: s.id, ...(resume ? { resume } : {}) };
  }

  /** The socket handler for a redeemed session: starts the shell on open (or shows the one that runs, for `resume`), pumps both ways, and ends or keeps the session on close. */
  attachment(id: string, resume?: ResumeAt): WsAttachment {
    const s = this.sessions.get(id) ?? (resume ? this.over.get(id) : undefined);
    if (!s || (resume ? !s.pty && !s.over : s.viewer || s.pty)) throw new Error("session is not waiting for a socket");
    return {
      open: (ws) => (resume ? this.reopen(s, ws, resume) : this.open(s, ws)),
      message: (ws, m) => this.message(s, ws, m),
      close: (ws) => this.left(s, ws),
      alive: (ws) => {
        if (s.viewer?.ws !== ws) return;
        s.viewer.heard = this.now();
        s.viewer.pongs = true;
      },
    };
  }

  /** End a session from outside (the panel's kill, or a shutdown). */
  kill(id: string, reason = "killed"): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (!s.pty) {
      this.drop(s, reason);
      return true;
    }
    this.end(s, reason);
    return true;
  }

  /** End what one caller opened (its grant was taken back), kept shells and last output included. */
  endOf(caller: string, reason = "killed"): void {
    for (const s of [...this.sessions.values()]) if (s.keep?.caller === caller) this.kill(s.id, reason);
    for (const s of [...this.over.values()]) if (s.keep?.caller === caller) this.forget(s);
  }

  // Develop: chat or CLI (docs/develop.md#chat-or-cli)
  /** Type into an open session as the browser would (the CLI's own exit keys); false when it is not open. */
  write(id: string, data: Uint8Array): boolean {
    const s = this.sessions.get(id);
    if (!s?.pty || s.ended) return false;
    s.pty.write(data);
    return true;
  }

  list(): SessionView[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      ...(s.startedAt ? { startedAt: s.startedAt } : {}),
      cols: s.cols,
      rows: s.rows,
      agent: s.agent,
      bytesIn: s.bytesIn,
      bytesOut: s.bytesOut,
      state: !s.pty ? "pending" : s.lost ? "kept" : "open",
      ...(s.lost ? { keptUntil: s.lost.until } : {}),
    }));
  }

  recent(limit = 20): SessionRecord[] {
    return this.opts.store?.recent(limit) ?? [];
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const s of [...this.sessions.values()]) this.kill(s.id, "shutdown");
    for (const s of [...this.over.values()]) this.forget(s);
  }

  // ---------------------------------------------------------------- internals

  private open(s: Session, ws: ServerWebSocket<WsData>): void {
    if (s.ended) {
      ws.close(4004, "session ended");
      return;
    }
    const now = this.now();
    const viewer: Viewer = { ws, sent: 0, behind: false, heard: now, pongs: false };
    s.viewer = viewer;
    s.startedAt = now;
    s.lastInputAt = now;
    const env = sessionEnv(this.opts.env ?? process.env, { ...(this.opts.extraEnv ?? {}), SPACE_TERMINAL_SESSION: s.id });
    try {
      s.pty = spawnPty(this.backend!, {
        cmd: s.cmd ?? this.opts.config.shell,
        cwd: s.cwd ?? this.opts.cwd,
        env,
        cols: s.cols,
        rows: s.rows,
        onData: (chunk) => {
          if (s.ended) return;
          s.bytesOut += chunk.byteLength;
          s.keep?.output.push(chunk);
          if (s.viewer) this.show(s, s.viewer, chunk);
        },
        onExit: (code, detail) => this.exited(s, code, detail),
      });
    } catch (e) {
      const msg = `cannot start ${(s.cmd ?? this.opts.config.shell)[0]}: ${(e as Error).message}`;
      this.log(msg);
      send(ws, { type: "error", error: msg });
      this.end(s, "failed");
      return;
    }
    this.opts.store?.open({ id: s.id, startedAt: now, agent: s.agent, cols: s.cols, rows: s.rows });
    this.log(`session ${s.id} opened (pid ${s.pty.pid}, ${s.cols}x${s.rows})`);
    send(ws, { type: "ready", id: s.id, backend: this.backend, shell: (s.cmd ?? this.opts.config.shell)[0], idleMs: this.opts.config.idleMs, ...(s.keep ? { keepMs: this.opts.config.keepMs } : {}) });
  }

  /** A socket for a session that runs already, or that ended meanwhile: what it missed, then what comes. */
  private reopen(s: Session, ws: ServerWebSocket<WsData>, at: ResumeAt): void {
    const keep = s.keep;
    if (!keep || (s.ended && !s.over)) {
      ws.close(4004, "session ended");
      return;
    }
    const now = this.now();
    const old = s.viewer;
    const viewer: Viewer = { ws, sent: 0, behind: false, heard: now, pongs: false };
    s.viewer = viewer;
    if (old) this.shut(old.ws, "replaced");
    send(ws, { type: "ready", id: s.id, backend: this.backend, shell: (s.cmd ?? this.opts.config.shell)[0], idleMs: this.opts.config.idleMs, keepMs: this.opts.config.keepMs, resumed: true });
    if (s.over) {
      this.replay(s, viewer, at.offset);
      const { reason, code, detail } = s.over;
      if (reason === "exit") send(ws, { type: "exit", code, ...(detail ? { detail } : {}) });
      s.viewer = undefined;
      this.forget(s);
      this.shut(ws, reason);
      return;
    }
    // The time without a connection is not idle time: it has a limit of its own.
    if (s.lost) s.lastInputAt += now - s.lost.at;
    s.lost = undefined;
    this.opts.store?.resumed(s.id, now);
    const cols = at.cols === undefined ? s.cols : clamp(at.cols);
    const rows = at.rows === undefined ? s.rows : clamp(at.rows);
    const resized = cols !== s.cols || rows !== s.rows;
    s.cols = cols;
    s.rows = rows;
    if (resized) s.pty!.resize(cols, rows);
    const whole = this.replay(s, viewer, at.offset);
    if (!whole && !resized) this.repaint(s);
    this.log(`session ${s.id} taken up again${whole ? "" : " with its recent output"}`);
  }

  /** Output for a viewer as it comes: held back while it is too far behind. */
  private show(s: Session, v: Viewer, chunk: Uint8Array): void {
    if (!s.keep) {
      if (v.ws.getBufferedAmount() <= MAX_BACKLOG) v.ws.send(chunk); // a browser that stopped reading loses output, not the shell
      return;
    }
    if (v.behind) return;
    if (backlog(v) > BEHIND_BYTES) {
      v.behind = true;
      this.catchUpLater(s, v);
      return;
    }
    v.ws.send(chunk);
    v.sent += chunk.byteLength;
  }

  private catchUpLater(s: Session, v: Viewer): void {
    setTimeout(() => {
      if (s.viewer !== v || !v.behind || s.ended) return;
      if (!this.catchUp(s, v)) this.catchUpLater(s, v);
    }, CATCH_UP_MS).unref?.();
  }

  /** A viewer that was too far behind is near enough again: what it missed, or the recent output when that is more than is kept. */
  private catchUp(s: Session, v: Viewer): boolean {
    if (!v.behind) return true;
    if (backlog(v) > BEHIND_BYTES / 4) return false;
    v.behind = false;
    if (!this.replay(s, v, v.sent)) this.repaint(s);
    return true;
  }

  /** Send the kept output from `offset` on, or all of it from a clean screen when that is not possible. True when nothing is missing. */
  private replay(s: Session, v: Viewer, offset: number | undefined): boolean {
    const { output } = s.keep!;
    const missed = offset === undefined ? undefined : output.since(offset);
    const from = missed ? { offset: offset!, bytes: missed } : output.recent();
    send(v.ws, { type: "sync", offset: from.offset, ...("modes" in from ? { screen: `\x1bc${from.modes}` } : {}) });
    for (let at = 0; at < from.bytes.length; at += FRAME_BYTES) v.ws.send(from.bytes.subarray(at, at + FRAME_BYTES));
    v.sent = output.end;
    if (v.drawn !== undefined) v.drawn = Math.max(v.drawn, from.offset);
    return missed !== undefined;
  }

  /** Output that starts in the middle leaves a full-screen program's picture incomplete: a size that changes and comes back makes it draw all of it. */
  private repaint(s: Session): void {
    if (s.rows < 3) return;
    s.pty?.resize(s.cols, s.rows - 1);
    setTimeout(() => {
      if (!s.ended) s.pty?.resize(s.cols, s.rows);
    }, REPAINT_MS).unref?.();
  }

  /** The socket is gone: the end of the shell, or, for a client that can come back, the start of its wait. */
  private left(s: Session, ws: ServerWebSocket<WsData>): void {
    if (s.ended || s.viewer?.ws !== ws) return; // an older socket of a session taken up again
    if (!s.keep) return this.end(s, "closed");
    const now = this.now();
    s.viewer = undefined;
    s.lost = { at: now, until: now + this.opts.config.keepMs };
    this.opts.store?.dropped(s.id, now);
    this.log(`session ${s.id} lost its connection; kept for ${Math.round(this.opts.config.keepMs / 1000)}s`);
  }

  private message(s: Session, ws: ServerWebSocket<WsData>, m: string | Buffer): void {
    if (s.ended || !s.pty || s.viewer?.ws !== ws) return;
    s.viewer.heard = this.now();
    if (typeof m === "string") {
      // Control messages are JSON text frames; keystrokes are binary frames.
      let c: Fields | null;
      try {
        c = fieldsOrNull(JSON.parse(m));
      } catch {
        return;
      }
      if (!c) return;
      if (c.type === "resize" && typeof c.cols === "number" && typeof c.rows === "number") {
        s.cols = clamp(c.cols);
        s.rows = clamp(c.rows);
        s.pty.resize(s.cols, s.rows);
      } else if (c.type === "ping") send(ws, { type: "pong" });
      // The page ends its session; without this the end of a kept session's socket is a lost connection.
      else if (c.type === "end") this.end(s, "closed");
      else if (c.type === "ack" && typeof c.offset === "number" && c.offset <= s.viewer.sent) {
        s.viewer.drawn = Math.max(s.viewer.drawn ?? 0, c.offset);
        this.catchUp(s, s.viewer);
      }
      return;
    }
    s.lastInputAt = this.now();
    s.bytesIn += m.byteLength;
    s.pty.write(new Uint8Array(m.buffer, m.byteOffset, m.byteLength));
  }

  private exited(s: Session, code: number | null, detail?: string): void {
    if (s.ended) return;
    // What a viewer that was behind has not seen yet comes before the end.
    if (s.viewer?.behind) this.replay(s, s.viewer, s.viewer.sent);
    if (s.viewer) send(s.viewer.ws, { type: "exit", code, ...(detail ? { detail } : {}) });
    this.end(s, "exit", code, detail);
  }

  /** Close everything about a session once; `code` is the shell's exit code when it is known. */
  private end(s: Session, reason: string, code: number | null = null, detail?: string): void {
    if (s.ended) return;
    s.ended = true;
    this.sessions.delete(s.id);
    if (s.ticket) this.tickets.revoke(s.ticket);
    s.ticket = undefined;
    const viewer = s.viewer;
    s.viewer = undefined;
    if (s.pty && reason !== "exit") s.pty.kill();
    if (viewer) this.shut(viewer.ws, reason);
    // Its client may be away, or its connection dead with nobody having noticed yet: how it ended, and its last output, stay a while.
    if (s.keep && s.startedAt && reason !== "closed" && reason !== "shutdown" && reason !== "failed") {
      s.over = { reason, code, ...(detail ? { detail } : {}), until: this.now() + this.opts.config.keepMs };
      this.over.set(s.id, s);
      while (this.over.size > this.opts.config.maxSessions) this.forget(this.over.values().next().value!);
    }
    if (s.startedAt) {
      this.opts.store?.close({ id: s.id, endedAt: this.now(), exitCode: code, reason, bytesIn: s.bytesIn, bytesOut: s.bytesOut });
      this.log(`session ${s.id} ended: ${reason}${code !== null ? ` (exit ${code})` : ""}`);
    }
    this.told(s, reason, code);
  }

  /** Say why (the shell's own end was told with `exit`) and close a socket. */
  private shut(ws: ServerWebSocket<WsData>, reason: string): void {
    try {
      if (SAID.has(reason)) send(ws, { type: "closed", reason });
      ws.close(reason === "exit" ? 1000 : 4000, reason);
    } catch {
      /* already closed */
    }
  }

  /** Let an ended session's last output go. */
  private forget(s: Session): void {
    this.over.delete(s.id);
    if (s.ticket) this.tickets.revoke(s.ticket);
    s.ticket = undefined;
    s.over = undefined;
  }

  /** Tell a session's owner (a Develop CLI) once that it ended. */
  private told(s: Session, reason: string, code: number | null): void {
    const f = s.onEnd;
    s.onEnd = undefined;
    try {
      f?.(reason, code);
    } catch (e) {
      this.log(`session ${s.id}: its end was not handled: ${(e as Error).message}`);
    }
  }

  /** Forget a session that never got its socket. */
  private drop(s: Session, reason: string): void {
    s.ended = true;
    this.sessions.delete(s.id);
    if (s.ticket) this.tickets.revoke(s.ticket);
    if (reason !== "expired") this.log(`session ${s.id} dropped: ${reason}`);
    this.told(s, reason, null);
  }

  private sweep(): void {
    const now = this.now();
    const idle = this.opts.config.idleMs;
    for (const s of [...this.sessions.values()]) {
      if (!s.pty) {
        if (now > s.ticketExpiresAt) this.drop(s, "expired");
        continue;
      }
      if (s.viewer?.pongs && s.keep && now - s.viewer.heard > SILENT_MS) {
        const { ws } = s.viewer;
        this.left(s, ws);
        ws.terminate();
      }
      if (s.lost) {
        // A ticket on its way to a socket is worth the wait.
        if (now > s.lost.until && !(s.ticket && now <= s.ticketExpiresAt)) this.end(s, "dropped");
      } else if (idle > 0 && now - s.lastInputAt > idle) this.end(s, "idle");
    }
    for (const s of [...this.over.values()]) if (now > s.over!.until) this.forget(s);
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private log(m: string): void {
    (this.opts.log ?? ((x: string) => console.log(`[terminal] ${x}`)))(m);
  }
}

export class TooManySessions extends Error {
  constructor(readonly max: number, kept = 0) {
    super(`${max} terminal session${max === 1 ? "" : "s"} already open${kept ? ` (${kept} waiting for a lost connection)` : ""}; close one first`);
  }
}

function send(ws: ServerWebSocket<WsData>, msg: Record<string, unknown>): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* closed */
  }
}

/** How far a viewer is behind: what waits in its socket here, or, when it says what it drew, everything on the way to it. */
function backlog(v: Viewer): number {
  return Math.max(v.ws.getBufferedAmount(), v.drawn === undefined ? 0 : v.sent - v.drawn);
}

function sameKey(given: string, key: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(key, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
