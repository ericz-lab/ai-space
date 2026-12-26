import { type KeyboardEvent, type PointerEvent, type ReactNode, type Ref, type RefObject, useMemo, useRef, useState } from "react";
import { type DashboardItem, parseRef } from "../../space/dashboards/types.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { pageZoom } from "../zoom.ts";
import { CARD_GAP, CELL, type Placed, type PxBox, boxOf } from "./canvas-rules.ts";
import { HOLD_MS, SLACK, follow } from "./follow.ts";

/**
 * The cards of a dashboard and how a person moves them, the same on the page (BoardPage.tsx) and on the
 * canvas (BoardCanvas.tsx): a card is dragged by itself and pulled larger at its corner; in Edit mode a
 * finger carries it after a moment, and the arrow keys move it.
 */

type Cell = typeof CELL;
export type CardsProps = {
  items: DashboardItem[];
  editing: boolean;
  nameOf: (i: DashboardItem) => string;
  /** `cell`: the size of one, when it is not the usual. */
  card: (i: DashboardItem, cell?: Cell) => ReactNode;
  onChange: (fn: (items: DashboardItem[]) => DashboardItem[]) => void;
  say: (text: string) => void;
};

type Point = { x: number; y: number };
/** What a layout is to its cards. */
type Ground = {
  /** The element the cards scroll or move in; it has the class `busy` while a pointer has something. */
  win: RefObject<HTMLDivElement | null>;
  cell: Cell;
  place: (items: DashboardItem[]) => Placed[];
  put: (items: Placed[], id: string, x: number, y: number) => Placed[];
  size: (items: Placed[], id: string, w: number, h: number) => Placed[];
  /** An arrow key: `dx`, `dy` are -1, 0 or 1; `pull` changes the size. */
  step: (items: Placed[], id: string, dx: number, dy: number, pull: boolean) => Placed[];
  /** A pointer among the cards, in px at 100%. */
  point: (e: { clientX: number; clientY: number }) => Point;
  /** A card is carried and the pointer is there: near an edge, the view goes on. */
  near: (e: { clientX: number; clientY: number }) => void;
  /** A key moved this card. */
  show: (i: Placed) => void;
  /** The carried or `pulled` card goes with the pointer, kept within this, and its place shows under it; without it the card itself goes step by step. */
  loose?: (b: PxBox, pulled: boolean) => PxBox;
};

/** Where a drag is the control's own. */
const OWN_DRAG = "input, textarea, select, [role=slider], [contenteditable]";

