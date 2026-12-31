import { type Fields, fieldsOrNull } from "../decode.ts";
import type { AgentEnd, AgentRun } from "./agents.ts";
import { AgentSession } from "./agent-session.ts";
import { compactAt, contextTokens } from "./compact.ts";
import type { Bill } from "./cost.ts";
import type { createFileMemory } from "./files.ts";
import { Fit } from "./fit.ts";
import { folderReminder, type Instructions } from "./instructions.ts";
import { type Incoming, type LoopEvent, type LoopHooks, type LoopOptions, type LoopPermissions, type LoopResult, reminder, runLoop, specsOf, zeroUsage } from "./loop.ts";
import type { Presence } from "./mail.ts";
import { contextWindow, maxOutput } from "./model.ts";
import { type InLine, jobReport, type Line, Lines, personAnswer } from "./protocol.ts";
import { changedOutside, type Reminders } from "./reminders.ts";
import { expandSkill, type Skill } from "./skills.ts";
import type { Access, Block, Effort, Jobs, JobView, Message, ModelClient, PermissionMode, PersonAnswer, Sandbox, Session, SessionStore, SpawnAgent, TextBlock, Todo, Tool, ToolContext, ToolOutcome } from "./types.ts";

/**
 * One conversation (docs/harness.md): it takes what the person says, runs turns on the loop, and says in the
 * protocol's lines what happens. A turn is begun by a message of the person's, or, when none is waiting, by a
 * job's report or another session's mail. While one runs, what comes in is read before its next model call;
 * what is left when it ends begins the next.
 */

/** What changes while the conversation goes on; shared with the parts that read it (permissions, the spawner). */
export type EngineState = {
  model: string;
  effort: Effort | undefined;
  mode: PermissionMode;
  /** The mode plan mode was entered from. */
  before?: PermissionMode;
};

type Files = ReturnType<typeof createFileMemory>;
export type EnginePermissions = LoopPermissions & { suggest(tool: string, input: unknown, access: Access): string[]; allowForSession(rules: string[]): void };
/** `prompt` is Claude Code's UserPromptSubmit. */
export type EngineHooks = LoopHooks & { prompt?(text: string, signal: AbortSignal): Promise<{ block?: string; context?: string }> };

/** What belongs to one session; `/clear` opens another. */
export type Conversation = {
  session: Session;
  presence: Presence;
  reminders: Reminders;
  instructions: Instructions;
  hooks: EngineHooks;
  files: Files;
  /** The system prompt for the tools and the model of now; the same words as long as those are the same. */
  system(): Promise<string[]>;
  /** What the prompt does not say yet: MCP servers that came later. */
  news(): string[];
};

export type EngineParts = {
  client: ModelClient;
  store: SessionStore;
  state: EngineState;
  bill: Bill;
  home: string;
  cwd: string;
  dirs: string[];
  env: Record<string, string | undefined>;
  version: string;
  conversation: Conversation;
  /** Another conversation in the same place, for `/clear`. */
  fresh(): Promise<Conversation>;
  /** The instructions again, so that those of folders are told again after a summary took them away. */
  instructions(): Promise<Instructions>;
  /** Settles when the tools of the MCP servers are there, or will not be. */
  ready(): Promise<void>;
  tools(): Tool[];
  mcp(): { name: string; status: string; /** Why it is not there. */ error?: string }[];
  skills(): Promise<Skill[]>;
  agentKinds(): string[];
  permissions: EnginePermissions;
  /** For an agent that works in another place. */
  permissionsIn(cwd: string, dirs: string[]): LoopPermissions;
  /** Allows only what changes nothing. */
  readOnly: LoopPermissions;
  newFiles(): Files;
  jobs: Jobs;
  sandbox: Sandbox;
  spawnAgent(agent: SpawnAgent, ctx: ToolContext): Promise<ToolOutcome>;
  /** Somebody answers `can_use_tool`. */
  asks: boolean;
  maxTurns?: number;
  /** `--include-partial-messages`, `--replay-user-messages`. */
  partial: boolean;
  replays: boolean;
  out(line: Line): void;
};

type Context = Omit<ToolContext, "toolUseId" | "signal">;
/** `raw`: the content as it came, to be said back. */
export type Said = { raw: unknown; content: Block[] };
/** What ended the last turn, for the exit code and the one-shot output. */
export type TurnEnd = { ok: boolean; text: string };

/** The harness's own commands, as the `initialize` answer lists them; the skills come after them. */
const COMMANDS = [
  { name: "compact", description: "Replace the conversation so far by a summary and go on from it", argumentHint: "[what the summary must keep]" },
  { name: "status", description: "Show the model, the context used, tokens, cost, permission mode, jobs and steps", argumentHint: "" },
  { name: "btw", description: "Ask a side question, also while the agent works; the conversation does not see it", argumentHint: "<question>" },
  { name: "clear", description: "Start a new conversation in the same place", argumentHint: "" },
];
type Command = { name: "compact" | "status" | "btw" | "clear"; args: string };
const COMMAND_RE = /^\/(compact|status|btw|clear)(?:\s+([\s\S]*))?$/;

