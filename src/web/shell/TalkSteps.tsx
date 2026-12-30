import { useEffect, useMemo, useRef, useState } from "react";
import { readTodos, todoProgress, type TodoItem } from "../../space/agents/todos.ts";
import type { DevTurn } from "../develop/develop-turns.ts";
import { useKeepPlace } from "../develop/transcript/context.ts";
import { Checklist } from "../develop/transcript/TodoTool.tsx";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";

/** The list of steps each turn wrote, by the turn's id (docs/unified-shell.md#the-list-of-steps); the running turn's is read apart, on top of what the turns before it left. */
export function useStepLists(history: DevTurn[] | null, live: DevTurn | null) {
  const past = useMemo(() => readTodos(history ?? []), [history]);
  const now = useMemo(() => (live ? (readTodos([live], past.tasks).lists.get(live.id) ?? null) : null), [live, past]);
  return { past: past.lists, now };
}

/** This much of the card is a rounded corner and its padding: with less in view, it is not. */
const EDGE = 32;

/**
 * The steps of a turn: open while it runs, each checked off as it is done; then one line that says
 * how far it got and opens again. `onSeen`: whether the open card is in view.
 */
export default function TalkSteps({ items, end, onSeen }: { items: TodoItem[]; end: DevTurn["end"]; onSeen?: (seen: boolean) => void }) {
  const { t } = useLang();
  const running = end === "running";
  const [open, setOpen] = useState(false);
  const keep = useKeepPlace<HTMLButtonElement>(open);
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!running || !onSeen || !card.current) return;
    const look = new IntersectionObserver((seen) => onSeen(seen.at(-1)!.isIntersecting), { root: card.current.closest(".tk-scroll"), rootMargin: `-${EDGE}px 0px` });
    look.observe(card.current);
    return () => {
      look.disconnect();
      onSeen(true);
    };
  }, [running, onSeen]);
  if (running) return <section ref={card} className="tk-list" aria-label={t("talk.list")}><Checklist items={items} /></section>;
  const { done, total } = todoProgress(items);
  const said = done === total ? (total === 1 ? "talk.list.done1" : "talk.list.done") : end === "interrupted" ? "talk.list.stopped" : end === "failed" ? "talk.list.failed" : "talk.list.part";
  return (
    <div className="tk-listed">
      <button type="button" ref={keep.ref} className="tk-workline" aria-expanded={open} onClick={() => (keep.mark(), setOpen(!open))}>
        <span>{t(said, { done, total })}</span>
        <Glyph name="chevron" size={12} />
      </button>
      {open && <section className="tk-list" aria-label={t("talk.list")}><Checklist items={items} ended /></section>}
    </div>
  );
}
