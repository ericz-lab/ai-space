import { isReadOnlyCommand } from "./command.ts";
import { unparsedMessage } from "./model.ts";
import { type Access, type Block, type Effort, type Message, type ModelAnswer, type ModelClient, ModelError, type PersonAnswer, type Session, type TextBlock, type TokenUsage, type Tool, type ToolContext, type ToolOutcome, type ToolResultBlock, type ToolSpec, type ToolUseBlock, type Verdict } from "./types.ts";

/**
 * The loop of the harness (docs/harness.md): ask the model, run the tools it calls, go on until it answers
 * without one. It knows no protocol and no files: what it needs comes in `LoopOptions`, what happens goes out as
 * `LoopEvent`s. A conversation (engine.ts), a side question and every subagent (agents.ts) run on it.
 *
 * The history in `session` is one the API accepts whenever the loop is left, also by an abort: every
 * tool call has a result.
 */

/** Something said to the agent while it works, read before the next model call. */
export type Incoming = {
  /** `person` a message added to the turn; the others are the harness's own words, never shown as the person's. */
  kind: "person" | "mail" | "job" | "reminder";
  content: Block[];
  /** The id the line had on its way in; the session's entry has one of its own. */
  uuid?: string;
};

export type LoopEvent =
  /** The vendor's stream event of the answer under way. */
  | { type: "stream"; event: Record<string, unknown> }
  /** One whole answer, as it is kept; `partial` when it was cut off by a stop. */
  | { type: "assistant"; uuid: string; id: string; model: string; content: Block[]; stopReason: ModelAnswer["stopReason"] | null; usage: TokenUsage; partial?: boolean }
  /** One tool call has its result. */
  | { type: "result"; uuid: string; block: ToolResultBlock; name: string; detail?: unknown }
  | { type: "incoming"; uuid: string; incoming: Incoming }
  /** The line broke, or the service gave up, in the middle of an answer; what was streamed of it is void and the model is asked again. */
  | { type: "again"; attempt: number; delayMs: number; error: string }
  | { type: "compacting" }
  | { type: "compacted"; trigger: "auto" | "manual"; preTokens: number }
  | { type: "compact_failed"; error: string };

/** What the loop needs of permissions.ts. */
export type LoopPermissions = { decide(tool: string, input: unknown, access: Access): Verdict | Promise<Verdict>; hides?: ToolContext["hides"] };

/** What the loop needs of hooks.ts; a hook that says nothing answers an empty object. */
export type LoopHooks = {
  /** `block`: why the call must not run. `input` replaces the call's. `ask`: the person decides although the rules allow it. `allow`: the hook answers for the person where the rules would ask. */
  before?(tool: string, input: unknown, signal: AbortSignal): Promise<{ block?: string; ask?: string; allow?: true; input?: unknown; context?: string }>;
  /** `context` and `block` are put behind the result, for the model. */
  after?(tool: string, input: unknown, outcome: ToolOutcome, signal: AbortSignal): Promise<{ block?: string; context?: string }>;
  /** `block`: why the agent must go on; `active` when it already went on once for that. */
  stop?(active: boolean, signal: AbortSignal): Promise<{ block?: string }>;
};

export type PersonRequest = { tool: string; input: unknown; access: Access; toolUseId: string; reason: string; routine?: true };

