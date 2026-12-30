/**
 * A turn's ordered work, shared by the panel (src/web) and the terminal chat (src/cli/code); pure, for a browser too.
 * Ordered work shared by Claude and Codex's normalized stream events. A live turn
 * (docs/runtimes.md#live-chat) adds two kinds: an approval the agent waits for (`name` the tool,
 * `text` what it wants to do, `output` why) and a message the person added while it ran. An
 * approval with `questions` is a question the agent asks; `answers` is what the person chose.
 *
 * Background work (docs/runtimes.md#background-work): a Bash call with `run_in_background` or a
 * Monitor returns at once and goes on; its row says `background` until the job's end is known (a
 * `task_notification` event in the stream, or the conversation's job list: `applyJobs`). A job's
 * report the agent answers is a `notice` step: the `<task-notification>` message, the CLI's
 * `task_notification` event, or ai-space's own `notice` event.
 *
 * Delegation (docs/orders.md#in-the-chat-view): a `{"type":"delegation","delegation":…}` event is a
 * step keyed `delegation:<id>`, placed where the delegation first appeared; a later event of the
 * same id replaces what it shows. A restored transcript has no such event: a `space delegate start`
 * call whose output names the delegation becomes its step (`delegationId`, no `delegation` yet).
 */
import { type Retry, goesOn, retryOf } from "../runtimes/retry.ts";
import { OUTPUT_MAX, clipOutput, isNoReply, monitorInput, taskNotice, toolErrorText } from "../runtimes/tool-text.ts";
import { startedId, type DelegationView } from "./delegation-view.ts";

export type ChatQuestion = { id: string; header: string; question: string; options: { label: string; description: string }[]; multiSelect: boolean };
export type ChatStep = {
  id: string;
  kind: "text" | "tool" | "approval" | "steer" | "notice" | "delegation";
  name: string;
  text: string;
  output: string;
  state: "running" | "background" | "completed" | "failed" | "incomplete" | "stopped" | "waiting" | "allowed" | "denied" | "cancelled";
  questions?: ChatQuestion[];
  answers?: Record<string, string[]>;
  /** `approval`: the rest of what it wants to do: the text of a file, an edit's lines, other parameters. */
  body?: string;
  /** `approval`: `text` and `output` in Chinese, for a question of ai-space's own. */
  zh?: { title: string; detail?: string };
  /** `approval`: it may be answered with "always" (docs/permissions.md#asking). */
  always?: boolean;
  /** `delegation`: the delegation's id, and its view when the stream carried one. */
  delegationId?: number;
  delegation?: DelegationView;
};
/** A conversation's background job as `GET …/watch` reports it (`BackgroundJob` on the server). */
export type ChatJob = { id: string; kind: "bash" | "monitor" | "agent" | "other"; description: string; status: "running" | "completed" | "failed" | "stopped"; startedAt: number; endedAt: number | null; toolUseId?: string; summary?: string };
type Block = { type: string; id?: string; name?: string; text?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };
type Event = {
  type: string;
  subtype?: string;
  message?: { model?: string; content?: Block[] | string };
  event?: { delta?: { type?: string; text?: string } };
  id?: string;
  tool?: string;
  title?: string;
  body?: string;
  detail?: string;
  decision?: string;
  scopes?: string[];
  zh?: { title: string; detail?: string };
  text?: string;
  questions?: ChatQuestion[];
  answers?: Record<string, string[]>;
  task_id?: string;
  tool_use_id?: string;
  status?: string;
  summary?: string;
  kind?: string;
  delegation?: DelegationView;
};
/** A job's end as a tool row's state. */
const endState = (status: string | undefined): ChatStep["state"] | undefined =>
  status === "completed" ? "completed" : status === "failed" ? "failed" : status === "stopped" || status === "killed" ? "stopped" : undefined;
const words = (value: unknown): string => {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts = value.flatMap((v) => v?.type === "text" && typeof v.text === "string" ? [v.text] : []);
    if (texts.length) return texts.join("\n");
  }
  return JSON.stringify(value, null, 2) ?? "";
};
const detail = (value: unknown): string => words(value).slice(0, OUTPUT_MAX);

export class ChatSteps {
  steps: ChatStep[] = [];
  private streaming: string | undefined;
  private serial = 0;

