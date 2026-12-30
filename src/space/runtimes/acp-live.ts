import { type Fields, isFields } from "../decode.ts";
import { ACP_AUTH_REQUIRED, ACP_CLIENT, ACP_PROTOCOL_VERSION, AcpError, acpOptions, acpOutcome, AcpPeer, acpText, type AcpOption, type RpcId } from "./acp-peer.ts";
import { commandsLine, type RuntimeCommand, reportedCommands } from "./claude-live.ts";
import { approvalTitle, liveFingerprint, LIVE_STOP_GRACE_MS, PendingApprovals, questionAnswers, rememberCall, askedText, bodyOf, approvalBody, type LiveProcess } from "./live.ts";
import { clipOutput } from "./tool-text.ts";
import { addText, addTool, SESSION_ID_RE } from "./transcripts.ts";
import { ACP_OWN_ASK, type AcpModes, type AgentQuestion, type ApprovalDecision, type ChatCallbacks, type ChatHandle, type ChatTurn, type QuestionAnswers, type TranscriptMessage } from "./types.ts";

/**
 * A conversation with any agent that speaks the Agent Client Protocol (docs/runtimes.md#acp-agents):
 * one process per conversation, its session kept open between turns. Nothing here knows a product:
 * what an agent can do is what it announces in `initialize` and with its session, and what stands
 * for ai-space's permission levels in it is what the runtime's `modes:` say.
 *
 * - Permission levels: a level's mode is set before the prompt and must be one the agent offers; a
 *   level nothing stands for is refused (`levelFor`), never run with more. Requests go to the person;
 *   at Full each is answered with a yes for that one time. A lasting yes (`allow_always`) is never
 *   given: how far it reaches is the agent's to say.
 * - Stop: `session/cancel`, every open request answered `cancelled` as the protocol wants; the process
 *   stays for the next turn, and is ended when it does not stop.
 * - A later process goes on with the conversation through `session/resume`, else `session/load`, whose
 *   replay of what was said is passed over; an agent with neither says so.
 * - ai-space's instructions go in `systemPrompt` where the agent takes it, else before the first message.
 */

/** What an agent announced, once a process of it was there. */
export type AcpAbout = { effort: boolean; plan: boolean };

export type AcpAgent = { /** The runtime's name; as a model it means the agent's own choice. */ name: string; cmd: string[]; label: string; env: Record<string, string>; modes: AcpModes; initMs?: number; sessionMs?: number };

const INIT_MS = 60_000;
const SESSION_MS = 120_000;
const TRANSCRIPT_MS = 20_000;

type Level = keyof AcpModes;
const LEVEL_NAMES: Record<Level, string> = { ask: "Ask first", edit: "Edit files", plan: "Plan", full: "Full" };

const levelOf = (permissionMode: string | undefined): Level => (permissionMode === "acceptEdits" ? "edit" : permissionMode === "plan" ? "plan" : permissionMode === "bypassPermissions" ? "full" : "ask");

/** How a turn runs at its permission level: the agent's mode, whether requests are answered yes, and what the person is told. */
export type LevelPlan = { mode?: string; yes?: boolean; note?: string };

/** What stands for a turn's level in this agent. Throws where nothing does: a turn never gets more than its level. */
export function levelFor(agent: Pick<AcpAgent, "label" | "modes">, permissionMode: string | undefined, interactive: boolean): LevelPlan {
  const level = levelOf(permissionMode);
  const { modes, label } = agent;
  const mode = modes[level];
  const none = (more: string) => new Error(`${label} has no mode for ${LEVEL_NAMES[level]} that this Space knows${more}`);
  if (level === "ask") {
    if (mode === ACP_OWN_ASK) return {};
    if (mode) return { mode };
    throw none(`, so nothing says that it asks before it acts. Name the mode in runtimes.yaml (modes: { ask: … }), or write ask: ${ACP_OWN_ASK} once the agent's own settings make it ask`);
  }
  if (level === "full") return { ...(mode ? { mode } : modes.ask && modes.ask !== ACP_OWN_ASK ? { mode: modes.ask } : {}), yes: true };
  if (mode) return { mode };
  if (level === "edit" && interactive) return { ...levelFor(agent, undefined, true), note: `${label} has no mode for ${LEVEL_NAMES.edit}, so it asks before each change.` };
  throw none(`; name it in runtimes.yaml (modes: { ${level}: … }) if it has one`);
}

