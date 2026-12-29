import { toolVariant } from "./steps.ts";

/**
 * An agent's to-do list (Claude Code's TodoWrite and Task tools, Codex's plan) out of the calls that write
 * it; pure, shared by the panel (src/web) and the terminal chat (src/cli/code/ui).
 */

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** A tool call as far as a list is read from it. `result`: what the runtime adds to the words of `output`. */
export type TodoCall = { kind: "tool"; name: string; input: Rec; output: string; state: string; result?: Rec };
/** A turn whose steps of kind `tool` are such calls. */
export type TodoTurn = { id: string; steps: readonly (TodoCall | { kind: string })[] };
const isCall = (step: TodoCall | { kind: string }): step is TodoCall => step.kind === "tool";

export const isTodoTool = (name: string): boolean => !/^mcp__/.test(name) && toolVariant(name) === "plan";

export type TodoItem = { text: string; status: "pending" | "active" | "done" };

const todoStatus = (v: unknown): TodoItem["status"] => (v === "completed" ? "done" : v === "in_progress" || v === "inProgress" ? "active" : "pending");

/** The whole list a TodoWrite or a Codex plan carries; null for any other call, one of the Task tools' too. */
export function todoItems(step: Pick<TodoCall, "name" | "input">): TodoItem[] | null {
  if (!isTodoTool(step.name)) return null;
  const raw = Array.isArray(step.input.todos) ? step.input.todos : Array.isArray(step.input.plan) ? step.input.plan : null;
  return raw && raw.map(rec).filter((t): t is Rec => !!t).map((t) => ({ text: str(t.content) || str(t.step) || "", status: todoStatus(t.status) }));
}

/** The tasks of Claude Code's Task tools by their ids, as the calls read so far left them. */
type Tasks = ReadonlyMap<string, TodoItem>;

/**
 * The tasks after one more call of the Task tools (TaskCreate, TaskUpdate, TaskList), each of which
 * tells one thing: its id stands in the result, structured in the stream and in Claude Code's own
 * lines, as words in every other transcript. `wrote`: the call changed the list, not only read it.
 */
function withTaskCall(tasks: Tasks, step: TodoCall): { tasks: Tasks; wrote: boolean } | null {
  const name = step.name.toLowerCase();
  if (name === "taskcreate") {
    const id = str(rec(step.result?.task)?.id) ?? /^Task #(\S+) created/.exec(step.output)?.[1];
    return id ? { tasks: new Map([...tasks, [id, { text: str(step.input.subject) ?? "", status: "pending" }]]), wrote: true } : null;
  }
  if (name === "taskupdate") {
    const id = String(step.input.taskId);
    const known = tasks.get(id);
    if (!known || !step.output || step.output.startsWith("Task not found")) return null;
    const next = new Map(tasks);
    if (step.input.status === "deleted") next.delete(id);
    else next.set(id, { text: str(step.input.subject) ?? known.text, status: step.input.status === undefined ? known.status : todoStatus(step.input.status) });
    return { tasks: next, wrote: true };
  }
  if (name === "tasklist") {
    const read = [...step.output.matchAll(/^#(\S+) \[(\w+)\] (.*?)(?: \[blocked by [^\]]*\])?$/gm)];
    return read.length ? { tasks: new Map(read.map((m) => [m[1]!, { text: m[3]!, status: todoStatus(m[2]) }])), wrote: false } : null;
  }
  return null;
}

export type TodoLists = {
  /** Each turn that wrote its list, by the turn's id, with the list as that turn left it. */
  lists: ReadonlyMap<string, TodoItem[]>;
  tasks: Tasks;
};

/**
 * The to-do list each turn wrote (docs/develop.md#transcript). Claude Code's tasks outlive a turn, so
 * a later one may only change them: `before` is what the turns in front of these left. Once all of
 * them are done, what the next turn creates is a new list.
 */
export function readTodos(turns: readonly TodoTurn[], before: Tasks = new Map()): TodoLists {
  const lists = new Map<string, TodoItem[]>();
  let tasks = before;
  for (const turn of turns) {
    if ([...tasks.values()].every((t) => t.status === "done")) tasks = new Map();
    let own: TodoItem[] = [];
    for (const s of turn.steps) {
      if (!isCall(s) || s.state === "failed") continue;
      const whole = todoItems(s);
      const next = whole ? null : withTaskCall(tasks, s);
      if (next) tasks = next.tasks;
      if (whole || next?.wrote) own = whole ?? [...tasks.values()];
    }
    if (own.length) lists.set(turn.id, own);
  }
  return { lists, tasks };
}

/** What the pinned bar shows: done of all, and the item being worked on (else the next one). */
export function todoProgress(items: TodoItem[]): { done: number; total: number; current: TodoItem | null } {
  return { done: items.filter((t) => t.status === "done").length, total: items.length, current: items.find((t) => t.status === "active") ?? items.find((t) => t.status === "pending") ?? null };
}
