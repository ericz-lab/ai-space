import { TurnShares } from "./claude-figures.ts";
import { approvalTitle, compactionFailed, liveFingerprint, LIVE_STOP_GRACE_MS, LIVE_SWITCH_MS, agentQuestions, PendingApprovals, questionAnswers, readLines, tail, rememberCall, askedText, bodyOf, approvalBody, type LiveProcess } from "./live.ts";
import { pastNpmShim } from "./npm-shim.ts";
import { endProcess, folderThere, quiet } from "./process.ts";
import { CHAT_EFFORTS, PERMISSION_MODES, type AgentQuestion, type ApprovalDecision, type ApprovalScope, type BackgroundJob, type ChatCallbacks, type ChatHandle, type ChatTurn, type QuestionAnswers, type SteerInput } from "./types.ts";

/**
 * Claude Code live chat (docs/runtimes.md#live-chat): one `claude -p` process per conversation,
 * fed user messages as `stream-json` on stdin and kept open between turns.
 *
 * - Approvals: with `--permission-prompt-tool stdio` the CLI asks the host before an action its
 *   permission mode does not allow (`control_request` `can_use_tool`) and waits for the answer.
 * - Questions: `AskUserQuestion` always asks the host the same way, in every permission mode; the
 *   answers go back in the tool's input (`answers`: question text → chosen labels).
 * - Steering: a user message written while a turn runs is read after the running tool call ends
 *   and the same turn goes on with it. One written as the turn ends starts another turn of the
 *   CLI's; the run then lasts until that one ends too, so the message is never lost.
 *   `--replay-user-messages` tells when the CLI took each one in.
 * - Another model, permission or effort for a later turn: `set_model`, `set_permission_mode` and
 *   `apply_flag_settings` (`effortLevel`; null is the model's own) control requests, each answered before the turn's message is written. The CLI refuses some (2.1.358:
 *   `bypassPermissions` in a process not started with it); the pool then starts it again (`switchTo`).
 * - Stop: an `interrupt` control request ends the turn and the process waits for the next one.
 * - Background work (docs/runtimes.md#background-work): a Bash call with `run_in_background` or a
 *   Monitor goes on after the turn. Each report (a Monitor event, a job's end) reaches the agent as
 *   a `<task-notification>` message: during a turn it is replayed with `origin.kind
 *   "task-notification"`; between turns the CLI starts a turn of its own for it (`system` `init`,
 *   the reply, a `result` with that origin) without replaying the message. That turn goes to the
 *   last turn's `onWake`. `system` `task_started`, `task_updated`, `task_notification` and
 *   `background_tasks_changed` keep the list of jobs (`onJobs`). Recorded from Claude Code 2.1.312
 *   in `fixtures/claude-background.jsonl`.
 */

const TURN_ARGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio"];

/** Turns a process may start by itself in a row before the person writes again; past it they run unseen. */
export const LIVE_MAX_WAKES = 20;
/** Ended jobs kept in the list next to the running ones. */
const KEEP_ENDED_JOBS = 20;

/** The CLI's permission mode for a turn's tier: the panel's read-only default asks instead of refusing. */
const modeOf = (t: ChatTurn) => ((PERMISSION_MODES as readonly string[]).includes(t.permissionMode ?? "") ? t.permissionMode! : "default");

/** The turn's effort when the CLI knows it. */
const effortOf = (t: ChatTurn) => (t.effort && (CHAT_EFFORTS as readonly string[]).includes(t.effort) ? t.effort : undefined);

/** Arguments of a live process after the binary; exported for tests. */
export function claudeLiveArgs(t: ChatTurn, extra: string[] = []): string[] {
  const args = [...TURN_ARGS, "--permission-mode", modeOf(t)];
  if (t.model) args.push("--model", t.model);
  const effort = effortOf(t);
  if (effort) args.push("--effort", effort);
  if (t.sessionId) args.push("--resume", t.sessionId, ...(t.fork ? ["--fork-session"] : []), ...(t.fork && t.resumeAt ? ["--resume-session-at", t.resumeAt] : []));
  if (t.systemPrompt) args.push("--append-system-prompt", t.systemPrompt);
  args.push(...addDirArgs(t));
  args.push(...extra);
  return args;
}

