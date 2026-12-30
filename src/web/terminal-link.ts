import { fieldsOrNull } from "../space/decode.ts";
import type { Key } from "./i18n.ts";
import { type KV, storedIn } from "./storage.ts";

/**
 * One terminal session as a page holds it (docs/terminal.md#taking-a-session-up-again): it opens the
 * session, carries keys, sizes and output, notices a dead connection and takes the shell up again by
 * itself, on this machine and on a peer. The Terminal window, Develop's Terminal tab and its CLI
 * screen draw it; nothing here knows xterm.
 *
 * A Space (or a peer) that keeps no shells answers no key when the session is opened: a lost
 * connection is then the end of it, as it always was.
 */

/** `lost`: the connection broke, the shell goes on, the page is on its way back to it. */
export type LinkState = "connecting" | "open" | "lost" | "closed";

export type Ended =
  | { kind: "exit"; code: number | null; detail?: string }
  /** The Space closed it (`idle`, `killed`, `shutdown`, `dropped`, `replaced`) or the socket ended with this reason, "" for none. */
  | { kind: "closed"; reason: string }
  /** It is not there any more; nobody can say why. */
  | { kind: "gone" }
  /** The machine asks for its passphrase; `start()` again once it is there. */
  | { kind: "passphrase"; error: string }
  | { kind: "failed"; error: string };

/** Why a session was closed, for the reasons the Space gives and in its audit rows. */
export const CLOSED_REASON: Record<string, Key> = { idle: "term.closedIdle", killed: "term.closedKilled", shutdown: "term.closedShutdown", closed: "term.closed", dropped: "term.closedDropped", replaced: "term.closedReplaced", gone: "term.gone" };

/** What takes a session up again. */
export type Kept = { id: string; key: string };

export type LinkOptions = {
  /** The terminal's routes: `/api/terminal`, or a peer's. */
  base: string;
  /** Added to the request that opens the session (`develop`, `cli`). */
  ask?: Record<string, unknown>;
  headers: () => Record<string, string>;
  size: () => { cols: number; rows: number };
  /** Draw output (or the sequence that clears the screen for it), in order; `drawn` once it is on the screen. */
  draw: (data: Uint8Array | string, drawn?: () => void) => void;
  onState: (state: LinkState) => void;
  onEnded: (e: Ended) => void;
  /** An `error` the machine said about the shell (it could not start). */
  onError?: (error: string) => void;
  /** Where the page remembers the session, for when it is thrown away and loaded again. */
  slot?: { get: () => Kept | null; set: (kept: Kept | null) => void };
  env?: Partial<LinkEnv>;
};

export type LinkEnv = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  socket: (path: string) => WebSocket;
  delays: readonly number[];
  pingMs: number;
  /** How long an answer to a ping may take before the connection counts as dead. */
  pongMs: number;
};