  private text(text: string, final: boolean) {
    const current = this.steps.find((s) => s.id === this.streaming);
    if (current) {
      current.text = final ? text : current.text + text;
      if (final) current.state = "completed";
    } else {
      const id = `text:${++this.serial}`;
      this.steps.push({ id, kind: "text", name: "", text, output: "", state: final ? "completed" : "running" });
      if (!final) this.streaming = id;
    }
    if (final) this.streaming = undefined;
  }

  apply(event: Event) {
    if (event.type === "assistant" && isNoReply(event.message)) return;
    if (event.type === "approval_request" && event.id) {
      if (!this.steps.some((s) => s.id === `approval:${event.id}`)) this.steps.push({ id: `approval:${event.id}`, kind: "approval", name: event.tool ?? "tool", text: event.title ?? "", output: event.detail ?? "", state: "waiting", ...(event.body ? { body: event.body } : {}), ...(event.questions?.length ? { questions: event.questions } : {}), ...(event.zh ? { zh: event.zh } : {}), ...(event.scopes?.includes("always") ? { always: true } : {}) });
    }
    if (event.type === "approval_resolved" && event.id) {
      const current = this.steps.find((s) => s.id === `approval:${event.id}`);
      if (current) {
        current.state = event.decision === "allow" ? "allowed" : event.decision === "deny" ? "denied" : "cancelled";
        if (event.answers) current.answers = event.answers;
      }
    }
    if (event.type === "steer") {
      this.steps.push({ id: `steer:${++this.serial}`, kind: "steer", name: "", text: event.text ?? "", output: "", state: "completed" });
    }
    if (event.type === "stream_event" && event.event?.delta?.type === "text_delta") this.text(event.event.delta.text ?? "", false);
    // A background job's report: the message the agent read, the CLI's own event, or ai-space's.
    if (event.type === "user" && typeof event.message?.content === "string") {
      const notice = taskNotice(event.message.content);
      if (notice) this.notice(notice.status ? `notice:${notice.taskId}:${notice.status}` : `notice:${++this.serial}`, notice.line, notice.detail, notice.toolUseId, notice.status);
    }
    if (event.type === "system" && event.subtype === "task_notification" && event.task_id) {
      this.notice(`notice:${event.task_id}:${event.status ?? ""}`, event.summary || event.task_id, [event.summary, event.status && `status: ${event.status}`].filter(Boolean).join("\n"), event.tool_use_id, event.status);
    }
    if (event.type === "notice" && event.text) this.notice(`notice:${++this.serial}`, event.text, "");
    if (event.type === "delegation" && event.delegation && typeof event.delegation.id === "number") {
      const d = event.delegation;
      const current = this.steps.find((s) => s.id === `delegation:${d.id}`);
      if (current) current.delegation = d;
      else this.steps.push({ id: `delegation:${d.id}`, kind: "delegation", name: d.to?.role ?? "", text: d.label ?? "", output: "", state: "completed", delegationId: d.id, delegation: d });
    }
    for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {
      if (event.type === "assistant" && block.type === "text" && block.text) this.text(block.text, true);
      if (event.type === "assistant" && block.type === "tool_use" && block.id) {
        const id = `tool:${block.id}`;
        const input = block.input && typeof block.input === "object" ? block.input as Record<string, unknown> : {};
        const hint = monitorInput(block.name ?? "", input) ?? detail(input.command ?? input.file_path ?? input.path ?? input.query ?? input.url ?? block.input);
        const current = this.steps.find((s) => s.id === id);
        if (current) { if (hint) current.text = hint; }
        else this.steps.push({ id, kind: "tool", name: block.name ?? "tool", text: hint, output: "", state: "running" });
        if (toolVariant(block.name ?? "") === "monitor" || input.run_in_background === true) this.backgrounded.add(id);
      }
      if (event.type === "user" && block.type === "tool_result") {
        const current = this.steps.find((s) => s.id === `tool:${block.tool_use_id}`);
        if (current) {
          current.output = clipOutput(block.is_error ? toolErrorText(words(block.content)) : words(block.content), OUTPUT_MAX);
          // A job that already reported its end keeps that state.
          const ended = this.ended.get(current.id);
          current.state = block.is_error ? "failed" : ended ?? (this.backgrounded.has(current.id) ? "background" : "completed");
        }
      }
    }
    if (event.type === "done") this.finish();
  }

