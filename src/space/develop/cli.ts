import type { Database } from "bun:sqlite";
import { type CliLaunch, MODEL_TIERS, type RuntimeAdapter, type TranscriptMessage } from "../runtimes/types.ts";
import type { DevelopCliStart } from "../terminal/api.ts";
import { type Launcher, sweepLaunchers, writeLauncher } from "./cli-launch.ts";
import { DEVELOPER_AGENT } from "../agents/builtin.ts";
import { type DevelopSession, type DevelopStore, PERMISSION_MODE } from "./store.ts";

/**
 * Chat or CLI (docs/develop.md#chat-or-cli): a Develop session opened as its runtime's own
 * interactive CLI in a terminal, and back.
 *
 * - **Open**: refused while a turn runs on the session (409) or its live process is busy; otherwise
 *   the adapter's live process for the conversation is closed first, a snapshot of the files is
 *   taken (`snapshot`, the panels' turn snapshot), the launcher is written (`cli-launch.ts`) and the
 *   terminal service starts it in a session of its own. From then until the CLI ended and the chat
 *   caught up, the chat route refuses a turn for the session (`isOpen`, through `DevelopService.turn`).
 * - **Back to chat** (`close`): the CLI's own exit (Ctrl-C twice), then SIGTERM to the process group
 *   the launcher leads, then the terminal's own hang-up; or the CLI exits by itself.
 * - **Catching up**: the conversation the CLI wrote is found in the runtime's own records
 *   (`CliLaunch.conversation`; one it was not started on, after `/clear`, only when its process was
 *   seen in it, `CliLaunch.held`), recorded as the session's (the chat sessions' row, renamed when the
 *   id changed), indexed for search again, and the stretch is kept with its times (`develop_cli`),
 *   which the transcript shows as "In the CLI from … to …" with usage unknown.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS develop_cli (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER NOT NULL,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  sid_before  TEXT,
  sid_after   TEXT,
  runtime     TEXT NOT NULL,
  ended_how   TEXT
);
CREATE INDEX IF NOT EXISTS develop_cli_session ON develop_cli(session_id, started_at);
CREATE TRIGGER IF NOT EXISTS develop_cli_gone AFTER DELETE ON develop_sessions BEGIN DELETE FROM develop_cli WHERE session_id = OLD.id; END;
`;

/** Why the switch cannot open the CLI. */
export type CliUnavailable = "terminal-off" | "no-resume" | "windows" | "no-runtime";

/** A stretch in the CLI as the page shows it: UTC ISO strings; `to` null while it is open. */
export type CliStretch = { from: string; to: string | null };

export type CliView = {
  open: boolean;
  since: string | null;
  /** The runtime the CLI would be (or is). */
  runtime: string | null;
  unavailable: CliUnavailable | null;
  stretches: CliStretch[];
};

/** How long the CLI's own exit may take before SIGTERM, and SIGTERM before the terminal's hang-up. */
export const CLI_EXIT_WAIT_MS = 3_000;
export const CLI_TERM_WAIT_MS = 2_000;
/** How often the CLI's process is asked which conversation it is in. */
const CLI_HELD_MS = 5_000;
/** Stretches a session's view carries, newest kept. */
const MAX_STRETCHES = 50;

type Open = {
  session: number;
  stretch: number;
  startedAt: number;
  runtime: RuntimeAdapter;
  launch: CliLaunch;
  launcher: Launcher;
  sidBefore: string | null;
  /** The conversation the CLI's process was last seen in. */
  held: string | null;
  heldTimer?: ReturnType<typeof setInterval>;
  terminal?: string;
  /** Settles once the chat caught up after the CLI ended. */
  done?: Promise<void>;
  ended: (v: void) => void;
  endedP: Promise<void>;
};

