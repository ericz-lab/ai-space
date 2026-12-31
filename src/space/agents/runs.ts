import type { Database } from "bun:sqlite";
import type { ApprovalDecision, ApprovalScope, BackgroundJob, ChatCallbacks, ChatHandle, ChatTurn, QuestionAnswers, RuntimeAdapter, SteerInput } from "../runtimes/types.ts";
import { addMissingColumns } from "../sqlite.ts";
import { decode } from "../decode.ts";
import { RUN_SOURCE, type RunSource } from "./run-source.ts";
import { NO_RUNTIME } from "./turn.ts";

/**
 * Chat turns as background runs (docs/panel.md#chat). A turn belongs to the server, not to the
 * HTTP request that started it: the browser that sent the message can go away, a refreshed page
 * attaches again and replays what it missed, and only an explicit stop, the run timeout or the
 * service shutting down end the runtime process.
 *
 * A run's events live in memory with a sequence number each, so a subscriber can resume after
 * the last one it saw. The row in `agent_runs` (space.db) holds the run's identity and status from
 * the start and its events once it ends, so a finished turn is still there after its memory copy
 * is dropped, or after a restart; a row still `running` at boot is marked `interrupted`.
 *
 * A live conversation may also speak by itself (docs/runtimes.md#background-work): after a
 * background job it started reports back, the runtime runs a turn of its own. That turn is a run
 * too, `trigger: "background"`, with an empty message, on the same session; `watch` tells an open
 * panel about it, and about the session's background jobs.
 */

export type RunStatus = "running" | "done" | "error" | "stopped" | "timeout" | "interrupted";
/**
 * Who started the run: the person's message, the runtime answering a background job's report, or
 * a delegation's result delivered to the delegator's session (docs/orders.md#the-result-comes-back).
 */
export type RunTrigger = "user" | "background" | "delegation";

export type RunInfo = {
  id: string;
  /** `<app>/<agent>` on this space. */
  agent: string;
  /** The session the turn resumed, if any; null for a new conversation and for a fork (docs/sessions.md#fork). */
  sessionId: string | null;
  /** The session the runtime reported for this turn. */
  sid: string | null;
  message: string;
  runtime: string;
  model: string | null;
  /** On whose account it ran, as known when it began (run-source.ts); absent where that was not certain. */
  source?: RunSource;
  status: RunStatus;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
  /** Sequence number of the newest event (0: none yet). */
  lastSeq: number;
  trigger: RunTrigger;
};

export type RunEvent = { seq: number; line: string };

/** What `watch` tells: a run started or ended, or a session's background jobs changed (the whole list). */
export type RunNews = { type: "run"; run: RunInfo } | { type: "jobs"; agent: string; sessionId: string; jobs: BackgroundJob[] };

/**
 * What changes in a running run between its start and its end, for a service in this process that keeps a
 * conversation's state: the runtime reported its session (`session`), it began or ceased to wait for an answer
 * of the person's (`asking`), or one of several requests was answered and the rest still wait (`answered`). Not in `RunNews`, whose shape the clients of the watch route read.
 */
export type RunChange = "session" | "asking" | "answered";

export type RunListener = {
  /** Only the newest events follow (`tail`): the ones left out end at seq `to`. */
  onEarlier?: (to: number) => void;
  onEvent: (ev: RunEvent) => void;
  onEnd: (run: RunInfo) => void;
};

export type StartRun = {
  agent: string;
  runtime: RuntimeAdapter;
  turn: ChatTurn;
  model?: string;
  onSession?: (sid: string) => void;
  /** What the run records as the person's message, when the turn's carries more (agents/cards.ts `changesNote`). */
  message?: string;
  /** Who started it; default `user`. */
  trigger?: RunTrigger;
  /**
   * A side question's (`ChatTurn.aside`): followed and stopped by its id like any run, and otherwise nobody's:
   * no row, no news, no conversation, and nothing it asks reaches the person: it is refused at once.
   */
  aside?: boolean;
  /** Nobody talks with it here: an app's, a script's, or another Space's, which tells its own person (conversations/notices.ts). */
  unattended?: boolean;
};

/**
 * What every event line of a run passes through before it is kept and sent: the lines to keep in
 * its place, or null to keep it as is (agents/cards.ts takes the card lines out of tool results).
 */
export type LineTransform = (run: RunInfo, line: string) => string[] | null;

/** What the person is asked: what the agent wants to do in one line, and more about it. `zh`: the same in Chinese. */
export type AskWords = { title: string; detail?: string; zh?: { title: string; detail?: string } };

/** A question of ai-space's own to the person, asked in a running turn (`askPerson`). */
export type PersonAsk = AskWords & {
  /** Offers "Always allow" (scope `always`); called when the person picks it, before the turn goes on. */
  always?: () => void;
};

const OWN_REQUEST = "space-";
/**
 * Whether a request is one of `askPerson`'s, by its id. Its answer decides what an agent may do, so it is
 * the person's in ai-space alone: the routes refuse it from an app's token and from an app's page.
 */