/**
 * The turn's extra directories (`ChatTurn.addDirs`) and its tool allow-list: `--add-dir` makes a
 * directory one the CLI reads, and an `Edit(//<dir>/**)` rule lets it edit there without asking in
 * every mode but plan (an Edit rule covers every file-editing tool). A directory whose path holds a
 * character of the rule syntax (or is not a POSIX path) gets no rule: the agent asks instead. A directory of
 * the turn's work (`ChatTurn.workDirs`) gets no rule either: it follows the permission mode. Shared with
 * claude-code.ts's one-shot turns.
 */
export function addDirArgs(t: Pick<ChatTurn, "addDirs" | "workDirs" | "allowedTools">): string[] {
  const dirs = t.addDirs ?? [];
  // `//` starts an absolute path in a rule; a Windows path is mounted without one.
  const tools = [...(t.allowedTools ?? []), ...dirs.filter((d) => d.startsWith("/") && !/[,()\s]/.test(d)).map((d) => `Edit(/${d.replace(/\/+$/, "")}/**)`)];
  return [...[...dirs, ...(t.workDirs ?? [])].flatMap((d) => ["--add-dir", d]), ...(tools.length ? ["--allowedTools", tools.join(",")] : [])];
}

/** A user message line for the CLI's stdin. */
// Slash commands (Develop composer, docs/develop.md#composer)

/** A slash command or skill the CLI reported in its `initialize` answer: its name, one line about it, the argument it takes. */
export type RuntimeCommand = { name: string; description: string; argumentHint: string };

const COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/**
 * The commands of the CLI's `initialize` answer (`response.commands`: `{ name, description,
 * argumentHint }`), checked and cut short: at most 300, a description of one line up to 200
 * characters. Everything else that answer holds (the account, the models) is left out.
 */
export function reportedCommands(response: unknown): RuntimeCommand[] | null {
  const list = response && typeof response === "object" && "commands" in response ? (response as { commands: unknown }).commands : null;
  if (!Array.isArray(list)) return null;
  const out: RuntimeCommand[] = [];
  for (const c of list) {
    if (!c || typeof c !== "object") continue;
    const { name, description, argumentHint } = c as Record<string, unknown>;
    if (typeof name !== "string" || !COMMAND_NAME_RE.test(name) || name.startsWith("__")) continue;
    const line = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
    out.push({ name, description: line(description, 200), argumentHint: line(argumentHint, 80) });
    if (out.length >= 300) break;
  }
  return out;
}

/** The event a turn carries with the commands: `{"type":"commands","commands":[…]}`. */
export const commandsLine = (commands: RuntimeCommand[]) => JSON.stringify({ type: "commands", commands });

export function claudeUserLine(input: SteerInput): string {
  const content = input.images?.length
    ? [...(input.message ? [{ type: "text", text: input.message }] : []), ...input.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }))]
    : input.message;
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

type Turn = {
  cb: ChatCallbacks;
  /** The turn's own message has not been replayed yet (always false for a turn the process started). */
  ownPending: boolean;
  /** Messages added to the turn that the CLI has not taken in yet. */
  steers: number;
  /** The CLI's own command (`/compact`): what is said meanwhile is the next turn. */
  command?: boolean;
  /** Why the context could not be compacted in this turn, as the CLI said it. */
  uncompacted?: string;
  stopping: boolean;
  /** The session id last told to `onSession`. */
  told?: string;
  stopTimer?: ReturnType<typeof setTimeout>;
};

type Approval = { input: unknown; questions?: AgentQuestion[]; suggestions?: object[] };
type Event = Record<string, unknown> & { type?: string; subtype?: string; session_id?: unknown };