const ASIDE_TURNS = 10;
/** What a side question may use; the model still sees every tool, for its vendor's cache matches from the start of the request. */
const ASIDE_TOOLS = new Set(["Read", "Glob", "Grep", "Bash", "WebFetch", "Skill"]);
/** The rules see only a folder written to; the person says yes to more than that (tools/sessions.ts). */
const STARTS = "it starts another session, which works on by itself and may change files in its folder without asking you";
const HANDED_OVER = "Background commands started before this conversation are still running";
const CLOSED = "Nobody can answer any more: the person's side has closed. Go on without this call, and say in your answer what was left out.";
const NOBODY = "Nobody can be asked now: the conversation waits for the person. Go on without this call, and say in your report what was left out.";

export class Engine {
  private conv: Conversation;
  private fit: Fit;
  private readonly lines: Lines;
  private readonly client: ModelClient;
  private readonly queue: Said[] = [];
  /** Taken from the queue and not said back yet. A client counts on one line for each message (claude-live.ts `steers`). */
  private readonly taken = new Set<Said>();
  private readonly reports: { job: JobView; text: string }[] = [];
  private mail = false;
  /** What the agent must be told of work begun before this conversation. Said once, with the first turn. */
  private news: string | undefined;
  /** Whether work of an earlier process may be lost and the agent has not been told. */
  private resumed = true;
  private running: { stop: AbortController; done: Promise<void> } | null = null;
  private readonly cards = new Map<string, (answer: PersonAnswer) => void>();
  private serial = 0;
  private denials: { tool: string; toolUseId: string; input: unknown }[] = [];
  /** Files read or written since the last model call: their folders may have instructions. */
  private readonly touched: string[] = [];
  /** Calls that wrote files since the last model call. */
  private writes = 0;
  private readonly asides = new Set<AbortController>();
  /** Side questions asked while the turn runs, still without an answer. */
  private besides: Promise<void>[] = [];
  private readonly agents = new WeakMap<Message[], { session: AgentSession; fit: Fit; files: Files }>();
  private readonly waiting: (() => void)[] = [];
  private asks: boolean;
  private closed = false;
  private turns = 0;
  private startedAt = 0;
  private apiMs = 0;
  last: TurnEnd | null = null;

  constructor(private readonly p: EngineParts) {
    this.asks = p.asks;
    this.lines = new Lines(() => this.conv.session.head.id);
    // Every answer passes here: subagents', side questions', summaries'. So nothing is missing on the bill.
    this.client = {
      answer: async (request, onEvent) => {
        const from = performance.now();
        try {
          const answer = await p.client.answer(request, onEvent);
          p.bill.add(answer.model, answer.usage);
          return answer;
        } finally {
          this.apiMs += performance.now() - from;
        }
      },
    };
    this.conv = p.conversation;
    this.fit = this.fitOf(this.conv.session, () => p.state.model, () => this.todos());
    this.conv.presence.onMail(() => this.mailCame());
  }

  get sessionId(): string {
    return this.conv.session.head.id;
  }

  // ------------------------------------------------------------------ what comes in

  /** A message of the person's: a turn of its own, or added to the one that runs. */
  say(said: Said): void {
    const command = commandOf(said);
    if (this.running && (command?.name === "btw" || command?.name === "status")) {
      if (this.p.replays) this.p.out(this.lines.replay(said.raw));
      if (command.name === "btw") this.besides.push(this.asideLines(command.args));
      else this.p.out(this.lines.aside({ id: crypto.randomUUID(), question: "/status", status: "answered", text: this.status() }));
      return;
    }
    this.queue.push(said);
    this.pump();
  }

  jobChanged(job: JobView, jobs: JobView[]): void {
    const { out } = this.p;
    if (this.closed) return;
    if (job.status === "running") {
      out(this.lines.jobsChanged(jobs));
      out(this.lines.jobStarted(job));
    } else {
      out(this.lines.jobUpdated(job));
      out(this.lines.jobsChanged(jobs));
      this.settled();
    }
  }

  jobReported(job: JobView, report: string): void {
    this.reports.push({ job, text: jobReport(job, report) });
    this.pump();
  }

  private mailCame(): void {
    this.mail = true;
    this.pump();
  }

  retried(r: { attempt: number; maxRetries: number; delayMs: number; status: number | null; message: string }): void {
    // Between turns the line would open one that never ends (claude-live.ts `between`).
    if (this.running) this.p.out(this.lines.retry({ ...r, error: r.message }));
  }

  /** The client's answer to a card. */
  answer(line: Extract<InLine, { type: "control_response" }>): void {
    this.cards.get(line.id)?.(personAnswer(line));
  }

  async control(line: Extract<InLine, { type: "control_request" }>): Promise<void> {
    const { out } = this.p;
    const { request } = line;
    const done = (response?: Record<string, unknown>) => out(this.lines.done(line.id, response));
    try {
      switch (line.subtype) {
        case "initialize":
          return done({ commands: await this.commands(), output_style: "default", available_output_styles: ["default"], models: [] });
        case "interrupt":
          this.interrupt();
          return done();
        case "set_model":
          if (typeof request.model !== "string" || !request.model.trim()) throw new Error("set_model needs a model");
          this.p.state.model = modelNamed(request.model.trim(), this.p.env) ?? request.model.trim();
          return done();
        case "set_permission_mode":
          this.setMode(modeOf(request.mode));
          return done();
        case "apply_flag_settings": {
          const settings = fieldsOrNull(request.settings);
          if (settings && "effortLevel" in settings) this.p.state.effort = effortOf(settings.effortLevel);
          return done();
        }
        case "status":
          return done({ ...this.figures(), text: this.status() });
        case "side_question": {
          if (typeof request.question !== "string") throw new Error("side_question needs a question");
          const r = await this.aside(request.question);
          return r.ok ? done({ answer: r.text }) : out(this.lines.refused(line.id, r.error));
        }
        default:
          return out(this.lines.refused(line.id, `the Space harness does not know the request ${line.subtype || "without a subtype"}`));
      }
    } catch (e) {
      out(this.lines.refused(line.id, wordsOfError(e)));
    }
  }