// ------------------------------------------------------------------ what a session offers

type Choice = { value: string; name: string };
type ConfigOption = { id: string; category: string; current: string; values: Choice[] };

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const has = (v: unknown): boolean => v === true || isFields(v);
const listed = (values: string[]): string => values.slice(0, 12).join(", ") + (values.length > 12 ? ", …" : "") || "none";

/** `configOptions` with a list to pick from; its options may be flat or in groups. */
function configOptions(raw: unknown): ConfigOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values = (list: unknown): Choice[] => (Array.isArray(list) ? list : []).flatMap((o) => (!isFields(o) ? [] : Array.isArray(o.options) ? values(o.options) : typeof o.value === "string" ? [{ value: o.value, name: text(o.name) }] : []));
  return raw.flatMap((o) => (isFields(o) && typeof o.id === "string" ? [{ id: o.id, category: text(o.category), current: text(o.currentValue), values: values(o.options) }] : []));
}

/** The older `modes` and `models` of a session: the one in force and those there are. */
function older(raw: unknown, current: string, list: string, id: string): { current: string; values: string[] } | undefined {
  if (!isFields(raw)) return undefined;
  const all = raw[list];
  return { current: text(raw[current]), values: (Array.isArray(all) ? all : []).flatMap((m) => (isFields(m) && typeof m[id] === "string" ? [m[id] as string] : [])) };
}

// ------------------------------------------------------------------ tool calls

/** The names the page draws a call by, for an agent that says only what kind of call it is. */
const KIND_NAMES: Record<string, string> = { read: "Read", edit: "Edit", search: "Search", execute: "Bash", fetch: "WebFetch" };

type Diff = { path: string; before: string | null; after: string };
type SeenCall = { title: string; name: string; kind: string; raw?: unknown; path: string; diffs: Diff[]; shown?: string; ended?: boolean };

/** Take what a `tool_call`, its update or a permission request says of a call; a field left out or null says nothing new. */
function learnCall(call: SeenCall, u: Fields): void {
  if (text(u.title)) call.title = text(u.title);
  if (text(u.name)) call.name = text(u.name);
  if (text(u.kind)) call.kind = text(u.kind);
  if (u.rawInput !== undefined && u.rawInput !== null) call.raw = u.rawInput;
  const place = Array.isArray(u.locations) ? u.locations.find((l) => isFields(l) && typeof l.path === "string") : undefined;
  if (isFields(place)) call.path = text(place.path);
  const diffs = (Array.isArray(u.content) ? u.content : []).flatMap((c) => (isFields(c) && c.type === "diff" && typeof c.path === "string" ? [{ path: c.path, before: typeof c.oldText === "string" ? c.oldText : null, after: text(c.newText) }] : []));
  if (diffs.length) call.diffs = diffs;
}

/** A call in the page's words: its tool, and an input with the command, the file or the change where the agent told one. */
function callView(call: SeenCall): { name: string; input: Fields } {
  const raw = isFields(call.raw) ? call.raw : call.raw !== undefined ? { input: call.raw } : {};
  const diff = call.diffs[0];
  const known = KIND_NAMES[call.kind];
  const name = call.name || (known === "Edit" && diff && diff.before === null ? "Write" : known) || call.title || "tool";
  const input: Fields = { ...raw };
  if (diff && input.old_string === undefined && input.new_string === undefined && input.content === undefined) {
    Object.assign(input, { file_path: diff.path, ...(diff.before === null ? { content: diff.after } : { old_string: diff.before, new_string: diff.after }) });
  }
  // The page reads a command by that name; an agent that names it otherwise mostly says it in the title.
  if (call.kind === "execute" && input.command === undefined && call.title) return { name, input: { command: call.title, ...input } };
  if (!Object.keys(input).length) {
    if (call.path) input.file_path = call.path;
    else if (call.title && call.title !== name) input.description = call.title;
  }
  return { name, input };
}

function callOutput(call: SeenCall, u: Fields): string {
  const said = acpText(u.content);
  if (said) return said;
  if (typeof u.rawOutput === "string") return u.rawOutput;
  if (call.diffs.length) return call.diffs.map((d) => d.path).join("\n");
  return u.rawOutput !== undefined && u.rawOutput !== null ? JSON.stringify(u.rawOutput) : "";
}

const newCall = (): SeenCall => ({ title: "", name: "", kind: "", path: "", diffs: [] });
const ended = (u: Fields): boolean => u.status === "completed" || u.status === "failed";