export const isOwnRequest = (requestId: string | undefined): boolean => requestId?.startsWith(OWN_REQUEST) === true;
export const ANSWERED_IN_SPACE = "only the person can answer this, in ai-space: in the conversation or the inbox there";

export type RunRegistryOptions = {
  /**
   * A turn that has said nothing for this long is stopped (SPACE_CHAT_TIMEOUT_MINUTES; default 60 minutes, 0 for
   * never). Not while it waits for the person's answer: the time begins again with it.
   */
  timeoutMs?: number;
  /**
   * Any turn also ends after working this many times `timeoutMs`, the time it waited for answers not counted: one
   * that loops is never silent, and nobody may be there to stop it (default 6).
   */
  workTimes?: number;
  /** An answer nobody who started the turn is there to give (`StartRun.unattended`) is waited for this long (default 24 hours). */
  unattendedWaitMs?: number;
  /** Event bytes kept per run; past it, text deltas an assistant message repeats go first, then the oldest events. */
  maxEventBytes?: number;
  /** A finished run stays in memory this long for subscribers (default 10 minutes); afterwards it is read back from the row. */
  keepFinishedMs?: number;
  /** At most this many finished runs in memory (default 20). */
  keepFinished?: number;
  /** Rows kept in `agent_runs` (default 200); older ones are deleted when a run ends. */
  keepRows?: number;
  /** After a stop, the run is closed this long later even if the runtime has not exited (default 5 s). */
  killGraceMs?: number;
  /** Told when a turn starts and when it ends, e.g. for the usage service; a throw here never reaches the run. */
  onRunStart?: (run: RunInfo) => void;
  onRunEnd?: (run: RunInfo) => void;
  /** On whose account a turn on this runtime and model runs (run-source.ts). */
  sourceOf?: (runtime: string, model: string | null) => RunSource | undefined;
  now?: () => number;
};