const BROWSER: LinkEnv = {
  fetch: (url, init) => fetch(url, init),
  socket: (path) => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`),
  delays: [300, 1000, 2000, 4000, 8000, 15_000],
  pingMs: 15_000,
  pongMs: 5_000,
};

const REQUEST_MS = 10_000;
/** Keys and pastes go out in frames of at most this: the Space closes a socket over a frame of more than a megabyte (terminal/api.ts). */
const FRAME_BYTES = 64 * 1024;
/** What the shell's helper lets wait (pty_helper.py `MAX_PENDING`). It refuses input beyond that piece by piece, which would leave holes in a paste. */
const MAX_INPUT = 8 * 1024 * 1024;
/** Said to the machine at least this often: how much is drawn. */
const ACK_BYTES = 64 * 1024;
const ACK_MS = 250;

/** The links of this page, for what happens to all of them: the network is back, the page is shown again, or left. */
const links = new Set<TerminalLink>();
let watching = false;
function watchPage() {
  if (watching || typeof window === "undefined" || typeof document === "undefined") return;
  watching = true;
  const wake = () => {
    if (document.visibilityState !== "hidden") for (const l of links) l.wake();
  };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);
  window.addEventListener("pageshow", wake);
  // A page the person closes or reloads ends its shells. One the system throws away in the background says nothing, and finds them again.
  window.addEventListener("pagehide", (e) => {
    if (!e.persisted) for (const l of links) l.leave();
  });
}

export class TerminalLink {
  state: LinkState = "closed";
  private readonly env: LinkEnv;
  private ws?: WebSocket;
  private kept: Kept | null;
  /** The session was there on this page: what comes back is the same shell on the same screen. */
  private seen = false;
  /** The offset of the next output byte, and of the last one drawn and said to be. */
  private offset = 0;
  private drawn = 0;
  private acked = 0;
  private tries = 0;
  private askedAt = 0;
  /** Raised by everything that makes an earlier request, socket or timer moot. */
  private turn = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private beat?: ReturnType<typeof setTimeout>;
  private pong?: ReturnType<typeof setTimeout>;

  constructor(private readonly opts: LinkOptions) {
    this.env = { ...BROWSER, ...opts.env };
    this.kept = opts.slot?.get() ?? null;
  }

  /** Whether `start` takes up a session the page had instead of opening one. */
  get resumes(): boolean {
    return this.kept !== null;
  }

  start(): void {
    if (this.state !== "closed") return;
    links.add(this);
    watchPage();
    this.tries = 0;
    this.become("connecting");
    void (this.kept ? this.back() : this.open());
  }

  /** False when `data` is more than the terminal can take: nothing of it was sent. */
  send(data: Uint8Array): boolean {
    if (data.length > MAX_INPUT) return false;
    if (this.state === "open") for (let at = 0; at < data.length; at += FRAME_BYTES) this.ws?.send(data.subarray(at, at + FRAME_BYTES));
    return true;
  }

  resize(cols: number, rows: number): void {
    if (this.state === "open") this.say({ type: "resize", cols, rows });
  }

  /** The person ends the session: the shell goes with it, wherever the connection is. */
  close(): void {
    const { kept } = this;
    if (this.state === "open") this.leave();
    else if (kept && this.state !== "closed") {
      // Not connected: a request of its own. One that does not get through leaves the shell to its time.
      void this.env.fetch(`${this.opts.base}/sessions/${encodeURIComponent(kept.id)}`, { method: "DELETE", keepalive: true }).catch(() => {});
    }
    this.finish();
    this.keep(null);
  }

  /** The page goes away. What it remembers stays: should this not get through, the next page finds the shell. */
  leave(): void {
    if (this.state !== "open" || !this.ws) return;
    if (this.kept) this.say({ type: "end" });
    this.ws.close(1000, "closed");
  }

  /** The page is looked at again, or the network is back: do not wait for a timer to find out. */
  wake(): void {
    if (this.state === "lost") {
      // A try that just began is left alone; an older one may hang on a network that is gone.
      if (this.retry === undefined && Date.now() - this.askedAt < 1000) return;
      this.tries = 0;
      this.unschedule();
      void this.back();
    } else if (this.state === "open") this.probe();
  }

  // ---------------------------------------------------------------- the session

  private async open(): Promise<void> {
    const turn = ++this.turn;
    let ticket: string;
    try {
      const r = await this.env.fetch(`${this.opts.base}/sessions`, this.request({ ...this.opts.size(), ...this.opts.ask, keep: true }));
      const j = fieldsOrNull(await r.json().catch(() => null)) ?? {};
      if (turn !== this.turn) return; // closed meanwhile: a ticket nobody uses expires by itself
      const error = typeof j.error === "string" ? j.error : "";
      if (!r.ok || j.ok !== true || typeof j.ticket !== "string") return this.over(r.status === 401 ? { kind: "passphrase", error: error || "passphrase required" } : { kind: "failed", error: error || `HTTP ${r.status}` });
      ticket = j.ticket;
      if (typeof j.id === "string" && typeof j.resume === "string") this.keep({ id: j.id, key: j.resume });
    } catch (e) {
      if (turn === this.turn) this.over({ kind: "failed", error: (e as Error).message });
      return;
    }
    this.connect(ticket, false);
  }

  /** Take the session up again: a ticket for it, then a socket. Tries on until the machine says the session is gone. */
  private async back(): Promise<void> {
    const { kept } = this;
    if (!kept) return;
    this.quiet();
    this.askedAt = Date.now();
    const { turn } = this;
    let r: Response;
    let j: Record<string, unknown>;
    try {
      r = await this.env.fetch(`${this.opts.base}/sessions/${encodeURIComponent(kept.id)}/resume`, { ...this.request({ key: kept.key, ...(this.seen ? { offset: this.offset } : {}), ...this.opts.size() }), signal: AbortSignal.timeout(REQUEST_MS) });
      j = fieldsOrNull(await r.json().catch(() => null)) ?? {};
    } catch {
      if (turn === this.turn) this.later();
      return;
    }
    if (turn !== this.turn) return;
    if (r.ok && typeof j.ticket === "string") return this.connect(j.ticket, true);
    if (r.ok || r.status >= 500 || r.status === 429 || r.status === 408) return this.later();
    const error = typeof j.error === "string" ? j.error : `HTTP ${r.status}`;
    // The session stays the page's: it is taken up once the person did what is asked.
    if (r.status === 401) return this.over(error.startsWith("passphrase") ? { kind: "passphrase", error } : { kind: "failed", error });
    this.keep(null);
    this.over({ kind: "gone" });
  }

  /** `again`: the session is known to run, so a socket that does not get there is tried again. */
  private connect(ticket: string, again: boolean): void {
    const turn = ++this.turn;
    let ready = false;
    const ws = this.env.socket(`${this.opts.base}/ws?ticket=${encodeURIComponent(ticket)}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    const slow = setTimeout(() => {
      if (turn === this.turn && !ready && again) this.lose();
    }, REQUEST_MS);
    ws.onmessage = (e) => {
      if (turn !== this.turn) return;
      this.heard();
      if (typeof e.data !== "string") return this.output(new Uint8Array(e.data as ArrayBuffer));
      let c: Record<string, unknown>;
      try {
        c = fieldsOrNull(JSON.parse(e.data)) ?? {};
      } catch {
        return;
      }
      if (c.type === "ready") {
        ready = true;
        clearTimeout(slow);
        this.seen = true;
        this.tries = 0;
        this.become("open");
        const { cols, rows } = this.opts.size();
        this.resize(cols, rows);
        this.keepAlive();
      } else if (c.type === "sync" && typeof c.offset === "number") {
        this.offset = this.drawn = this.acked = c.offset;
        if (typeof c.screen === "string" && c.screen) this.opts.draw(c.screen);
      } else if (c.type === "error" && typeof c.error === "string") this.opts.onError?.(c.error);
      else if (c.type === "exit") this.done({ kind: "exit", code: typeof c.code === "number" ? c.code : null, ...(typeof c.detail === "string" && c.detail ? { detail: c.detail } : {}) });
      else if (c.type === "closed") this.done({ kind: "closed", reason: typeof c.reason === "string" ? c.reason : "" });
    };
    ws.onclose = (e) => {
      clearTimeout(slow);
      if (turn !== this.turn) return;
      if (this.kept && (ready || again)) this.lose();
      else this.done({ kind: "closed", reason: e.code === 1000 ? "" : e.reason });
    };
  }

  private output(data: Uint8Array): void {
    this.offset += data.length;
    const { turn, offset } = this;
    this.opts.draw(data, () => {
      if (turn !== this.turn) return;
      this.drawn = offset;
      if (!this.kept) return;
      if (this.drawn - this.acked >= ACK_BYTES) this.ack();
      else this.ackTimer ??= setTimeout(() => this.ack(), ACK_MS);
    });
  }

  private ack(): void {
    clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    if (this.state !== "open" || this.drawn <= this.acked) return;
    this.acked = this.drawn;
    this.say({ type: "ack", offset: this.drawn });
  }

  // ---------------------------------------------------------------- the connection

  /** The connection is dead: let the socket go and go back for the shell. */
  private lose(): void {
    this.quiet();
    this.become("lost");
    this.later();
  }

  private later(): void {
    // A page loaded anew says so too: it is on its way to a shell that may still run.
    this.become("lost");
    const { delays } = this.env;
    const wait = delays[Math.min(this.tries++, delays.length - 1)]!;
    this.unschedule();
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.back();
    }, wait);
  }

  private unschedule(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
  }

  private keepAlive(): void {
    clearTimeout(this.beat);
    if (!this.kept) return;
    this.beat = setTimeout(() => {
      this.probe();
      this.keepAlive();
    }, this.env.pingMs);
  }

  /** Ask whether anybody is there. Only for a session that can be taken up again: for any other a wrong guess would end the shell. */
  private probe(): void {
    if (this.state !== "open" || !this.kept || this.pong !== undefined) return;
    this.say({ type: "ping" });
    this.await();
  }

  private await(): void {
    const asked = Date.now();
    const waiting = this.ws?.bufferedAmount ?? 0;
    this.pong = setTimeout(() => {
      this.pong = undefined;
      // A page that was asleep meanwhile has not listened: ask again.
      if (Date.now() - asked > this.env.pongMs * 2) this.probe();
      // The question stands behind a long paste that is still going out: somebody is taking it.
      else if ((this.ws?.bufferedAmount ?? 0) < waiting) this.await();
      else this.lose();
    }, this.env.pongMs);
  }

  private heard(): void {
    clearTimeout(this.pong);
    this.pong = undefined;
  }

  private say(m: Record<string, unknown>): void {
    try {
      this.ws?.send(JSON.stringify(m));
    } catch {
      /* its close follows */
    }
  }

  // ---------------------------------------------------------------- ends

  /** The session itself ended. */
  private done(e: Ended): void {
    this.keep(null);
    this.over(e);
  }

  private over(e: Ended): void {
    this.finish();
    this.opts.onEnded(e);
  }

  private finish(): void {
    links.delete(this);
    this.quiet();
    this.become("closed");
  }

  /** No socket and no timer of an earlier turn says anything more. */
  private quiet(): void {
    this.turn++;
    this.unschedule();
    clearTimeout(this.ackTimer);
    clearTimeout(this.beat);
    this.ackTimer = undefined;
    this.heard();
    const { ws } = this;
    this.ws = undefined;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  private become(state: LinkState): void {
    if (this.state === state) return;
    this.state = state;
    this.opts.onState(state);
  }

  private keep(kept: Kept | null): void {
    this.kept = kept;
    this.opts.slot?.set(kept);
  }

  private request(body: Record<string, unknown>): RequestInit {
    return { method: "POST", headers: { "content-type": "application/json", ...this.opts.headers() }, body: JSON.stringify(body) };
  }
}