  /** Calls that started background work, by step id; and the jobs whose end is known. */
  private readonly backgrounded = new Set<string>();
  private readonly ended = new Map<string, ChatStep["state"]>();

  private notice(id: string, text: string, output: string, toolUseId?: string, status?: string) {
    const end = endState(status);
    if (toolUseId && end) {
      this.ended.set(`tool:${toolUseId}`, end);
      const row = this.steps.find((s) => s.id === `tool:${toolUseId}`);
      if (row && (row.state === "background" || row.state === "running")) row.state = end;
    }
    if (!this.steps.some((s) => s.id === id)) this.steps.push({ id, kind: "notice", name: "", text: text.slice(0, 300), output: output.slice(0, 12000), state: "completed" });
  }

  finish() {
    for (const step of this.steps) {
      if (step.state === "running") step.state = step.kind === "tool" ? "incomplete" : "completed";
      if (step.state === "waiting") step.state = "cancelled";
    }
  }

  snapshot(): ChatStep[] { return this.steps.map((step) => ({ ...step })); }
}

/** What a live reply's status line says: a message key, the tool for `chat.running`, and why the model service is asked again. */
export type ReplyStatus = { key: "chat.thinking" } | { key: "chat.running"; name: string } | Retry | null;
/** What stands for the `{…}` in a status line's message. */
export const statusVars = (status: NonNullable<ReplyStatus>): Record<string, string> | undefined => (status.key === "chat.running" ? { name: status.name } : "detail" in status ? { detail: status.detail } : undefined);
type StreamEvent = Event & { event?: { type?: string; index?: number; content_block?: { type?: string; name?: string } } };

/**
 * Keeps a live reply's status line up while the turn runs, so a pause between a finished paragraph
 * and the next tool call does not look like a stalled reply. Only streaming text clears it: the
 * text is the sign then. Claude's partial messages mark where each block starts and ends, so a tool
 * call shows as running while its input is still being written. An approval the agent waits for
 * keeps its own line (Chat.tsx sets it on `approval_request`).
 */
export class ReplyActivity {
  private blocks = new Map<number, string>();
  private generating: string | undefined;
  private retrying = false;

  /** The status after `event`, given the steps with it applied; undefined leaves it as it is. */
  next(event: StreamEvent, steps: ChatStep[]): ReplyStatus | undefined {
    const retry = retryOf(event);
    if (retry) {
      // An approval keeps its line.
      if (this.resumed(steps) === undefined) return undefined;
      this.retrying = true;
      return retry;
    }
    const status = this.after(event, steps);
    if (!this.retrying || !goesOn(event)) return status;
    this.retrying = false;
    return status === undefined ? this.resumed(steps) : status;
  }

  private after(event: StreamEvent, steps: ChatStep[]): ReplyStatus | undefined {
    const stream = event.type === "stream_event" ? event.event : undefined;
    if (stream?.delta?.type === "text_delta") return null;
    if (stream?.type === "message_start") {
      this.blocks.clear();
      this.generating = undefined;
      return undefined;
    }
    if (stream?.type === "content_block_start") {
      const kind = stream.content_block?.type ?? "";
      if (typeof stream.index === "number") this.blocks.set(stream.index, kind);
      if (kind !== "tool_use") return undefined;
      this.generating = stream.content_block?.name || "tool";
      return this.resumed(steps);
    }
    if (stream?.type === "content_block_stop") {
      return typeof stream.index === "number" && this.blocks.get(stream.index) === "text" ? this.resumed(steps) : undefined;
    }
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    if (event.type === "assistant") {
      if (blocks.some((b) => b.type === "tool_use")) this.generating = undefined;
      else if (!blocks.some((b) => b.type === "text" && b.text)) return undefined;
      return this.resumed(steps);
    }
    if (event.type === "user" && blocks.some((b) => b.type === "tool_result")) return this.resumed(steps);
    if (event.type === "approval_resolved") return this.resumed(steps);
    return undefined;
  }

  /** The call being written, else the last tool still running, else thinking; unchanged while an approval waits. */
  private resumed(steps: ChatStep[]): ReplyStatus | undefined {
    if (steps.some((s) => s.kind === "approval" && s.state === "waiting")) return undefined;
    if (this.generating) return { key: "chat.running", name: this.generating };
    const tool = steps.findLast((s) => s.kind === "tool" && s.state === "running");
    return tool ? { key: "chat.running", name: tool.name } : { key: "chat.thinking" };
  }
}