  setMode(mode: PermissionMode): void {
    const { state } = this.p;
    if (mode === state.mode) return;
    if (mode === "plan") state.before = state.mode;
    state.mode = mode;
    this.p.out(this.lines.permissionMode(mode));
  }

  /** Ends the running turn; what waits in the queue begins the next. */
  interrupt(): void {
    this.running?.stop.abort();
  }

  // ------------------------------------------------------------------ turns

  private pump(): void {
    if (this.running || this.closed) return;
    const said = this.take();
    if (!said && !this.reports.length && !this.mail) return this.settled();
    const stop = new AbortController();
    this.startedAt = performance.now();
    this.apiMs = 0;
    this.denials = [];
    this.besides = [];
    this.conv.presence.state("busy");
    // A tick later, so that `running` is set for everything the turn does.
    const done = Promise.resolve()
      .then(() => (said ? this.personTurn(said, stop.signal) : this.wakeTurn(stop.signal)))
      // A fault of the harness itself (a full disk): the turn must still end for whoever waits for it.
      .catch((e: unknown) => this.end({ reason: "error", error: wordsOfError(e) }))
      .finally(() => {
        this.running = null;
        if (this.closed) return;
        // With a message waiting the person's side goes on with the run, and the card stays with them.
        if (stop.signal.aborted || !this.queue.length) this.takeBackCards();
        this.conv.presence.state("idle");
        this.pump();
      });
    this.running = { stop, done };
  }

  private take(): Said | undefined {
    const said = this.queue.shift();
    if (said) this.taken.add(said);
    return said;
  }

  /** `uuid`: the session's entry; none for a message that is not kept. */
  private sayBack(said: Said, uuid?: string): void {
    if (this.taken.delete(said) && this.p.replays) this.p.out(this.lines.replay(said.raw, uuid));
  }

  /** A message a hook keeps from the model: not in the conversation either, or the model would read it with the next one. */
  private heldBack(said: Said, why: string): string {
    const words = `A hook of this project did not let the message through: ${why}`;
    this.sayBack(said);
    this.p.out(this.lines.own(words));
    return words;
  }

  private async personTurn(said: Said, signal: AbortSignal): Promise<void> {
    const command = commandOf(said);
    if (command?.name === "clear") await this.clear();
    await this.begin(signal);
    if (command) {
      this.sayBack(said);
      return this.commandTurn(command, signal);
    }
    if (!said.content.length) return this.end({ reason: "error", error: "The message is empty." });
    const text = wordsOf(said.content);
    const hook = await this.conv.hooks.prompt?.(text, signal);
    if (hook?.block) return this.end({ reason: "done", text: this.heldBack(said, hook.block) });
    if (hook && signal.aborted) {
      // The hook was stopped with the turn and has not judged the message; kept, it would go to the model with the next one.
      this.sayBack(said);
      this.p.out(this.lines.own("The message was stopped before a hook of this project had judged it, so the agent does not get it."));
      this.p.out(this.lines.interrupted());
      return this.end({ reason: "aborted" });
    }
    const skill = await this.skillIn(text);
    const entry = this.conv.session.append({ type: "message", message: { role: "user", content: said.content } });
    this.sayBack(said, entry.uuid);
    this.tellNews();
    if (skill) this.meta(reminder(skill));
    if (hook?.context) this.meta(reminder(hook.context));
    await this.work(signal);
  }

  /** The agent goes on by itself: jobs have reported, or another session wrote. What came together is one turn. */
  private async wakeTurn(signal: AbortSignal): Promise<void> {
    const reports = this.reports.splice(0);
    const mails = this.takeMail();
    if (!reports.length && !mails.length) return;
    await this.begin(signal);
    this.tellNews();
    for (const { job, text } of reports) {
      this.meta({ type: "text", text });
      this.p.out(this.lines.jobEnded(job));
    }
    for (const text of mails) this.p.out(this.lines.notice(text, this.meta({ type: "text", text })));
    await this.work(signal, "task-notification");
  }

  private takeMail(): string[] {
    this.mail = false;
    return this.conv.presence.take().map(mailNotice);
  }

  private meta(block: TextBlock): string {
    return this.conv.session.append({ type: "message", meta: true, message: { role: "user", content: [block] } }).uuid;
  }

  private tellNews(): void {
    // Another process that still runs the conversation reports there; what is lost shows once it is gone.
    if (this.resumed && !this.conv.presence.shared()) {
      this.resumed = false;
      this.news = lostJobs(this.conv.session, this.p.jobs.list());
    }
    if (this.news) this.meta(reminder(this.news));
    this.news = undefined;
  }

  private async skillIn(text: string): Promise<string | undefined> {
    return /^\s*\//.test(text) ? (await expandSkill(await this.p.skills(), text))?.text : undefined;
  }