/** A background job's report: the replayed `<task-notification>` message, or a result that answered one. */
const fromNotice = (ev: Event) => (ev.origin as { kind?: unknown } | undefined)?.kind === "task-notification";

export class ClaudeLive implements LiveProcess {
  readonly fingerprint: string;
  sid: string | null;
  alive = true;
  lastActive = Date.now();
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private current: Turn | null = null;
  private approvals: PendingApprovals<Approval> | null = null;
  /** Questions of the open `AskUserQuestion` requests, by request id. */
  private readonly questionsOf = new Map<string, AgentQuestion[]>();
  private model: string | undefined;
  private mode: string;
  private effort: string | undefined;
  private stderr: { text: () => string } = { text: () => "" };
  /** Why stdout could not be read further (an event line over the limit); the turn ends with it. */
  private readError: string | undefined;
  private serial = 0;
  /** Where turns the process starts by itself, and job changes, go: the last turn's hooks. */
  private hooks: Pick<ChatCallbacks, "onWake" | "onJobs"> = {};
  /** Turns started by the process since the person's last message. */
  private wakes = 0;
  /** Events of a turn the CLI started by itself, held until it says something worth a run. */
  private pendingWake: [string, Event][] | null = null;
  /** The CLI's own turn running now is not shown (nobody took it, or past the limit). */
  private muted = false;
  private readonly jobs = new Map<string, BackgroundJob>();
  /** Tool names by call id, so a job knows whether a Monitor or a Bash call started it. */
  private readonly toolNames = new Map<string, string>();
  /** Develop composer: the `initialize` request's id and the commands its answer named. */
  private readonly initId: string;
  private commands: RuntimeCommand[] | null = null;
  /** Control requests whose answer is waited for, by request id: null for done, else why not. */
  private readonly asked = new Map<string, (refused: string | null) => void>();
  private switching = false;
  /** Each turn's share of the process's running totals (claude-figures.ts). */
  private readonly shares: TurnShares;