export type LoopOptions = {
  client: ModelClient;
  /** Read before every request, so that a switch holds from the next one. */
  model(): string;
  effort?(): Effort | undefined;
  maxTokens(): number;
  system(): string[] | Promise<string[]>;
  tools(): Tool[];
  session: Session;
  /** What a tool sees; the loop adds the call's id and a signal. */
  context: Omit<ToolContext, "toolUseId" | "signal">;
  signal: AbortSignal;
  permissions: LoopPermissions;
  /** The person's answer to a call that asks. Absent: nobody can answer, so such a call is refused. */
  ask?(request: PersonRequest, signal: AbortSignal): Promise<PersonAnswer>;
  hooks?: LoopHooks;
  /** Taken off the queue before each model call: messages added to the turn, mail, jobs' reports, reminders. */
  incoming?(): Incoming[] | Promise<Incoming[]>;
  /** Said once when the agent wants to end with these words and work is open (its step list): why it should go on. */
  unfinished?(reply: string): string | undefined;
  /** Keeps the context within the model's window (compact.ts); without it `session.context()` is sent as it is. */
  compaction?: {
    /** What is sent: the session's context, old results cut short. */
    messages(system: string[], tools: ToolSpec[]): Message[];
    /** Whether the context should be compacted before this request. */
    due(system: string[], tools: ToolSpec[]): boolean;
    /** Compacts `session`; answers how many tokens it held. Throws when it could not. */
    run(system: string[], tools: ToolSpec[], signal: AbortSignal): Promise<{ preTokens: number }>;
  };
  /** A call was run, whatever came out: what it read or wrote. */
  ran?(tool: string, access: Access): void;
  /** Model calls the run may make. */
  maxTurns?: number;
  emit?(event: LoopEvent): void;
};

export type LoopResult = {
  /** `done` the agent answered; `stuck` it kept repeating a call that fails. */
  reason: "done" | "aborted" | "max_turns" | "stuck" | "error";
  /** The agent's last words, whole also when they took several answers. */
  text: string;
  error?: string;
  errorKind?: ModelError["kind"];
  /** Model calls made. */
  turns: number;
  toolCalls: number;
  stopReason: ModelAnswer["stopReason"] | null;
  usage: TokenUsage;
};

/** The same call that failed this often gets a hint with its error; so often, and the turn ends. Whatever it said: test runners print how long they took. */
const REPEAT_HINT = 3;
const REPEAT_STOP = 6;
/** The same call with the same answer is not an error (a job polled), so it is given more room. */
const SAME_HINT = 4;
const SAME_STOP = 12;
/**
 * The two above count from the last change on: a check run again after each fix is work. So often in all, whatever was
 * changed between and whatever the error said, and the turn ends all the same.
 */
const TOTAL_STOP = 50;
/** Times in a row an answer cut at the output limit is continued. */
const MAX_CUTS = 3;
/** Times in a row a tool call written as text is pointed out. */
const MAX_WRITTEN = 2;
/** Times an answer that broke off in the middle is asked for again; before its first word the client itself retries. */
const MAX_BREAKS = 3;
/** The errors after which that helps, and the first pause; a service that is too busy needs a longer one than a broken line. */
const BREAKS: { [K in ModelError["kind"]]?: number } = { network: 500, overloaded: 2500, rate: 2500 };
/** How long a stopped tool may take to end by itself; after that it is left behind. */
const TOOL_GRACE_MS = 400;

export const INTERRUPTED = "[Request interrupted by user]";
const NOT_FINISHED = "Stopped by the person before it finished. It may have done part of its work.";
const NOT_STARTED = "Not run: the person stopped the turn.";

export const zeroUsage = (): TokenUsage => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
export function addUsage(to: TokenUsage, more: TokenUsage): void {
  to.input_tokens += more.input_tokens;
  to.output_tokens += more.output_tokens;
  to.cache_read_input_tokens += more.cache_read_input_tokens;
  to.cache_creation_input_tokens += more.cache_creation_input_tokens;
}

