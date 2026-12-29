import { useState } from "react";
import { type TodoItem, todoItems, todoProgress } from "../../../space/agents/todos.ts";
import { latestTodos, type DevTurn, type ToolStep } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";
import { Row } from "./Row.tsx";

/** A to-do list (Claude Code's TodoWrite, Codex's plan) as a checklist. */
export function Checklist({ items }: { items: TodoItem[] }) {
  const { t } = useLang();
  return (
    <ul className="develop-todo">
      {items.map((item, i) => (
        <li key={i} className={item.status}>
          <span className="develop-todo-box" aria-label={t(`develop.t.todo.${item.status}`)} />
          <span>{item.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** An update of the list in the transcript: "3 of 7" in the row, the checklist open below it. */
export default function TodoTool({ step }: { step: ToolStep }) {
  const { t } = useLang();
  const items = todoItems(step) ?? [];
  const { done, total, current } = todoProgress(items);
  return (
    <Row step={step} glyph="plan" title={t("develop.t.todo")} summary={current?.text} meta={total ? t("develop.t.todoOf", { done, total }) : undefined} open>
      {items.length > 0 && <Checklist items={items} />}
    </Row>
  );
}

/**
 * The session's newest to-do list pinned above the message box (the shell mounts it): "3 of 7" and
 * the item being worked on; the whole list a click away. Hidden when there is none, or when every
 * item is done and no turn runs.
 */
export function DevelopTodoBar({ turns, running }: { turns: DevTurn[]; running: boolean }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const items = latestTodos(turns);
  if (!items?.length) return null;
  const { done, total, current } = todoProgress(items);
  if (done === total && !running) return null;
  return (
    <div className={`develop-todobar${open ? " open" : ""}`}>
      <button type="button" className="develop-todobar-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="develop-todobar-count">{t("develop.t.todoOf", { done, total })}</span>
        <span className="develop-todobar-meter" aria-hidden="true"><span style={{ width: `${Math.round((done / total) * 100)}%` }} /></span>
        <span className="develop-todobar-current">{current ? current.text : t("develop.t.todoDone")}</span>
      </button>
      {open && <Checklist items={items} />}
    </div>
  );
}