export type DevelopCliOptions = {
  db: Database;
  store: DevelopStore;
  /** The Space's data directory: the launchers live in `develop-cli/` there. */
  dataDir: string;
  /** The runtime and model a turn of this session would run on (as the chat route decides them). */
  target(s: DevelopSession): { runtime: RuntimeAdapter; model?: string } | { error: string };
  /** A turn runs on the session now (its newest run). */
  running(s: DevelopSession): boolean;
  /** The environment a Developer chat turn gets. */
  chatEnv(): Record<string, string | undefined>;
  /** The environment the terminal gives a session (credentials stripped). */
  terminalEnv(): Record<string, string>;
  terminalEnabled(): boolean;
  /** Type into the terminal session; end it. */
  terminal: { write(id: string, data: Uint8Array): boolean; kill(id: string, reason?: string): boolean };
  /** The Developer's system prompt for the directory. */
  systemPrompt(cwd: string): string;
  /** The panels' snapshot before a turn, and keeping it under the session's next ref. */
  snapshot?: { before(s: DevelopSession): Promise<void>; started(id: number, runId: string): void };
  /** The chat sessions' record (agents/sessions.ts `record`). */
  record(sid: string, prevSid: string | undefined, title: string, runtime: string, model: string | undefined, cwd: string): void;
  /** Put a conversation's messages in the search index (agents/search.ts `put`). */
  index?(sid: string, messages: TranscriptMessage[] | null): void;
  /** The session changed: the watch stream's news. */
  changed(id: number): void;
  platform?: string;
  now?: () => number;
  /** Signal a process group (tests replace it). */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  log?: (m: string) => void;
};

/** The registry as `chatTarget` reads it (runtimes/registry.ts). */
export type TargetRuntimes = {
  get(name: string): RuntimeAdapter | undefined;
  resolve(model: string): { model: string };
  tierOptions(opts: { all?: boolean }): { value: string }[];
};

/**
 * The runtime and model a Developer turn on `s` runs on, decided as the chat route decides them
 * (agents/api.ts): the session's runtime once it has one, else its model's, else the Developer's
 * default; the model a `runtime/tier` or `runtime/model` resolved, `intermediate` when none is set;
 * a tier the runtime has no model for leaves the CLI's own default.
 */
export function chatTarget(runtimes: TargetRuntimes, defaultRuntime: string, s: Pick<DevelopSession, "runtime" | "model" | "sid">): { runtime: RuntimeAdapter; model?: string } | { error: string } {
  const modelRuntime = s.model?.includes("/") ? s.model.slice(0, s.model.indexOf("/")) : null;
  const name = s.runtime ?? modelRuntime ?? defaultRuntime;
  const selected = s.model?.includes("/") && modelRuntime === name ? s.model : `${name}/${s.model && !s.model.includes("/") ? s.model : "intermediate"}`;
  const runtime = runtimes.get(name);
  if (!runtime) return { error: `runtime ${name} is not configured on this space` };
  if (!runtime.capabilities.chat) return { error: `runtime ${name} does not support chat` };
  const tier = (MODEL_TIERS as readonly string[]).includes(selected.slice(name.length + 1));
  let model: string | undefined;
  try {
    model = tier && !runtimes.tierOptions({ all: true }).some((o) => o.value === selected) ? undefined : runtimes.resolve(selected).model;
  } catch {
    model = undefined;
  }
  return { runtime, ...(model ? { model } : {}) };
}

export class DevelopCli {
  private readonly open = new Map<number, Open>();
  /** Sessions being prepared (between the request and the terminal session). */
  private readonly preparing = new Set<number>();

  constructor(private readonly opts: DevelopCliOptions) {
    opts.db.run(SCHEMA);
    // A Server that stopped while a CLI was open: that stretch ended then.
    opts.db.query("UPDATE develop_cli SET ended_at = started_at, ended_how = 'lost' WHERE ended_at IS NULL").run();
    void sweepLaunchers(opts.dataDir).then((n) => n && this.log(`removed ${n} launcher file(s) left from before`));
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }
  private log(m: string) {
    (this.opts.log ?? ((x: string) => console.log(`[develop] ${x}`)))(m);
  }

  /** The chat route asks: the CLI holds the conversation (from the request until the chat caught up). */
  isOpen(id: number): boolean {
    return this.open.has(id) || this.preparing.has(id);
  }