/**
 * A conversation's job list applied to its tool rows: a row still `background` takes its job's
 * end. Returns the same array when nothing changed.
 */
export function applyJobs(steps: ChatStep[], jobs: ChatJob[]): ChatStep[] {
  let changed = false;
  const next = steps.map((step) => {
    if (step.state !== "background") return step;
    const job = jobs.find((j) => j.toolUseId && `tool:${j.toolUseId}` === step.id);
    const end = endState(job?.status);
    if (!end) return step;
    changed = true;
    return { ...step, state: end };
  });
  return changed ? next : steps;
}

/** A restored transcript's ordered steps (`TranscriptStep` on the server) as the panel draws them. */
export type HistoryStep = { kind: "text"; text: string } | { kind: "tool"; name: string; input: string; output: string; failed: boolean } | { kind: "notice"; text: string; detail: string };
export const historySteps = (steps: HistoryStep[]): ChatStep[] => steps.map((step, i): ChatStep => step.kind === "text"
  ? { id: `history:${i}`, kind: "text", name: "", text: step.text, output: "", state: "completed" }
  : step.kind === "notice"
  ? { id: `history:${i}`, kind: "notice", name: "", text: step.text, output: step.detail, state: "completed" }
  : delegationStarted(step) !== undefined
  ? { id: `history:${i}`, kind: "delegation", name: step.name, text: step.input, output: step.output, state: "completed", delegationId: delegationStarted(step)! }
  : { id: `history:${i}`, kind: "tool", name: step.name, text: step.input, output: step.output, state: step.failed ? "failed" : "completed" });

/** The delegation a restored `space delegate start` call started; undefined for any other call. */
export const delegationStarted = (step: { input: string; output: string; failed?: boolean }): number | undefined =>
  !step.failed && /\bspace\s+delegate\s+start\b/.test(step.input) ? startedId(step.output) : undefined;

/** How a tool row is drawn: its icon, its localized title, and the one-line summary beside it. */
export type ToolVariant = "bash" | "read" | "write" | "edit" | "search" | "web" | "code" | "task" | "plan" | "monitor" | "other";
const VARIANTS: [RegExp, ToolVariant][] = [
  [/^(bash|pwsh|shell|exec|exec_command|command|command_execution|local_shell|run_command|terminal)$/i, "bash"],
  [/^(read|read_file|read_image|view|notebookread|cat)$/i, "read"],
  [/^(write|write_file|create_file)$/i, "write"],
  [/^(edit|multiedit|notebookedit|apply_patch|patch|file_change|str_replace)$/i, "edit"],
  [/^(grep|glob|ls|list|search|find|toolsearch|codebase_search)$/i, "search"],
  [/^(webfetch|websearch|web_fetch|web_search|fetch|browse)$/i, "web"],
  [/^(run_code|code)$/i, "code"],
  [/^(task|agent|subagent|spawn_agent|send_message|wait_agent)$/i, "task"],
  [/^(todowrite|todo_write|update_plan|task(create|update|list|get))$/i, "plan"],
  [/^monitor$/i, "monitor"],
];
export const toolVariant = (name: string): ToolVariant => {
  const bare = name.replace(/^mcp__.*__/, "");
  return VARIANTS.find(([re]) => re.test(bare))?.[1] ?? "other";
};
/** The first non-empty line, so a long command or a patch still reads as one row. */
export const toolSummary = (text: string): string => text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";

/** Whether a run of calls is all commands, so a folded transcript's head can say what ran. */
export const allCommands = (steps: ChatStep[]): boolean => steps.length > 0 && steps.every((step) => step.kind === "tool" && toolVariant(step.name) === "bash");

/** Runs of consecutive tool calls become one group, so they stack as a tight list between paragraphs. */
export const stepGroups = (steps: ChatStep[]): (ChatStep | ChatStep[])[] => steps.reduce<(ChatStep | ChatStep[])[]>((groups, step) => {
  const last = groups[groups.length - 1];
  if (step.kind !== "tool") groups.push(step);
  else if (Array.isArray(last)) last.push(step);
  else groups.push([step]);
  return groups;
}, []);