  constructor(
    bin: string[],
    first: ChatTurn,
    extra: string[] = [],
    private readonly maxWakes = LIVE_MAX_WAKES,
    fingerprint: (turn: ChatTurn) => string = liveFingerprint,
    /** Rewrites the process's `result` lines: what a turn through the model gateway cost (claude-code.ts). */
    private readonly priced?: (line: string) => string,
    /** The process counts what it used from zero, also when it resumes a conversation (ai-space's own harness). */
    ownTotals = false,
  ) {
    this.fingerprint = fingerprint(first);
    // A fork's session is the new one the CLI reports, never the one it copied.
    this.sid = first.fork ? null : first.sessionId ?? null;
    this.shares = new TurnShares(!!first.sessionId && !ownTotals);
    this.model = first.model;
    this.mode = modeOf(first);
    this.effort = effortOf(first);
    this.proc = Bun.spawn(pastNpmShim([...bin, ...claudeLiveArgs(first, extra)], first.env), { cwd: folderThere(first.cwd), env: first.env ?? process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.initId = this.requestId();
    this.write({ type: "control_request", request_id: this.initId, request: { subtype: "initialize" } });
    const proc = this.proc;
    this.stderr = tail(proc.stderr);
    void readLines(proc.stdout, (line) => this.line(line))
      // A line too long to read (or a broken pipe): end the process, so the turn ends with why.
      .catch((e: unknown) => {
        this.readError = (e as Error).message;
        this.kill();
      })
      .then(() => proc.exited)
      .then((code) => this.exited(code));
  }

  get busy(): boolean {
    return this.current !== null || this.switching;
  }

  get background(): boolean {
    for (const job of this.jobs.values()) if (job.status === "running") return true;
    return false;
  }

  /** A later turn of the conversation may pick another model, tier or effort: the process switches in place, where the CLI allows it. */
  switchTo(turn: ChatTurn): Promise<string | null> | null {
    const model = turn.model && turn.model !== this.model ? turn.model : null;
    const mode = modeOf(turn);
    const effort = effortOf(turn);
    if (!model && mode === this.mode && effort === this.effort) return null;
    this.switching = true;
    return (async () => {
      try {
        if (model) {
          const refused = await this.ask({ subtype: "set_model", model });
          if (refused !== null) return refused;
          this.model = model;
        }
        if (mode !== this.mode) {
          const refused = await this.ask({ subtype: "set_permission_mode", mode });
          if (refused !== null) return refused;
          this.mode = mode;
        }
        if (effort !== this.effort) {
          const refused = await this.ask({ subtype: "apply_flag_settings", settings: { effortLevel: effort ?? null } });
          if (refused !== null) return refused;
          this.effort = effort;
        }
        return null;
      } finally {
        this.switching = false;
      }
    })();
  }

  /** A control request, settled by its answer: null when it was done, else why not. */
  private ask(request: { subtype: string } & Record<string, unknown>): Promise<string | null> {
    if (!this.alive) return Promise.resolve("the runtime has exited");
    const id = this.requestId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.asked.get(id)?.("the runtime did not answer"), LIVE_SWITCH_MS);
      timer.unref?.();
      this.asked.set(id, (refused) => {
        clearTimeout(timer);
        this.asked.delete(id);
        resolve(refused);
      });
      this.write({ type: "control_request", request_id: id, request });
    });
  }

  turn(turn: ChatTurn, cb: ChatCallbacks): ChatHandle {
    const t: Turn = { cb, ownPending: true, steers: 0, stopping: false, ...(turn.command ? { command: true } : {}) };
    this.current = t;
    this.approvals = new PendingApprovals((event) => cb.onEvent(JSON.stringify(event)));
    this.hooks = { onWake: cb.onWake, onJobs: cb.onJobs };
    // The person wrote: the process may start turns of its own again, and one under way is this turn's now.
    this.wakes = 0;
    this.pendingWake = null;
    this.muted = false;
    // Develop composer: a later turn on this process carries the commands the CLI named at its start.
    if (this.commands) cb.onEvent(commandsLine(this.commands));
    this.raw(claudeUserLine(turn));
    return this.handleOf(t);
  }

  get whenExited(): Promise<number> {
    return this.proc.exited;
  }

  close(): void {
    if (!this.alive) return;
    this.alive = false;
    try {
      quiet(this.proc.stdin.end());
    } catch {
      /* already closed */
    }
    setTimeout(() => this.kill(), 2_000).unref?.();
  }

  // ------------------------------------------------------------------ turn operations

  private handleOf(t: Turn): ChatHandle {
    return {
      kill: () => this.stop(t),
      steer: (input) => this.steer(t, input),
      respond: (id, decision, answers, scope) => this.respond(t, id, decision, answers, scope),
    };
  }

  private async steer(t: Turn, input: SteerInput): Promise<void> {
    if (this.current !== t || t.stopping || t.command || !this.alive) throw new Error("the turn has ended; send the message as a new one");
    t.steers++;
    this.raw(claudeUserLine(input));
  }

  private respond(t: Turn, id: string, decision: ApprovalDecision, answers?: QuestionAnswers, scope?: ApprovalScope): boolean {
    if (this.current !== t) return false;
    const questions = this.questionsOf.get(id);
    const given = questions && decision === "allow" ? questionAnswers(questions, answers) : null;
    const approval = this.approvals?.take(id, questions && !given ? "deny" : decision, given ?? undefined);
    if (!approval) return false;
    this.questionsOf.delete(id);
    const response = questions
      ? given
        ? { behavior: "allow", updatedInput: { ...(approval.input as object), answers: Object.fromEntries(questions.flatMap((q) => (given[q.id] ? [[q.question, given[q.id]!.join(", ")]] : []))) } }
        : { behavior: "deny", message: "The user skipped the question. Go on with your best judgement, or ask again in your reply." }
      : decision === "allow"
        ? { behavior: "allow", updatedInput: approval.input, ...(scope === "session" && approval.suggestions?.length ? { updatedPermissions: sessionPermissions(approval.suggestions) } : {}) }
        : { behavior: "deny", message: "The user declined this action." };
    this.write({ type: "control_response", response: { subtype: "success", request_id: id, response } });
    return true;
  }

  private stop(t: Turn): void {
    if (this.current !== t || t.stopping) return;
    t.stopping = true;
    for (const id of this.approvals?.ids() ?? []) this.respond(t, id, "deny");
    // A message still waiting in the CLI would start a turn nobody follows: end the process instead.
    if (t.steers > 0) return void this.kill();
    this.write({ type: "control_request", request_id: this.requestId(), request: { subtype: "interrupt" } });
    t.stopTimer = setTimeout(() => this.kill(), LIVE_STOP_GRACE_MS);
    t.stopTimer.unref?.();
  }

  // ------------------------------------------------------------------ the CLI's output

  private line(line: string): void {
    this.lastActive = Date.now();
    let ev: Event;
    try {
      ev = JSON.parse(line);
    } catch {
      this.current?.cb.onEvent(line);
      return;
    }
    if (ev.type === "control_request") return this.controlRequest(ev as { request_id: string; request?: { subtype?: string; tool_name?: string; input?: unknown; description?: string; decision_reason?: string } });
    if (ev.type === "control_cancel_request") {
      this.questionsOf.delete(String(ev.request_id));
      return void this.approvals?.take(String(ev.request_id), "cancelled");
    }
    if (ev.type === "control_response") return this.controlResponse(ev);
    if (ev.type === "assistant") this.toolCalls(ev);
    if (ev.type === "system") {
      this.shares.init(ev);
      this.track(ev);
    }
    const t = this.current;
    if (t) this.inTurn(t, line, ev);
    else this.between(line, ev);
  }

  /** The answer to a switch settles it; the one to `initialize` names the CLI's slash commands and skills: the turn under way carries them (Develop composer). */
  private controlResponse(ev: Event): void {
    const r = ev.response as { subtype?: string; request_id?: string; response?: unknown; error?: unknown } | undefined;
    const settle = this.asked.get(r?.request_id ?? "");
    if (settle) return settle(r?.subtype === "success" ? null : String(r?.error || "the runtime refused"));
    if (r?.request_id !== this.initId || r.subtype !== "success") return;
    this.commands = reportedCommands(r.response);
    if (this.commands) this.current?.cb.onEvent(commandsLine(this.commands));
  }

  private inTurn(t: Turn, line: string, ev: Event): void {
    if (typeof ev.session_id === "string") {
      this.sid = ev.session_id;
      // Again when it changes within the turn: a `/clear` added to it begins another session.
      if (t.told !== ev.session_id) {
        t.told = ev.session_id;
        t.cb.onSession?.(ev.session_id);
      }
    }
    if (ev.type === "user" && ev.isReplay) {
      // A background job's report the agent takes in mid-turn: shown as such, never as the person's message.
      if (fromNotice(ev)) return t.cb.onEvent(line);
      if (t.ownPending) t.ownPending = false;
      else {
        t.steers = Math.max(0, t.steers - 1);
        t.cb.onEvent(JSON.stringify({ type: "steer", text: replayText(ev) }));
      }
      return;
    }
    // Asked to compact, the CLI says that it could not in a status line only: its result is a success with nothing in it.
    if (ev.type === "system" && ev.subtype === "status" && typeof ev.compact_result === "string") {
      t.uncompacted = ev.compact_result === "failed" ? String(ev.compact_error ?? "").trim() : undefined;
    }
    if (ev.type === "result") {
      // A message added at the end of the turn starts the CLI's next one: the run goes on with it.
      if (t.steers > 0 && !t.stopping) {
        // Said apart from the run's end, or whoever takes only the last answer never sees this one.
        if (!ev.is_error && typeof ev.result === "string" && ev.result.trim()) t.cb.onEvent(JSON.stringify({ type: "answered", text: ev.result }));
        return;
      }
      // The CLI answered a background report before reading this turn's message: the turn goes on.
      if (t.ownPending && fromNotice(ev) && !t.stopping) return t.cb.onEvent(this.figured(line, ev));
      t.cb.onEvent(this.figured(line, ev));
      const error = t.stopping ? "stopped" : ev.is_error ? String(ev.result || ev.subtype || "the runtime reported an error") : t.uncompacted !== undefined && (t.command || !ev.result) ? compactionFailed(t.uncompacted) : null;
      return this.endTurn(error);
    }
    t.cb.onEvent(line);
  }

  /** A result line as it is handed on, with what its turn used and cost: what a line left out had spent counts with the next. */
  private figured(line: string, ev: Event): string {
    const own = this.shares.result(line, ev);
    return this.priced ? this.priced(own) : own;
  }

  /**
   * Between turns: a turn the CLI starts by itself. Its events are held until it says something
   * (a reply, a job's report), so a turn that only opens and closes (the CLI does that when two
   * reports arrive together) makes no run; then it goes to `onWake`.
   */
  private between(line: string, ev: Event): void {
    if (ev.type === "result") {
      this.pendingWake = null;
      this.muted = false;
      return;
    }
    // Between a switch and its turn, one under way is that turn's (`turn`).
    if (this.muted || this.switching) return;
    const opens = ev.type === "assistant" || ev.type === "stream_event" || ev.type === "user" || (ev.type === "system" && (ev.subtype === "init" || ev.subtype === "task_notification"));
    if (!this.pendingWake) {
      if (!opens) return; // the CLI's own bookkeeping after a turn (status, summaries, rate limits)
      this.pendingWake = [];
    }
    this.pendingWake.push([line, ev]);
    const says = ev.type === "assistant" || ev.type === "stream_event" || ev.type === "user" || (ev.type === "system" && ev.subtype === "task_notification");
    if (says) this.wake();
  }

  private wake(): void {
    const held = this.pendingWake ?? [];
    this.pendingWake = null;
    this.muted = true; // until a run takes the turn
    this.wakes++;
    if (this.wakes > this.maxWakes + 1 || !this.hooks.onWake) return;
    const t: Turn = { cb: { onEvent() {}, onFinish() {} }, ownPending: false, steers: 0, stopping: false };
    let cb: ChatCallbacks | null = null;
    try {
      cb = this.hooks.onWake(this.handleOf(t));
    } catch {
      cb = null;
    }
    if (!cb) return;
    if (this.wakes > this.maxWakes) {
      // Past the limit: one run says so; the turns after it run unseen until the person writes.
      cb.onEvent(JSON.stringify({ type: "notice", kind: "limit", text: `The agent answered ${this.maxWakes} background reports in a row; the next ones run without being shown until you send a message.` }));
      return cb.onFinish(null);
    }
    this.muted = false;
    t.cb = cb;
    this.current = t;
    this.approvals = new PendingApprovals((event) => cb.onEvent(JSON.stringify(event)));
    for (const [line, ev] of held) if (this.current === t) this.inTurn(t, line, ev);
  }

  private controlRequest(ev: { request_id: string; request?: { subtype?: string; tool_name?: string; input?: unknown; description?: string; decision_reason?: string; permission_suggestions?: unknown } }): void {
    const req = ev.request ?? {};
    if (req.subtype === "can_use_tool" && req.tool_name === "AskUserQuestion" && this.current && !this.current.stopping && this.approvals) {
      const questions = agentQuestions((req.input as { questions?: unknown } | undefined)?.questions);
      this.questionsOf.set(ev.request_id, questions);
      this.approvals.add(ev.request_id, { input: req.input, questions }, { tool: "AskUserQuestion", title: askedText(questions.map((q) => q.question).join("\n")), questions });
      return;
    }
    if (req.subtype === "can_use_tool" && this.current && !this.current.stopping && this.approvals) {
      // The CLI offers rules that would allow this kind of action from now on (`permission_suggestions`):
      // "Allow for this session" applies them to the session only (docs/develop.md#transcript).
      const suggestions = Array.isArray(req.permission_suggestions) ? req.permission_suggestions.filter((s): s is object => !!s && typeof s === "object") : [];
      this.approvals.add(ev.request_id, { input: req.input, ...(suggestions.length ? { suggestions } : {}) }, {
        tool: req.tool_name ?? "tool",
        title: approvalTitle(req.input),
        ...bodyOf(approvalBody(req.input)),
        ...(req.description || req.decision_reason ? { detail: askedText(String(req.description || req.decision_reason)) } : {}),
        input: req.input,
        ...(suggestions.length ? { scopes: ["session"] } : {}),
      });
      return;
    }
    if (req.subtype === "can_use_tool") {
      const message = this.current?.stopping
        ? "The person stopped this turn."
        : "Nobody is following this turn, so this action cannot be approved now. Go on without it, and say in your reply what waits for the person's approval.";
      this.write({ type: "control_response", response: { subtype: "success", request_id: ev.request_id, response: { behavior: "deny", message } } });
      return;
    }
    this.write({ type: "control_response", response: { subtype: "error", request_id: ev.request_id, error: `ai-space does not handle ${req.subtype ?? "this request"}` } });
  }

  private endTurn(error: string | null): void {
    const t = this.current;
    if (!t) return;
    clearTimeout(t.stopTimer);
    for (const id of this.approvals?.ids() ?? []) this.approvals?.take(id, "cancelled");
    this.questionsOf.clear();
    this.current = null;
    this.approvals = null;
    t.cb.onFinish(error);
  }

  private exited(code: number): void {
    this.alive = false;
    this.pendingWake = null;
    for (const settle of [...this.asked.values()]) settle("the runtime has exited");
    // The CLI's background jobs end with it.
    let ended = false;
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      job.status = "stopped";
      job.endedAt = Date.now();
      ended = true;
    }
    if (ended) this.publishJobs();
    if (!this.current) return;
    const stopping = this.current.stopping;
    this.endTurn(stopping ? "stopped" : (this.readError ?? (this.stderr.text().trim() || `runtime exited with ${code}`)).slice(-800));
  }

  // ------------------------------------------------------------------ background jobs

  private toolCalls(ev: Event): void {
    const content = (ev.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type !== "tool_use" || typeof b.id !== "string") continue;
      rememberCall(this.toolNames, b.id, String(b.name ?? ""));
    }
  }

  /** Keep the job list from the CLI's `system` events; tell the hooks when it changed. */
  private track(ev: Event): void {
    const now = Date.now();
    const id = typeof ev.task_id === "string" ? ev.task_id : "";
    let changed = false;
    if (ev.subtype === "task_started" && id) {
      const toolUseId = typeof ev.tool_use_id === "string" ? ev.tool_use_id : undefined;
      this.jobs.set(id, {
        id,
        kind: jobKind(toolUseId ? this.toolNames.get(toolUseId) : undefined, ev.task_type),
        description: String(ev.description ?? "").slice(0, 300),
        status: "running",
        startedAt: now,
        endedAt: null,
        ...(toolUseId ? { toolUseId } : {}),
      });
      changed = true;
    } else if ((ev.subtype === "task_updated" || ev.subtype === "task_notification") && id) {
      const job = this.jobs.get(id);
      const patch = (ev.subtype === "task_updated" ? ev.patch : ev) as { status?: unknown; end_time?: unknown; summary?: unknown } | undefined;
      const status = jobStatus(patch?.status);
      if (job && status && status !== job.status) {
        job.status = status;
        if (status !== "running") job.endedAt = typeof patch?.end_time === "number" ? patch.end_time : now;
        changed = true;
      }
      if (job && typeof patch?.summary === "string" && patch.summary !== job.summary) {
        job.summary = patch.summary.slice(0, 500);
        changed = true;
      }
    } else if (ev.subtype === "background_tasks_changed" && Array.isArray(ev.tasks)) {
      // The CLI's whole list of jobs still running.
      const running = new Map<string, { task_type?: unknown; description?: unknown }>();
      for (const t of ev.tasks) if (t && typeof t.task_id === "string") running.set(t.task_id, t);
      for (const job of this.jobs.values()) {
        if (job.status === "running" && !running.has(job.id)) {
          job.status = "completed";
          job.endedAt = now;
          changed = true;
        }
      }
      // A job this list names first: `task_started` follows at once and says what started it, so
      // the list goes out with that (a Monitor would read as a plain command until then).
      for (const [taskId, t] of running) {
        if (!this.jobs.has(taskId)) this.jobs.set(taskId, { id: taskId, kind: jobKind(undefined, t.task_type), description: String(t.description ?? "").slice(0, 300), status: "running", startedAt: now, endedAt: null });
      }
    }
    if (changed) this.publishJobs();
  }

  /** The last list told to the hooks, so the same list is not told twice (the CLI reports one end up to three ways). */
  private published = "";

  private publishJobs(): void {
    const ended = [...this.jobs.values()].filter((j) => j.status !== "running");
    for (const job of ended.slice(0, Math.max(0, ended.length - KEEP_ENDED_JOBS))) this.jobs.delete(job.id);
    const list = [...this.jobs.values()].map((j) => ({ ...j }));
    const text = JSON.stringify(list);
    if (text === this.published) return;
    this.published = text;
    try {
      this.hooks.onJobs?.(list);
    } catch {
      /* a listener's failure is not the process's */
    }
  }

  // ------------------------------------------------------------------ stdin

  private requestId(): string {
    return `space-${++this.serial}`;
  }

  private write(message: unknown): void {
    this.raw(JSON.stringify(message) + "\n");
  }

  private raw(text: string): void {
    if (!this.alive) return;
    try {
      // An asynchronous failure (EPIPE) kills too, so the exit still ends the turn with the error.
      for (const r of [this.proc.stdin.write(text), this.proc.stdin.flush()]) if (r instanceof Promise) r.catch(() => this.kill());
    } catch {
      this.kill();
    }
  }

  private kill(): void {
    this.alive = false;
    endProcess(this.proc);
  }
}