// ------------------------------------------------------------------ what a page remembers

/**
 * The sessions of this browser tab, by the name of the place that shows each, in `sessionStorage`: it
 * lives as long as the tab and is read by no other. The key opens nothing by itself (docs/terminal.md#trust-boundary).
 */
const KEPT = "space.terminal.kept";

export function keptSessions(kv: () => KV | null = () => (typeof sessionStorage === "undefined" ? null : sessionStorage)) {
  const store = storedIn(kv);
  const all = (): Record<string, unknown> => fieldsOrNull(store.getJson(KEPT)) ?? {};
  const read = (v: unknown): (Kept & { about: Record<string, unknown> }) | null => {
    const f = fieldsOrNull(v);
    return f && typeof f.id === "string" && typeof f.key === "string" ? { id: f.id, key: f.key, about: fieldsOrNull(f.about) ?? {} } : null;
  };
  return {
    /** One place's session; `about` is what the place needs to draw it again. */
    slot: (name: string, about: Record<string, unknown> = {}): NonNullable<LinkOptions["slot"]> => ({
      get: () => {
        const k = read(all()[name]);
        return k && { id: k.id, key: k.key };
      },
      set: (kept) => {
        const { [name]: _, ...rest } = all();
        store.setJson(KEPT, kept ? { ...rest, [name]: { ...kept, about } } : rest);
      },
    }),
    /** The places whose name begins with `prefix`, with what each said about itself. */
    list: (prefix: string): { name: string; about: Record<string, unknown> }[] =>
      Object.entries(all()).flatMap(([name, v]) => {
        const k = name.startsWith(prefix) ? read(v) : null;
        return k ? [{ name, about: k.about }] : [];
      }),
  };
}
