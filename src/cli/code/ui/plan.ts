import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ChatStep } from "../../../space/agents/steps.ts";
import { isTodoTool, type TodoItem, todoItems, todoProgress } from "../../../space/agents/todos.ts";
import type { Strings } from "./strings.ts";
import { accent, bold, dim, good, oneLine } from "./theme.ts";

/** An agent's plan (TodoWrite, `update_plan`): the turn's newest one as a checklist, in place of a row for each update. */

/** Items drawn while the turn runs; the ones around the item being worked on. */
const MOST = 8;

function itemsOf(step: ChatStep): TodoItem[] | null {
  if (step.kind !== "tool" || step.state === "failed" || !isTodoTool(step.name)) return null;
  try {
    return todoItems({ name: step.name, input: JSON.parse(step.text) });
  } catch {
    // Too long to have come whole.
    return null;
  }
}

/** The newest plan among a turn's steps, and the steps without its updates. */
export function splitPlan(steps: ChatStep[]): { plan: TodoItem[]; rest: ChatStep[] } {
  let plan: TodoItem[] = [];
  const rest = steps.filter((step) => {
    const items = itemsOf(step);
    if (items) plan = items;
    return !items;
  });
  return { plan, rest };
}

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