// ------------------------------------------------------------------ the first message's instructions

const NOTE_OPEN = "<space-instructions>";
const NOTE_CLOSE = "</space-instructions>";
const instructions = (systemPrompt: string) => `${NOTE_OPEN}\n${systemPrompt}\n${NOTE_CLOSE}\n\n`;
/** What the person wrote, out of a first message that carried the instructions. */
const ownWords = (said: string) => (said.startsWith(NOTE_OPEN) && said.includes(NOTE_CLOSE) ? said.slice(said.indexOf(NOTE_CLOSE) + NOTE_CLOSE.length).trimStart() : said);

// ------------------------------------------------------------------ opening

type Opened = { sid: string; caps: Fields; session: Fields };

function within<T>(work: Promise<T>, ms: number, why: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(why())), ms)))]).finally(() => clearTimeout(timer));
}

/** The handshake: what the agent can do. An agent that speaks another version of the protocol is refused. */
export async function acpHello(peer: AcpPeer, label: string, ms = INIT_MS): Promise<Fields> {
  const init = await within(peer.call("initialize", { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: ACP_CLIENT }), ms, () => `${label} did not answer as an ACP agent within ${Math.round(ms / 1000)} s; check its command and args in runtimes.yaml${peer.stray ? ` (it said: ${peer.stray})` : ""}`);
  if (init.protocolVersion !== ACP_PROTOCOL_VERSION) throw new Error(`${label} speaks version ${String(init.protocolVersion ?? "unknown")} of the Agent Client Protocol; ai-space speaks version ${ACP_PROTOCOL_VERSION}`);
  return init;
}

/** An agent's own refusal in the person's words, with what to do about a missing sign-in. */
function explained(e: unknown, label: string, init: Fields | undefined): Error {
  if (!(e instanceof AcpError) || e.code !== ACP_AUTH_REQUIRED) return e as Error;
  const ways = (Array.isArray(init?.authMethods) ? init.authMethods : []).flatMap((m) => (isFields(m) && text(m.name) ? [text(m.name)] : []));
  return new Error(`${label} is not signed in: ${e.message}. Sign in with its own command in a terminal${ways.length ? ` (it offers: ${listed(ways)})` : ""}`);
}

type Turn = {
  cb: ChatCallbacks;
  interactive: boolean;
  plan: LevelPlan;
  stopping: boolean;
  /** Words and thoughts streamed and not yet sent whole. */
  text: string;
  thought: string;
  messageId: string | undefined;
  /** The mode the turn runs in was changed by the agent itself, and said so. */
  moved?: boolean;
  stopTimer?: ReturnType<typeof setTimeout>;
};

type Approval = { rpcId: RpcId; yes?: AcpOption; no?: AcpOption; questions?: AgentQuestion[]; byLabel?: Map<string, AcpOption> };

export class AcpLive implements LiveProcess {
  readonly fingerprint: string;
  sid: string | null;
  private readonly peer: AcpPeer;
  private readonly ready: Promise<Opened>;
  private readonly tools = new Map<string, SeenCall>();
  private readonly first: ChatTurn;
  private current: Turn | null = null;
  private approvals: PendingApprovals<Approval> | null = null;
  private init: Fields | undefined;
  /** Until the session is there: what comes is a replay of what was said. */
  private opening = true;
  private options: ConfigOption[] = [];
  private modes: ReturnType<typeof older>;
  private models: ReturnType<typeof older>;
  /** The model the session began on: what a turn without one goes back to. */
  private ownModel = "";
  /** The effort it began with, and whether ai-space has set another since. */
  private ownEffort: string | undefined;
  private effortChanged = false;
  /** ai-space's instructions still have to go before a message. */
  private untold = "";
  private commands: RuntimeCommand[] | null = null;
  private plans = 0;
  private lastPlan = "";
  private noted = new Set<string>();

  constructor(private readonly agent: AcpAgent, turn: ChatTurn, private readonly onAbout?: (about: AcpAbout) => void) {
    this.first = turn;
    this.fingerprint = liveFingerprint(turn);
    this.sid = turn.sessionId ?? null;
    this.peer = new AcpPeer({
      cmd: agent.cmd,
      cwd: turn.cwd,
      env: { ...(turn.env ?? process.env), ...agent.env },
      label: agent.label,
      unexplained: `${agent.label} answered with an error without words`,
      tree: true,
      onNotify: (method, params) => {
        if (method === "session/update") this.update(params);
      },
      onRequest: (id, method, params) => {
        if (method !== "session/request_permission") return false;
        this.permission(id, params ?? {});
        return true;
      },
      onExit: (why) => {
        if (this.current) this.endTurn(this.current.stopping ? "stopped" : why);
      },
    });
    this.ready = this.open();
    this.ready.catch(() => this.peer.kill());
  }