  private async begin(signal: AbortSignal): Promise<void> {
    const { p } = this;
    // A stop must not wait for a slow server.
    await Promise.race([p.ready(), aborted(signal)]);
    this.conv.session.reread?.();
    this.conv.reminders.turn();
    p.out(
      this.lines.init({
        cwd: p.cwd,
        model: p.state.model,
        mode: p.state.mode,
        tools: p.tools().map((t) => t.name),
        mcp: p.mcp(),
        commands: (await this.commands()).map((c) => c.name),
        skills: (await p.skills()).map((s) => s.name),
        agents: p.agentKinds(),
        version: p.version,
      }),
    );
  }

  private async work(signal: AbortSignal, origin?: "task-notification"): Promise<void> {
    this.turns++;
    const r = await runLoop(this.loop(signal));
    // Its answer belongs to the turn's run: behind the result nobody would see it.
    if (this.besides.length) await Promise.race([Promise.all(this.besides), aborted(signal)]);
    if (r.reason === "aborted") this.p.out(this.lines.interrupted());
    this.end(r, origin);
  }

  private end(r: Partial<LoopResult> & Pick<LoopResult, "reason">, origin?: "task-notification"): void {
    const ok = r.reason === "done";
    const text = r.reason === "aborted" ? "" : (r.error ?? r.text ?? "");
    this.last = { ok, text };
    // Ended over a message before it was in the conversation (a full disk).
    for (const said of this.taken) this.sayBack(said);
    // The client has the id now and may resume it, also after a turn that kept nothing (`/clear`, a message a hook held back).
    try {
      this.conv.session.save?.();
    } catch {
      /* the first entry tries again, and says why it cannot */
    }
    this.p.out(
      this.lines.result({
        subtype: ok ? "success" : r.reason === "max_turns" ? "error_max_turns" : "error_during_execution",
        text,
        ms: performance.now() - this.startedAt,
        apiMs: this.apiMs,
        turns: r.turns ?? 0,
        stopReason: r.stopReason ?? null,
        usage: r.usage ?? zeroUsage(),
        totals: this.p.bill.totals(),
        denials: this.denials,
        ...(origin ? { origin } : {}),
      }),
    );
    // The session that started this one waits for its last word: not while more is to come.
    if (!this.queue.length && !this.reports.length && !this.agentsRun()) this.conv.presence.report({ ok, text: r.error && r.text ? `${r.error}\n\n${r.text}` : text || (r.reason === "aborted" ? "It was stopped." : "") });
  }

  /** Agents in the background: their reports come and wake the conversation. */
  agentsRun(): boolean {
    return this.p.jobs.list().some((j) => j.status === "running" && j.kind === "agent");
  }

  jobsRun(): boolean {
    return this.p.jobs.list().some((j) => j.status === "running");
  }

  // ------------------------------------------------------------------ the loop's options

  /** What a tool sees of the conversation's own agent. */
  private context(): Context {
    const { p, conv } = this;
    return {
      sessionId: conv.session.head.id,
      cwd: p.cwd,
      dirs: p.dirs,
      home: p.home,
      env: p.env,
      mode: () => p.state.mode,
      setMode: (mode) => this.setMode(mode),
      modeBeforePlan: () => p.state.before ?? "default",
      files: conv.files,
      window: () => contextWindow(p.state.model, p.env),
      jobs: p.jobs,
      sandbox: p.sandbox,
      todos: { get: () => this.todos(), set: (todos) => void conv.session.append({ type: "todos", todos }) },
      spawnAgent: async () => ({ content: "No agent can be started here.", isError: true }),
      ask: (system, prompt) => this.small(system, prompt),
    };
  }

  /** The context with a `spawnAgent` that hands on this very agent. */
  private spawning(context: Context, signal: AbortSignal): Context {
    const own: Context = { ...context, spawnAgent: (agent) => this.p.spawnAgent(agent, { ...own, signal, toolUseId: agent.toolUseId ?? "" }) };
    return own;
  }

  private todos(): Todo[] {
    const last = this.conv.session.entries().findLast((e) => e.type === "todos");
    return last?.type === "todos" ? last.todos : [];
  }

