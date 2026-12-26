import { type PointerEvent, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { CELL_STEP } from "../../space/dashboards/types.ts";
import { decodeValue, number, object } from "../../space/decode.ts";
import { stored } from "../storage.ts";
import { pageZoom } from "../zoom.ts";
import { Cards, type CardsProps, noClick, useCards } from "./BoardCards.tsx";
import { CELL, type View, keepInSight, placed, putAt, showing, sizeTo, viewOn, zoomAt } from "./canvas-rules.ts";
import { SLACK, follow } from "./follow.ts";

/**
 * A dashboard's cards on a canvas without an edge (docs/dashboards.md#the-page). Two fingers or the
 * wheel move the view, and so does dragging the empty canvas; a pinch or ⌘ with the wheel zooms it. The
 * view is this browser's own. The cards themselves: BoardCards.tsx.
 */

export type CanvasHandle = { zoomBy: (way: 1 | -1) => void; fit: () => void; show: (id: string) => void };

/** The page's own margin, as board.css has it. */
const PAD = 28;
const STEPS = [0.2, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2, 3];
const viewKey = (id: string) => `board-view:${id}`;
const savedView = object({ x: number, y: number, z: number });
function viewOf(id: string): View | null {
  try {
    return decodeValue(stored.getJson(viewKey(id)), savedView, viewKey(id));
  } catch {
    return null; // none yet
  }
}

export default function BoardCanvas({ id, onZoom, ref, ...props }: CardsProps & {
  id: string;
  /** The zoom to show, in per cent. */
  onZoom: (percent: number) => void;
  ref: Ref<CanvasHandle>;
}) {
  const { editing } = props;
  // ---- the view: written to the page by hand, so a scroll does not draw every card again
  const win = useRef<HTMLDivElement>(null);
  const cards = useCards(props, {
    win,
    cell: CELL,
    place: placed,
    put: putAt,
    size: sizeTo,
    step: (all, card, dx, dy, pull) => {
      const i = all.find((x) => x.id === card), x = dx * CELL_STEP, y = dy * CELL_STEP;
      return !i ? all : pull ? sizeTo(all, card, i.w + x, i.h + y) : putAt(all, card, i.x + x, i.y + y);
    },
    point: (e) => {
      const p = at(e), v = view.current;
      return { x: (p.x - v.x) / v.z, y: (p.y - v.y) / v.z };
    },
    near: (e) => {
      const p = at(e), v = view.current, { width, height } = size(), edge = 40;
      const push = (n: number, room: number) => (n < edge ? 12 : n > room - edge ? -12 : 0);
      const by = { x: push(p.x, width), y: push(p.y, height) };
      if (by.x || by.y) look({ ...v, x: v.x + by.x, y: v.y + by.y });
    },
    show: (i) => look(showing(view.current, i, size(), PAD)),
  });
  const { items, trial, carrying, busy } = cards;
  const now = useRef({ items });
  now.current = { items };

  const plane = useRef<HTMLUListElement>(null);
  const view = useRef<View>({ x: PAD, y: PAD, z: 1 });
  const kept = useRef(false);
  const keeping = useRef<ReturnType<typeof setTimeout>>(undefined);
  const size = () => ({ width: win.current?.clientWidth ?? 0, height: win.current?.clientHeight ?? 0 });
  const told = useRef(onZoom);
  told.current = onZoom;
  const draw = (v: View) => {
    view.current = v;
    const w = win.current?.style;
    if (plane.current) plane.current.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.z})`;
    w?.setProperty("--dot-x", `${CELL.w * CELL_STEP * v.z}px`);
    w?.setProperty("--dot-y", `${CELL.h * CELL_STEP * v.z}px`);
    w?.setProperty("--at", `${v.x}px ${v.y}px`);
    told.current(Math.round(v.z * 100));
  };
  const look = (v: View) => {
    draw(keepInSight(v, now.current.items, size()));
    kept.current = true;
    clearTimeout(keeping.current);
    keeping.current = setTimeout(() => stored.setJson(viewKey(id), view.current), 300);
  };
  useLayoutEffect(() => {
    const el = win.current;
    if (!el) return;
    const was = viewOf(id);
    kept.current = was !== null;
    // Until the person moves the view, it follows the window; then only the cards stay in sight.
    const measure = () => draw(kept.current ? keepInSight(was && view.current.z === 1 && view.current.x === PAD ? was : view.current, now.current.items, size()) : viewOn(now.current.items, size(), PAD));
    if (was) view.current = was;
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => {
      seen.disconnect();
      if (kept.current) stored.setJson(viewKey(id), view.current);
      clearTimeout(keeping.current);
    };
  }, [id]);

  const zoomTo = (z: number) => look(zoomAt(view.current, z, size().width / 2, size().height / 2));
  useImperativeHandle(ref, () => ({
    zoomBy: (way) => {
      const z = view.current.z;
      const next = way > 0 ? STEPS.find((s) => s > z + 0.005) : STEPS.findLast((s) => s < z - 0.005);
      if (next) zoomTo(next);
    },
    fit: () => look(viewOn(now.current.items, size(), PAD, true)),
    show: (card) => {
      const i = now.current.items.find((x) => x.id === card);
      if (i) look(showing(view.current, i, size(), PAD));
    },
  }));

  /** A pointer's place in the window, in the page's px. */
  const at = (e: { clientX: number; clientY: number }) => {
    const box = win.current!.getBoundingClientRect(), z = pageZoom();
    return { x: (e.clientX - box.left) / z, y: (e.clientY - box.top) / z };
  };

  const wheel = useRef((_: WheelEvent) => {});
  const wheeled = useRef(0);
  wheel.current = (e) => {
    const zoom = e.ctrlKey || e.metaKey;
    // A list in a card scrolls first, unless the canvas is already moving under the pointer.
    if (!zoom && e.timeStamp - wheeled.current > 150 && scrolls(e.target, win.current, e.deltaX, e.deltaY)) return;
    e.preventDefault();
    const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size().height : 1, v = view.current;
    if (zoom) {
      const p = at(e);
      return look(zoomAt(v, v.z * Math.exp(-Math.max(-40, Math.min(40, e.deltaY * px)) / 100), p.x, p.y));
    }
    wheeled.current = e.timeStamp;
    look({ ...v, x: v.x - e.deltaX * px, y: v.y - e.deltaY * px });
  };
  useEffect(() => {
    // React's own wheel listener cannot stop the page from scrolling or zooming.
    const el = win.current;
    const on = (e: WheelEvent) => wheel.current(e);
    el?.addEventListener("wheel", on, { passive: false });
    return () => el?.removeEventListener("wheel", on);
  }, []);

  // ---- pointers: one moves the view, two fingers zoom it as well
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const pan = (e: PointerEvent) => {
    const from = at(e);
    let moved = false;
    fingers.current.set(e.pointerId, from);
    follow(
      e.pointerId,
      (m) => {
        const p = at(m), was = fingers.current.get(m.pointerId)!;
        if (carrying.current) return true;
        if (!moved && fingers.current.size < 2 && Math.hypot(p.x - from.x, p.y - from.y) < SLACK) return true;
        moved = true;
        busy(true);
        const other = [...fingers.current].find(([n]) => n !== m.pointerId)?.[1];
        fingers.current.set(m.pointerId, p);
        const v = view.current;
        if (!other) look({ ...v, x: v.x + p.x - was.x, y: v.y + p.y - was.y });
        else {
          const mid = { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 };
          const by = Math.hypot(p.x - other.x, p.y - other.y) / Math.max(1, Math.hypot(was.x - other.x, was.y - other.y));
          look(zoomAt({ ...v, x: v.x + (p.x - was.x) / 2, y: v.y + (p.y - was.y) / 2 }, v.z * by, mid.x, mid.y));
        }
        return true;
      },
      () => {
        fingers.current.delete(e.pointerId);
        if (!fingers.current.size && !carrying.current) busy(false);
        if (moved) noClick();
      },
    );
  };

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (carrying.current || (e.button !== 0 && e.button !== 1) || cards.take(e)) return;
    pan(e);
  };

  return (
    <div
      ref={win}
      className={`bd-canvas${editing ? " editing" : ""}${trial ? " changing" : ""}`}
      onPointerDown={onDown}
      onDragStart={(e) => e.preventDefault()}
      onScroll={(e) => {
        // The browser scrolls to what gets the focus: that is a move of the view.
        const el = e.currentTarget;
        if (e.target !== el || (!el.scrollLeft && !el.scrollTop)) return;
        const v = view.current, by = { x: el.scrollLeft, y: el.scrollTop };
        el.scrollTo(0, 0);
        look({ ...v, x: v.x - by.x, y: v.y - by.y });
      }}
    >
      <Cards ref={plane} cards={cards} {...props} />
    </div>
  );
}

/** Whether something from `target` up to `end` scrolls that way and has not reached its end. */
function scrolls(target: EventTarget | null, end: Element | null, dx: number, dy: number): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== end; el = el.parentElement) {
    const css = getComputedStyle(el);
    const can = (overflow: string, by: number, pos: number, room: number) => /auto|scroll/.test(overflow) && (by < 0 ? pos > 0 : by > 0 && pos < room - 1);
    if (Math.abs(dy) >= Math.abs(dx) ? can(css.overflowY, dy, el.scrollTop, el.scrollHeight - el.clientHeight) : can(css.overflowX, dx, el.scrollLeft, el.scrollWidth - el.clientWidth)) return true;
  }
  return false;
}