/** What started a job: the tool call's name when known, else the CLI's task type (a Monitor is a `local_bash` task too). */
export function jobKind(tool: string | undefined, taskType: unknown): BackgroundJob["kind"] {
  const name = (tool ?? "").replace(/^mcp__.*__/, "").toLowerCase();
  if (name === "monitor") return "monitor";
  if (name === "bash") return "bash";
  if (name === "task" || name === "agent") return "agent";
  if (typeof taskType === "string" && /bash|shell/.test(taskType)) return "bash";
  if (typeof taskType === "string" && /agent/.test(taskType)) return "agent";
  return "other";
}

function jobStatus(raw: unknown): BackgroundJob["status"] | undefined {
  if (typeof raw !== "string") return undefined;
  if (/^(running|pending|started)$/.test(raw)) return "running";
  if (/^(completed|success|succeeded|done)$/.test(raw)) return "completed";
  if (/^(failed|error)$/.test(raw)) return "failed";
  if (/^(killed|stopped|cancelled|canceled|interrupted|timeout|expired)$/.test(raw)) return "stopped";
  return undefined;
}

function replayText(ev: Record<string, unknown>): string {
  const content = (ev.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.flatMap((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? [String((c as { text?: unknown }).text ?? "")] : [])).join("\n");
  return "";
}

/** The CLI's suggested permission updates, each kept to this session (not written to a settings file). */
export function sessionPermissions(suggestions: object[]): object[] {
  return suggestions.map((s) => ({ ...s, destination: "session" }));
}