  get alive(): boolean {
    return this.peer.alive;
  }

  get busy(): boolean {
    return this.current !== null;
  }

  get whenExited(): Promise<number> {
    return this.peer.whenExited;
  }

  turn(turn: ChatTurn, cb: ChatCallbacks): ChatHandle {
    const t: Turn = { cb, interactive: turn.interactive === true, plan: {}, stopping: false, text: "", thought: "", messageId: undefined };
    this.current = t;
    // An agent may count its calls from one again with each prompt.
    this.tools.clear();
    this.approvals = new PendingApprovals((event) => cb.onEvent(JSON.stringify(event)));
    void this.play(t, turn).catch((e) => {
      if (this.current === t) this.endTurn(t.stopping ? "stopped" : explained(e, this.agent.label, this.init).message);
    });
    return {
      kill: () => this.stop(t),
      respond: (id, decision, answers) => this.respond(t, id, decision, answers),
    };
  }

  close(): void {
    this.peer.close(this.sid && has(this.sessionCaps().close) ? { method: "session/close", params: { sessionId: this.sid } } : undefined);
  }

  private async play(t: Turn, turn: ChatTurn): Promise<void> {
    t.plan = levelFor(this.agent, turn.permissionMode, t.interactive);
    const { sid, caps } = await this.ready;
    /** The turn is over, or is to be: nothing more is asked of the agent. */
    const over = () => {
      if (this.current === t && t.stopping) this.endTurn("stopped");
      return this.current !== t;
    };
    if (this.current !== t) return;
    t.cb.onSession?.(sid);
    if (over()) return;
    if (turn.images?.length && !(isFields(caps.promptCapabilities) && caps.promptCapabilities.image === true)) throw new Error(`${this.agent.label} does not take pictures`);
    await this.setModel(sid, turn.model);
    if (over()) return;
    // Back to the default: what the agent began with, when ai-space had changed it.
    const effort = turn.effort || (this.effortChanged ? this.ownEffort : undefined);
    if (effort) await this.setEffort(t, sid, effort);
    if (!turn.effort && this.option("thought_level")?.current === this.ownEffort) this.effortChanged = false;
    if (over()) return;
    // Last, so nothing set before it can change what the turn may do.
    if (t.plan.mode) await this.setMode(sid, t.plan.mode);
    if (over()) return;

    const model = this.modelNow();
    this.emit(t, { type: "system", subtype: "init", session_id: sid, ...(model ? { model } : {}) });
    if (this.commands) t.cb.onEvent(commandsLine(this.commands));
    if (t.plan.note) this.noteOnce(t, t.plan.note);

    // A command is only one at the start of the message: the instructions wait for the next.
    const lead = this.untold && !turn.message.startsWith("/") ? instructions(this.untold) : "";
    if (lead) this.untold = "";
    const prompt = [
      ...(lead || turn.message ? [{ type: "text", text: lead + turn.message }] : []),
      ...(turn.images ?? []).map((image) => ({ type: "image", data: image.data, mimeType: image.mediaType })),
    ];
    const result = await this.peer.call("session/prompt", { sessionId: sid, prompt });
    if (this.current !== t) return;
    this.flush(t);
    const reason = text(result.stopReason) || "end_turn";
    if (reason === "cancelled") {
      this.emit(t, { type: "result", session_id: sid, is_error: false, subtype: "cancelled", result: "" });
      return this.endTurn(t.stopping ? "stopped" : null);
    }
    if (reason === "refusal") {
      const error = "the agent refused the turn";
      this.emit(t, { type: "result", session_id: sid, is_error: true, result: error });
      return this.endTurn(error);
    }
    if (reason === "max_tokens") this.note(t, `${this.agent.label} stopped at its limit of words for one answer.`);
    if (reason === "max_turn_requests") this.note(t, `${this.agent.label} stopped at its limit of steps for one turn.`);
    this.emit(t, { type: "result", session_id: sid, is_error: false, result: "" });
    this.endTurn(null);
  }