export const reminder = (text: string): TextBlock => ({ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` });
export function specsOf(tools: Tool[]): ToolSpec[] {
  const names = new Set(tools.map((t) => t.name));
  return tools.map((t) => ({ name: t.name, description: t.describe?.((name) => names.has(name)) ?? t.description, input_schema: t.schema }));
}
const rawText = (content: Block[]) => content.flatMap((b) => (b.type === "text" && b.text.trim() ? [b.text] : [])).join("\n\n");

export async function runLoop(o: LoopOptions): Promise<LoopResult> {
  const { session, signal } = o;
  const usage = zeroUsage();
  const calls = new Calls(o);
  let turns = 0;
  let text = "";
  /** What was said so far of an answer that is being continued after a cut. */
  let begun = "";
  let stopReason: LoopResult["stopReason"] = null;
  let cuts = 0;
  let empties = 0;
  /** `text` is a whole answer that nothing was done after: a hook or the open steps asked for more. */
  let answered = false;
  let written = 0;
  let breaks = 0;
  let nudged = false;
  let hookObjected = false;
  /** The model refused the request as too long, and it was compacted for that: a second refusal is the end. */
  let overflowed = false;
  /** A compaction that failed is not tried again before each request: only the model's own refusal brings it back. */
  let compactionBroken = false;

  const end = (reason: LoopResult["reason"], error?: string, errorKind?: ModelError["kind"]): LoopResult => ({ reason, text, ...(error ? { error } : {}), ...(errorKind ? { errorKind } : {}), turns, toolCalls: calls.count, stopReason, usage });
  /** The harness's own words to the model, in the history as such. */
  const say = (block: TextBlock) => void session.append({ type: "message", meta: true, message: { role: "user", content: [block] } });
  const tell = (words: string) => say(reminder(words));
  const aborted = () => {
    say({ type: "text", text: INTERRUPTED });
    return end("aborted");
  };
  const compact = async (system: string[], tools: ToolSpec[]): Promise<string | null> => {
    o.emit?.({ type: "compacting" });
    try {
      const { preTokens } = await o.compaction!.run(system, tools, signal);
      // What it saw is gone from its context, so it may look again.
      calls.recount();
      o.emit?.({ type: "compacted", trigger: "auto", preTokens });
      return null;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (!signal.aborted) o.emit?.({ type: "compact_failed", error });
      return error;
    }
  };

  for (;;) {
    if (signal.aborted) return aborted();
    for (const incoming of (await o.incoming?.()) ?? []) {
      const entry = session.append({ type: "message", ...(incoming.kind === "person" ? { steer: true } : { meta: true }), message: { role: "user", content: incoming.content } });
      o.emit?.({ type: "incoming", uuid: entry.uuid, incoming });
      // The person or another agent has done something, or wants it tried again.
      if (incoming.kind !== "reminder") calls.recount();
    }
    if (o.maxTurns !== undefined && turns >= o.maxTurns) return end("max_turns", `Stopped after ${o.maxTurns} model calls (--max-turns).`);

    const system = await o.system();
    const tools = specsOf(o.tools());
    if (o.compaction && !compactionBroken && o.compaction.due(system, tools)) {
      compactionBroken = (await compact(system, tools)) !== null;
      if (signal.aborted) return aborted();
    }

    let answer: ModelAnswer;
    const heard = new Heard();
    try {
      const effort = o.effort?.();
      answer = await o.client.answer(
        {
          model: o.model(),
          system,
          messages: o.compaction?.messages(system, tools) ?? session.context(),
          tools,
          maxTokens: o.maxTokens(),
          ...(effort ? { effort } : {}),
          signal,
        },
        (event) => {
          heard.take(event);
          o.emit?.({ type: "stream", event });
        },
      );
    } catch (e) {
      if (signal.aborted) {
        // What the person already read stays in the history, so "go on" has something to go on from.
        const said = heard.text();
        if (said.trim()) {
          const content: Block[] = [{ type: "text", text: said.trim() }];
          const entry = session.append({ type: "message", message: { role: "assistant", content } });
          o.emit?.({ type: "assistant", uuid: entry.uuid, id: heard.id, model: heard.model || o.model(), content, stopReason: null, usage: zeroUsage(), partial: true });
          text = (begun + said).trim();
        }
        return aborted();
      }
      const kind = e instanceof ModelError ? e.kind : "other";
      const message = e instanceof Error ? e.message : String(e);
      const wait = BREAKS[kind];
      if (wait && heard.any && breaks < MAX_BREAKS) {
        const delayMs = wait * 2 ** breaks++;
        o.emit?.({ type: "again", attempt: breaks, delayMs, error: message });
        await pause(delayMs, signal);
        continue;
      }
      if (kind === "overflow" && o.compaction && !overflowed) {
        overflowed = true;
        const why = await compact(system, tools);
        if (signal.aborted) return aborted();
        if (why === null) continue;
        return end("error", `The conversation is longer than the model's context and could not be compacted: ${why}`, kind);
      }
      return end("error", message, kind);
    }

    answer.content = withOwnIds(answer.content, session, !!o.context.agent);
    turns++;
    breaks = 0;
    overflowed = false;
    stopReason = answer.stopReason;
    addUsage(usage, answer.usage);

    const uses = answer.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
    const raw = rawText(answer.content);
    const said = raw.trim();
    const kept = answer.content.filter((b) => b.type !== "text" || b.text.trim() !== "");
    const cut = answer.stopReason === "max_tokens";

    // Nothing in it: not kept, an empty message is one the API refuses.
    if (!uses.length && !said) {
      if (answer.stopReason === "refusal") return end("error", "The model declined to answer.");
      if (cut) {
        if (++cuts > MAX_CUTS) return end("error", "The model used its whole output limit for thinking several times in a row and never answered. Try a lower effort.");
        tell("Your last answer was cut off at the output limit before you said or did anything: all of it was thinking. Think briefly now and take the next step: one tool call, or your answer.");
        continue;
      }
      if (++empties > 1) {
        if (answered) return end("done");
        // What it said before its last tool call is no answer.
        text = begun.trim();
        return end("error", `The model gave an empty answer twice${calls.count ? `, after ${calls.count} tool call${calls.count === 1 ? "" : "s"}. What was done stays, but there is no final answer.` : "."}`);
      }
      tell("Your last answer was empty. If the task is not done, take the next step with a tool. If it is done, tell the person in a few sentences what you did and what came out.");
      continue;
    }

    const entry = session.append({ type: "message", message: { role: "assistant", content: kept }, usage: answer.usage, model: answer.model });
    o.emit?.({ type: "assistant", uuid: entry.uuid, id: answer.id, model: answer.model, content: kept, stopReason: answer.stopReason, usage: answer.usage });
    if (said) text = (begun + raw).trim();
    begun = cut && !uses.length ? begun + raw : "";

    if (uses.length) {
      // The last block of a cut answer is not whole, also when it happens to parse; the blocks before it are.
      const broken = cut && answer.content.at(-1)?.type === "tool_use" ? uses.at(-1) : undefined;
      const stuck = await calls.run(uses, broken);
      cuts = broken ? cuts + 1 : 0;
      // It works again after an empty answer, so a later one gets its second try too.
      empties = 0;
      written = 0;
      answered = false;
      if (signal.aborted) return aborted();
      if (stuck) return end("stuck", stuck);
      if (cuts > MAX_CUTS) return end("error", "The model's tool calls were cut off at the output limit several times in a row.");
      continue;
    }

    if (answer.stopReason === "refusal") return end("error", said);
    if (cut) {
      if (++cuts > MAX_CUTS) {
        text += `\n\n[The answer is not whole: it was cut off at the model's output limit ${cuts} times.]`;
        return end("done");
      }
      tell("Your answer was cut off at the output limit. Go on exactly where it stopped, without repeating any of it and without an introduction.");
      continue;
    }

    // Only pointed out, never run: the text may quote what it read somewhere.
    const call = writtenCall(text, tools);
    if (call) {
      if (++written > MAX_WRITTEN) return end("error", `The model wrote its call of ${call} as text ${written} times instead of making it, so it was not run.`);
      tell(`Your last answer ends with a call of ${call} as text, so nothing was run. Make it as a real tool call. If you only meant to show it, give your answer again with it in a code block.`);
      continue;
    }

    answered = true;
    // It wants to end. Once each: a hook's objection, then the steps it left open.
    if (o.hooks?.stop) {
      const { block } = await o.hooks.stop(hookObjected, signal).catch(() => ({ block: undefined }));
      if (signal.aborted) return aborted();
      if (block && !hookObjected) {
        hookObjected = true;
        tell(`A Stop hook of this project does not let you end yet:\n${block}\nDeal with it, then give your final answer.`);
        continue;
      }
    }
    if (!nudged) {
      const open = o.unfinished?.(said);
      if (open) {
        nudged = true;
        tell(open);
        continue;
      }
    }
    return end("done");
  }
}

