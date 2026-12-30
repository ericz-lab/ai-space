import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ChatStep } from "../../../space/agents/steps.ts";
import { type TodoCall, type TodoItem, isTodoTool, readTodos, todoProgress } from "../../../space/agents/todos.ts";
import { isFields } from "../../../space/decode.ts";
import type { CodeTurn } from "../types.ts";
import type { Strings } from "./strings.ts";
import { accent, bold, dim, good, oneLine } from "./theme.ts";

/** An agent's plan (TodoWrite, the Task tools, `update_plan`): the turn's newest one as a checklist, in place of a row for each update. */

/** Items drawn while the turn runs; the ones around the item being worked on. */
const MOST = 8;

/** The call as the list is read from it; null for one that writes none, or came too long to be whole. */
function callOf(step: ChatStep): TodoCall | null {
  if (step.kind !== "tool" || !isTodoTool(step.name)) return null;
  try {
    const input: unknown = JSON.parse(step.text || "{}");
    return isFields(input) ? { kind: "tool", name: step.name, input, output: step.output, state: step.state } : null;
  } catch {
    return null;
  }
}

/** The list each turn wrote, by the turn's id: a later turn may only tick off what an earlier one listed. */
export const plansOf = (turns: CodeTurn[]): ReadonlyMap<string, TodoItem[]> => readTodos(turns.map(({ id, steps }) => ({ id, steps: steps.flatMap((step) => callOf(step) ?? []) }))).lists;

/** A turn's steps without the calls its plan is drawn from. A failed one keeps its row. */
export const withoutPlan = (steps: ChatStep[]): ChatStep[] => steps.filter((step) => step.state === "failed" || !callOf(step));

export function planLines(items: TodoItem[], live: boolean, t: Strings, width: number): string[] {
  if (!items.length) return [];
  const { done, total, current } = todoProgress(items);
  const head = `${current ? (live ? accent("○") : dim("■")) : good("✓")} ${t.tool.plan} ${t.todoOf(done, total)} ${dim(`· ${current ? oneLine(current.text) : t.todoDone}`)}`;
  // Finished and over: the head says all of it.
  const at = current ? items.indexOf(current) : 0;
  const from = live ? Math.max(0, Math.min(at - 2, total - MOST)) : 0;
  const shown = !current && !live ? [] : items.slice(from, live ? from + MOST : total);
  const rows = shown.map(({ text, status }) => (status === "done" ? `${good("✓")} ${dim(oneLine(text))}` : status === "active" ? `${accent("○")} ${bold(oneLine(text))}` : `${dim("-")} ${oneLine(text)}`));
  if (shown.length && shown.length < total) rows.push(dim(t.todoMore(total - shown.length)));
  return [head, ...rows.map((row) => `    ${row}`)].map((line) => truncateToWidth(line, width, "…"));
}
