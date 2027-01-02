import { array, decode, decodeValue, fields, fieldsOrNull, lenient, nullable, object, string, unknown } from "../decode.ts";
import { answersOf, finalText } from "../feedback/prompt.ts";
import type { Level } from "../permissions/types.ts";
import { DIRECTOR_AGENT } from "./builtin.ts";
import { type ChildPermissions, type ChildTarget, DEFAULT_RESOLVED, MAX_DEPTH, MAX_RUNNING, SWITCH_WORDS, childLevel, notStarted } from "./children.ts";
import { type TeamStore, delegable } from "../team/store.ts";
import { DIRECT_ROLE, type DelegationNoteView, type DelegationState, type DelegationView, ENDED_STATES, delegateName, delegationLabel, raceLabel, resultHeader } from "./delegation-view.ts";
import { ChildLimitError, type Delegation, type DelegationNote, type DelegationStore } from "./delegation-store.ts";
import type { ChatImage } from "./images.ts";
import { type RemoteMachines, answerLost, mayHaveArrived, peerAgentPath, readRunEvents, runOfRequest, splitDelegate } from "./delegations-remote.ts";
import { type RunCaller, modeOfLevel } from "./run-tokens.ts";
import { RunStateError, type RunRegistry } from "./runs.ts";
import { type TurnBody, type TurnStart, startTurn, turnAnswer } from "./turn.ts";
import type { Handler as ChatHandler } from "../http.ts";

/*
 * What a delegate's run sends back, decoded where it arrives: another machine's answers and the run's
 * event lines (from this machine's runtime or another's). Read leniently: a field of another shape
 * reads as absent, as these come from other versions and other runtimes.
 */
/** An error answer's message. */
const errorAnswer = object({ error: lenient(string) });
/** A run's record as `/runs/:id` answers it, on this machine or another. */
const runAnswer = object({ run: lenient(object({ status: lenient(string), error: lenient(nullable(string)), sid: lenient(nullable(string)), sessionId: lenient(nullable(string)) })) });
/** The fields an event line that changes the record carries (`onLine`). */
const recordLine = object({ id: unknown, title: unknown, tool: unknown, text: unknown, subtype: unknown, session_id: unknown, questions: lenient(array(lenient(object({ question: unknown })))) });
/** The last line of a run's event stream. */
const endLine = object({ type: lenient(string), status: lenient(string), error: lenient(string) });
/** The fields `tailOf` reads of a step: an approval's title, an assistant message's blocks. */
const stepLine = object({ type: lenient(string), title: unknown, tool: unknown, message: lenient(object({ content: lenient(array(lenient(object({ type: lenient(string), name: lenient(string), text: lenient(string), input: lenient(fields) })))) })) });

/**
 * Delegation (docs/orders.md#delegation): any agent's run hands a piece of work to a member of the
 * team or to another agent, a child conversation; it may add a message to it while it runs or stop it, and gets the result back in its own
 * session. The two controls are the runtimes' own (`RunRegistry.steer` and `stop`); this adds the
 * record, the run token, the result's delivery and the events.
 *
 * - **Record** (`delegation-store.ts`): `delegations` and `delegation_notes` in space.db. The brief
 *   is note 1 and is never rewritten; every added message, the stop and the result are appended.
 *   The only later write to a note is `read_at`, when the delegate's run reports it read the
 *   message (its `steer` event).
 * - **Run token** (`run-tokens.ts`): `SPACE_RUN_TOKEN` in the environment of every conversation's
 *   turns says which agent, session and level asks, and for which delegation it works itself.
 * - **What may start what** (`children.ts`): two levels under the conversation the person opened,
 *   `MAX_RUNNING` at once under it, counted with the insert; never with more than the starter has,
 *   except that the Director gives a member the owner's row.
 * - **A child's child**: `parent_id`, `depth` and the root the topic, the approvals and the count go
 *   by. A delegate whose turn ended while something it started still runs is not done: its row stays
 *   running, the result starts its next turn, and it ends with its last reply once nothing is open.
 * - **Result**: when the delegated run ends, its result goes to the delegator's session: added to
 *   the running turn there (`steer`), else a new turn with the trigger `delegation`. At most
 *   `MAX_RESULT_TURNS` such turns in a row without a turn of the person's; past that the result is
 *   held, shown, and the delegator's topic waits for the person. A delegation its delegator stopped
 *   is not delivered again: `stop` already answered with what the delegate had said.
 * - **Restart**: a delegation whose run did not live to its end is marked as its run is
 *   (`interrupted`) at start, the deepest first, and that result is delivered.
 * - **Another machine** (docs/orders.md#on-another-machine): a member `<peer>/<app>/<agent>` runs
 *   on that peer through its `/api/peer/agents/…` routes (`RemoteMachines`); the row keeps
 *   `to_machine` and the peer's run id in `run_id`. The run is followed on the peer's event stream,
 *   read again after the last seq when it drops; `to_seq` is the last event whose effect is recorded,
 *   so a replay after a restart reads nothing twice. While the machine does not answer the
 *   delegation stays running with `unreachable_since`; after `REMOTE_GIVE_UP_MS` it is `interrupted`.
 *   The turn is asked for under a `request_id`: when its answer is lost, the machine is asked whether
 *   it has it, and until it says so the delegation is running with no `run_id`, not failed.
 */

/** Result-triggered turns in a row on one session before the person is asked. */
export const MAX_RESULT_TURNS = 4;
/** The delegate's final reply in the delivered result, at most. */
export const MAX_RESULT = 8_000;
export const MAX_BRIEF = 20_000;
export const MAX_SAY = 8_000;
/** What an event carries of a brief or result, at most. */
export const MAX_EVENT_SUMMARY = 600;
/**
 * A delegate on another machine whose machine has not answered for this long is given up: the
 * delegation ends `interrupted`. Longer than a run may be silent on the peer (60 min by default), so
 * a machine that comes back within the day still reports how its run ended; a peer keeps its last
 * 200 finished runs, which the day of a busy Space can outgrow.
 */
export const REMOTE_GIVE_UP_MS = 24 * 60 * 60_000;
/** The peer's event stream sends a heartbeat every 20 s; this long without a byte is a dead link. */
export const REMOTE_IDLE_MS = 70_000;
/** Waits between attempts to read a remote run again: growing to the last one. */
const REMOTE_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const MAX_IMAGES = 4;

// ---------------------------------------------------------------------------- service

export class DelegationError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}

export type DelegationServiceOptions = {
  store: DelegationStore;
  team: TeamStore;
  runs: RunRegistry;
  /** The agents' chat route (`POST /api/agents/:app/:agent/chat`), called in process. */
  chat: ChatHandler;
  /** Whether `<app>/<agent>` is an agent of this Space now. */
  agentExists: (id: string) => Promise<boolean> | boolean;
  /** The orders behind a session (docs/orders.md#delegation): the newest order of its topic, its topic, whether the topic is in plan mode, and an order's screenshot when the order belongs to that session. */
  orders?: {
    of: (session: string) => { orderId: number | null; topicId: number | null; plan?: boolean };
    image: (orderId: number, session: string) => Promise<ChatImage | undefined>;
  };
  /** The owner's switches and levels, and a question to the person in a running turn; absent: the Space's defaults, and nobody to ask. */
  permissions?: ChildPermissions;
  /** The name an agent is shown by, for one that is not a member of the team; absent: its id. */
  agentTitle?: (id: string) => string | undefined;
  /** What a result's turn on a session needs besides the message (a Developer turn's Develop session). */
  turnBody?: (agent: string, session: string) => Partial<TurnBody>;
  publish?: (name: string, data: Record<string, unknown>) => void;
  /** The peers whose agents a member may be (`<peer>/<app>/<agent>`); absent: delegation stays on this machine. */
  machines?: RemoteMachines;
  /** Tests: the remote timings (give up, a quiet stream, the waits between attempts). */
  remote?: { giveUpMs?: number; idleMs?: number; retryMs?: number[] };
  log?: (line: string) => void;
  now?: () => number;
};

/**
 * `model`: the racer's model instead of the member's (a `runtime/tier` the race checked); `race`: the
 * race it runs in, its lane, how many race, the lane's words, put between the header and the brief,
 * and the places the race holds.
 */
export type StartInput = { to: string; brief: string; continue?: number; images?: number[]; model?: string; race?: { id: number; lane: number; of: number; words: string; places: Places } };

/** Places held under a root for a race's racers, so it starts whole or not at all. */
export type Places = { root: string; left: number };

/** A start that was checked: whom it goes to, and what it asks the person first (none: nothing). */
type Ready = { target: ChildTarget; session: string; brief: string; images: ChatImage[]; orderId: number | null; earlier: Delegation | undefined; ask: { title: string; detail?: string } | undefined };

/** `unconfirmed`: the other machine may have the message, its answer was lost; every other reason means that it was not taken. */
export type SayOutcome = { ok: true } | { ok: false; reason: "ended" | "unsupported" | "unreachable" | "unconfirmed"; error: string };

/** The agent a delegation went to, with its machine: `<peer>/<app>/<agent>` or `<app>/<agent>`. */
export const delegateOf = (d: Pick<Delegation, "toAgent" | "toMachine">) => (d.toMachine ? `${d.toMachine}/${d.toAgent}` : d.toAgent);