  // ------------------------------------------------------------------ the session

  private sessionCaps(): Fields {
    const caps = this.init?.agentCapabilities;
    return isFields(caps) && isFields(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
  }

  private async open(): Promise<Opened> {
    const { label } = this.agent;
    this.init = await acpHello(this.peer, label, this.agent.initMs);
    const caps = isFields(this.init.agentCapabilities) ? this.init.agentCapabilities : {};
    const can = this.sessionCaps();
    const known = this.first.sessionId;
    const dirs = [...(this.first.addDirs ?? []), ...(this.first.workDirs ?? [])];
    const prompt = this.first.systemPrompt?.trim() ? this.first.systemPrompt : "";
    const base = {
      cwd: this.first.cwd,
      mcpServers: [],
      ...(dirs.length && has(can.additionalDirectories) ? { additionalDirectories: dirs } : {}),
      ...(prompt && has(can.systemPrompt) ? { systemPrompt: { mode: "append", content: [{ type: "text", text: prompt }] } } : {}),
    };
    const how = !known ? "session/new" : has(can.resume) ? "session/resume" : caps.loadSession === true ? "session/load" : undefined;
    if (!how) throw new Error(`${label} cannot go on with an earlier conversation; start a new one`);
    const ms = this.agent.sessionMs ?? SESSION_MS;
    const session = await within(this.peer.call(how, { ...(known ? { sessionId: known } : {}), ...base }), ms, () => `${label} did not open the conversation within ${Math.round(ms / 1000)} s`);
    // A resumed session need not say its name again.
    const sid = known ?? text(session.sessionId);
    if (!sid) throw new Error(`${label} did not name the conversation`);
    if (!SESSION_ID_RE.test(sid)) throw new Error(`${label} names its conversations in a way this Space cannot keep (${sid.slice(0, 80)})`);
    this.sid = sid;
    this.opening = false;
    if (!known && prompt && !has(can.systemPrompt)) this.untold = prompt;
    this.options = configOptions(session.configOptions) ?? this.options;
    this.modes = older(session.modes, "currentModeId", "availableModes", "id") ?? this.modes;
    this.models = older(session.models, "currentModelId", "availableModels", "modelId");
    this.ownModel = this.modelNow();
    this.ownEffort = this.option("thought_level")?.current;
    this.tellAbout();
    return { sid, caps, session };
  }

  private tellAbout(): void {
    const plan = this.agent.modes.plan;
    this.onAbout?.({ effort: !!this.option("thought_level")?.values.length, plan: !!plan && this.modesNow().includes(plan) });
  }

  private option(category: string): ConfigOption | undefined {
    return this.options.find((o) => o.category === category) ?? this.options.find((o) => o.id === category);
  }

  private modelNow(): string {
    return this.option("model")?.current || this.models?.current || "";
  }

  private modesNow(): string[] {
    return [...new Set([...(this.option("mode")?.values.map((v) => v.value) ?? []), ...(this.modes?.values ?? [])])];
  }

  /** Set a config option and read back that it holds. */
  private async setOption(sid: string, option: ConfigOption, value: string, what: string): Promise<void> {
    const answer = await this.peer.call("session/set_config_option", { sessionId: sid, configId: option.id, value });
    const now = configOptions(answer.configOptions);
    if (now) this.options = now;
    else option.current = value;
    if (this.options.find((o) => o.id === option.id)?.current !== value) throw new Error(`${this.agent.label} did not take the ${what} ${value}`);
  }

  private async setMode(sid: string, want: string): Promise<void> {
    const option = this.option("mode");
    if (option?.values.some((v) => v.value === want)) {
      if (option.current !== want) await this.setOption(sid, option, want, "mode");
      return;
    }
    if (!this.modes?.values.includes(want)) throw new Error(`${this.agent.label} does not offer the mode ${want} that this permission level needs (it offers: ${listed(this.modesNow())}); nothing was run`);
    if (this.modes.current === want) return;
    await this.peer.call("session/set_mode", { sessionId: sid, modeId: want });
    this.modes.current = want;
  }

  private async setModel(sid: string, model: string | undefined): Promise<void> {
    const option = this.option("model");
    const offered = option?.values.map((v) => v.value) ?? this.models?.values;
    const want = !model || (model === this.agent.name && !offered?.includes(model)) ? this.ownModel : model;
    if (!want || want === this.modelNow()) return;
    if (!offered) throw new Error(`${this.agent.label} does not let ai-space choose its model; take models: out of runtimes.yaml, or choose the model in the agent's own settings`);
    if (!offered.includes(want)) throw new Error(`${this.agent.label} does not offer the model ${want} (it offers: ${listed(offered)})`);
    if (option) return this.setOption(sid, option, want, "model");
    await this.peer.call("session/set_model", { sessionId: sid, modelId: want });
    this.models!.current = want;
  }

  private async setEffort(t: Turn, sid: string, effort: string): Promise<void> {
    const option = this.option("thought_level");
    if (option?.current === effort) return;
    if (option?.values.some((v) => v.value === effort)) {
      try {
        await this.setOption(sid, option, effort, "effort");
        this.effortChanged = true;
      } catch (e) {
        this.noteOnce(t, `${this.agent.label} did not take the effort ${effort}${e instanceof AcpError ? ` (${e.message})` : ""}; it goes on with ${this.option("thought_level")?.current || "its own"}.`);
      }
      return;
    }
    this.noteOnce(t, option?.values.length ? `${this.agent.label} has no effort ${effort} for this model (it offers: ${listed(option.values.map((v) => v.value))}); it goes on with its own.` : `${this.agent.label} does not let ai-space choose the effort.`);
  }

  // ------------------------------------------------------------------ what the agent says

  private emit(t: Turn, event: unknown): void {
    t.cb.onEvent(JSON.stringify(event));
  }

  private note(t: Turn, said: string): void {
    this.emit(t, { type: "notice", text: said });
  }

  /** Said once per process, not with every message. */
  private noteOnce(t: Turn, said: string): void {
    if (this.noted.has(said)) return;
    this.noted.add(said);
    this.note(t, said);
  }

  /** Send the streamed thoughts and words as whole messages, as Claude Code does after its deltas. */
  private flush(t: Turn): void {
    const { thought, text } = t;
    t.thought = t.text = "";
    if (thought) this.emit(t, { type: "assistant", message: { content: [{ type: "thinking", thinking: thought }] } });
    if (text) this.emit(t, { type: "assistant", message: { content: [{ type: "text", text }] } });
  }

  private update(params: Fields): void {
    if (this.sid && typeof params.sessionId === "string" && params.sessionId !== this.sid) return;
    const u = isFields(params.update) ? params.update : {};
    const t = this.current;
    switch (u.sessionUpdate) {
      // About the session, also between turns and while it opens.
      case "available_commands_update":
        this.commands = reportedCommands({ commands: (Array.isArray(u.availableCommands) ? u.availableCommands : []).map((c) => (isFields(c) ? { ...c, argumentHint: isFields(c.input) ? c.input.hint : undefined } : c)) });
        if (this.commands && t && !this.opening) t.cb.onEvent(commandsLine(this.commands));
        return;
      case "config_option_update":
        this.options = configOptions(u.configOptions) ?? this.options;
        this.movedMode(t);
        return;
      case "current_mode_update": {
        const mode = text(u.currentModeId);
        if (!mode) return;
        if (this.modes) this.modes.current = mode;
        const option = this.option("mode");
        if (option) option.current = mode;
        this.movedMode(t);
        return;
      }
    }
    // Before the session is there it is what was said earlier, played back.
    if (!t || this.opening) return;
    switch (u.sessionUpdate) {
      case "agent_message_chunk": {
        const said = acpText(u.content);
        if (!said) return;
        const id = text(u.messageId) || undefined;
        if (t.thought || (t.text && id !== t.messageId)) this.flush(t);
        t.messageId = id;
        t.text += said;
        this.emit(t, { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: said } } });
        return;
      }
      case "agent_thought_chunk": {
        const said = acpText(u.content);
        if (!said) return;
        if (t.text) this.flush(t);
        t.thought += said;
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const id = text(u.toolCallId);
        if (id) this.toolCall(t, id, u);
        return;
      }
      case "plan": {
        const todos = (Array.isArray(u.entries) ? u.entries : []).flatMap((e) => (isFields(e) && text(e.content) ? [{ content: text(e.content), status: e.status === "completed" || e.status === "in_progress" ? e.status : "pending", activeForm: text(e.content) }] : []));
        const now = JSON.stringify(todos);
        if (!todos.length || now === this.lastPlan) return;
        this.lastPlan = now;
        this.flush(t);
        const id = `acp-plan-${++this.plans}`;
        this.emit(t, { type: "assistant", message: { content: [{ type: "tool_use", id, name: "TodoWrite", input: { todos } }] } });
        this.emit(t, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: "" }] } });
        return;
      }
      case "usage_update":
        if (typeof u.used === "number" && u.used > 0) this.emit(t, { type: "system", subtype: "context_usage", tokens: u.used, ...(typeof u.size === "number" && u.size > 0 ? { window: u.size } : {}) });
    }
  }

  /** The agent left the mode its turn was given: that is said, and the next turn sets its own again. */
  private movedMode(t: Turn | null): void {
    const now = this.option("mode")?.current || this.modes?.current;
    if (!t || t.moved || this.opening || !t.plan.mode || !now || now === t.plan.mode || !this.modesNow().includes(now)) return;
    t.moved = true;
    this.note(t, `${this.agent.label} changed its own mode from ${t.plan.mode} to ${now}.`);
  }

  /** Show a call as far as it is known, and its end. The page takes a second `tool_use` of one id as more about the same call. */
  private toolCall(t: Turn, id: string, u: Fields): SeenCall {
    let call = this.tools.get(id);
    if (!call) rememberCall(this.tools, id, (call = newCall()));
    if (call.ended) return call;
    learnCall(call, u);
    const view = callView(call);
    const now = JSON.stringify(view);
    if (now !== call.shown) {
      if (call.shown === undefined) this.flush(t);
      call.shown = now;
      this.emit(t, { type: "assistant", message: { content: [{ type: "tool_use", id, ...view }] } });
    }
    if (ended(u)) {
      call.ended = true;
      this.emit(t, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: u.status === "failed", content: clipOutput(callOutput(call, u), 12_000) }] } });
    }
    return call;
  }

  // ------------------------------------------------------------------ permission requests

  private permission(rpcId: RpcId, params: Fields): void {
    const t = this.current;
    if (!t || t.stopping || !this.approvals || this.opening || (typeof params.sessionId === "string" && params.sessionId !== this.sid)) return this.peer.answer(rpcId, acpOutcome(undefined));
    const options = acpOptions(params.options);
    const yes = options.filter((o) => o.kind === "allow_once");
    const no = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
    const asked = isFields(params.toolCall) ? params.toolCall : {};
    const call = this.toolCall(t, text(asked.toolCallId) || `acp-asked-${String(rpcId)}`, asked);
    const { name, input } = callView(call);
    if (!yes.length) {
      this.note(t, `${this.agent.label} asked for “${(call.title || name).slice(0, 120)}” and offered no way to allow it once, so it was refused.`);
      return this.peer.answer(rpcId, acpOutcome(no));
    }
    if (t.plan.yes && yes.length === 1) return this.peer.answer(rpcId, acpOutcome(yes[0]));
    // Nobody is there to ask.
    if (!t.interactive) return this.peer.answer(rpcId, acpOutcome(no));
    const id = `acp-${String(rpcId)}`;
    // What the call was really given (the whole of it where no name in it is known here), and the agent's own words beside it.
    const given = isFields(call.raw) && Object.keys(call.raw).length ? call.raw : input;
    const title = approvalTitle(given) || call.title || this.agent.label;
    // The changes the agent told beside its input, all of them.
    const told = given.old_string !== undefined || given.new_string !== undefined || given.content !== undefined;
    const diffs = call.diffs.slice(told ? 1 : 0).map((d) => [...(d.path === title ? [] : [d.path]), approvalBody({ path: d.path, ...(d.before === null ? { content: d.after } : { old_string: d.before, new_string: d.after }) })].join("\n"));
    const body = askedText([approvalBody(given), ...diffs].filter(Boolean).join("\n\n"));
    if (yes.length > 1) {
      // Several ways to go on: the agent's question, not a yes or no.
      const all = [...yes, ...(no ? [no] : [])];
      const byLabel = new Map(all.map((o) => [o.name && all.filter((x) => x.name === o.name).length === 1 ? o.name.slice(0, 200) : o.optionId, o]));
      const whole = [...new Set([call.title, title, body])].filter(Boolean).join("\n");
      const questions: AgentQuestion[] = [{ id: "choice", header: "", question: whole, options: [...byLabel.keys()].map((label) => ({ label, description: "" })), multiSelect: false }];
      return this.approvals.add(id, { rpcId, ...(no ? { no } : {}), questions, byLabel }, { tool: "AskUserQuestion", title: whole, input, questions });
    }
    const reason = [input.description, input.justification, call.title].find((v) => typeof v === "string" && v && v !== title);
    this.approvals.add(id, { rpcId, yes: yes[0]!, ...(no ? { no } : {}) }, { tool: name, title, ...bodyOf(body), ...(typeof reason === "string" ? { detail: askedText(reason) } : {}), input });
  }

  private respond(t: Turn, id: string, decision: ApprovalDecision | "cancelled", answers?: QuestionAnswers): boolean {
    if (this.current !== t) return false;
    const asked = this.approvals?.take(id, decision, answers);
    if (!asked) return false;
    const picked = asked.questions ? asked.byLabel?.get(questionAnswers(asked.questions, answers)?.choice?.[0] ?? "") : asked.yes;
    this.peer.answer(asked.rpcId, acpOutcome(decision === "cancelled" ? undefined : decision === "allow" ? (picked ?? asked.no) : asked.no));
    return true;
  }

  // ------------------------------------------------------------------ the end

  private stop(t: Turn): void {
    if (this.current !== t || t.stopping) return;
    t.stopping = true;
    for (const id of this.approvals?.ids() ?? []) this.respond(t, id, "cancelled");
    if (this.sid && !this.opening) this.peer.notify("session/cancel", { sessionId: this.sid });
    t.stopTimer = setTimeout(() => this.peer.kill(), LIVE_STOP_GRACE_MS);
    t.stopTimer.unref?.();
  }

  private endTurn(error: string | null): void {
    const t = this.current;
    if (!t) return;
    this.flush(t);
    clearTimeout(t.stopTimer);
    // A request left open when the turn ends otherwise (an error) is answered too: nobody will.
    for (const id of this.approvals?.ids() ?? []) this.respond(t, id, "cancelled");
    this.current = null;
    this.approvals = null;
    this.lastPlan = "";
    t.cb.onFinish(error);
  }
}