export function useCards({ items: given, editing, onChange, say, nameOf }: CardsProps, ground: Ground) {
  const { t } = useLang();
  const saved = useMemo(() => ground.place(given), [given]);
  // While a card is dragged or pulled, the change is only drawn; it is saved when let go.
  const [trial, setTrial] = useState<{ id: string; items: Placed[]; box?: PxBox | undefined } | null>(null);
  const items = trial?.items ?? saved;
  const now = useRef({ items, ground });
  now.current = { items, ground };
  const change = (fn: (items: Placed[]) => Placed[]) => onChange((all) => fn(ground.place(all)));

  const carrying = useRef(false);
  const again = useRef(() => {});
  const busy = (on: boolean) => ground.win.current?.classList.toggle("busy", on);

  /** Follows a drag that changes a card: `to` gives the cards as they would be, and the box it is pulled to. */
  const carry = (e: PointerEvent, id: string, held: boolean, pulled: boolean, to: (items: Placed[], p: Point) => { items: Placed[]; box: PxBox }) => {
    const from = { x: e.clientX, y: e.clientY }, was = now.current.items, z = pageZoom();
    let last: Point | null = null;
    const start = () => {
      carrying.current = true;
      busy(true);
      setTrial({ id, items: was });
    };
    const timer = held ? setTimeout(start, HOLD_MS) : undefined;
    const go = (m: { clientX: number; clientY: number }) => {
      const { near, point, loose } = now.current.ground;
      near(m);
      last = point(m);
      const next = to(was, last);
      setTrial({ id, items: next.items, box: loose?.(next.box, pulled) });
    };
    follow(
      e.pointerId,
      (m) => {
        if (!carrying.current) {
          if (Math.hypot(m.clientX - from.x, m.clientY - from.y) / z < SLACK) return true;
          if (held) return false; // the finger moves the view
          start();
        }
        go(m);
        again.current = () => go(m);
        return true;
      },
      (done) => {
        clearTimeout(timer);
        again.current = () => {};
        const on = carrying.current;
        carrying.current = false;
        if (!on) return;
        busy(false);
        noClick();
        const end = last;
        if (done && end && to(was, end).items !== was) change((all) => to(all, end).items);
        setTrial(null);
      },
    );
  };

  /** The pointer came down: whether a card, or a control in one, has it to itself. */
  const take = (e: PointerEvent): boolean => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || e.button !== 0) return false;
    const touch = e.pointerType === "touch";
    if (target.closest(OWN_DRAG)) return !touch;
    const item = items.find((i) => i.id === target.closest<HTMLElement>("[data-item]")?.dataset.item);
    if (!item || (touch && !editing) || target.closest(".bd-remove")) return false;
    const { cell, put, size } = ground;
    const p = ground.point(e), b = boxOf(item, cell);
    const pulled = !!target.closest(".bd-resize");
    if (pulled) e.preventDefault();
    carry(e, item.id, touch && !pulled, pulled, pulled
      ? (all, q) => {
          const width = q.x - b.left, height = q.y - b.top;
          return { items: size(all, item.id, (width + CARD_GAP) / cell.w, (height + CARD_GAP) / cell.h), box: { ...b, width, height } };
        }
      : (all, q) => {
          const left = b.left + q.x - p.x, top = b.top + q.y - p.y;
          return { items: put(all, item.id, left / cell.w, top / cell.h), box: { ...b, left, top } };
        });
    return !touch || pulled;
  };

  const onKey = (e: KeyboardEvent<HTMLElement>, i: Placed) => {
    const way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    if (way) {
      e.preventDefault();
      const pull = e.shiftKey, [dx, dy] = way as [number, number];
      const fn = (all: Placed[]) => ground.step(all, i.id, dx, dy, pull);
      const next = fn(items).find((c) => c.id === i.id)!;
      change(fn);
      ground.show(next);
      say(pull ? t("board.size", { name: nameOf(i), w: next.w, h: next.h }) : t("board.at", { name: nameOf(i), x: next.x, y: next.y }));
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      const next = e.currentTarget.nextElementSibling ?? e.currentTarget.previousElementSibling;
      remove(i);
      if (next instanceof HTMLElement) next.focus();
    }
  };
  const remove = (i: Placed) => change((all) => all.filter((c) => c.id !== i.id));

  return { items, trial, carrying, busy, again, take, onKey, remove };
}

/** The cards where they stand. */
export function Cards({ ref, cards, cell, height, editing, nameOf, card }: Pick<CardsProps, "editing" | "nameOf" | "card"> & {
  ref?: Ref<HTMLUListElement>;
  cards: ReturnType<typeof useCards>;
  /** When it is not the usual. */
  cell?: Cell;
  height?: number;
}) {
  const { t } = useLang();
  const { items, trial, onKey, remove } = cards;
  // The elements stay in the order they first came in: moving one in the page would start its app again.
  const order = useRef(new Map<string, number>());
  for (const i of items) if (!order.current.has(i.id)) order.current.set(i.id, order.current.size);
  const drawn = [...items].sort((a, b) => order.current.get(a.id)! - order.current.get(b.id)!);
  const carried = trial?.box && items.find((i) => i.id === trial.id);
  return (
    <ul ref={ref} style={height === undefined ? undefined : { height }}>
      {drawn.map((i) => {
        const name = nameOf(i);
        return (
          <li
            key={i.id}
            data-item={i.id}
            data-kind={parseRef(i.ref)?.kind}
            className={`bd-item${trial?.id === i.id ? " carried" : ""}`}
            style={(trial?.id === i.id && trial.box) || boxOf(i, cell)}
            {...(editing ? { tabIndex: 0, "aria-label": t("board.at", { name, x: i.x, y: i.y }), "aria-describedby": "bd-keys", onKeyDown: (e: KeyboardEvent<HTMLElement>) => onKey(e, i) } : {})}
          >
            <div className="bd-inside" inert={editing}>
              {card(i, cell)}
            </div>
            {editing && (
              <button type="button" className="bd-remove" aria-label={t("board.remove", { name })} title={t("board.remove", { name })} onClick={() => remove(i)}>
                <Glyph name="close" size={10} weight={2.2} />
              </button>
            )}
            <span className="bd-resize" aria-hidden="true" title={t("board.resize", { name })} />
          </li>
        );
      })}
      {carried && <li className="bd-slot" aria-hidden="true" style={boxOf(carried, cell)} />}
    </ul>
  );
}

/** The click that ends a drag is not a click on what was dragged. */
export function noClick(): void {
  const stop = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  addEventListener("click", stop, { capture: true });
  setTimeout(() => removeEventListener("click", stop, { capture: true }));
}