/** Who a brief's header says it is from. */
const fromName = (d: Pick<Delegation, "fromAgent">) => (d.fromAgent === DIRECTOR_AGENT ? "the Director" : d.fromAgent);
/** The line a delegate's brief goes under; a racer's has its race too. */
const plainHeader = (d: Pick<Delegation, "id" | "fromAgent">) => `〔${delegationLabel(d.id)} · from ${fromName(d)}〕`;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class DelegationService {
  private readonly store: DelegationStore;
  private readonly runs: RunRegistry;
  private readonly log: (line: string) => void;
  /** Followed delegate runs, by delegation id: their lines so far, what they wait on, and (remote) the stream's abort. */
  private readonly followed = new Map<number, Followed>();
  /** Delegations being stopped, and by whom. */
  private readonly stopping = new Map<number, "delegator" | "person">();
  /**
   * Messages on their way to a delegate, by delegation id: how many, and the end of its run held
   * until they are recorded. A turn that takes a message and ends before the runtime's answer to the
   * steer is read (Codex answers in the same breath, a peer's route answers late) would otherwise
   * have its result recorded before the message it heard.
   */
  private readonly saying = new Map<number, { n: number; after: (() => void)[] }>();
  private readonly listeners = new Set<(d: DelegationView) => void>();
  private readonly heldListeners = new Set<(d: DelegationView, why: string) => void>();
  private raceListener: ((raceId: number) => void) | null = null;
  private sessionRenamed: ((agent: string, from: string, to: string) => void) | null = null;
  private unwatch: (() => void) | null = null;
  private pending: Promise<unknown>[] = [];
  /** Starts that wait for the person's answer, by who asks for what: the same start asked again joins it. */
  private readonly awaiting = new Map<string, Promise<DelegationView>>();
  /** Delegations whose turn is being asked for on another machine now. */
  private readonly launching = new Set<number>();
  /** Places held for races, by root. */
  private readonly reserved = new Map<string, number>();

  constructor(private readonly opts: DelegationServiceOptions) {
    this.store = opts.store;
    this.runs = opts.runs;
    this.log = opts.log ?? ((l) => console.log(`[delegations] ${l}`));
  }

  /** Told whenever a delegation starts or changes. */
  onChange(fn: (d: DelegationView) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Told when a result is held, and why (at the limit of result-triggered turns, say): the person must look. */
  onHeld(fn: (d: DelegationView, why: string) => void): () => void {
    this.heldListeners.add(fn);
    return () => this.heldListeners.delete(fn);
  }

  /**
   * After a restart: delegations whose run is gone are marked as the run was, and their results
   * delivered. A delegate on another machine is followed again on its machine's event stream, from the
   * start: it tells whether the run still runs, how it ended while this Space was down, and its steps.
   * One whose turn was asked for and never answered is looked for there.
   */
  start(): void {
    for (const d of this.store.unsettled()) {
      if ((d.state === "running" || d.state === "waiting") && d.toMachine) {
        if (d.runId || d.requestId) this.followRemote(d.id);
        else this.finish(d.id, "interrupted", "ai-space restarted before the delegate's turn started", "");
      } else if (d.state === "running" || d.state === "waiting") {
        const run = d.runId ? this.runs.get(d.runId) : null;
        if (run?.status === "running") {
          this.follow(d.id, d.runId!);
          continue;
        }
        const state = (run && (ENDED_STATES as readonly string[]).includes(run.status) ? run.status : "interrupted") as DelegationState;
        if (state === "done") this.finish(d.id, state, "", this.lastReply(d));
        else this.finish(d.id, state, run?.error || "ai-space restarted during the delegated turn", "");
      } else if (d.delivered === null) {
        this.track(this.deliver(d.id));
      }
    }
    // A session its runtime renamed: what it started, and was started by, follows it.
    this.unwatch = this.runs.watch((news) => {
      if (news.type === "run" && news.run.status !== "running") this.followName(news.run);
    });
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = null;
    for (const [id, f] of this.followed) {
      if (!f.abort) continue;
      f.abort.abort();
      this.followed.delete(id);
    }
  }

  /** A run whose runtime gave its session a new id: its delegations and races go by that one from here on. */
  private followName(run: { agent: string; sid?: string | null; sessionId?: string | null }): void {
    if (!run.sessionId || !run.sid || run.sessionId === run.sid) return;
    this.store.renameSession(run.agent, run.sessionId, run.sid);
    this.sessionRenamed?.(run.agent, run.sessionId, run.sid);
  }

  /** Resolves once the deliveries in flight have settled (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.pending.length) {
      const now = this.pending;
      this.pending = [];
      await Promise.allSettled(now);
    }
  }

  private track(p: Promise<unknown>): void {
    this.pending.push(p.catch((e) => this.log(`delivery failed: ${(e as Error).message}`)));
  }

  // ---------------------------------------------------------------- views

  view(id: number): DelegationView | undefined {
    const d = this.store.get(id);
    return d ? this.viewOf(d) : undefined;
  }

  viewOf(d: Delegation): DelegationView {
    const notes = this.store.notes(d.id);
    return {
      id: d.id,
      label: delegationLabel(d.id),
      from: { agent: d.fromAgent, session: d.fromSession },
      to: { agent: d.toAgent, role: d.toRole, title: d.toTitle, machine: d.toMachine, session: this.sessionOfDelegate(d), runId: d.runId },
      state: d.state,
      permission: d.permission,
      orderId: d.orderId,
      continued: d.continued,
      createdAt: new Date(d.createdAt).toISOString(),
      endedAt: d.endedAt === null ? null : new Date(d.endedAt).toISOString(),
      notes: notes.map(noteView),
      delivered: d.delivered === "skipped" || d.delivered === "race" ? null : d.delivered,
      asking: [...this.askingOf(d.id), ...this.store.openChildren(d.id).flatMap((c) => this.askingOf(c.id).map((a) => `${c.toTitle || c.toRole}: ${a}`))],
      ...(d.parentId !== null ? { parent: d.parentId, root: { agent: d.rootAgent, session: d.rootSession } } : {}),
      unreachableSince: d.unreachableSince === null ? null : new Date(d.unreachableSince).toISOString(),
      ...(d.raceId !== null ? { race: this.laneOf(d) } : {}),
    };
  }

  /** What a delegate itself waits on. */
  private askingOf(id: number): string[] {
    return [...(this.followed.get(id)?.asking.values() ?? [])];
  }

  /** A racer's race, lane and model. */
  private laneOf(d: Delegation): { id: number; lane: number; of: number; model: string } {
    const racers = this.store.ofRace(d.raceId!);
    return { id: d.raceId!, lane: racers.findIndex((r) => r.id === d.id) + 1, of: racers.length, model: d.model ?? "" };
  }

  /** A session's delegations, oldest first. */
  ofSession(session: string, agent?: string): DelegationView[] {
    return this.store.ofSession(agent ?? null, session).map((d) => this.viewOf(d));
  }

  /** Whether a conversation may start others: not at the limit of depth, and not switched off by the person. */
  mayStart(at: { agent: string; session?: string; delegation?: number }): boolean {
    const own = at.delegation !== undefined ? this.store.get(at.delegation) : at.session ? this.store.ofDelegate(at.agent, at.session) : undefined;
    return (own?.depth ?? 0) < MAX_DEPTH && (this.opts.permissions?.resolve({ agent: at.agent }) ?? DEFAULT_RESOLVED).children !== "off";
  }

  /** Everything a session started, what its children started included, oldest first. */
  ofTree(session: string): DelegationView[] {
    return this.store.under(session).map((d) => this.viewOf(d));
  }

  /** The sessions of an agent listed besides its newest ones: a result goes back to one, a delegate works on the other. */
  pinnedSessions(agent: string): string[] {
    return this.store.openSessions(agent);
  }

  /** Whether anything a session started runs now, at any depth, and whether some of it waits for the person. */
  activity(session: string): { running: boolean; waiting: boolean; asking: string[]; requests: { id: string; words: string }[]; full: boolean } {
    const ds = this.store.under(session).filter((d) => d.state === "running" || d.state === "waiting");
    const requests = ds.flatMap((d) => [...(this.followed.get(d.id)?.asking ?? [])].map(([id, a]) => ({ id: `${d.id}/${id}`, words: `${d.toTitle || d.toRole}: ${a}` })));
    return { running: ds.length > 0, waiting: ds.some((d) => d.state === "waiting"), asking: requests.map((r) => r.words), requests, full: ds.some((d) => d.permission === "full") };
  }

  /**
   * The runs on this Space of what a session started, at any depth, that wait for the person, with who runs them:
   * where the inbox answers a delegate's approval (docs/notify.md#replying-from-the-inbox). A delegate
   * on another machine is answered on the Orders page.
   */
  waitingRuns(session: string): { run: string; who: string }[] {
    return this.store
      .under(session)
      .filter((d) => d.state === "waiting" && !d.toMachine && d.runId)
      .map((d) => ({ run: d.runId!, who: d.toTitle || d.toRole }));
  }

  /** `show`: the record and the tail of the delegate's steps. */
  async show(id: number): Promise<{ delegation: DelegationView; tail: string[] }> {
    const view = this.view(id);
    if (!view) throw new DelegationError(404, `unknown delegation ${id}`);
    return { delegation: view, tail: tailOf(await this.linesOf(this.store.get(id)!)) };
  }

  // ---------------------------------------------------------------- the delegator's calls

  /** The session of a delegator's running turn; refused while the runtime has not named it. */
  sessionOf(caller: RunCaller): string {
    const run = this.runs.get(caller.runId);
    const session = run?.sid ?? run?.sessionId ?? null;
    if (!session) throw new DelegationError(409, "this turn has no session yet; try again in a moment");
    return session;
  }

  /** The ids the caller's session goes by: the one it resumed and the one its runtime reported. */
  sessionsOf(caller: Pick<RunCaller, "runId">): string[] {
    const run = this.runs.get(caller.runId);
    return [run?.sid, run?.sessionId].filter((s): s is string => !!s);
  }

  /** A delegation of the caller's own session, or a refusal; `reading`: also one its children started. */
  private own(caller: RunCaller | null, id: number, reading = false): Delegation {
    const d = this.store.get(id);
    if (!d) throw new DelegationError(404, `unknown delegation ${id}`);
    if (!caller) return d;
    const mine = this.sessionsOf(caller);
    const has = (agent: string, session: string | null) => agent === caller.agent && session !== null && mine.includes(session);
    if (!has(d.fromAgent, d.fromSession) && !(reading && has(d.rootAgent, d.rootSession))) throw new DelegationError(403, `${delegationLabel(id)} belongs to another conversation`);
    return d;
  }

  /** The delegation a caller's conversation is the delegate's of: its turn's, else the newest that ran there (the person writes to a delegate). */
  private delegationOf(caller: RunCaller): Delegation | undefined {
    if (caller.delegation !== undefined) return this.store.get(caller.delegation);
    return this.sessionsOf(caller).map((sid) => this.store.ofDelegate(caller.agent, sid)).find((d) => d !== undefined);
  }

  /**
   * The topic and delegation a run token's turn works for (docs/worktrees.md#who-may-call): a
   * delegate's, its delegation and the topic of the conversation all of it started from; a topic
   * lead's, the topic of its own session.
   */
  bindingOf(caller: Omit<RunCaller, "level">): { topicId: number | null; delegationId: number | null; agent: string } {
    if (caller.delegation !== undefined) {
      const d = this.store.get(caller.delegation);
      const topicId = d?.rootSession ? (this.opts.orders?.of(d.rootSession).topicId ?? null) : null;
      return { topicId, delegationId: d ? d.id : null, agent: caller.agent };
    }
    for (const sid of this.sessionsOf(caller)) {
      const topicId = this.opts.orders?.of(sid).topicId ?? null;
      if (topicId !== null) return { topicId, delegationId: null, agent: caller.agent };
    }
    return { topicId: null, delegationId: null, agent: caller.agent };
  }

  /** Read a delegation: the caller's own, or any for the owner (`caller` null). */
  read(caller: RunCaller | null, id: number): DelegationView {
    return this.viewOf(this.own(caller, id, true));
  }

  /** The delegations of the caller's session, or of a named session for the owner. */
  list(caller: RunCaller | null, session: string | null): DelegationView[] {
    if (caller) {
      const seen = new Set<number>();
      return this.sessionsOf(caller).flatMap((sid) => this.ofSession(sid, caller.agent)).filter((d) => !seen.has(d.id) && !!seen.add(d.id)).sort((a, b) => a.id - b.id);
    }
    if (!session) return this.store.recent().reverse().map((d) => this.viewOf(d));
    return this.ofSession(session);
  }

  /**
   * Whom `to` names, and where it runs: a member of the team (its role or its agent), or any agent of
   * this Space or, by `<machine>/<app>/<agent>`, of a peer. A refusal names why.
   */
  async targetFor(caller: RunCaller, raw: string): Promise<ChildTarget> {
    const to = typeof raw === "string" ? raw.trim() : "";
    if (!to) throw new DelegationError(400, "name who takes the work: a role of the team (engineer), or an agent (<app>/<agent>, <machine>/<app>/<agent>)");
    const parts = to.split("/");
    if (parts.length > 3 || parts.some((p) => !p)) throw new DelegationError(400, `${to} is not a role or an agent (<app>/<agent>, <machine>/<app>/<agent>)`);
    const member = parts.length >= 2 ? this.opts.team.byAgent(to) : this.opts.team.get(to);
    if (!member && parts.length === 1) throw new DelegationError(403, `${to} is not a member of the team; the team has ${this.opts.team.list().filter((m) => m.enabled && m.role !== "director" && delegable(m)).map((m) => m.role).join(", ") || "no one else"}. An agent is named by its id: <app>/<agent>`, "not-member");
    const agent = member?.agent ?? to;
    if (agent === caller.agent) throw new DelegationError(400, "an agent cannot delegate to itself", "self");
    const where = splitDelegate(agent);
    const closed = notStarted(where.agent);
    if (closed) throw new DelegationError(403, closed, "not-member");
    if (member && !member.enabled) throw new DelegationError(403, `${member.role} is disabled on the team`, "disabled");
    const target: ChildTarget = { member: member ?? { role: DIRECT_ROLE, title: this.opts.agentTitle?.(agent) ?? agent, agent, model: null, permission: "ask" }, team: !!member, where };
    if (where.machine) {
      const machines = this.opts.machines;
      if (!machines) throw new DelegationError(400, member ? `${member.role}'s agent ${agent} is on ${where.machine}, and this Space reaches no other machine's agents` : `${agent} is on another machine, and this Space reaches no other machine's agents`, "other-machine");
      const access = machines.access(where.machine);
      const who = member ? `${member.role} runs on ${where.machine}` : agent;
      if (!access.ok) throw new DelegationError(access.reason === "offline" ? 503 : 409, `${who}: ${access.error}`, access.reason === "offline" ? "machine-offline" : access.reason === "no-agents" ? "machine-no-agents" : "machine-unlisted");
      if (!machines.hasAgent(where.machine, where.agent)) throw new DelegationError(409, member ? `${member.role}'s agent ${where.agent} is not on ${where.machine} any more (its last snapshot does not list it)` : `${where.machine} lists no agent ${where.agent}`, member ? "removed" : "unknown-agent");
    } else if (!(await this.opts.agentExists(agent))) {
      if (member) throw new DelegationError(409, `${member.role}'s agent ${agent} is not on this Space any more`, "removed");
      throw new DelegationError(403, `${agent} is not an agent of this Space, nor a member of the team`, "not-member");
    }
    return target;
  }

  /** Where a new child of the caller stands: its parent, the conversation all of it started from, its depth. */
  private lineage(caller: RunCaller, session: string): Pick<Delegation, "parentId" | "rootAgent" | "rootSession" | "depth"> {
    const parent = this.delegationOf(caller);
    if (!parent) return { parentId: null, rootAgent: caller.agent, rootSession: session, depth: 1 };
    if (parent.depth >= MAX_DEPTH) throw new DelegationError(403, `this conversation was started by one that was started itself: it may start no others. Do the work here, or say in your reply what is left and who should do it`, "depth");
    return { parentId: parent.id, rootAgent: parent.rootAgent, rootSession: parent.rootSession, depth: parent.depth + 1 };
  }

  /**
   * What the owner's switches say about a start: a refusal when one is off, else the question the
   * person answers first when one asks. The Director's members were put on the team by the owner,
   * their machine included: the Space's `ask` does not ask again for those, one set for the
   * Director itself does.
   */
  private switchesFor(caller: RunCaller, target: ChildTarget, brief: string): Ready["ask"] {
    const policy = this.opts.permissions?.resolve({ agent: caller.agent }) ?? DEFAULT_RESOLVED;
    const names = target.where.machine ? (["children", "machines"] as const) : (["children"] as const);
    const off = names.find((n) => policy[n] === "off");
    if (off) throw new DelegationError(403, `the person's settings do not let ${caller.agent} ${SWITCH_WORDS[off]}; do the work here, or tell the person what you would hand over`, `${off}-off`);
    const asks = names.filter((n) => policy[n] === "ask" && !(n === "machines" && target.team && caller.agent === DIRECTOR_AGENT && policy.from.machines.kind !== "agent"));
    if (!asks.length) return undefined;
    if (!this.opts.permissions) throw new DelegationError(403, `to ${SWITCH_WORDS[asks[0]!]} the person must allow it, and this Space cannot ask them here`, `${asks[0]}-off`);
    const who = target.member.title;
    return { title: target.where.machine ? `Start ${who} on ${target.where.machine}?` : `Start ${who}?`, detail: brief };
  }

  /** The person's answer to a start; a no, and a turn that ended meanwhile, is a refusal. */
  private async askFirst(caller: RunCaller, ask: NonNullable<Ready["ask"]>): Promise<void> {
    const answer = await this.opts.permissions!.askPerson(caller.runId, { title: ask.title, ...(ask.detail ? { detail: clip(ask.detail, MAX_EVENT_SUMMARY) } : {}) });
    if (answer !== "allow") throw new DelegationError(403, "the person did not allow it; go on without it, or ask them what they want instead", "denied");
    if (this.runs.get(caller.runId)?.status !== "running") throw new DelegationError(409, "the turn that asked has ended", "ended");
  }

  /** Places left under a root, besides those held for a race. */
  private placesLeft(rootAgent: string, rootSession: string): number {
    return MAX_RUNNING - this.store.runningUnder(rootAgent, rootSession) - (this.reserved.get(`${rootAgent}\n${rootSession}`) ?? 0);
  }

  /**
   * A race's checks, once for all its racers: whom they are, that they may be started (the person is
   * asked here, not per racer), and a place for each, held until `giveBack`.
   */
  async claim(caller: RunCaller, to: string, brief: string, n: number, before: (target: ChildTarget) => void): Promise<{ target: ChildTarget; places: Places }> {
    const target = await this.targetFor(caller, to);
    before(target);
    const session = this.sessionOf(caller);
    this.lineage(caller, session);
    const ask = this.switchesFor(caller, target, brief);
    if (ask) {
      await this.askFirst(caller, { ...ask, title: `Race ${target.member.title} on ${n} models?` });
      before(target);
    }
    const { rootAgent, rootSession } = this.lineage(caller, session);
    if (this.placesLeft(rootAgent, rootSession ?? "") < n) throw tooMany(`this race needs ${n} places`);
    const root = `${rootAgent}\n${rootSession}`;
    this.reserved.set(root, (this.reserved.get(root) ?? 0) + n);
    return { target, places: { root, left: n } };
  }

  /** The places a race still holds, given back. */
  giveBack(places: Places, n = places.left): void {
    places.left -= n;
    const left = (this.reserved.get(places.root) ?? 0) - n;
    if (left > 0) this.reserved.set(places.root, left);
    else this.reserved.delete(places.root);
  }

  /** `start`: a turn of the target with the brief; answers at once, the work goes on. When the person is asked first, it answers after them. */
  async begin(caller: RunCaller, input: StartInput): Promise<DelegationView> {
    const key = JSON.stringify([caller.runId, input.to, input.brief, input.continue ?? null, input.images ?? []]);
    const same = () => (input.race ? undefined : this.awaiting.get(key));
    const joined = same();
    if (joined) return joined;
    const ready = await this.prepare(caller, input);
    if (!ready.ask) return this.launch(caller, input, ready);
    // The command may give up waiting and be run again: it joins the question already put.
    const already = same();
    if (already) return already;
    const p = this.askFirst(caller, ready.ask)
      .then(() => this.launch(caller, input, ready))
      .finally(() => this.awaiting.delete(key));
    this.awaiting.set(key, p);
    return p;
  }

  /** Everything about a start that can be refused before the person is asked. */
  private async prepare(caller: RunCaller, input: StartInput): Promise<Ready> {
    const session = this.sessionOf(caller);
    const brief = typeof input.brief === "string" ? input.brief.trim() : "";
    if (!brief) throw new DelegationError(400, "the brief is empty");
    if (brief.length > MAX_BRIEF) throw new DelegationError(400, `the brief is ${brief.length} characters; the limit is ${MAX_BRIEF}`);
    const { rootSession: root } = this.lineage(caller, session);
    const target = await this.targetFor(caller, input.to);
    let earlier: Delegation | undefined;
    if (input.continue !== undefined) {
      earlier = this.own(caller, Number(input.continue));
      if (delegateOf(earlier) !== target.member.agent) throw new DelegationError(400, `${delegationLabel(earlier.id)} went to ${delegateName({ role: earlier.toRole, agent: delegateOf(earlier) })}, not ${delegateName(target.member)}`);
      if (earlier.state === "running" || earlier.state === "waiting") throw new DelegationError(409, `${delegationLabel(earlier.id)} is still running: add to it (say) or stop it first`);
      if (!this.sessionOfDelegate(earlier)) throw new DelegationError(409, `${delegationLabel(earlier.id)} has no session to continue`);
    }
    const ids = input.images ?? [];
    if (!Array.isArray(ids) || ids.length > MAX_IMAGES || !ids.every((x) => Number.isInteger(x) && x > 0)) throw new DelegationError(400, `images must list at most ${MAX_IMAGES} order ids`);
    const images: ChatImage[] = [];
    for (const orderId of ids) {
      const img = await this.opts.orders?.image(orderId, root ?? session);
      if (!img) throw new DelegationError(400, `order #${orderId} has no screenshot in this conversation`);
      images.push(img);
    }
    return { target, session, brief, images, orderId: ids[0] ?? null, earlier, ask: input.race ? undefined : this.switchesFor(caller, target, brief) };
  }

  private async launch(caller: RunCaller, input: StartInput, ready: Ready): Promise<DelegationView> {
    const { target, brief, images, earlier } = ready;
    const { member, where } = target;
    // The runtime may have renamed the session as this turn resumed it: every row goes by one name, so the count holds.
    const run = this.runs.get(caller.runId);
    if (run) this.followName(run);
    const session = run?.sid ?? ready.session;
    const line = this.lineage(caller, session);
    const context: { orderId: number | null; topicId: number | null; plan?: boolean } = this.opts.orders?.of(line.rootSession ?? session) ?? { orderId: null, topicId: null };
    const permission = childLevel({ caller, plan: context.plan === true, directorRow: this.opts.team.byAgent(caller.agent)?.permission, target, resolved: this.opts.permissions?.resolve({ agent: member.agent }) ?? DEFAULT_RESOLVED });
    if (input.race) this.giveBack(input.race.places, 1);
    let d: Delegation;
    try {
      d = this.store.create(
        { fromAgent: caller.agent, fromSession: session, fromRun: caller.runId, toAgent: where.agent, toMachine: where.machine, toRole: member.role, toTitle: member.title, permission, orderId: ready.orderId ?? context.orderId, continued: earlier?.id ?? null, raceId: input.race?.id ?? null, model: input.model ?? null, ...line, fromLevel: caller.level },
        brief,
        MAX_RUNNING - (this.reserved.get(`${line.rootAgent}\n${line.rootSession}`) ?? 0),
      );
    } catch (e) {
      if (e instanceof ChildLimitError) throw tooMany("no place is free");
      throw e;
    }
    const toSession = earlier ? this.sessionOfDelegate(earlier) : null;
    const permissionMode = modeOfLevel(permission);
    // A racer's header names its race and lane, and its lane's words go before the brief (the brief stays last).
    const header = input.race ? `〔${delegationLabel(d.id)} · from ${fromName(d)} · ${raceLabel(input.race.id)}, racer ${input.race.lane} of ${input.race.of} on ${input.model ?? "its model"}〕` : plainHeader(d);
    const model = input.model ?? member.model;
    const body = {
      message: [header, ...(input.race ? [input.race.words, ""] : []), brief].join("\n"),
      ...(images.length ? { images } : {}),
      ...(toSession ? { sessionId: toSession } : model ? { model } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      interactive: true,
    };
    let turn: TurnStart;
    if (where.machine) {
      this.launching.add(d.id);
      try {
        const asked = await this.startRemote(d, body);
        if (asked === "unknown") {
          this.followRemote(d.id);
          return this.view(d.id)!;
        }
        turn = asked;
      } catch (e) {
        const reason = clip(String((e as Error).message ?? e), 300);
        throw this.notStarted(d, `${where.machine} did not answer (${reason})`, 502, "machine-offline");
      } finally {
        this.launching.delete(d.id);
      }
    } else {
      // The delegate's turn knows its delegation: for its worktrees (docs/worktrees.md), and for what it starts itself.
      turn = await startTurn(this.opts.chat, where.agent, body, { delegation: d.id });
    }
    if (!turn.started) throw this.notStarted(d, clip(turn.reason || `HTTP ${turn.status}`, 600), turn.busy ? 409 : 502, turn.busy ? "busy" : "not-started");
    this.started(d.id, turn.runId);
    if (where.machine) this.followRemote(d.id);
    else this.follow(d.id, turn.runId);
    this.changed(d.id);
    return this.view(d.id)!;
  }

  /** A turn that did not start: recorded, and the refusal its delegator gets. */
  private notStarted(d: Delegation, reason: string, status: number, code: string): DelegationError {
    this.store.note(d.id, "result", `The delegate's turn did not start: ${reason}`);
    this.store.patch(d.id, { state: "error", endedAt: this.now(), delivered: "skipped" });
    this.changed(d.id);
    return new DelegationError(status, `${delegateName({ role: d.toRole, agent: delegateOf(d) })}'s turn did not start: ${reason}`, code);
  }

  /** The delegate's turn runs: its run is recorded and published, once. */
  private started(id: number, runId: string): void {
    const d = this.store.get(id);
    if (!d || d.runId || ENDED_STATES.includes(d.state)) return;
    const earlier = d.continued === null ? undefined : this.store.get(d.continued);
    const toSession = earlier ? this.sessionOfDelegate(earlier) : null;
    this.store.patch(id, { runId, ...(toSession ? { toSession } : {}) });
    const session = d.rootSession ?? d.fromSession;
    const topicId = (session && this.opts.orders?.of(session).topicId) || null;
    this.publish("delegation.started", { id, ...(d.orderId !== null ? { order: d.orderId } : {}), ...(topicId !== null ? { topic: topicId } : {}), from: d.fromAgent, to: delegateOf(d), role: d.toRole, ...(d.parentId !== null ? { parent: d.parentId } : {}) });
  }

  /**
   * Ask another machine for the delegate's turn: its chat route, through the peer client (the hub's link
   * is the owner there). An answer that is lost says nothing about the turn, so the machine is asked
   * whether it has it; `unknown`: it does not answer that either. Throws when the request never got there.
   */
  private async startRemote(d: Delegation, body: TurnBody): Promise<TurnStart | "unknown"> {
    const requestId = crypto.randomUUID();
    this.store.patch(d.id, { requestId });
    let lost: string;
    try {
      const res = await this.opts.machines!.request(d.toMachine, peerAgentPath(d.toAgent, "/chat"), { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ requestId, ...body, delegated: true }), signal: AbortSignal.timeout(60_000) });
      const turn = await turnAnswer(res);
      if (turn.started || !answerLost(turn.status, turn.text)) return turn;
      lost = `HTTP ${turn.status}`;
    } catch (e) {
      if (!mayHaveArrived(e)) throw e;
      lost = clip(String((e as Error).message ?? e), 300);
    }
    let runId: string | null;
    try {
      runId = await this.findRemote(d.id);
    } catch {
      this.unreachable(d.id, `${lost}; whether its turn started is not known`);
      return "unknown";
    }
    if (runId) return { started: true, runId };
    return { started: false, status: 502, busy: false, reason: `the request was lost on the way to ${d.toMachine} (${lost})`, text: "" };
  }

  /**
   * The run on another machine that has the delegate's turn, whose answer was lost; null when it has none.
   * Asked twice before that is believed: the request may still be on its way, and an older machine lists
   * a run only once it has begun. Throws when the machine does not answer.
   */
  private async findRemote(id: number): Promise<string | null> {
    const d = this.store.get(id);
    if (!d?.requestId || !this.opts.machines) return null;
    const sent = { requestId: d.requestId, message: `${plainHeader(d)}\n${this.store.notes(id)[0]?.text ?? ""}` };
    const first = await runOfRequest(this.opts.machines, d.toMachine, d.toAgent, sent);
    if (first) return first;
    await Bun.sleep((this.opts.remote?.retryMs ?? REMOTE_RETRY_MS)[1] ?? 2_000);
    return runOfRequest(this.opts.machines, d.toMachine, d.toAgent, sent);
  }

  /** `say`: the message added to the delegate's running turn, or the reason it was not. Never queued. */
  async say(caller: RunCaller, id: number, message: string): Promise<SayOutcome> {
    const d = this.own(caller, id);
    const text = typeof message === "string" ? message.trim() : "";
    if (!text) throw new DelegationError(400, "the message is empty");
    if (text.length > MAX_SAY) throw new DelegationError(400, `the message is ${text.length} characters; the limit is ${MAX_SAY}`);
    if (d.toMachine && !d.runId && !ENDED_STATES.includes(d.state)) return { ok: false, reason: "unreachable", error: `${d.toMachine} has not said yet whether ${delegationLabel(id)} started; the message was not sent` };
    let outcome: SayOutcome;
    const running = (d.state === "running" || d.state === "waiting") && !!d.runId && (d.toMachine ? true : this.runs.get(d.runId)?.status === "running");
    // Taken before the message goes: the run may end, and stop being followed, while it is on its way.
    const followed = this.followed.get(id);
    const held = this.saying.get(id) ?? { n: 0, after: [] };
    held.n++;
    this.saying.set(id, held);
    try {
      if (d.toMachine && running) outcome = await this.sayRemote(d, text);
      else if (!running && this.parked(d)) outcome = { ok: false, reason: "unsupported", error: `${delegationLabel(id)} waits for what it started (${this.openLabels(id)}); its result comes when that is done, or stop it` };
      else if (!running) outcome = { ok: false, reason: "ended", error: `${delegationLabel(id)} has ended; start again with --continue ${id} to go on in its session` };
      else if (!this.runs.steerable(d.runId!)) outcome = { ok: false, reason: "unsupported", error: "the delegate's runtime cannot take a message while it runs; stop it and start again, or wait for the result" };
      else {
        try {
          await this.runs.steer(d.runId!, { message: text });
          outcome = { ok: true };
        } catch (e) {
          if (!(e instanceof RunStateError)) throw e;
          outcome = this.runs.get(d.runId!)?.status === "running"
            ? { ok: false, reason: "unsupported", error: `the delegate's runtime did not take the message now (${e.message})` }
            : { ok: false, reason: "ended", error: `${delegationLabel(id)} ended just now; start again with --continue ${id} to go on in its session` };
        }
      }
      // Read already, before the runtime's answer to the steer came back, or while that answer was lost.
      const unread = followed?.unread;
      const early = unread && (outcome.ok || outcome.reason === "unconfirmed") ? unread.findIndex((u) => u.trim() === text) : -1;
      if (early >= 0) outcome = { ok: true };
      const taken = outcome.ok ? true : outcome.reason === "unconfirmed" ? undefined : false;
      this.store.note(id, "say", text, { ...(taken === undefined ? {} : { taken }), ...(outcome.ok ? {} : { reason: outcome.reason }) });
      if (early >= 0) {
        unread!.splice(early, 1);
        this.store.markRead(id, text);
      }
      this.publish("delegation.noted", { id, kind: "say", ...(taken === undefined ? {} : { taken }) });
      this.changed(id);
    } finally {
      // The last message on its way recorded: a run that ended meanwhile is finished now, after it.
      if (--held.n === 0) {
        this.saying.delete(id);
        for (const fn of held.after) fn();
      }
    }
    return outcome;
  }

  /**
   * A message for a delegate on another machine: its run's steer route there. An answer lost on the way
   * back is `unconfirmed`, never "not sent": told that, the delegator says it again and the delegate
   * hears it twice. The run's own `steer` event, on the stream followed here, settles it.
   */
  private async sayRemote(d: Delegation, text: string): Promise<SayOutcome> {
    const m = this.opts.machines!;
    const path = peerAgentPath(d.toAgent, `/runs/${encodeURIComponent(d.runId!)}`);
    const unreachable = (e: unknown): SayOutcome => ({ ok: false, reason: "unreachable", error: `${d.toMachine} did not answer (${clip(String((e as Error).message ?? e), 200)}); the message was not sent` });
    const unconfirmed = (why: string): SayOutcome => ({ ok: false, reason: "unconfirmed", error: `${d.toMachine} may have the message, its answer was lost (${clip(why, 200)}); do not send it again before \`space delegate show ${d.id}\` says whether it was read` });
    let res: Response;
    try {
      res = await m.request(d.toMachine, `${path}/steer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: text }), signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      return mayHaveArrived(e) ? unconfirmed(String((e as Error).message ?? e)) : unreachable(e);
    }
    if (res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: true };
    }
    const answer = await res.text().catch(() => "");
    if (answerLost(res.status, answer)) return unconfirmed(`HTTP ${res.status}`);
    const why = refusalText(res.status, answer);
    if (res.status !== 409) return res.status === 404 ? { ok: false, reason: "ended", error: `${delegationLabel(d.id)}'s run is no longer on ${d.toMachine}` } : unreachable(new Error(`HTTP ${res.status}: ${why}`));
    // Refused: still running there (the runtime takes no message now), or it ended just now.
    let status: string | undefined;
    try {
      const r = await m.request(d.toMachine, path, { signal: AbortSignal.timeout(8_000) });
      status = decodeValue(await r.json(), runAnswer, `run on ${d.toMachine}`).run?.status;
    } catch { /* unknown: read as ended below only when it says so */ }
    return status === "running"
      ? { ok: false, reason: "unsupported", error: `the delegate's runtime did not take the message now (${why})` }
      : { ok: false, reason: "ended", error: `${delegationLabel(d.id)} ended just now; start again with --continue ${d.id} to go on in its session` };
  }

  /**
   * `stop`: the delegate's turn is stopped; answers with what it had said up to then, and with what
   * it started that goes on (`children`: how many run).
   */
  async halt(caller: RunCaller | null, id: number): Promise<{ stopped: boolean; last: string; children?: number }> {
    let d = this.own(caller, id);
    if (d.toMachine && !d.runId && !ENDED_STATES.includes(d.state)) {
      if (!(await this.settleStart(d, caller ? "delegator" : "person"))) return { stopped: true, last: "" };
      d = this.store.get(id)!;
    }
    if ((d.state !== "running" && d.state !== "waiting") || !d.runId) return { stopped: false, last: this.resultText(d) };
    const last = finalText(await this.linesOf(d));
    const by = caller ? "delegator" : "person";
    this.stopping.set(id, by);
    // One that waits for what it started has no turn to stop: its record ends here.
    const parked = this.parked(d);
    const stopped = d.toMachine ? await this.stopRemote(d) : parked || this.runs.stop(d.runId);
    if (!stopped) this.stopping.delete(id);
    else {
      this.store.note(id, "stop", by === "person" ? "Stopped by the person." : "Stopped by the delegator.", { reason: by });
      this.publish("delegation.noted", { id, kind: "stop" });
      if (parked) this.finish(id, "stopped", "stopped", last);
      this.changed(id);
    }
    const children = this.store.openChildren(id).filter((c) => c.state === "running" || c.state === "waiting").length;
    return { stopped, last, ...(children ? { children } : {}) };
  }

  /**
   * A stop of a delegate whose start another machine never confirmed: whether it runs there. One that
   * does not is ended here; when the machine does not say, nothing is claimed.
   */
  private async settleStart(d: Delegation, by: "delegator" | "person"): Promise<boolean> {
    if (this.launching.has(d.id)) throw new DelegationError(409, `${delegationLabel(d.id)} is being started on ${d.toMachine}; try again in a moment`, "starting");
    let runId: string | null;
    try {
      runId = await this.findRemote(d.id);
    } catch (e) {
      throw new DelegationError(502, `${d.toMachine} did not answer (${clip(String((e as Error).message ?? e), 200)}); whether ${delegationLabel(d.id)} runs there is not known`, "unreachable");
    }
    if (runId) this.started(d.id, runId);
    else if (!ENDED_STATES.includes(this.store.get(d.id)!.state)) {
      this.stopping.set(d.id, by);
      this.store.note(d.id, "stop", by === "person" ? "Stopped by the person." : "Stopped by the delegator.", { reason: by });
      this.publish("delegation.noted", { id: d.id, kind: "stop" });
      this.finish(d.id, "stopped", `it had not started on ${d.toMachine}`, "");
    }
    return runId !== null;
  }

  /** Stop a delegate on another machine; throws when the machine does not answer (the run may go on there). */
  private async stopRemote(d: Delegation): Promise<boolean> {
    let res: Response;
    try {
      res = await this.opts.machines!.request(d.toMachine, peerAgentPath(d.toAgent, `/runs/${encodeURIComponent(d.runId!)}/stop`), { method: "POST", signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      this.stopping.delete(d.id);
      throw new DelegationError(502, `${d.toMachine} did not answer (${clip(String((e as Error).message ?? e), 200)}); ${delegationLabel(d.id)} may still be running there`, "unreachable");
    }
    if (res.status === 404) return false;
    if (!res.ok) {
      this.stopping.delete(d.id);
      throw new DelegationError(502, `${d.toMachine} refused the stop: ${await errorText(res)}`, "unreachable");
    }
    return fieldsOrNull(await res.json().catch(() => null))?.stopped === true;
  }

  // ---------------------------------------------------------------- the delegate's run

  private sessionOfDelegate(d: Delegation): string | null {
    if (d.toMachine) return d.toSession;
    return d.toSession ?? (d.runId ? (this.runs.get(d.runId)?.sid ?? null) : null);
  }

  private async linesOf(d: Delegation): Promise<string[]> {
    const live = this.followed.get(d.id)?.lines;
    if (live) return live;
    if (!d.runId) return [];
    const lines: string[] = [];
    if (d.toMachine) {
      // An ended run on another machine: its events read once from there (nothing when it does not answer).
      try {
        const res = await this.opts.machines!.request(d.toMachine, peerAgentPath(d.toAgent, `/runs/${encodeURIComponent(d.runId)}/events`), { headers: { accept: "text/event-stream" }, signal: AbortSignal.timeout(8_000) });
        if (res.ok && res.body) await readRunEvents(res.body, { onEvent: (_, line) => lines.push(line), onEnd: () => {} }, 8_000);
        else await res.body?.cancel().catch(() => {});
      } catch { /* not reachable now */ }
      return lines;
    }
    this.runs.subscribe(d.runId, 0, { onEvent: (e) => lines.push(e.line), onEnd: () => {} })?.();
    return lines;
  }

  private resultText(d: Delegation): string {
    return [...this.store.notes(d.id)].reverse().find((n) => n.kind === "result")?.text ?? "";
  }

  /**
   * One event line of a delegate's run: kept, and what it means for the record (the delegate's
   * session, a message it read, an approval it waits on). `effects` false: a replayed line whose
   * effect is recorded already (a remote run read again after a restart), kept for the steps only.
   */
  private onLine(id: number, entry: Followed, line: string, effects = true): void {
    entry.lines.push(line);
    const kind = /^\s*\{\s*"type"\s*:\s*"(approval_request|approval_resolved|steer|system)"/.exec(line)?.[1];
    if (!kind) return;
    let p: ReturnType<typeof recordLine>;
    try {
      p = decode(line, recordLine, "run event");
    } catch {
      return;
    }
    if (kind === "system") {
      if (p.subtype === "init" && typeof p.session_id === "string" && !this.store.get(id)?.toSession) this.store.patch(id, { toSession: p.session_id });
      return;
    }
    if (kind === "steer") {
      if (!effects) return;
      const text = typeof p.text === "string" ? p.text : "";
      if (this.store.markRead(id, text)) this.changed(id);
      else entry.unread.push(text);
      return;
    }
    if (typeof p.id !== "string") return;
    if (kind === "approval_request") {
      const asked = typeof p.questions?.[0]?.question === "string" ? p.questions[0].question : typeof p.title === "string" && p.title ? p.title : `Approve ${String(p.tool ?? "a step")}`;
      entry.asking.set(p.id, clip(String(asked), 200));
      this.store.patch(id, { state: "waiting" });
    } else {
      entry.asking.delete(p.id);
      if (!entry.asking.size && this.store.get(id)?.state === "waiting") this.store.patch(id, { state: "running" });
    }
    this.changed(id);
  }

  private follow(id: number, runId: string): void {
    if (this.followed.has(id)) return;
    // `unread`: messages the runtime reported read before `say` recorded them (Codex answers its steer after the item starts).
    const entry: Followed = { lines: [], asking: new Map(), unread: [] };
    this.followed.set(id, entry);
    const off = this.runs.subscribe(runId, 0, {
      onEvent: (ev) => this.onLine(id, entry, ev.line),
      onEnd: (run) => {
        const sid = run.sid ?? run.sessionId;
        if (sid) this.store.patch(id, { toSession: sid });
        const status = (ENDED_STATES as readonly string[]).includes(run.status) ? (run.status as DelegationState) : "error";
        this.followed.delete(id);
        this.finish(id, status, run.error ?? "", answersOf(entry.lines).join("\n\n"));
      },
    });
    if (!off) {
      this.followed.delete(id);
      this.finish(id, "error", "the delegate's run is gone", "");
    }
  }

  /**
   * Follow a delegate's run on another machine until it ends: its event stream there, from the start
   * (the steps are rebuilt; what `to_seq` covers is not applied again), read again after the last
   * seq whenever it drops. While the machine does not answer the delegation stays as it is, with
   * `unreachable_since`; past `REMOTE_GIVE_UP_MS` it ends `interrupted`. A run the machine no longer
   * knows ends the same way. One with no run yet (the answer to its start was lost) is looked for first.
   */
  private followRemote(id: number): void {
    if (this.followed.has(id)) return;
    const entry: Followed = { lines: [], asking: new Map(), unread: [], abort: new AbortController() };
    this.followed.set(id, entry);
    void this.remoteLoop(id, entry).catch((e) => this.log(`${delegationLabel(id)}: following it failed: ${(e as Error).message}`));
  }

  private async remoteLoop(id: number, entry: Followed): Promise<void> {
    const machines = this.opts.machines;
    const giveUp = this.opts.remote?.giveUpMs ?? REMOTE_GIVE_UP_MS;
    const idleMs = this.opts.remote?.idleMs ?? REMOTE_IDLE_MS;
    const waits = this.opts.remote?.retryMs ?? REMOTE_RETRY_MS;
    const signal = entry.abort!.signal;
    let after = 0;
    let failures = 0;
    const end = (state: DelegationState, error: string) => {
      this.followed.delete(id);
      this.finish(id, state, error, answersOf(entry.lines).join("\n\n"));
    };
    while (!signal.aborted) {
      const d = this.store.get(id);
      if (!d || ENDED_STATES.includes(d.state)) {
        this.followed.delete(id);
        return;
      }
      if (!machines) return end("interrupted", `this Space no longer reaches ${d.toMachine}`);
      let problem = "";
      try {
        if (!d.runId) {
          const runId = await this.findRemote(id);
          if (signal.aborted) return;
          if (!runId) return end("error", `the turn did not start: the request was lost on the way to ${d.toMachine}`);
          this.started(id, runId);
          this.reachable(id);
          this.changed(id);
          continue;
        }
        const path = peerAgentPath(d.toAgent, `/runs/${encodeURIComponent(d.runId)}`);
        const res = await machines.request(d.toMachine, `${path}/events?after=${after}`, { headers: { accept: "text/event-stream" }, signal });
        if (res.status === 404) {
          await res.body?.cancel().catch(() => {});
          return end("interrupted", `the delegate's run is no longer on ${d.toMachine}`);
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}: ${await errorText(res)}`);
        this.reachable(id);
        failures = 0;
        let ended: { status?: string; error?: string } | null = null;
        const done = await readRunEvents(res.body, {
          onEvent: (seq, line) => {
            if (seq <= after) return;
            after = seq;
            const fresh = seq > (this.store.get(id)?.toSeq ?? 0);
            this.onLine(id, entry, line, fresh);
            if (fresh && /^\s*\{\s*"type"\s*:\s*"steer"/.test(line)) this.store.patch(id, { toSeq: seq });
          },
          onEnd: (line) => {
            try {
              const ev = decode(line, endLine, "run end");
              if (ev.type === "error") ended = { status: ev.status, error: ev.error };
            } catch { /* not JSON */ }
          },
        }, idleMs, signal);
        if (done) {
          // How it ended, and its session, from the run's record there; the stream's last line if that does not answer.
          let run: { status?: string; error?: string | null; sid?: string | null; sessionId?: string | null } | undefined;
          try {
            const r = await machines.request(d.toMachine, path, { signal: AbortSignal.timeout(8_000) });
            if (r.ok) run = decodeValue(await r.json(), runAnswer, `run on ${d.toMachine}`).run;
          } catch { /* the stream said enough */ }
          const status = run?.status ?? (ended as { status?: string } | null)?.status ?? "done";
          const sid = run?.sid ?? run?.sessionId;
          if (sid) this.store.patch(id, { toSession: sid });
          return end((ENDED_STATES as readonly string[]).includes(status) ? (status as DelegationState) : "error", run?.error ?? (ended as { error?: string } | null)?.error ?? "");
        }
        problem = "the event stream ended early";
      } catch (e) {
        if (signal.aborted) return;
        problem = clip(String((e as Error).message ?? e), 200);
      }
      // Dropped or not reachable: wait, and read again after the last seq.
      if (problem !== "the event stream ended early" || failures > 0) this.unreachable(id, problem);
      const since = this.store.get(id)?.unreachableSince;
      if (since !== null && since !== undefined && this.now() - since >= giveUp) {
        return end("interrupted", `${d.toMachine} did not answer for ${Math.round(giveUp / 3_600_000) || "<1"} h (${problem}); the run may have gone on there`);
      }
      const wait = waits[Math.min(failures, waits.length - 1)] ?? 1_000;
      failures++;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, wait);
        signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
  }

  /** The delegate's machine answers (again). */
  private reachable(id: number): void {
    if (this.store.get(id)?.unreachableSince === null) return;
    this.store.patch(id, { unreachableSince: null });
    this.log(`${delegationLabel(id)}: its machine answers again`);
    this.changed(id);
  }

  /** The delegate's machine does not answer: since when, once. */
  private unreachable(id: number, why: string): void {
    const d = this.store.get(id);
    if (!d || d.unreachableSince !== null) return;
    this.store.patch(id, { unreachableSince: this.now() });
    this.log(`${delegationLabel(id)}: ${d.toMachine} does not answer (${why}); it stays running until it does`);
    this.changed(id);
  }

  /** The delegated run ended: the result is recorded, published, and delivered to the delegator. */
  private finish(id: number, state: DelegationState, error: string, reply: string): void {
    const d = this.store.get(id);
    if (!d || ENDED_STATES.includes(d.state)) return;
    // A message on its way is recorded first: it went before the run ended.
    const held = this.saying.get(id);
    if (held) return void held.after.push(() => this.finish(id, state, error, reply));
    // Its turn is over but something it started is not: it goes on when that reports (`goOn`).
    if (state === "done" && !this.stopping.has(id) && this.store.openChildren(id).length) {
      if (d.state === "waiting") this.store.patch(id, { state: "running" });
      return this.changed(id);
    }
    const by = this.stopping.get(id);
    this.stopping.delete(id);
    const f = this.followed.get(id);
    if (f?.abort) {
      f.abort.abort();
      this.followed.delete(id);
    }
    const text = clip(reply.trim() || (error ? `(no reply; ${error})` : "(no reply)"), MAX_RESULT);
    this.store.note(id, "result", text, { ...(error && state !== "done" ? { reason: clip(error, 300) } : {}) });
    this.store.patch(id, { state, endedAt: this.now(), ...(by === "delegator" ? { delivered: "skipped" } : {}) });
    // What it started and never heard back from: its own result names those.
    for (const c of this.store.openChildren(id)) if (ENDED_STATES.includes(c.state) && c.raceId === null) this.store.patch(c.id, { delivered: "held" });
    this.publish("delegation.ended", { id, state, summary: clip(text, MAX_EVENT_SUMMARY) });
    this.changed(id);
    // A racer's result waits for its race's other racers: the race delivers them as one message.
    if (d.raceId !== null) this.raceEnded(d.raceId);
    else if (by !== "delegator") this.track(this.deliver(id));
  }

  /** Told when a racer ends (or its result was never handled, after a restart): its race (races.ts) looks whether all ended. */
  onRaceEnded(fn: (raceId: number) => void): void {
    this.raceListener = fn;
  }

  /** Told when a delegator's session got a new id from its runtime. */
  onSessionRenamed(fn: (agent: string, from: string, to: string) => void): void {
    this.sessionRenamed = fn;
  }

  private raceEnded(raceId: number): void {
    try {
      this.raceListener?.(raceId);
    } catch (e) {
      this.log(`${raceLabel(raceId)}: ${(e as Error).message}`);
    }
  }

  /** Whether a delegate's last turn ended and its row waits for what it started. */
  private parked(d: Delegation): boolean {
    return (d.state === "running" || d.state === "waiting") && !d.toMachine && !!d.runId && !this.followed.has(d.id) && this.runs.get(d.runId)?.status !== "running" && this.store.openChildren(d.id).length > 0;
  }

  private openLabels(id: number): string {
    return this.store.openChildren(id).map((c) => delegationLabel(c.id)).join(", ");
  }

  /** A local delegate's reply, from its run's kept steps. */
  private lastReply(d: Delegation): string {
    const lines: string[] = [];
    if (d.runId) this.runs.subscribe(d.runId, 0, { onEvent: (e) => lines.push(e.line), onEnd: () => {} })?.();
    return answersOf(lines).join("\n\n");
  }

  /**
   * A result reached a delegate's conversation, or was put by: the delegate goes on with the turn that
   * has it (`runId`), or, with nothing open and no turn, ends with its last reply.
   */
  private goOn(id: number, runId: string | undefined): void {
    const d = this.store.get(id);
    if (!d || d.toMachine) return;
    if (ENDED_STATES.includes(d.state)) {
      // Stopped while the result's turn was starting.
      if (runId && runId !== d.runId) this.runs.stop(runId);
      return;
    }
    if (runId && runId !== d.runId && !this.followed.has(id)) {
      this.store.patch(id, { runId });
      this.follow(id, runId);
      return this.changed(id);
    }
    if (this.followed.has(id) || this.runs.get(d.runId ?? "")?.status === "running" || this.store.openChildren(id).length) return;
    const unread = this.store.childrenOf(id).filter((c) => c.delivered === "held").map((c) => delegationLabel(c.id));
    this.finish(id, "done", "", [this.lastReply(d), ...(unread.length ? [`(Not in this reply: the result of ${unread.join(", ")}, which came after ${MAX_RESULT_TURNS} automatic turns in a row. Read it with \`space delegate show\`.)`] : [])].filter(Boolean).join("\n\n"));
  }

  /** The message a result is delivered as: which delegation, how it ended, the reply (trimmed, with where the rest is). */
  private resultMessage(d: Delegation): string {
    const text = this.resultText(d);
    const agent = d.toMachine ? `${d.toAgent} on ${d.toMachine}` : d.toAgent;
    const where = d.toSession ? `${agent}, session ${d.toSession}` : agent;
    const next = d.parentId === null ? "tell the person what was done and what is left." : "go on with your own work, and report what was done and what is left in your final reply.";
    // A delegate that did not end by itself leaves what it started: running, or ended with nobody to read it.
    const left = (d.state === "done" ? [] : this.store.childrenOf(d.id).filter((c) => c.delivered === null || c.delivered === "held")).map((c) => `${delegationLabel(c.id)} to ${c.toTitle || c.toRole} (${c.state})`);
    return [
      resultHeader(d.id, d.toRole, d.state),
      `${delegationLabel(d.id)} to ${d.toTitle || d.toRole} ended: ${d.state}. Check the result against your brief; ${next}`,
      ...(left.length ? [`It had started ${left.join(", ")}; \`space delegate show ID\` reads one.`] : []),
      `The delegate's final reply${text.length >= MAX_RESULT ? " (trimmed; the full text is in its conversation" : " (its conversation"}: ${where}):`,
      "",
      text,
    ].join("\n");
  }

  /** Result-triggered turns in a row on a session, newest first, since a turn of the person's. */
  private resultTurnsInRow(agent: string, session: string): number {
    let n = 0;
    for (const r of this.runs.list({ agent, limit: 50 })) {
      if (r.sessionId !== session && r.sid !== session) continue;
      if (r.trigger === "background") continue;
      if (r.trigger !== "delegation") break;
      n++;
    }
    return n;
  }

  /** Deliver a result: into the delegator's running turn, else as a new turn, else held at the limit. */
  private async deliver(id: number): Promise<void> {
    const first = this.store.get(id);
    if (first?.raceId !== null && first?.raceId !== undefined) return void this.raceEnded(first.raceId);
    await this.deliverTo(
      () => {
        const d = this.store.get(id);
        return d && d.delivered === null && d.fromSession ? { child: d, message: this.resultMessage(d) } : undefined;
      },
      (kind, runId, why) => {
        this.store.patch(id, { delivered: kind });
        const view = this.view(id)!;
        this.changed(id, runId);
        if (kind === "held") this.held(view, why);
      },
      delegationLabel(id),
    );
  }

  /** Tell the listeners a result is held: the delegator's topic waits for the person. */
  held(view: Pick<DelegationView, "id" | "label" | "from" | "to" | "root">, why = ""): void {
    for (const fn of this.heldListeners) fn(view as DelegationView, why);
  }

  /** Track a delivery in flight, so `idle` waits for it. */
  trackDelivery(p: Promise<unknown>): void {
    this.track(p);
  }

  /**
   * Deliver a message to a delegator's session (a delegation's result, or a race's results together,
   * `child` one of its racers): into its running turn, else as a new turn with the trigger
   * `delegation`, else held at the limit of result-triggered turns. `current` is read again each round
   * and answers undefined once there is nothing to deliver; `settle` records how it went, with the
   * reason when it is held.
   */
  async deliverTo(current: () => { child: Delegation; message: string } | undefined, settle: (kind: "steered" | "turn" | "held", runId?: string, why?: string) => void, label: string): Promise<void> {
    // Not in the caller's own step: after a restart every row is settled before the first result goes.
    await Promise.resolve();
    for (let round = 0; round < 3; round++) {
      const target = current();
      if (!target) return;
      const { child, message } = target;
      const { fromAgent, fromSession } = child;
      if (!fromSession) return;
      // The delegator may be a delegate itself, on its session's newest delegation.
      const own = this.store.ofDelegate(fromAgent, fromSession);
      const working = own && !ENDED_STATES.includes(own.state) ? own : undefined;
      const done = (kind: "steered" | "turn" | "held", runId?: string, why?: string) => {
        settle(kind, runId, why);
        if (working) this.goOn(working.id, runId);
      };
      if (own && !working && own.endedAt !== null && own.endedAt >= child.createdAt) {
        // The delegate that started it is over, and nobody else asked for it: it waits for the person.
        settle("held", undefined, "the agent that started it had ended");
        return;
      }
      const running = this.runs.running().find((r) => r.agent === fromAgent && (r.sessionId === fromSession || r.sid === fromSession));
      if (running) {
        const given = this.watchRead(running.id, message, () => done("steered", running.id));
        let taken = true;
        try {
          await this.runs.steer(running.id, { message });
        } catch (e) {
          if (!(e instanceof RunStateError)) throw e;
          // The delegator's runtime cannot take it now: the result starts the next turn when this one ends.
          taken = false;
        }
        const status = await given;
        if (status === "read") return;
        // Given to a turn the person stopped before it read it: a Stop that starts a turn by itself would be none.
        if (taken && status === "stopped" && current()) {
          done("held", undefined, "you stopped the turn before it read the result");
          return;
        }
        continue;
      }
      if (this.resultTurnsInRow(fromAgent, fromSession) >= MAX_RESULT_TURNS) {
        this.log(`${label}: ${MAX_RESULT_TURNS} result turns in a row on ${fromSession}; the result waits for the person`);
        done("held", undefined, `${MAX_RESULT_TURNS} results in a row had started a turn by themselves`);
        return;
      }
      const mode = this.delegatorMode(fromAgent, child.fromLevel);
      const turn = await startTurn(
        this.opts.chat,
        fromAgent,
        { message, sessionId: fromSession, interactive: true, ...(mode ? { permissionMode: mode } : {}), ...this.opts.turnBody?.(fromAgent, fromSession) },
        { trigger: "delegation", ...(working ? { delegation: working.id } : {}) },
      );
      if (!turn.started && turn.busy) continue; // a turn started on the session in between: add to it next round
      if (!turn.started) {
        this.log(`${label}: the result's turn did not start: ${clip(turn.text, 300)}`);
        done("held", undefined, `the turn for it did not start: ${clip(turn.reason || `HTTP ${turn.status}`, 200)}`);
        return;
      }
      done("turn", turn.runId);
      return;
    }
    this.log(`${label}: the delegator's session stayed busy; the result waits for the person`);
    const child = current()?.child;
    if (!child?.fromSession) return;
    settle("held", undefined, "the conversation stayed busy");
    const own = this.store.ofDelegate(child.fromAgent, child.fromSession);
    if (own) this.goOn(own.id, undefined);
  }

  /**
   * Wait until a running turn reads a message given to it, or ends: a runtime that takes one only has it
   * in its hands, and the run says with a `steer` event that the agent read it. `read` is called in the
   * event's own step, before anything handles the turn's end. Answers `read`, or how the turn ended.
   */
  private watchRead(runId: string, message: string, read: () => void): Promise<string> {
    // The first line names the delegation or race and how it ended: one such message per conversation.
    const header = message.split("\n", 1)[0]!;
    return new Promise((resolve, reject) => {
      let over = false;
      const off = this.runs.subscribe(runId, Number.MAX_SAFE_INTEGER, {
        onEvent: ({ line }) => {
          if (over || steerText(line)?.startsWith(header) !== true) return;
          over = true;
          queueMicrotask(() => off?.());
          try {
            read();
            resolve("read");
          } catch (e) {
            reject(e as Error);
          }
        },
        onEnd: (run) => {
          if (!over) resolve(run.status);
        },
      });
      if (!off) resolve("gone");
    });
  }

  /** The mode a result's turn runs in: the Director's from its team row, any other's as the turn that delegated ran. */
  private delegatorMode(agent: string, level: Level | null): string | undefined {
    return modeOfLevel(agent === DIRECTOR_AGENT ? (this.opts.team.byAgent(agent)?.permission ?? "ask") : (level ?? "ask"));
  }

  /** Tell the listeners, and the delegator's running turn (its chat step). */
  private changed(id: number, runId?: string): void {
    const view = this.view(id);
    if (!view) return;
    const line = JSON.stringify({ type: "delegation", delegation: view });
    const d = this.store.get(id)!;
    const targets = new Set<string>();
    if (runId) targets.add(runId);
    for (const r of this.runs.running()) if (r.agent === d.fromAgent && d.fromSession && (r.sessionId === d.fromSession || r.sid === d.fromSession)) targets.add(r.id);
    if (d.fromRun && this.runs.get(d.fromRun)?.status === "running") targets.add(d.fromRun);
    for (const t of targets) this.runs.inject(t, line);
    for (const fn of this.listeners) {
      try {
        fn(view);
      } catch (e) {
        this.log(`a listener failed: ${(e as Error).message}`);
      }
    }
    // What a child waits on shows on the one that started it.
    const parent = d.parentId === null ? undefined : this.store.get(d.parentId);
    if (parent && !ENDED_STATES.includes(parent.state)) this.changed(parent.id);
  }

  private publish(name: string, data: Record<string, unknown>): void {
    try {
      this.opts.publish?.(name, data);
    } catch (e) {
      this.log(`space/${name} not published: ${(e as Error).message}`);
    }
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
}

/** The words of a run's `steer` event, a message its agent read; undefined for any other line. */
function steerText(line: string): string | undefined {
  if (!/^\s*\{\s*"type"\s*:\s*"steer"/.test(line)) return undefined;
  try {
    const { text } = decode(line, recordLine, "run event");
    return typeof text === "string" ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** A followed delegate run: its lines so far, what it waits on, messages read before `say` recorded them, and (another machine's) the stream's abort. */
type Followed = { lines: string[]; asking: Map<string, string>; unread: string[]; abort?: AbortController };

const tooMany = (what: string) => new DelegationError(409, `${what}: ${MAX_RUNNING} conversations may run at once under the one the person opened. Wait for a result, or stop one`, "too-many");

/** A refusal's `error`, else its status. */
const errorText = async (res: Response) => refusalText(res.status, await res.text().catch(() => ""));

function refusalText(status: number, text: string): string {
  try {
    const e = decode(text, errorAnswer, "refusal").error;
    if (e !== undefined) return clip(e, 300);
  } catch { /* text */ }
  return clip(text || `HTTP ${status}`, 300);
}

function noteView(n: DelegationNote): DelegationNoteView {
  return {
    seq: n.seq,
    at: new Date(n.at).toISOString(),
    kind: n.kind,
    text: n.text,
    ...(n.kind === "say" ? { ...(n.taken === null ? {} : { taken: n.taken }), readAt: n.readAt === null ? null : new Date(n.readAt).toISOString() } : {}),
    ...(n.reason ? { reason: n.reason } : {}),
  };
}

/** The tail of a delegate's steps: its last tool calls and words, one line each. */
export function tailOf(lines: string[], max = 12): string[] {
  const out: string[] = [];
  for (const line of lines) {
    let ev: ReturnType<typeof stepLine>;
    try {
      ev = decode(line, stepLine, "run step");
    } catch {
      continue;
    }
    if (ev.type === "approval_request") out.push(`waiting for the person: ${clip(String(ev.title ?? ev.tool ?? "an approval"), 160)}`);
    if (ev.type !== "assistant" || !ev.message?.content) continue;
    for (const b of ev.message.content) {
      if (!b) continue;
      if (b.type === "tool_use") {
        const i = b.input ?? {};
        const hint = String(i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? "").replace(/\s+/g, " ");
        out.push(`${b.name ?? "tool"}${hint ? `: ${clip(hint, 160)}` : ""}`);
      } else if (b.type === "text" && b.text?.trim()) out.push(`said: ${clip(b.text.trim().replace(/\s+/g, " "), 200)}`);
    }
  }
  return out.slice(-max);
}