  /** One small answer without tools (a page's summary); not in the conversation. */
  private async small(system: string, prompt: string): Promise<string> {
    const { env, state } = this.p;
    const signal = AbortSignal.any([AbortSignal.timeout(120_000), ...(this.running ? [this.running.stop.signal] : [])]);
    const answer = await this.client.answer({ model: state.model, system: [system], messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], tools: [], maxTokens: Math.min(8_000, maxOutput(state.model, env)), effort: "low", signal });
    return wordsOf(answer.content);
  }

  private fitOf(session: Session, model: () => string, todos: () => Todo[]): Fit {
    return new Fit(session, { client: this.client, env: this.p.env, model, effort: () => this.p.state.effort, todos });
  }

  private loop(signal: AbortSignal): LoopOptions {
    const { p, conv } = this;
    const read = new Map<Incoming, Said>();
    return {
      ...this.common(() => p.state.model),
      system: conv.system,
      tools: p.tools,
      session: conv.session,
      context: this.spawning(this.context(), signal),
      signal,
      permissions: p.permissions,
      ...(this.asks ? { ask: (r, stop) => this.card(r, stop) } : {}),
      hooks: conv.hooks,
      incoming: () => this.incoming(read, signal),
      // An agent in the background may be at one of the steps; its report begins the next turn.
      unfinished: (reply) => (this.agentsRun() ? undefined : conv.reminders.unfinished(this.todos(), reply, p.state.mode)),
      compaction: this.fit,
      ran: (_tool, access) => {
        if (access.kind === "read" || access.kind === "write") this.touched.push(...access.paths);
        if (access.kind === "write") this.writes++;
      },
      ...(p.maxTurns !== undefined ? { maxTurns: p.maxTurns } : {}),
      emit: (e) => {
        if (e.type === "compacted") return this.compacted(e);
        if (e.type !== "incoming") return this.tell(e);
        const said = read.get(e.incoming);
        if (said) this.sayBack(said, e.uuid);
        if (e.incoming.kind === "job" || e.incoming.kind === "mail") p.out(this.lines.notice(wordsOf(e.incoming.content), e.uuid));
      },
    };
  }

  private common(model: () => string): Pick<LoopOptions, "client" | "model" | "effort" | "maxTokens"> {
    return { client: this.client, model, effort: () => this.p.state.effort, maxTokens: () => maxOutput(model(), this.p.env) };
  }

  private tell(e: LoopEvent, parent: string | null = null): void {
    if (e.type === "stream" && (!this.p.partial || parent)) return;
    const line = this.lines.event(e, parent);
    if (line) this.p.out(line);
  }

  private async compacted(e: Extract<LoopEvent, { type: "compacted" }>): Promise<void> {
    const { conv } = this;
    this.p.out(this.lines.compactDone());
    this.tell(e);
    conv.reminders.compacted();
    conv.instructions = await this.p.instructions().catch(() => conv.instructions);
  }

  /** What is read before the next model call. */
  private async incoming(read: Map<Incoming, Said>, signal: AbortSignal): Promise<Incoming[]> {
    const { p, conv } = this;
    const out: Incoming[] = [];
    const remind = (text: string | undefined) => void (text && out.push({ kind: "reminder", content: [reminder(text)] }));
    // A command waits for the turn's end, and what was said after it waits behind it.
    while (this.queue.length && !commandOf(this.queue[0]!)) {
      const said = this.take()!;
      if (!said.content.length) {
        this.sayBack(said);
        continue;
      }
      const text = wordsOf(said.content);
      const hook = await conv.hooks.prompt?.(text, signal);
      // The hook was stopped with the turn and has not judged it: the next turn asks again.
      if (signal.aborted) {
        this.taken.delete(said);
        this.queue.unshift(said);
        break;
      }
      if (hook?.block) {
        this.heldBack(said, hook.block);
        continue;
      }
      const incoming: Incoming = { kind: "person", content: said.content };
      read.set(incoming, said);
      out.push(incoming);
      remind(await this.skillIn(text));
      remind(hook?.context);
    }
    for (const { text } of this.reports.splice(0)) out.push({ kind: "job", content: [{ type: "text", text }] });
    for (const text of this.takeMail()) out.push({ kind: "mail", content: [{ type: "text", text }] });
    remind(folderReminder(await conv.instructions.touch(this.touched.splice(0))));
    const changed = await changedOutside(conv.files, conv.files.all().map(([path]) => path));
    const used = contextTokens(conv.session, await conv.system(), specsOf(p.tools())) / compactAt(p.state.model, p.env);
    for (const text of conv.news()) remind(text);
    for (const text of conv.reminders.next({ mode: p.state.mode, todos: this.todos(), used, changed, writes: this.writes })) remind(text);
    this.writes = 0;
    return out;
  }

  // ------------------------------------------------------------------ cards

  /** Asks the person and waits; a stop, the end of the turn, or a client that went away takes the card back. */
  private card(r: { tool: string; input: unknown; access: Access; toolUseId: string; reason: string; routine?: true }, signal: AbortSignal, agent?: string): Promise<PersonAnswer> {
    if (!this.asks) return Promise.resolve({ behavior: "deny", message: CLOSED });
    const id = `perm-${++this.serial}`;
    return new Promise((resolve) => {
      const settle = (answer: PersonAnswer) => {
        if (!this.cards.delete(id)) return;
        signal.removeEventListener("abort", stopped);
        if (answer.behavior === "deny") this.denials.push({ tool: r.tool, toolUseId: r.toolUseId, input: r.input });
        else if (answer.rules?.length) this.p.permissions.allowForSession(answer.rules);
        resolve(answer);
      };
      const stopped = () => {
        this.p.out(this.lines.cancel(id));
        settle({ behavior: "deny", message: "The person stopped the turn before answering." });
      };
      this.cards.set(id, settle);
      signal.addEventListener("abort", stopped, { once: true });
      this.p.out(this.lines.canUseTool(id, { ...r, ...(r.tool === "StartSession" ? { reason: STARTS } : {}), rules: this.p.permissions.suggest(r.tool, r.input, r.access), ...(agent ? { agent } : {}) }));
      if (signal.aborted) stopped();
    });
  }

  /** Nothing comes from the person any more. */
  closeInput(): void {
    this.asks = false;
    this.conv.presence.closing();
    for (const settle of [...this.cards.values()]) settle({ behavior: "deny", message: CLOSED });
  }

  /** Cards of agents in the background still open when the turn has ended: nobody answers them any more. */
  private takeBackCards(): void {
    for (const [id, settle] of [...this.cards]) {
      this.p.out(this.lines.cancel(id));
      settle({ behavior: "deny", message: NOBODY });
    }
  }

  // ------------------------------------------------------------------ subagents

  /** One run of a subagent (agents.ts), its lines under the call that started it. */
  async runAgent(a: AgentRun): Promise<AgentEnd> {
    const { p } = this;
    const model = () => modelNamed(a.model, p.env) ?? p.state.model;
    let own = this.agents.get(a.messages);
    if (own) own.session.sync();
    else {
      const session = new AgentSession(p.store, p.cwd, a.messages);
      own = { session, fit: this.fitOf(session, model, () => session.todos), files: p.newFiles() };
      this.agents.set(a.messages, own);
    }
    const { session, fit, files } = own;
    const { stop: _, prompt: __, ...hooks } = this.conv.hooks;
    const r = await runLoop({
      ...this.common(model),
      system: () => a.system,
      tools: () => a.tools,
      session,
      context: this.spawning({ ...this.context(), agent: a.agent, cwd: a.cwd, dirs: a.dirs, setMode: () => {}, files, window: () => contextWindow(model(), p.env), todos: { get: () => session.todos, set: (todos) => void session.append({ type: "todos", todos }) } }, a.signal),
      signal: a.signal,
      permissions: a.cwd === p.cwd ? p.permissions : p.permissionsIn(a.cwd, a.dirs),
      // Between turns nobody follows the conversation, and a card would hang.
      ...(this.asks ? { ask: (request, stop) => (this.running ? this.card(request, stop, a.agent.name) : Promise.resolve({ behavior: "deny", message: NOBODY })) } : {}),
      hooks,
      incoming: () => a.inbox().map((text): Incoming => ({ kind: "mail", content: [{ type: "text", text }] })),
      compaction: fit,
      maxTurns: a.maxTurns,
      emit: (e) => {
        // Between turns an agent's line would open one that never ends (claude-live.ts `between`).
        if (this.running && a.toolUseId && (e.type === "assistant" || e.type === "result")) this.tell(e, a.toolUseId);
      },
    });
    return { text: r.text, stop: r.reason === "stuck" ? "error" : r.reason, ...(r.error ? { error: r.error } : {}), usage: r.usage, toolCalls: r.toolCalls };
  }

  // ------------------------------------------------------------------ commands

  private async commands(): Promise<{ name: string; description: string; argumentHint: string }[]> {
    const own = new Set(COMMANDS.map((c) => c.name));
    const skills = (await this.p.skills()).filter((s) => s.person && !own.has(s.name));
    return [...COMMANDS, ...skills.map((s) => ({ name: s.name, description: s.description, argumentHint: s.argumentHint ?? "" }))];
  }

  private async clear(): Promise<void> {
    this.conv.presence.close();
    this.conv = await this.p.fresh();
    this.fit = this.fitOf(this.conv.session, () => this.p.state.model, () => this.todos());
    this.conv.presence.onMail(() => this.mailCame());
    this.conv.presence.state("busy");
    this.touched.length = 0;
    this.writes = 0;
    this.news = undefined;
    this.resumed = false;
  }

  /**
   * After `/clear`: agents and swarms of the old conversation are stopped, for nobody would know what their reports
   * and questions are about. Its background commands go on, a dev server mostly, and report to the new one.
   */
  private leave(): string {
    const { jobs } = this.p;
    const running = jobs.list().filter((j) => j.status === "running");
    const agents = running.filter((j) => j.kind === "agent"), commands = running.filter((j) => j.kind !== "agent");
    for (const j of agents) jobs.stop(j.id);
    this.reports.splice(0, this.reports.length, ...this.reports.filter((r) => r.job.kind !== "agent"));
    const name = (j: JobView) => `${j.description.replace(/\s+/g, " ")} (${j.id})`;
    const named = (list: JobView[]) => list.map(name).join("; ");
    if (commands.length) this.news = `${HANDED_OVER}:\n${commands.map((j) => `- ${name(j)}`).join("\n")}\nBashOutput shows what one wrote, KillShell stops it, and you are told when it ends.`;
    return [agents.length ? `Stopped with the old conversation: ${named(agents)}.` : "", commands.length ? `Still running: ${named(commands)}.` : ""].filter(Boolean).join("\n");
  }

  private async commandTurn(c: Command, signal: AbortSignal): Promise<void> {
    if (c.name === "clear") {
      const words = this.leave();
      if (words) this.p.out(this.lines.own(words));
      return this.end({ reason: "done", text: words });
    }
    if (c.name === "compact") {
      const error = await this.compact(c.args, signal);
      return this.end(error === null ? { reason: "done" } : { reason: signal.aborted ? "aborted" : "error", error });
    }
    const r = c.name === "status" ? { ok: true as const, text: this.status() } : await this.aside(c.args, signal);
    if (!r.ok) return this.end({ reason: signal.aborted ? "aborted" : "error", error: r.error });
    this.p.out(this.lines.own(r.text));
    this.end({ reason: "done", text: r.text });
  }

  /** `/compact`; answers why it could not be done. */
  private async compact(focus: string, signal: AbortSignal): Promise<string | null> {
    this.tell({ type: "compacting" });
    try {
      const { preTokens } = await this.fit.run(await this.conv.system(), specsOf(this.p.tools()), signal, { trigger: "manual", focus });
      await this.compacted({ type: "compacted", trigger: "manual", preTokens });
      return null;
    } catch (e) {
      const error = signal.aborted ? "stopped" : wordsOfError(e);
      this.tell({ type: "compact_failed", error });
      return error;
    }
  }

  /** `/btw` while a turn runs: lines of its own, not the turn's. */
  private async asideLines(question: string): Promise<void> {
    const id = crypto.randomUUID();
    this.p.out(this.lines.aside({ id, question, status: "started" }));
    const r = await this.aside(question);
    this.p.out(this.lines.aside({ id, question, ...(r.ok ? { status: "answered", text: r.text } : { status: "failed", error: r.error }) }));
  }

  /** A side question: answered from a copy of the conversation that is thrown away, reading only. */
  async aside(question: string, turn?: AbortSignal): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const { p, conv } = this;
    if (!question.trim()) return { ok: false, error: "Write the question behind /btw." };
    const stop = new AbortController();
    this.asides.add(stop);
    try {
      await p.ready();
      const session = p.store.fork(conv.session, { keep: false });
      const atWork = this.running && !turn;
      const about = `The person asks a side question. You are a copy of the agent, made only to answer it: nothing you say or do here reaches the conversation. ${atWork ? "The agent itself is at work right now, so its last calls may have no result yet. " : ""}Do not go on with its task. You can only read. Answer from what the conversation says when that is enough, look something up only when it is not, and answer in one short message in the person's language.`;
      session.append({ type: "message", message: { role: "user", content: [reminder(about), { type: "text", text: question.trim() }] } });
      const todos = this.todos();
      const refuse = (reason: string) => ({ decision: "deny" as const, reason });
      const r = await runLoop({
        ...this.common(() => p.state.model),
        system: conv.system,
        tools: p.tools,
        session,
        context: { ...this.context(), mode: () => "plan", setMode: () => {}, todos: { get: () => todos, set: () => {} }, files: p.newFiles() },
        signal: turn ? AbortSignal.any([turn, stop.signal]) : stop.signal,
        permissions: {
          hides: p.readOnly.hides,
          async decide(tool, input, access) {
            if (!ASIDE_TOOLS.has(tool)) return refuse(`${tool} is not for a side question. Read if you must, then answer.`);
            const v = await p.readOnly.decide(tool, input, access);
            return v.decision === "allow" ? v : refuse("A side question may only read. Answer with what you have.");
          },
        },
        compaction: this.fitOf(session, () => p.state.model, () => todos),
        maxTurns: ASIDE_TURNS,
      });
      if (r.reason === "done" || (r.reason === "max_turns" && r.text)) return { ok: true, text: r.text };
      return { ok: false, error: r.reason === "aborted" ? "stopped" : (r.error ?? "The question was not answered.") };
    } catch (e) {
      return { ok: false, error: wordsOfError(e) };
    } finally {
      this.asides.delete(stop);
      this.settled();
    }
  }

  // ------------------------------------------------------------------ status

  /** The figures of `/status`; `context.tokens` partly an estimate until the model has counted. */
  figures() {
    const { p, conv } = this;
    const { state, bill } = p;
    return {
      session_id: this.sessionId,
      cwd: p.cwd,
      model: state.model,
      effort: state.effort ?? null,
      permission_mode: state.mode,
      sandbox: state.mode === "bypassPermissions" ? "none" : p.sandbox.kind,
      busy: this.running !== null,
      context: { tokens: conv.session.entries().length ? contextTokens(conv.session, [], specsOf(p.tools())) : 0, window: contextWindow(state.model, p.env) },
      usage: { ...bill.usage },
      cost_usd: bill.costUsd ?? null,
      turns: this.turns,
      jobs: p.jobs.list().flatMap((j) => (j.status === "running" ? [{ id: j.id, kind: j.kind, description: j.description, started_at: new Date(j.startedAt).toISOString() }] : [])),
      todos: this.todos(),
      mcp_servers: p.mcp(),
    };
  }

  /** `/status`, for a person to read. */
  status(): string {
    const f = this.figures();
    const n = (x: number) => x.toLocaleString("en-US");
    const { usage: u, context, todos } = f;
    const now = todos.find((t) => t.status === "in_progress");
    return [
      `**Model**: ${f.model}${f.effort ? `, effort ${f.effort}` : ""}`,
      `**Context**: ${n(context.tokens)} of ${n(context.window)} tokens (${Math.round((context.tokens / context.window) * 100)}%)`,
      `**Tokens of this process**: ${n(u.input_tokens + u.cache_creation_input_tokens)} read, ${n(u.cache_read_input_tokens)} from the cache, ${n(u.output_tokens)} written`,
      `**Cost**: ${f.cost_usd === null ? "not known, a model it used has no listed price" : `$${f.cost_usd.toFixed(4)} at list price`}`,
      `**Permission mode**: ${f.permission_mode}`,
      `**Sandbox**: ${f.sandbox}`,
      `**Background jobs**: ${f.jobs.length ? f.jobs.map((j) => `${j.description} (${j.id})`).join("; ") : "none"}`,
      `**Steps**: ${todos.length ? `${todos.filter((t) => t.status === "completed").length} of ${todos.length} done${now ? `, now: ${now.content}` : ""}` : "no list"}`,
      ...(f.mcp_servers.length ? [`**MCP servers**: ${f.mcp_servers.map((s) => `${s.name} (${s.status}${s.error ? `: ${s.error}` : ""})`).join(", ")}`] : []),
      `**Session**: ${f.session_id}`,
      `**Directory**: ${f.cwd}`,
    ]
      .map((l) => `- ${l}`)
      .join("\n");
  }

  // ------------------------------------------------------------------ the end

  private settled(): void {
    if (!this.running) for (const done of this.waiting.splice(0)) done();
  }

  /** Settles once no turn runs, none waits and no side question is open. */
  async idle(): Promise<void> {
    while (!this.closed && (this.running || this.queue.length || this.reports.length || this.asides.size)) await new Promise<void>((done) => this.waiting.push(done));
  }

  /** Settles when a job or a turn has ended, or after `ms`. */
  async change(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([new Promise<void>((done) => this.waiting.push(done)), new Promise<void>((done) => (timer = setTimeout(done, ms)))]);
    clearTimeout(timer);
  }

  /** Stops what runs and waits for it, about a second at most. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeInput();
    for (const stop of this.asides) stop.abort();
    const { running, last } = this;
    running?.stop.abort();
    if (running) await Promise.race([running.done, Bun.sleep(1_200)]);
    // Held back while more was to come, which now does not.
    else if (last) this.conv.presence.report(last);
    this.conv.presence.close();
    for (const done of this.waiting.splice(0)) done();
  }
}

// ---------------------------------------------------------------- small things

function commandOf(said: Said): Command | null {
  if (said.content.length !== 1) return null;
  const m = COMMAND_RE.exec(wordsOf(said.content).trim());
  return m ? { name: m[1] as Command["name"], args: (m[2] ?? "").trim() } : null;
}

/** The words of a call that started a job, with its id: tools/bash.ts, tools/swarm.ts, agents.ts. */
const STARTED = /(?:\(job |in the background as )((?:agent|bash)_[a-z0-9]{5})\b/;

/**
 * What the conversation, opened again, still takes for running: background work begun in it of which no report came,
 * for it ended with its process. What stands in a fork from before the copy is the original's, where it may still run.
 * `own`: this process's jobs.
 */
function lostJobs(session: Session, own: JobView[]): string | undefined {
  const calls = new Map<string, Fields>();
  const open = new Map<string, string>();
  for (const e of session.entries()) {
    if (e.type !== "message" || e.at <= session.head.at) continue;
    for (const b of e.message.content) {
      if (b.type === "tool_use") {
        const input = fieldsOrNull(b.input) ?? {};
        // Only a call for the background: another one's output may say anything.
        if (b.name === "SendMessage" || [input.run_in_background, input.background, input.is_background].some((v) => String(v) === "true")) calls.set(b.id, input);
        if (b.name === "KillShell") for (const id of open.keys()) if (Object.values(input).includes(id)) open.delete(id);
      } else if (b.type === "tool_result") {
        const input = calls.get(b.tool_use_id), text = typeof b.content === "string" ? b.content : "";
        const id = input && STARTED.exec(text)?.[1];
        if (!id) continue;
        const what = [input.description, input.goal, input.command, input.message].find((v) => typeof v === "string");
        const agent = /agent "[^"\n]+"/.exec(text)?.[0];
        open.set(id, `${String(what ?? "").replace(/\s+/g, " ").slice(0, 100)}${agent ? `, ${agent}` : ""} (${id})${input.isolation === "worktree" ? "; what it changed is in its worktree, which `git worktree list` shows" : ""}`);
      } else if (e.meta && b.type === "text") {
        if (b.text.includes(HANDED_OVER)) for (const [, what, id] of b.text.matchAll(/^- (.*) \((bash_[a-z0-9]{5})\)$/gm)) open.set(id!, `${what} (${id})`);
        // Its report, or that it was lost.
        else for (const id of open.keys()) if (b.text.includes(id)) open.delete(id);
      }
    }
  }
  for (const j of own) open.delete(j.id);
  if (!open.size) return undefined;
  return `This conversation goes on in a new process. What still ran in the background when the last one ended does not report any more:\n${[...open.values()].map((l) => `- ${l}`).join("\n")}\nDo not wait for it. Part of its work may be done: look before you start it again, and tell the person when it matters for what they asked.`;
}

