import { useState } from "react";
import { todoItems, todoProgress, type TodoItem } from "../../../space/agents/todos.ts";
import type { ToolStep } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";
import { Row } from "./Row.tsx";

/** How a step stands, drawn: a filled check, a turning ring, a dashed ring; a bar in a ring where the work ended on it. */
function TodoMark({ status, ended }: { status: TodoItem["status"]; ended: boolean }) {
  const { t } = useLang();
  const left = ended && status === "active";
  return (
    <svg className="develop-todo-mark" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={t(left ? "develop.t.todo.left" : `develop.t.todo.${status}`)}>
      {status === "done" ? (
        <>
          <circle cx="8" cy="8" r="7" fill="currentColor" stroke="none" />
          <path className="develop-todo-check" d="M5 8.3L7.1 10.3L11 6" />
        </>
      ) : left ? (
        <>
          <circle cx="8" cy="8" r="6.3" />
          <path d="M5.6 8H10.4" />
        </>
      ) : status === "active" ? (
        <>
          <circle cx="8" cy="8" r="6.3" opacity=".3" />
          <path d="M8 1.7A6.3 6.3 0 0 1 14.3 8" />
        </>
      ) : <circle cx="8" cy="8" r="6.3" strokeDasharray="2.4 2.55" />}
    </svg>
  );
}

/** A to-do list (Claude Code's, Codex's plan) as a checklist; `ended`: nobody works on it now. */
export function Checklist({ items, ended = false }: { items: TodoItem[]; ended?: boolean }) {
  return (
    <ul className={`develop-todo${ended ? " ended" : ""}`}>
      {items.map((item, i) => (
        <li key={i} className={item.status}>
          <TodoMark status={item.status} ended={ended} />
          <span>{item.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** One update of the list among the calls: "3 of 7" and the list as it stood then a click away (nothing turns in it), or the one task the call names. The list as it stands now is above the message box. */
export default function TodoTool({ step }: { step: ToolStep }) {
  const { t } = useLang();
  const items = todoItems(step);
  const { done, total, current } = todoProgress(items ?? []);
  const { subject, taskId } = step.input;
  const about = current?.text ?? (typeof subject === "string" ? subject : typeof taskId === "string" ? `#${taskId}` : undefined);
  return (
    <Row step={step} glyph="plan" title={t("develop.t.todo")} summary={about} meta={total ? t("develop.t.todoOf", { done, total }) : undefined}>
      {items?.length ? <Checklist items={items} /> : null}
    </Row>
  );
}

/**
 * A to-do list pinned above the message box: "3 of 7" and the item being worked on; the whole list a
 * click away. Hidden when there is none, or when every item is done and no turn runs.
 */
export function DevelopTodoBar({ items, running }: { items: TodoItem[] | null; running: boolean }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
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
      {open && <Checklist items={items} ended={!running} />}
    </div>
  );
}
