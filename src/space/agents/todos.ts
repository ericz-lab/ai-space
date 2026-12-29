/**
 * An agent's to-do list (Claude Code's TodoWrite, Codex's plan) out of the call that updates it; pure,
 * shared by the panel (src/web/develop) and the terminal chat (src/cli/code/ui).
 */

export type TodoItem = { text: string; status: "pending" | "active" | "done" };

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export const isTodoTool = (name: string): boolean => /^(todowrite|todo_write|update_plan)$/i.test(name);

/** The call's items; null for any other tool's call. */
export function todoItems(step: { name: string; input: unknown }): TodoItem[] | null {
  if (!isTodoTool(step.name)) return null;
  const { todos, plan } = rec(step.input) ?? {};
  const raw = list(todos).length ? list(todos) : list(plan);
  return raw.map(rec).filter((t): t is Rec => !!t).map((t) => {
    const status = str(t.status) ?? "";
    const done = status === "completed";
    const active = status === "in_progress" || status === "inProgress";
    const text = (active && str(t.activeForm)) || str(t.content) || str(t.step) || "";
    return { text, status: done ? "done" : active ? "active" : "pending" };
  });
}

/** Done of all, and the item being worked on (else the next one). */
export function todoProgress(items: TodoItem[]): { done: number; total: number; current: TodoItem | null } {
  return { done: items.filter((t) => t.status === "done").length, total: items.length, current: items.find((t) => t.status === "active") ?? items.find((t) => t.status === "pending") ?? null };
}
