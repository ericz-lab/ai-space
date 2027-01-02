import { fieldsOrNull, type Fields } from "../../src/space/decode.ts";
import type { Call, Ev, Question, Step, StepList, ToolKind } from "./types.ts";

/** Reads an engine's `stream-json` lines: the calls with their results, and the step list as it changed. */

const KINDS: Record<string, ToolKind> = {
  Read: "read", Write: "write", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Glob: "search", Grep: "search", LS: "search",
  Bash: "bash", BashOutput: "bash-output", TaskOutput: "bash-output", KillShell: "kill", KillBash: "kill", TaskStop: "kill",
  TodoWrite: "steps", TaskCreate: "steps", TaskUpdate: "steps", TaskList: "steps", TaskGet: "steps",
  ExitPlanMode: "plan", AskUserQuestion: "question", Agent: "agent", Task: "agent", Skill: "skill", WebFetch: "web", Screenshot: "web",
  StartSession: "session", ListSessions: "session", SendMessage: "mail", Swarm: "swarm", Board: "swarm",
};
export const kindOf = (name: string): ToolKind => KINDS[name] ?? (name.startsWith("mcp__") ? "mcp" : "other");

const list = (v: unknown): Fields[] => (Array.isArray(v) ? v.map(fieldsOrNull).filter((x) => x !== null) : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The text of a message's or a tool result's content: a string, or its text blocks. */
export const textOf = (content: unknown): string => (typeof content === "string" ? content : list(content).map((b) => str(b.text)).filter(Boolean).join("\n"));
export const blocksOf = (ev: Fields): Fields[] => list(fieldsOrNull(ev.message)?.content);

/** Collects calls while the lines come in. */
export class Calls {
  readonly all: Call[] = [];
  readonly steps: StepList[] = [];
  private readonly byId = new Map<string, Call>();
  /** The step list of engines that add and change one step at a time. */
  private readonly tasks = new Map<string, Step>();

  add(ev: Ev, index: number): void {
    const raw = ev.raw;
    const parent = str(raw.parent_tool_use_id) || null;
    if (raw.type === "assistant") {
      const message = str(fieldsOrNull(raw.message)?.id) || `line-${index}`;
      for (const b of blocksOf(raw)) {
        if (b.type !== "tool_use" || this.byId.has(str(b.id))) continue;
        const call: Call = { id: str(b.id), name: str(b.name), kind: kindOf(str(b.name)), input: fieldsOrNull(b.input) ?? {}, turn: ev.turn, message, parent, at: ev.at, index, result: null };
        this.byId.set(call.id, call);
        this.all.push(call);
        if (call.name === "TodoWrite" && !parent) this.steps.push({ at: ev.at, call: this.all.length - 1, message, steps: list(call.input.todos).map((t) => ({ content: str(t.content), status: status(t.status) })) });
      }
    }
    if (raw.type === "user") {
      for (const b of blocksOf(raw)) {
        const call = b.type === "tool_result" ? this.byId.get(str(b.tool_use_id)) : undefined;
        if (!call || call.result) continue;
        call.result = { text: textOf(b.content), isError: b.is_error === true, at: ev.at, index };
        if (!call.parent && !call.result.isError) this.oneStep(call, raw);
      }
    }
  }

  private oneStep(call: Call, raw: Fields): void {
    if (call.name === "TaskCreate") {
      const id = str(fieldsOrNull(fieldsOrNull(raw.tool_use_result)?.task)?.id) || /#(\w+)/.exec(call.result!.text)?.[1] || String(this.tasks.size + 1);
      this.tasks.set(id, { content: str(call.input.subject) || str(call.input.description), status: "pending" });
    } else if (call.name === "TaskUpdate") {
      const id = String(call.input.taskId ?? "");
      const step = this.tasks.get(id);
      if (!step) return;
      if (call.input.status === "deleted") this.tasks.delete(id);
      else if (call.input.status !== undefined) this.tasks.set(id, { ...step, status: status(call.input.status) });
      else return;
    } else return;
    this.steps.push({ at: call.result!.at, call: this.all.indexOf(call), message: call.message, steps: [...this.tasks.values()] });
  }
}

const status = (v: unknown): Step["status"] => (v === "in_progress" || v === "completed" ? v : "pending");

/** The questions of a card. */
export const questionsOf = (input: Fields): Question[] =>
  list(input.questions).map((q) => ({ question: str(q.question), header: str(q.header), multiSelect: q.multiSelect === true, options: list(q.options).map((o) => ({ label: str(o.label), description: str(o.description) })) }));

/** Whether a line is the person's own message taken in, as `--replay-user-messages` says it. */
export const isReplay = (raw: Fields) => raw.type === "user" && raw.isReplay === true && fieldsOrNull(raw.origin)?.kind !== "task-notification";