// ------------------------------------------------------------------ what was said earlier

/** A past conversation, played back by an agent that can load one (`session/load`); no model is asked anything. Null when it cannot. */
export async function readAcpTranscript(agent: AcpAgent, cwd: string, sessionId: string, env: Record<string, string | undefined> = process.env): Promise<TranscriptMessage[] | null> {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const messages: TranscriptMessage[] = [];
  const calls = new Map<string, { call: SeenCall; step?: ReturnType<typeof addTool> }>();
  let role: "user" | "ai" | undefined;
  let said = "";
  let messageId: string | undefined;
  const flush = () => {
    const whole = role === "user" ? ownWords(said) : said;
    if (whole && role === "user") messages.push({ role: "user", text: whole });
    else if (whole) addText(messages, whole);
    said = "";
  };
  const onNotify = (method: string, params: Fields) => {
    const u = method === "session/update" && isFields(params.update) ? params.update : {};
    if (u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk") {
      const from = u.sessionUpdate === "user_message_chunk" ? "user" : "ai";
      const id = text(u.messageId) || undefined;
      if (from !== role || id !== messageId) flush();
      role = from;
      messageId = id;
      said += acpText(u.content);
    } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      const id = text(u.toolCallId);
      if (!id) return;
      flush();
      const entry = calls.get(id) ?? { call: newCall() };
      calls.set(id, entry);
      learnCall(entry.call, u);
      if (!ended(u) || entry.step) return;
      const { name, input } = callView(entry.call);
      entry.step = addTool(messages, name, input, callOutput(entry.call, u), u.status === "failed");
    }
  };
  let peer: AcpPeer;
  try {
    peer = new AcpPeer({ cmd: agent.cmd, cwd, env: { ...env, ...agent.env }, label: agent.label, unexplained: "error", tree: true, onNotify, onRequest: () => false, onExit: () => {} });
  } catch {
    return null;
  }
  try {
    return await within(
      (async () => {
        const init = await acpHello(peer, agent.label, TRANSCRIPT_MS);
        if (!isFields(init.agentCapabilities) || init.agentCapabilities.loadSession !== true) return null;
        await peer.call("session/load", { sessionId, cwd, mcpServers: [] });
        flush();
        return messages.length ? messages : null;
      })(),
      TRANSCRIPT_MS,
      () => "timed out",
    );
  } catch {
    return null;
  } finally {
    peer.close();
  }
}
