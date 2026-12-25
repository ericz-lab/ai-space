import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { type DashboardItem, parseRef } from "../../space/dashboards/types.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { moveItem } from "./board-rules.ts";
import { HOLD_MS, SLACK, follow } from "./follow.ts";

type Carry = { id: string; over: string | null } | null;

/** A dashboard on a phone: its cards in one column, in their order (docs/dashboards.md#the-page). */
export default function BoardList({ page, items: saved, editing, nameOf, card, onChange, say }: {
  /** What scrolls. */
  page: RefObject<HTMLElement | null>;
  items: DashboardItem[];
  editing: boolean;
  nameOf: (i: DashboardItem) => string;
  card: (i: DashboardItem) => ReactNode;
  onChange: (fn: (items: DashboardItem[]) => DashboardItem[]) => void;
  say: (text: string) => void;
}) {
  const { t } = useLang();
  // While a card is carried, the change is only drawn; it is saved when let go.
  const [trial, setTrial] = useState<DashboardItem[] | null>(null);
  const [carry, setCarry] = useState<Carry>(null);
  const items = trial ?? saved;

  const move = (i: DashboardItem, to: number) => {
    onChange((all) => moveItem(all, i.id, to));
    say(t("board.place", { name: nameOf(i), n: Math.max(0, Math.min(items.length - 1, to)) + 1, total: items.length }));
  };
  const remove = (i: DashboardItem) => onChange((all) => all.filter((x) => x.id !== i.id));

  const onKey = (e: KeyboardEvent, i: DashboardItem, n: number) => {
    const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (by) {
      e.preventDefault();
      move(i, n + by);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      const next = e.currentTarget.nextElementSibling ?? e.currentTarget.previousElementSibling;
      remove(i);
      if (next instanceof HTMLElement) next.focus();
    }
  };

  // ---- carrying a card: it takes the place under the pointer as it goes
  const now = useRef({ items, carry });
  now.current = { items, carry };
  const grid = useRef<HTMLUListElement>(null);
  useEffect(() => {
    // A finger that carries a card must not scroll the page too.
    const el = grid.current;
    const hold = (e: TouchEvent) => now.current.carry && e.preventDefault();
    el?.addEventListener("touchmove", hold, { passive: false });
    return () => el?.removeEventListener("touchmove", hold);
  }, [editing]);

  const cardAt = (x: number, y: number) => (document.elementFromPoint(x, y)?.closest("[data-item]") as HTMLElement | null)?.dataset.item ?? null;
  const pick = (e: PointerEvent<HTMLElement>, id: string) => {
    if (!editing || e.button !== 0 || (e.target instanceof Element && e.target.closest("button"))) return;
    const from = { x: e.clientX, y: e.clientY };
    const touch = e.pointerType === "touch";
    const start = () => setCarry({ id, over: id });
    const timer = touch ? setTimeout(start, HOLD_MS) : undefined;
    follow(
      e.pointerId,
      (m) => {
        const c = now.current.carry;
        if (!c) {
          if (Math.hypot(m.clientX - from.x, m.clientY - from.y) < SLACK) return true;
          if (touch) return false; // a scroll
          start();
          return true;
        }
        scrollNear(page.current, m.clientY);
        const over = cardAt(m.clientX, m.clientY);
        if (!over || over === c.over) return true;
        if (over !== id) setTrial(moveItem(now.current.items, id, now.current.items.findIndex((x) => x.id === over)));
        setCarry({ id, over });
        return true;
      },
      (done) => {
        clearTimeout(timer);
        const { items: at, carry: c } = now.current;
        if (done && c) onChange((all) => moveItem(all, id, at.findIndex((x) => x.id === id)));
        setCarry(null);
        setTrial(null);
      },
    );
  };

  return (
    <ul ref={grid} className={`bd-list${editing ? " editing" : ""}`}>
      {items.map((i, n) => {
        const name = nameOf(i);
        return (
          <li
            key={i.id}
            data-item={i.id}
            data-kind={parseRef(i.ref)?.kind}
            className={`bd-item${carry?.id === i.id ? " carried" : ""}`}
            style={{ "--rows": Math.ceil(i.h) } as CSSProperties}
            {...(editing ? { tabIndex: 0, "aria-label": t("board.place", { name, n: n + 1, total: items.length }), "aria-describedby": "bd-keys", onKeyDown: (e: KeyboardEvent) => onKey(e, i, n), onPointerDown: (e: PointerEvent<HTMLElement>) => pick(e, i.id) } : {})}
          >
            <div className="bd-inside" inert={editing}>
              {card(i)}
            </div>
            {editing && (
              <button type="button" className="bd-remove" aria-label={t("board.remove", { name })} title={t("board.remove", { name })} onClick={() => remove(i)}>
                <Glyph name="close" size={10} weight={2.2} />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Near the page's top or bottom edge, a carried card scrolls it. */
function scrollNear(page: HTMLElement | null, y: number): void {
  if (!page) return;
  const { top, bottom } = page.getBoundingClientRect();
  if (y < top + 60) page.scrollBy(0, -16);
  else if (y > bottom - 60) page.scrollBy(0, 16);
}