  /** What the session's view carries about the CLI. */
  viewOf(s: DevelopSession): CliView {
    const o = this.open.get(s.id);
    const rows = this.opts.db
      .query<{ started_at: number; ended_at: number | null }, [number, number]>("SELECT started_at, ended_at FROM develop_cli WHERE session_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(s.id, MAX_STRETCHES)
      .reverse();
    let unavailable: CliUnavailable | null = null;
    let runtime: string | null = s.runtime;
    if ((this.opts.platform ?? process.platform) === "win32") unavailable = "windows";
    else if (!this.opts.terminalEnabled()) unavailable = "terminal-off";
    const t = this.opts.target(s);
    if ("error" in t) unavailable ??= "no-runtime";
    else {
      runtime = t.runtime.name;
      if (!t.runtime.interactiveCli) unavailable ??= "no-resume";
    }
    return {
      open: this.isOpen(s.id),
      since: o ? new Date(o.startedAt).toISOString() : null,
      runtime,
      unavailable,
      stretches: rows.map((r) => ({ from: new Date(r.started_at).toISOString(), to: r.ended_at === null ? null : new Date(r.ended_at).toISOString() })),
    };
  }

  /**
   * Make the session's CLI ready for a terminal session: the checks, the live process closed, the
   * snapshot, the launcher. The terminal route then makes the session and calls `started`.
   */
  async start(s: DevelopSession): Promise<DevelopCliStart | { ok: false; status: number; error: string }> {
    const no = (status: number, error: string) => ({ ok: false as const, status, error });
    if ((this.opts.platform ?? process.platform) === "win32") return no(501, "the CLI is started through a POSIX shell, which this machine does not have");
    if (this.isOpen(s.id)) return no(409, "This session is open in the CLI already");
    if (this.opts.running(s)) return no(409, "A turn is running in this session: wait for it to end, or stop it");
    if (!s.sid && s.forkSid) return no(409, "This session forks its conversation on its first turn: send the first message in Chat");
    const t = this.opts.target(s);
    if ("error" in t) return no(501, t.error);
    if (!t.runtime.interactiveCli) return no(501, `runtime ${t.runtime.name} has no interactive CLI that resumes a conversation`);
    this.preparing.add(s.id);
    let prepared: CliLaunch | undefined;
    try {
      // One writer at a time: the chat's live process for the conversation ends before the CLI starts.
      if (s.sid && t.runtime.closeLiveSession) {
        const closed = await t.runtime.closeLiveSession(s.sid);
        if (closed === "busy") return no(409, "The agent is still working in this conversation (a turn of its own or a background job): wait for it, or stop it");
      }
      const launch = t.runtime.interactiveCli({
        cwd: s.cwd,
        ...(s.sid ? { sessionId: s.sid } : { newSessionId: crypto.randomUUID() }),
        ...(t.model ? { model: t.model } : {}),
        ...(PERMISSION_MODE[s.permission] ? { permissionMode: PERMISSION_MODE[s.permission] } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        systemPrompt: this.opts.systemPrompt(s.cwd),
        env: { ...this.opts.chatEnv(), SPACE_AGENT_ID: DEVELOPER_AGENT },
      });
      if ("error" in launch) return no(503, launch.error);
      prepared = launch;
      const startedAt = this.now();
      // A point before the CLI to review and rewind to: the panels' snapshot, kept as the next turn's.
      if (this.opts.snapshot) {
        await this.opts.snapshot.before(s);
        this.opts.snapshot.started(s.id, `cli-${startedAt}`);
      }
      const launcher = await writeLauncher(this.opts.dataDir, s.id, { argv: launch.argv, env: launch.env, have: this.opts.terminalEnv(), title: `Develop session ${s.id} in ${t.runtime.name}'s CLI` });
      const stretch = Number(this.opts.db.query("INSERT INTO develop_cli (session_id, started_at, sid_before, runtime) VALUES (?, ?, ?, ?)").run(s.id, startedAt, s.sid, t.runtime.name).lastInsertRowid);
      let ended!: (v: void) => void;
      const endedP = new Promise<void>((r) => (ended = r));
      const o: Open = { session: s.id, stretch, startedAt, runtime: t.runtime, launch, launcher, sidBefore: s.sid, held: null, ended, endedP };
      this.open.set(s.id, o);
      this.opts.changed(s.id);
      return {
        ok: true,
        cwd: s.cwd,
        cmd: ["/bin/sh", launcher.path],
        started: (terminal) => {
          o.terminal = terminal;
          if (o.done) return;
          o.heldTimer = setInterval(() => void this.look(o), CLI_HELD_MS);
          o.heldTimer.unref?.();
        },
        onEnd: (reason, code) => void this.ended(o, reason, code),
        cancel: () => void this.ended(o, "cancelled", null),
      };
    } finally {
      if (!this.open.has(s.id)) prepared?.done?.();
      this.preparing.delete(s.id);
    }
  }

  /**
   * Back to chat: end the CLI cleanly and wait until the chat caught up. The CLI's own exit first
   * (Ctrl-C twice, which both CLIs take as "quit" at their prompt), then SIGTERM to the process group
   * the launcher leads (its pid file), then the terminal's hang-up and kill. Never a broad kill.
   */
  async close(id: number): Promise<boolean> {
    const o = this.open.get(id);
    if (!o) return false;
    if (o.terminal && !o.done) {
      await this.look(o);
      const enc = new TextEncoder();
      this.opts.terminal.write(o.terminal, enc.encode("\x03"));
      await Bun.sleep(150);
      this.opts.terminal.write(o.terminal, enc.encode("\x03"));
      if (!(await within(o.endedP, CLI_EXIT_WAIT_MS))) {
        const pid = await this.pidOf(o);
        if (pid !== null) {
          const kill = this.opts.kill ?? ((p: number, sig: NodeJS.Signals) => process.kill(p, sig));
          try {
            kill(-pid, "SIGTERM");
          } catch {
            try {
              kill(pid, "SIGTERM");
            } catch {
              /* gone already */
            }
          }
        }
        if (!(await within(o.endedP, CLI_TERM_WAIT_MS))) this.opts.terminal.kill(o.terminal, "back to chat");
      }
    } else if (!o.terminal) {
      // Prepared, but no socket ever came: nothing runs.
      void this.ended(o, "closed", null);
    }
    await o.endedP;
    await o.done;
    return true;
  }

  /** The CLI's process id, from the file its launcher wrote; null before that, and once it ended. */
  private async pidOf(o: Open): Promise<number | null> {
    const pid = Number((await Bun.file(o.launcher.pidFile).text().catch(() => "")).trim());
    return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
  }

  /** Note the conversation the CLI's process is in, while it runs: its records after it do not say whose they are. */
  private async look(o: Open): Promise<void> {
    const pid = o.done ? null : await this.pidOf(o);
    const held = pid === null ? null : await o.launch.held(pid, o.startedAt).catch(() => null);
    if (held) o.held = held;
  }

  /** Close every open CLI (shutdown); the terminal ends their sessions anyway. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.open.keys()].map((id) => this.close(id).catch(() => false)));
  }

  /** The CLI ended (it exited, the browser left, back to chat, idle, shutdown): catch the chat up. */
  private ended(o: Open, how: string, code: number | null): Promise<void> {
    if (o.done) return o.done;
    o.ended();
    clearInterval(o.heldTimer);
    o.done = this.catchUp(o, how, code).catch((e: Error) => this.log(`session ${o.session}: the chat did not catch up after the CLI: ${e.message}`)).finally(() => {
      this.open.delete(o.session);
      this.opts.changed(o.session);
    });
    return o.done;
  }

  private async catchUp(o: Open, how: string, code: number | null): Promise<void> {
    o.launch.done?.();
    await o.launcher.remove();
    const endedAt = this.now();
    const s = this.opts.store.session(o.session);
    let sid: string | null = null;
    if (s) {
      // Another session's conversation in the same directory is never taken for this one's.
      const others = this.opts.store.sids().filter((x) => x !== s.sid);
      const wrote = await o.launch.conversation(o.startedAt, { held: o.held, exclude: others }).catch(() => null);
      sid = wrote?.sid ?? null;
      if (wrote?.unclear) this.log(`session ${o.session}: another conversation of ${s.cwd} was written meanwhile, and nothing shows it was this CLI's: ${s.sid ? "the session keeps its own" : "none was taken up"}`);
      if (sid) {
        const t = this.opts.target(s);
        const model = "error" in t ? undefined : t.model;
        this.opts.record(sid, s.sid && s.sid !== sid ? s.sid : undefined, s.title || "CLI", o.runtime.name, model, s.cwd);
        this.opts.store.updateSession(s.id, { sid, forkSid: null, runtime: s.runtime ?? o.runtime.name, lastActiveAt: endedAt });
        if (this.opts.index && o.runtime.transcript) this.opts.index(sid, await o.runtime.transcript(s.cwd, sid).catch(() => null));
      } else this.opts.store.updateSession(s.id, { lastActiveAt: endedAt });
    }
    this.opts.db.query("UPDATE develop_cli SET ended_at = ?, sid_after = ?, ended_how = ? WHERE id = ?").run(endedAt, sid ?? o.sidBefore, how, o.stretch);
    this.log(`session ${o.session}: the CLI ended (${how}${code !== null ? `, exit ${code}` : ""})${sid && sid !== o.sidBefore ? `; conversation ${sid}` : ""}`);
  }
}

/** Whether `p` settles within `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), ms)));
  const r = await Promise.race([p.then(() => true), late]);
  clearTimeout(timer);
  return r;
}