export class RunBusyError extends Error {}
export class RunClosedError extends Error {}
/** The run is over, or its runtime cannot take this now. */
export class RunStateError extends Error {}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_runs (
  id          TEXT PRIMARY KEY,
  agent       TEXT NOT NULL,
  session_id  TEXT,
  sid         TEXT,
  message     TEXT NOT NULL,
  runtime     TEXT NOT NULL,
  model       TEXT,
  status      TEXT NOT NULL,
  error       TEXT,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  last_seq    INTEGER NOT NULL DEFAULT 0,
  events      TEXT,
  trigger     TEXT NOT NULL DEFAULT 'user',
  source      TEXT
);
CREATE INDEX IF NOT EXISTS agent_runs_started ON agent_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS agent_runs_agent ON agent_runs(agent, started_at DESC);
`;

type InfoRow = Omit<Row, "events">;

type Row = {
  id: string;
  agent: string;
  session_id: string | null;
  sid: string | null;
  message: string;
  runtime: string;
  model: string | null;
  status: RunStatus;
  error: string | null;
  started_at: number;
  finished_at: number | null;
  last_seq: number;
  events: string | null;
  trigger: RunTrigger | null;
  source: string | null;
};

type Live = {
  info: RunInfo;
  aside: boolean;
  unattended: boolean;
  events: (RunEvent & { kind: string })[];
  bytes: number;
  listeners: Set<RunListener>;
  handle: ChatHandle;
  timer?: ReturnType<typeof setTimeout>;
  /** The end of the turn's working time; none while it waits for an answer. */
  ceiling?: ReturnType<typeof setTimeout>;
  /** What is left of that time (ms), as of `workingSince`; null there while it does not run. */
  workLeft: number;
  workingSince: number | null;
  grace?: ReturnType<typeof setTimeout>;
  /** Why the run is being ended, set by `stop`; the runtime's own error is kept out of it. */
  ending?: { status: RunStatus; error: string };
  /** Approval requests and questions the turn waits on, by request id (with the request's event line), until they are resolved. */
  asking: Map<string, string>;
  /** Of those, the ones ai-space asks itself (`askPerson`): the runtime knows nothing of them. */
  own: Map<string, { always?: () => void; settle: (decision: ApprovalDecision) => void }>;
  /** What each request was answered with, so an answer that is sent again (its first one's receipt was lost) is no refusal. */
  answered: Map<string, string>;
  ended: Promise<void>;
  resolveEnded: () => void;
};

const DEFAULTS = { timeoutMs: 60 * 60_000, unattendedWaitMs: 24 * 60 * 60_000, workTimes: 6, maxEventBytes: 4 * 1024 * 1024, keepFinishedMs: 10 * 60_000, keepFinished: 20, keepRows: 200, killGraceMs: 5_000 };

export class RunRegistry {
  private readonly live = new Map<string, Live>();
  private readonly opts: typeof DEFAULTS;
  private readonly now: () => number;
  private readonly hooks: Pick<RunRegistryOptions, "onRunStart" | "onRunEnd" | "sourceOf">;
  private closing = false;
  /** Each conversation's background jobs, by `agent \n session`: the runtime's last whole list. */
  private readonly jobLists = new Map<string, BackgroundJob[]>();
  private readonly watchers = new Set<(news: RunNews) => void>();
  private readonly changeListeners = new Set<(change: RunChange, run: RunInfo) => void>();
  private transformLine: LineTransform | null = null;

  constructor(
    private readonly db: Database,
    options: RunRegistryOptions = {},
  ) {
    this.opts = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => typeof v === "number")) };
    this.now = options.now ?? Date.now;
    this.hooks = { onRunStart: options.onRunStart, onRunEnd: options.onRunEnd, sourceOf: options.sourceOf };
    db.exec(SCHEMA);
    addMissingColumns(db, "agent_runs", { trigger: "TEXT NOT NULL DEFAULT 'user'", source: "TEXT" });
    // A run the previous process left running died with it.
    db.query("UPDATE agent_runs SET status = 'interrupted', error = 'ai-space restarted during the turn', finished_at = COALESCE(finished_at, ?) WHERE status = 'running'").run(this.now());
  }

  /** The newest turn that was answered, by runtime as the status table names its cells (`|claude`), for its boot. */
  lastOk(): Map<string, number> {
    const rows = this.db.query<{ runtime: string; t: number }, []>("SELECT runtime, MAX(finished_at) AS t FROM agent_runs WHERE status = 'done' AND finished_at IS NOT NULL GROUP BY runtime").all();
    return new Map(rows.map((r) => [`|${r.runtime}`, r.t]));
  }

  /** The turns that failed, of the rows kept. */
  failures(): { machine: string; runtime: string; at: number; error: string }[] {
    return this.db.query<{ runtime: string; at: number; error: string }, []>("SELECT runtime, finished_at AS at, error FROM agent_runs WHERE status = 'error' AND error IS NOT NULL AND finished_at IS NOT NULL").all().map((r) => ({ machine: "", ...r }));
  }

  /** The turns running now, but for side questions, which are no conversation's (GET /api/space/activity, src/space/activity.ts). */
  running(): RunInfo[] {
    return [...this.live.values()].filter((l) => l.info.status === "running" && !l.aside).map((l) => l.info);
  }

  /** The running turns that wait on the person: an approval request or a question not yet answered. */
  waiting(): RunInfo[] {
    return [...this.live.values()].filter((l) => l.info.status === "running" && !l.ending && l.asking.size > 0).map((l) => ({ ...l.info }));
  }

  /** Start a turn on `runtime`. Throws RunBusyError when the conversation already has a turn running, RunClosedError while shutting down. */
  start(spec: StartRun): RunInfo {
    if (this.closing) throw new RunClosedError("ai-space is shutting down; try again in a moment");
    // A fork's turn is a new conversation's: the session it copies is not the one it runs on, and may run meanwhile.
    const sessionId = spec.turn.fork ? null : spec.turn.sessionId ?? null;
    if (sessionId) {
      for (const r of this.live.values()) {
        if (r.info.status === "running" && r.info.agent === spec.agent && (r.info.sessionId === sessionId || r.info.sid === sessionId)) {
          throw new RunBusyError("this conversation already has a turn running; stop it or wait for it to finish");
        }
      }
    }
    const run = this.open({ agent: spec.agent, sessionId, message: spec.message ?? spec.turn.message, runtime: spec.runtime.name, model: spec.model ?? null, trigger: spec.trigger ?? "user" }, spec);
    try {
      run.handle = spec.runtime.chat(spec.turn, {
        ...this.callbacks(run, spec.onSession),
        ...(run.aside
          ? {}
          : {
              onWake: (handle: ChatHandle) => this.wake(spec, run, handle),
              onJobs: (jobs: BackgroundJob[]) => this.setJobs(spec.agent, run.info.sid ?? run.info.sessionId, jobs),
            }),
      });
    } catch (e) {
      this.finish(run, (e as Error).message);
    }
    return { ...run.info };
  }

  /**
   * Ask the person before a turn may start (docs/talks.md#the-question): a run that shows `message`, what would be said, and
   * the question, with no runtime behind it, so nothing runs meanwhile. It waits as long as it takes and is no turn to
   * the usage counts. `onEnd` hears how it ended: `done` is a yes, `stopped` a no, `interrupted` ai-space went down first.
   */
  ask(spec: { agent: string; message: string; ask: PersonAsk; onEnd: (run: RunInfo) => void }): RunInfo {
    if (this.closing) throw new RunClosedError("ai-space is shutting down; try again in a moment");
    const run = this.open({ agent: spec.agent, sessionId: null, message: spec.message, runtime: NO_RUNTIME, model: null, trigger: "user" });
    run.handle = { kill: () => queueMicrotask(() => this.finish(run, null)) };
    void run.ended.then(() => spec.onEnd({ ...run.info }));
    void this.askPerson(run.info.id, spec.ask).then((decision) => {
      if (decision === "allow") this.finish(run, null);
      else this.stop(run.info.id, { status: "stopped", error: "the person said no" });
    });
    return { ...run.info };
  }

  /** A turn that could not start, kept as a run that failed, so that its conversation shows why. */
  refuse(spec: { agent: string; message: string; error: string }): RunInfo {
    const run = this.open({ agent: spec.agent, sessionId: null, message: spec.message, runtime: NO_RUNTIME, model: null, trigger: "user" });
    this.finish(run, spec.error);
    return { ...run.info };
  }

  /** Set the function every event line passes through (one per registry; the last one set wins). */
  transform(fn: LineTransform | null): void {
    this.transformLine = fn;
  }

  /**
   * Follow what happens to the runs: each start and end, and each change of a conversation's
   * background jobs. Returns the function that stops it.
   */
  watch(listener: (news: RunNews) => void): () => void {
    this.watchers.add(listener);
    return () => this.watchers.delete(listener);
  }

  /** Follow what changes in the runs while they run (`RunChange`). Returns the function that stops it. */
  onChange(listener: (change: RunChange, run: RunInfo) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** A conversation's background jobs as the runtime last reported them; empty when it never did. */
  jobs(agent: string, sessionId: string): BackgroundJob[] {
    return (this.jobLists.get(`${agent}\n${sessionId}`) ?? []).map((j) => ({ ...j }));
  }

  /** Every conversation with background jobs known, of `agent` or of every agent (null), newest report last. */
  jobsOf(agent: string | null): { agent: string; sessionId: string; jobs: BackgroundJob[] }[] {
    return [...this.jobLists.entries()].flatMap(([k, jobs]) => {
      const at = k.indexOf("\n");
      const owner = k.slice(0, at);
      return agent === null || owner === agent ? [{ agent: owner, sessionId: k.slice(at + 1), jobs: jobs.map((j) => ({ ...j })) }] : [];
    });
  }

  /** A run by id: the live copy, else its row. */
  get(id: string): RunInfo | null {
    const r = this.live.get(id);
    if (r) return { ...r.info };
    const row = this.db.query<InfoRow, [string]>(`SELECT ${INFO_COLUMNS} FROM agent_runs WHERE id = ?`).get(id);
    return row ? fromRow(row) : null;
  }

  /**
   * Runs newest first: every running one, and those that ended within `recentMs` (default: any),
   * optionally of one agent.
   */
  list(filter: { agent?: string; recentMs?: number; limit?: number } = {}): RunInfo[] {
    const since = filter.recentMs === undefined ? 0 : this.now() - filter.recentMs;
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
    const rows = filter.agent
      ? this.db.query<InfoRow, [string, number, number]>(`SELECT ${INFO_COLUMNS} FROM agent_runs WHERE agent = ? AND (status = 'running' OR finished_at >= ?) ORDER BY started_at DESC LIMIT ?`).all(filter.agent, since, limit)
      : this.db.query<InfoRow, [number, number]>(`SELECT ${INFO_COLUMNS} FROM agent_runs WHERE status = 'running' OR finished_at >= ? ORDER BY started_at DESC LIMIT ?`).all(since, limit);
    return rows.map((row) => {
      const r = this.live.get(row.id);
      return r ? { ...r.info } : fromRow(row);
    });
  }

  /**
   * Replay the events after `after`, then follow the run live; a finished run ends right after
   * its replay. Returns the function that unsubscribes, or null for an unknown run. Unsubscribing
   * never touches the run itself. Deltas a finished message repeats are not replayed. `tail` bounds the replay to about that many characters of the
   * newest events (`newestOf`).
   */
  subscribe(id: string, after: number, listener: RunListener, tail?: number): (() => void) | null {
    const replay = (events: (RunEvent & { kind: string })[], asking: ReadonlyMap<string, string>) => {
      const all = events.filter((ev) => ev.seq > after);
      const part = tail === undefined ? { left: null, events: dropRepeatedDeltas(all) } : newestOf(all, tail, new Set(asking.values()));
      if (part.left !== null) listener.onEarlier?.(part.left);
      for (const ev of part.events) listener.onEvent({ seq: ev.seq, line: ev.line });
    };
    const r = this.live.get(id);
    if (r) {
      replay(r.events, r.asking);
      if (r.info.status !== "running") {
        listener.onEnd({ ...r.info });
        return () => {};
      }
      r.listeners.add(listener);
      return () => r.listeners.delete(listener);
    }
    const row = this.db.query<Row, [string]>("SELECT * FROM agent_runs WHERE id = ?").get(id);
    if (!row) return null;
    replay(parseEvents(row.events).map((ev) => ({ ...ev, kind: kindOf(ev.line) })), new Map());
    listener.onEnd(fromRow(row));
    return () => {};
  }

  /** The events a run holds up to seq `to`, what a `tail` left out; null for an unknown run. */
  upTo(id: string, to: number): RunEvent[] | null {
    const r = this.live.get(id);
    const row = r ? null : this.db.query<Row, [string]>("SELECT * FROM agent_runs WHERE id = ?").get(id);
    if (!r && !row) return null;
    const events = r ? dropRepeatedDeltas(r.events) : parseEvents(row!.events);
    return events.filter((ev) => ev.seq <= to).map(({ seq, line }) => ({ seq, line }));
  }

  /** Stop a running turn; false when it is unknown or already over. */
  stop(id: string, reason: { status: "stopped" | "interrupted"; error: string } = { status: "stopped", error: "stopped" }): boolean {
    const r = this.live.get(id);
    if (!r || r.info.status !== "running") return false;
    this.end(r, reason.status, reason.error);
    return true;
  }

  /**
   * Add the person's message to a running turn. Throws RunStateError when the run is over or its
   * runtime cannot take a message now (not a live turn, or between two of the runtime's steps);
   * the caller then sends it as the next turn.
   */
  async steer(id: string, input: SteerInput): Promise<void> {
    const r = this.live.get(id);
    if (!r || r.info.status !== "running" || r.ending) throw new RunStateError("the turn has ended");
    if (!r.handle.steer) throw new RunStateError("this turn cannot take messages while it runs");
    try {
      await r.handle.steer(input);
    } catch (e) {
      throw new RunStateError((e as Error).message);
    }
  }

  /** Whether a message can be added to the run now: it runs and its runtime takes messages while it runs. */
  steerable(id: string): boolean {
    const r = this.live.get(id);
    return !!r && r.info.status === "running" && !r.ending && !!r.handle.steer;
  }

  /**
   * Add an event line of ai-space's own to a running run (a delegation's step, docs/orders.md#in-the-chat-view):
   * kept and sent like the runtime's lines. False when the run is not running.
   */
  inject(id: string, line: string): boolean {
    const r = this.live.get(id);
    if (!r || r.info.status !== "running" || r.ending) return false;
    this.keep(r, line);
    return true;
  }

  /** Whether nobody talks with the run here (`StartRun.unattended`); a run no longer in memory counts as one. */
  unattended(id: string): boolean {
    return this.live.get(id)?.unattended ?? true;
  }

  /** The approval requests and questions the running run waits on, by id. */
  askingOf(id: string): string[] {
    const r = this.live.get(id);
    return r && r.info.status === "running" ? [...r.asking.keys()] : [];
  }

  /**
   * The `approval_request` event lines the running run still waits on, oldest first: what the
   * person is asked, for a place that answers outside the run's own stream (the inbox).
   */
  openRequests(id: string): string[] {
    const r = this.live.get(id);
    return r && r.info.status === "running" && !r.ending ? [...r.asking.values()] : [];
  }

  /**
   * Ask the person something in a running turn and wait for the answer: an `approval_request` in the
   * run's events, as the runtimes' own are, so every place that shows or answers those (the chat, Orders,
   * Develop, the inbox) has it, and the turn counts as waiting. "deny" too when the turn is over, or ends or
   * is stopped before an answer.
   */
  askPerson(id: string, ask: PersonAsk): Promise<ApprovalDecision> {
    const r = this.live.get(id);
    if (!r || r.info.status !== "running" || r.ending) return Promise.resolve("deny");
    return new Promise((settle) => {
      const request = `${OWN_REQUEST}${crypto.randomUUID()}`;
      r.own.set(request, { settle, ...(ask.always ? { always: ask.always } : {}) });
      this.keep(r, JSON.stringify({ type: "approval_request", id: request, tool: "AI Space", title: ask.title, ...(ask.detail ? { detail: ask.detail } : {}), ...(ask.zh ? { zh: ask.zh } : {}), ...(ask.always ? { scopes: ["always"] } : {}) }));
    });
  }

  /** Close one of `askPerson`'s requests, telling the stream how. */
  private settleOwn(r: Live, request: string, decision: ApprovalDecision | "cancelled"): void {
    const own = r.own.get(request);
    if (!own) return;
    r.own.delete(request);
    this.keep(r, JSON.stringify({ type: "approval_resolved", id: request, decision }));
    own.settle(decision === "allow" ? "allow" : "deny");
  }

  /**
   * Answer an approval or a question the running turn is waiting on; false when the run or the request is not open, or
   * does not offer the scope. The same answer again is true and changes nothing, also when the turn is over by then.
   */
  respond(id: string, requestId: string, decision: ApprovalDecision, answers?: QuestionAnswers, scope?: ApprovalScope): boolean {
    const r = this.live.get(id);
    if (!r) return false;
    const said = JSON.stringify([decision, answers ?? null, scope ?? null]);
    const before = r.answered.get(requestId);
    if (before !== undefined) return before === said;
    const took = this.take(r, requestId, decision, answers, scope);
    if (took) r.answered.set(requestId, said);
    return took;
  }

  /** Whether a request has an answer already, and whether it was this one; undefined while nobody answered it. */
  answeredBefore(id: string, requestId: string, decision: ApprovalDecision, answers?: QuestionAnswers, scope?: ApprovalScope): boolean | undefined {
    const before = this.live.get(id)?.answered.get(requestId);
    return before === undefined ? undefined : before === JSON.stringify([decision, answers ?? null, scope ?? null]);
  }

  private take(r: Live, requestId: string, decision: ApprovalDecision, answers?: QuestionAnswers, scope?: ApprovalScope): boolean {
    if (r.info.status !== "running" || r.ending) return false;
    const own = r.own.get(requestId);
    if (own) {
      if (scope && (scope !== "always" || !own.always)) return false;
      if (scope) own.always?.();
      this.settleOwn(r, requestId, decision);
      return true;
    }
    if (!r.handle.respond || scope === "always") return false;
    return scope ? r.handle.respond(requestId, decision, answers, scope) : r.handle.respond(requestId, decision, answers);
  }

  /**
   * The service is going down: no new run starts, the running ones get `graceMs` to finish, and
   * what is left is stopped and recorded as interrupted.
   */
  async shutdown(graceMs = 0): Promise<{ finished: number; interrupted: number }> {
    this.closing = true;
    const open = [...this.live.values()].filter((r) => r.info.status === "running");
    // A question before a turn (`ask`) is not work to wait for.
    for (const r of open) if (r.info.runtime === NO_RUNTIME) this.end(r, "interrupted", "ai-space shut down before the answer");
    const running = open.filter((r) => r.info.runtime !== NO_RUNTIME);
    if (!running.length) return { finished: 0, interrupted: 0 };
    const all = Promise.all(running.map((r) => r.ended));
    if (graceMs > 0) await Promise.race([all, Bun.sleep(graceMs)]);
    let interrupted = 0;
    for (const r of running) {
      if (r.info.status !== "running") continue;
      interrupted++;
      this.end(r, "interrupted", "ai-space shut down during the turn");
    }
    await Promise.race([all, Bun.sleep(this.opts.killGraceMs + 100)]);
    return { finished: running.length - interrupted, interrupted };
  }

  // ------------------------------------------------------------------ internals

  /** A new running run: in memory, in its row, its timeout armed, its start told. */
  private open(fields: Pick<RunInfo, "agent" | "sessionId" | "message" | "runtime" | "model" | "trigger">, { aside = false, unattended = false }: Pick<StartRun, "aside" | "unattended"> = {}): Live {
    const source = fields.runtime === NO_RUNTIME ? undefined : this.hooks.sourceOf?.(fields.runtime, fields.model);
    const info: RunInfo = { id: crypto.randomUUID(), ...fields, ...(source ? { source } : {}), sid: null, status: "running", error: null, startedAt: this.now(), finishedAt: null, lastSeq: 0 };
    let resolveEnded = () => {};
    const ended = new Promise<void>((r) => (resolveEnded = r));
    const run: Live = { info, aside, unattended, events: [], bytes: 0, listeners: new Set(), handle: { kill: () => {} }, asking: new Map(), own: new Map(), answered: new Map(), ended, resolveEnded, workLeft: this.opts.timeoutMs * this.opts.workTimes, workingSince: null };
    this.live.set(info.id, run);
    if (!aside) this.db
      .query("INSERT INTO agent_runs (id, agent, session_id, message, runtime, model, status, started_at, trigger, source) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)")
      .run(info.id, info.agent, info.sessionId, info.message, info.runtime, info.model, info.startedAt, info.trigger, source ? JSON.stringify(source) : null);
    if (!aside) this.notify("onRunStart", info);
    this.armTimeout(run);
    if (!aside) this.announce({ type: "run", run: { ...info } });
    return run;
  }

  /** Begin the time a run may stay silent again: at its start and with each event. */
  private armTimeout(run: Live): void {
    clearTimeout(run.timer);
    if (this.opts.timeoutMs <= 0 || run.info.runtime === NO_RUNTIME || run.info.status !== "running" || run.ending) return;
    const waits = run.asking.size > 0;
    this.countWork(run, !waits);
    if (waits && !run.unattended) return;
    const ms = waits ? this.opts.unattendedWaitMs : this.opts.timeoutMs;
    run.timer = setTimeout(() => this.end(run, "timeout", `timed out after ${Math.round(ms / 60_000)} min without ${waits ? "an answer" : "activity"}`), ms);
  }

  /** Let a run's working time go on, or stand still while it waits for an answer. */
  private countWork(run: Live, works: boolean): void {
    if (works === (run.workingSince !== null)) return;
    if (!works) {
      clearTimeout(run.ceiling);
      run.workLeft -= performance.now() - run.workingSince!;
      run.workingSince = null;
      return;
    }
    run.workingSince = performance.now();
    const all = Math.round((this.opts.timeoutMs * this.opts.workTimes) / 60_000);
    run.ceiling = setTimeout(() => this.end(run, "timeout", `timed out after ${all} min of work`), Math.max(0, run.workLeft));
  }

  private callbacks(run: Live, onSession?: (sid: string) => void): ChatCallbacks {
    return {
      onEvent: (line) => this.push(run, line),
      onSession: (sid) => {
        run.info.sid = sid;
        if (run.aside) return;
        this.db.query("UPDATE agent_runs SET sid = ? WHERE id = ?").run(sid, run.info.id);
        this.changed("session", run);
        onSession?.(sid);
      },
      onFinish: (error) => this.finish(run, error),
    };
  }

  /** The runtime answers a background report by itself: a run of its own on the conversation of `origin`. */
  private wake(spec: StartRun, origin: Live, handle: ChatHandle): ChatCallbacks | null {
    if (this.closing) return null;
    const run = this.open({ agent: spec.agent, sessionId: origin.info.sid ?? origin.info.sessionId, message: "", runtime: spec.runtime.name, model: spec.model ?? null, trigger: "background" }, { unattended: spec.unattended });
    run.handle = handle;
    return this.callbacks(run, spec.onSession);
  }

  private setJobs(agent: string, sessionId: string | null, jobs: BackgroundJob[]): void {
    if (!sessionId) return;
    const key = `${agent}\n${sessionId}`;
    this.jobLists.delete(key); // newest last
    this.jobLists.set(key, jobs.map((j) => ({ ...j })));
    while (this.jobLists.size > 200) this.jobLists.delete(this.jobLists.keys().next().value!);
    this.announce({ type: "jobs", agent, sessionId, jobs: this.jobs(agent, sessionId) });
  }

  private announce(news: RunNews): void {
    for (const w of this.watchers) {
      try {
        w(news);
      } catch (e) {
        console.error(`[agents] run watcher failed: ${(e as Error).message}`);
      }
    }
  }

  private changed(change: RunChange, run: Live): void {
    for (const l of this.changeListeners) {
      try {
        l(change, { ...run.info });
      } catch (e) {
        console.error(`[agents] run listener failed: ${(e as Error).message}`);
      }
    }
  }

  private notify(hook: "onRunStart" | "onRunEnd", info: RunInfo): void {
    if (info.runtime === NO_RUNTIME) return;
    try {
      this.hooks[hook]?.({ ...info });
    } catch (e) {
      console.error(`[agents] ${hook} failed: ${(e as Error).message}`);
    }
  }

  private push(run: Live, raw: string): void {
    if (run.info.status !== "running" || run.ending) return;
    let lines: string[] | null = null;
    try {
      lines = this.transformLine?.({ ...run.info }, raw) ?? null;
    } catch (e) {
      console.error(`[agents] line transform failed: ${(e as Error).message}`);
    }
    for (const line of lines ?? [raw]) this.keep(run, line);
  }

  private keep(run: Live, line: string): void {
    const ev = { seq: ++run.info.lastSeq, line, kind: kindOf(line) };
    const waited = run.asking.size > 0;
    if (run.aside && ev.kind === "approval_request") return this.refuseAside(run, line);
    if (ev.kind === "approval_request" || ev.kind === "approval_resolved") track(run.asking, ev.kind, line);
    this.armTimeout(run);
    run.events.push(ev);
    run.bytes += line.length;
    if (run.bytes > this.opts.maxEventBytes) this.compact(run);
    for (const l of run.listeners) l.onEvent({ seq: ev.seq, line });
    if (waited !== run.asking.size > 0) this.changed("asking", run);
    else if (waited && ev.kind === "approval_resolved") this.changed("answered", run);
  }

  /** A side question may do nothing that needs a yes, and there is no place that would show what it asks. */
  private refuseAside(run: Live, line: string): void {
    const asked = new Map<string, string>();
    track(asked, "approval_request", line);
    // The adapter is still handing the request over: answered once it has.
    for (const id of asked.keys()) queueMicrotask(() => void run.handle.respond?.(id, "deny"));
  }

  /** Drop text deltas an assistant message after them repeats, then the oldest events, until the buffer fits. */
  private compact(run: Live): void {
    run.events = dropRepeatedDeltas(run.events);
    run.bytes = run.events.reduce((n, e) => n + e.line.length, 0);
    while (run.bytes > this.opts.maxEventBytes && run.events.length > 1) run.bytes -= run.events.shift()!.line.length;
  }

  /** End the run on the server's decision: kill the runtime, and close the run if it does not exit in time. */
  private end(run: Live, status: RunStatus, error: string): void {
    if (run.info.status !== "running" || run.ending) return;
    for (const id of [...run.own.keys()]) this.settleOwn(run, id, "cancelled");
    run.ending = { status, error };
    clearTimeout(run.timer);
    clearTimeout(run.ceiling);
    try {
      run.handle.kill();
    } catch {
      /* already gone */
    }
    run.grace = setTimeout(() => this.finish(run, error), this.opts.killGraceMs);
  }

  private finish(run: Live, error: string | null): void {
    if (run.info.status !== "running") return;
    for (const id of [...run.own.keys()]) this.settleOwn(run, id, "cancelled");
    clearTimeout(run.timer);
    clearTimeout(run.ceiling);
    clearTimeout(run.grace);
    const info = run.info;
    info.status = run.ending?.status ?? (error ? "error" : "done");
    info.error = run.ending?.error ?? error;
    info.finishedAt = this.now();
    run.events = dropRepeatedDeltas(run.events);
    run.bytes = run.events.reduce((n, e) => n + e.line.length, 0);
    if (!run.aside) this.db
      .query("UPDATE agent_runs SET status = ?, error = ?, finished_at = ?, last_seq = ?, sid = COALESCE(?, sid), events = ? WHERE id = ?")
      .run(info.status, info.error, info.finishedAt, info.lastSeq, info.sid, JSON.stringify(run.events.map((e) => [e.seq, e.kind === "cards" ? withoutToken(e.line) : e.line])), info.id);
    this.db.query("DELETE FROM agent_runs WHERE status != 'running' AND id NOT IN (SELECT id FROM agent_runs ORDER BY started_at DESC LIMIT ?)").run(this.opts.keepRows);
    for (const l of run.listeners) l.onEnd({ ...info });
    run.listeners.clear();
    if (!run.aside) {
      this.notify("onRunEnd", info);
      this.announce({ type: "run", run: { ...info } });
    }
    run.resolveEnded();
    setTimeout(() => this.live.delete(info.id), this.opts.keepFinishedMs).unref?.();
    this.evict();
  }

  /** Keep at most `keepFinished` finished runs in memory, oldest out first. */
  private evict(): void {
    const finished = [...this.live.values()].filter((r) => r.info.status !== "running");
    finished.sort((a, b) => (a.info.finishedAt ?? 0) - (b.info.finishedAt ?? 0));
    while (finished.length > this.opts.keepFinished) this.live.delete(finished.shift()!.info.id);
  }
}

/** An approval request opens its id (kept with its line); its resolution closes it. A line that does not parse changes nothing. */
function track(asking: Map<string, string>, kind: string, line: string): void {
  let id: unknown;
  try {
    id = (JSON.parse(line) as { id?: unknown }).id;
  } catch {
    return;
  }
  if (typeof id !== "string" || !id) return;
  if (kind === "approval_request") asking.set(id, line);
  else asking.delete(id);
}

function kindOf(line: string): string {
  const m = /^\s*\{\s*"type"\s*:\s*"([a-z_]+)"/.exec(line);
  if (m) return m[1]!;
  try {
    const t = (JSON.parse(line) as { type?: unknown }).type;
    return typeof t === "string" ? t : "";
  } catch {
    return "";
  }
}

/** `stream_event` lines (text deltas) followed by an `assistant` message carry nothing that message does not. */
function dropRepeatedDeltas<T extends { kind: string }>(events: T[]): T[] {
  let lastAssistant = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.kind === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant < 0) return events;
  return events.filter((e, i) => i > lastAssistant || e.kind !== "stream_event");
}

/**
 * The newest events that fit in `room` characters, for a page that opens a long turn: without the
 * deltas a finished message repeats, the newest event and the words being written always among them.
 * Of the older ones it keeps what a page cannot do without: the runtime's session and commands, and
 * the requests that still wait (`asking`, their lines). `left`: the last seq left out, null when none was.
 */
function newestOf<T extends { seq: number; line: string; kind: string }>(all: T[], room: number, asking: ReadonlySet<string>): { left: number | null; events: T[] } {
  const events = dropRepeatedDeltas(all);
  let at = events.length;
  let size = 0;
  while (at > 0) {
    const ev = events[at - 1]!;
    if (at < events.length && ev.kind !== "stream_event" && size + ev.line.length > room) break;
    size += ev.line.length;
    at--;
  }
  const older = events.slice(0, at);
  const commands = older.findLast((ev) => ev.kind === "commands");
  const needed = (ev: T) => ev === commands || asking.has(ev.line) || (ev.kind === "system" && /"subtype"\s*:\s*"init"/.test(ev.line));
  const left = older.findLast((ev) => !needed(ev));
  return left ? { left: left.seq, events: [...older.filter(needed), ...events.slice(at)] } : { left: null, events };
}

/** A cards event as the run's row keeps it: the token is for whoever followed the turn live (agents/cards.ts). */
function withoutToken(line: string): string {
  try {
    const { token: _token, ...rest } = JSON.parse(line) as Record<string, unknown>;
    return JSON.stringify(rest);
  } catch {
    return line;
  }
}

function parseEvents(text: string | null): RunEvent[] {
  if (!text) return [];
  try {
    return (JSON.parse(text) as [number, string][]).map(([seq, line]) => ({ seq, line }));
  } catch {
    return [];
  }
}

/** A run's row without `events`, which can be megabytes and only a replay reads. */
const INFO_COLUMNS = "id, agent, session_id, sid, message, runtime, model, status, error, started_at, finished_at, last_seq, trigger, source";

function fromRow(row: InfoRow): RunInfo {
  return {
    id: row.id,
    agent: row.agent,
    sessionId: row.session_id,
    sid: row.sid,
    message: row.message,
    runtime: row.runtime,
    model: row.model,
    ...(row.source ? { source: decode(row.source, RUN_SOURCE, "agent_runs.source") } : {}),
    status: row.status,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    lastSeq: row.last_seq,
    trigger: row.trigger ?? "user",
  };
}