/**
 * Some vendors begin again with `call_0` in every answer. What is trimmed, which call failed, where a long result is kept
 * and the clients' lines all go by the id, so one used before is replaced as the answer comes in. An agent keeps its long
 * results beside those of the conversation, whose ids it does not know: its calls all get new ones.
 */
function withOwnIds(content: Block[], session: Session, agent: boolean): Block[] {
  if (!content.some((b) => b.type === "tool_use")) return content;
  const used = new Set(session.entries().flatMap((e) => (e.type === "message" ? e.message.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])) : [])));
  return content.map((b) => (b.type === "tool_use" && (agent || used.has(b.id)) ? { ...b, id: `call_${crypto.randomUUID().replaceAll("-", "")}` } : b));
}

/**
 * The tool whose call a text ends with, in the markup some models leak instead of calling it: `<invoke name="X">`, bare or
 * as `<｜DSML｜invoke …>`, within an outer tag or without. Not one in a code block.
 */
function writtenCall(text: string, tools: ToolSpec[]): string | undefined {
  if (!/<\/[^<>\s]*invoke>(?:\s*<\/[^<>\s]+>)?$/.test(text)) return undefined;
  const last = [...text.matchAll(/<[^<>\s/]*invoke\s+name="([^"<>]+)"/g)].at(-1);
  if (!last || !tools.some((t) => t.name === last[1])) return undefined;
  const fences = text.slice(0, last.index).match(/^[ \t]*(?:```|~~~)/gm)?.length ?? 0;
  return fences % 2 ? undefined : last[1];
}

/** What the vendor has streamed of an answer, for the case that it never ends. */
class Heard {
  id = "";
  model = "";
  any = false;
  private readonly texts = new Map<number, string>();

  take(event: Record<string, unknown>): void {
    this.any = true;
    if (event.type === "message_start") {
      // Asked again after a broken stream: what the first try said is void.
      this.texts.clear();
      const m = event.message as { id?: unknown; model?: unknown } | undefined;
      this.id = typeof m?.id === "string" ? m.id : "";
      this.model = typeof m?.model === "string" ? m.model : "";
    }
    const delta = event.type === "content_block_delta" ? (event.delta as { type?: unknown; text?: unknown } | undefined) : undefined;
    if (delta?.type === "text_delta" && typeof delta.text === "string") this.texts.set(Number(event.index), (this.texts.get(Number(event.index)) ?? "") + delta.text);
  }

  text(): string {
    return [...this.texts.values()].join("\n\n");
  }
}

/** The tool calls of one run: who may run beside whom, permission, hooks, and the watch for a call that repeats. */
class Calls {
  count = 0;
  /** A call (name and input) and how it ended last; `same`: how often in a row it failed, or answered the same, since something changed; `total`: the same in all. */
  private readonly ended = new Map<string, { last: string; failed: boolean; same: number; total: number }>();
  /** Calls that were run and may have changed something. */
  private readonly changing = new Set<ToolUseBlock>();

  constructor(private readonly o: LoopOptions) {}

  /** Things are not as they were: a call sent again may well end in another way. */
  recount(): void {
    for (const e of this.ended.values()) e.same = 0;
  }

  /** Every call of an answer gets its result, in the session too. Answers why the turn must end, if it must. */
  async run(uses: ToolUseBlock[], broken?: ToolUseBlock): Promise<string | undefined> {
    const tools = new Map(this.o.tools().map((t) => [t.name, t]));
    let stuck: string | undefined;
    const one = async (use: ToolUseBlock) => {
      this.count++;
      const outcome = use === broken ? cutCall(use) : await this.call(use, tools);
      stuck = this.finish(use, outcome) ?? stuck;
    };
    for (let i = 0; i < uses.length; ) {
      let to = i + 1;
      if (this.parallel(uses[i]!, tools)) while (to < uses.length && uses[to] !== broken && this.parallel(uses[to]!, tools)) to++;
      await Promise.all(uses.slice(i, to).map(one));
      i = to;
    }
    return stuck;
  }

  private parallel(use: ToolUseBlock, tools: Map<string, Tool>): boolean {
    const tool = tools.get(use.name);
    if (!tool?.parallel) return false;
    try {
      const parsed = tool.parse(use.input);
      return parsed.ok && tool.parallel(parsed.input);
    } catch {
      return false;
    }
  }

  private async call(use: ToolUseBlock, tools: Map<string, Tool>): Promise<ToolOutcome> {
    const { signal } = this.o;
    if (signal.aborted) return failed(NOT_STARTED);
    const tool = tools.get(use.name);
    if (!tool) {
      const near = [...tools.keys()].find((n) => n.toLowerCase() === use.name.toLowerCase());
      return failed(`There is no tool named ${use.name}. ${near ? `Its name is ${near}.` : `Your tools: ${[...tools.keys()].join(", ")}.`}`);
    }
    try {
      return await orStopped(this.checked(tool, use, { ...this.o.context, hides: this.o.permissions.hides, toolUseId: use.id, signal }), signal);
    } catch (e) {
      if (signal.aborted) return failed(NOT_FINISHED);
      return failed(`${use.name} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Permission, then the hooks, then the person when either wants them asked, then the call. */
  private async checked(tool: Tool, use: ToolUseBlock, ctx: ToolContext): Promise<ToolOutcome> {
    const { o } = this;
    const unparsed = unparsedMessage(tool.name, use.input, false);
    if (unparsed) return failed(unparsed);
    const parsed = tool.parse(use.input);
    if (!parsed.ok) return failed(`${tool.name} was not run, its input cannot be used: ${parsed.error}`);
    let { input, note } = parsed;
    let access = tool.access(input, ctx);
    let verdict = await o.permissions.decide(tool.name, input, access);
    if (verdict.decision === "deny") return failed(verdict.reason);

    const before = await o.hooks?.before?.(tool.name, input, ctx.signal);
    if (before?.block) return failed(`Refused by a hook of this project: ${before.block}`);
    if (before?.input !== undefined) {
      const again = tool.parse(before.input);
      if (!again.ok) return failed(`${tool.name} was not run: a hook changed its input into one that cannot be used: ${again.error}`);
      ({ input, note } = again);
      access = tool.access(input, ctx);
      verdict = await o.permissions.decide(tool.name, input, access);
      if (verdict.decision === "deny") return failed(verdict.reason);
    }
    if (before?.ask && verdict.decision === "allow") verdict = { decision: "ask", reason: before.ask };
    // Not a question that is the call itself, as AskUserQuestion is.
    else if (before?.allow && verdict.decision === "ask" && access.kind !== "person") verdict = { decision: "allow" };

    if (verdict.decision === "ask") {
      if (!o.ask) return failed(`${tool.name} was not run: it needs the person's permission and nobody can be asked in this run (${verdict.reason}). Go on without it if you can, and say in your answer what was left out.`);
      const answer = await o.ask({ tool: tool.name, input, access, toolUseId: use.id, reason: verdict.reason, ...(verdict.routine ? { routine: true as const } : {}) }, ctx.signal);
      if (answer.behavior === "deny") return failed(answer.message);
      if (answer.updatedInput !== undefined) {
        const again = tool.parse(answer.updatedInput);
        if (!again.ok) return failed(`${tool.name} was not run, the input given back cannot be used: ${again.error}`);
        ({ input, note } = again);
        access = tool.access(input, ctx);
        const now = await o.permissions.decide(tool.name, input, access);
        if (now.decision === "deny") return failed(now.reason);
      }
    }

    if (ctx.signal.aborted) return failed(NOT_STARTED);
    o.ran?.(tool.name, access);
    const outcome = await tool.run(input, ctx);
    // `sed -i … && bun test` has changed something also when it fails.
    if ((WORKERS.has(tool.name) || mayChange(access)) && (!outcome.isError || access.kind === "command")) this.changing.add(use);
    const after = await o.hooks?.after?.(tool.name, input, outcome, ctx.signal);
    const notes = [note, before?.context, after?.block && `A hook of this project objects to what this call did: ${after.block}`, after?.context].filter((n): n is string => !!n);
    return notes.length ? { ...outcome, content: withNote(outcome.content, notes.join("\n")) } : outcome;
  }

  /** Puts the result in the history; answers why the turn ends when the same call keeps ending the same way. */
  private finish(use: ToolUseBlock, outcome: ToolOutcome): string | undefined {
    const key = `${use.name}\n${JSON.stringify(use.input)}`;
    // Without the call's id: the file with the whole of a long answer is named after it.
    const body = JSON.stringify(outcome.content).replaceAll(use.id, "");
    const isError = !!outcome.isError;
    const was = this.ended.get(key);
    const again = was?.last === body && was.failed === isError;
    const repeated = again || (was?.failed && isError);
    const now = { last: body, failed: isError, same: repeated ? was.same + 1 : 1, total: repeated ? was.total + 1 : 1 };
    // The same change once more is none: a loop of those does not hide another.
    if (this.changing.delete(use) && (isError ? !was : !again)) this.recount();
    this.ended.set(key, now);
    let content = outcome.content;
    if (isError && now.same >= REPEAT_HINT) content = withNote(content, `This same call has now failed ${now.same} times. Sending it again will fail again: change the input, use another way, or tell the person what is in the way.`);
    else if (!isError && now.same >= SAME_HINT) content = withNote(content, `You made this same call ${now.same} times and got the same answer each time. Do something else now: use what you know, or tell the person what you are waiting for.`);
    const block: ToolResultBlock = { type: "tool_result", tool_use_id: use.id, content: content.length ? content : "(no output)", ...(outcome.isError ? { is_error: true } : {}) };
    const entry = this.o.session.append({ type: "message", message: { role: "user", content: [block] } });
    this.o.emit?.({ type: "result", uuid: entry.uuid, block, name: use.name, ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}) });
    if (now.same < (isError ? REPEAT_STOP : SAME_STOP) && now.total < TOTAL_STOP) return undefined;
    return `Stopped: the agent made the same ${use.name} call ${now.total} times and ${isError ? "it failed" : "got the same answer"} every time.`;
  }
}

