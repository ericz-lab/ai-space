import { type PointerEvent, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { DASHBOARD_COLUMNS } from "../../space/dashboards/types.ts";
import { useLinger } from "../Window.tsx";
import { pageZoom } from "../zoom.ts";
import { Cards, type CardsProps, useCards } from "./BoardCards.tsx";
import { CARD_GAP, CELL, boxOf } from "./canvas-rules.ts";
import { onPage, putOnPage, sizeOnPage, stepOnPage } from "./page-rules.ts";

/**
 * A dashboard's cards on a page of fixed width that scrolls down (docs/dashboards.md#the-page). Its
 * columns get narrower with the window, its rows do not. The cards themselves: BoardCards.tsx.
 */

export type PageHandle = { show: (id: string) => void };

/** This near its top or bottom edge, in px, a carried card scrolls the page. */
const EDGE = 60;

export default function BoardPage({ ref, ...props }: CardsProps & { ref: Ref<PageHandle> }) {
  const { editing } = props;
  const win = useRef<HTMLDivElement>(null);
  const plane = useRef<HTMLUListElement>(null);
  const [width, setWidth] = useState(DASHBOARD_COLUMNS * CELL.w - CARD_GAP);
  useLayoutEffect(() => {
    const el = plane.current;
    if (!el) return;
    const measure = () => el.clientWidth && setWidth(el.clientWidth);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  const cell = { w: (width + CARD_GAP) / DASHBOARD_COLUMNS, h: CELL.h };

  const moved = useRef<string | null>(null);
  const cards = useCards(props, {
    win,
    cell,
    place: onPage,
    put: putOnPage,
    size: sizeOnPage,
    step: (all, id, dx, dy, pull) => {
      const i = all.find((x) => x.id === id);
      return i && pull ? sizeOnPage(all, id, i.w + dx, i.h + dy) : stepOnPage(all, id, dx, dy);
    },
    point: (e) => {
      const box = plane.current!.getBoundingClientRect(), z = pageZoom();
      return { x: (e.clientX - box.left) / z, y: (e.clientY - box.top) / z };
    },
    near: (e) => {
      const { top, bottom } = win.current!.getBoundingClientRect();
      const by = e.clientY < top + EDGE ? -12 : e.clientY > bottom - EDGE ? 12 : 0;
      if (by) win.current!.scrollBy(0, by);
    },
    show: (i) => (moved.current = i.id),
    loose: (b, pulled) =>
      pulled
        ? { ...b, width: Math.max(cell.w / 2 - CARD_GAP, Math.min(width - b.left, b.width)), height: Math.max(cell.h - CARD_GAP, b.height) }
        : { ...b, left: Math.max(0, Math.min(width - b.width, b.left)), top: Math.max(0, Math.min(height, b.top)) },
  });
  const { items, trial, carrying, again, take } = cards;
  const height = Math.max(0, ...items.map((i) => (i.y + i.h) * cell.h - CARD_GAP));

  const show = (id: string) => {
    const el = win.current, i = items.find((x) => x.id === id);
    if (!el || !i || !plane.current) return;
    const b = boxOf(i, cell), pad = plane.current.offsetTop, top = b.top + pad;
    el.scrollTop = Math.min(top - pad, Math.max(el.scrollTop, top + b.height + pad - el.clientHeight));
  };
  useImperativeHandle(ref, () => ({ show }));
  // A card a key moved is drawn first: the page may have grown for it.
  useLayoutEffect(() => {
    if (moved.current) show(moved.current);
    moved.current = null;
  });

  useEffect(() => {
    // A finger that carries a card must not scroll the page too.
    const el = win.current;
    const hold = (e: TouchEvent) => carrying.current && e.preventDefault();
    el?.addEventListener("touchmove", hold, { passive: false });
    return () => el?.removeEventListener("touchmove", hold);
  }, []);

  // The cards still go to their places for a moment after one was let go.
  const changing = useLinger(!!trial, 200);
  return (
    <div
      ref={win}
      className={`bd-page${editing ? " editing" : ""}${changing ? " changing" : ""}`}
      onPointerDown={(e: PointerEvent) => void (carrying.current || take(e))}
      onDragStart={(e) => e.preventDefault()}
      // The page moved under the pointer; near an edge that scrolls it on.
      onScroll={(e) => e.target === e.currentTarget && again.current()}
    >
      <Cards ref={plane} cards={cards} cell={cell} height={height} {...props} />
    </div>
  );
}