const wordsOf = (content: Block[]): string => content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
const aborted = (signal: AbortSignal): Promise<void> => (signal.aborted ? Promise.resolve() : new Promise((done) => signal.addEventListener("abort", () => done(), { once: true })));
const wordsOfError = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Another session's words behind the head by which clients tell a report from the person's words (`taskNotice`). */
function mailNotice(text: string): string {
  const from = /from="([^"]*)"/.exec(text)?.[1];
  return `<task-notification>\n<summary>Message from ${from ? `the session ${from}` : "another session"}</summary>\n</task-notification>\n${text}`;
}

const MODES: readonly PermissionMode[] = ["default", "acceptEdits", "plan", "bypassPermissions"];
export function modeOf(raw: unknown): PermissionMode {
  const mode = MODES.find((m) => m === raw);
  if (!mode) throw new Error(`"${String(raw)}" is not a permission mode. The modes are: ${MODES.join(", ")}`);
  return mode;
}

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
export function effortOf(raw: unknown): Effort | undefined {
  if (raw === null || raw === undefined) return undefined;
  const effort = EFFORTS.find((e) => e === raw);
  if (!effort) throw new Error(`"${String(raw)}" is not an effort. The efforts are: ${EFFORTS.join(", ")}`);
  return effort;
}

/** A model named by one of Claude's tiers, as agent files do, is the one the environment puts in its place; undefined when it names none. */
export function modelNamed(model: string, env: Record<string, string | undefined>): string | undefined {
  const tier = /^(haiku|sonnet|opus|fable)$/i.exec(model)?.[1];
  return tier ? env[`ANTHROPIC_DEFAULT_${tier.toUpperCase()}_MODEL`] || undefined : model;
}