/** What the agents they start change is not in the call's own access. */
const WORKERS = new Set(["Agent", "Swarm"]);
const mayChange = (a: Access): boolean => a.kind === "write" || a.kind === "person" || (a.kind === "command" && !isReadOnlyCommand(a.command)) || (a.kind === "mcp" && !a.readOnly);

const failed = (content: string): ToolOutcome => ({ content, isError: true });

const cutCall = (use: ToolUseBlock): ToolOutcome =>
  failed(unparsedMessage(use.name, use.input, true) ?? `${use.name} was not run: your answer hit the output limit in the middle of this call, so its input is not whole. Send it again in smaller pieces, for example write the first part of a long file with Write and add the rest with Edit.`);

function withNote(content: ToolOutcome["content"], note: string): ToolOutcome["content"] {
  const block = reminder(note);
  return typeof content === "string" ? `${content}${content ? "\n\n" : ""}${block.text}` : [...content, block];
}

/** Waits, or not any longer once the person stops the turn. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      done();
    };
    const timer = setTimeout(end, ms);
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  });
}

/** The work, or an error soon after a stop: a tool that does not end by itself is left behind. */
function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      timer = setTimeout(() => fail(new Error("stopped")), TOOL_GRACE_MS);
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(done, fail).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    });
  });
}
