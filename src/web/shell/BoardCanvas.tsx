import { type KeyboardEvent, type PointerEvent, type ReactNode, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CELL_STEP, type DashboardItem, parseRef } from "../../space/dashboards/types.ts";
import { decodeValue, number, object } from "../../space/decode.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { stored } from "../storage.ts";
import { pageZoom } from "../zoom.ts";
import { CARD_GAP, CELL, type Placed, type View, boxOf, keepInSight, placed, putAt, showing, sizeTo, viewOn, zoomAt } from "./canvas-rules.ts";
import { HOLD_MS, SLACK, follow } from "./follow.ts";

/**
 * A dashboard's cards on a canvas without an edge (docs/dashboards.md#the-page). Two fingers or the
 * wheel move the view, a pinch or ⌘ with the wheel zooms it, and so does dragging the empty canvas; a
 * card is dragged by itself and pulled larger at its corner. The view is this browser's own.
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

/** Where a drag is the control's own. */
const OWN_DRAG = "input, textarea, select, [role=slider], [contenteditable]";

export default function BoardCanvas({ id, items: given, editing, nameOf, card, onChange, onZoom, say, ref }: {
  id: string;
  items: DashboardItem[];
  editing: boolean;
  nameOf: (i: DashboardItem) => string;
  card: (i: DashboardItem) => ReactNode;
  onChange: (fn: (items: Placed[]) => Placed[]) => void;
  /** The zoom to show, in per cent. */
  onZoom: (percent: number) => void;
  say: (text: string) => void;
  ref: Ref<CanvasHandle>;
}) {
  const { t } = useLang();
  const saved = useMemo(() => placed(given), [given]);
  // While a card is dragged or pulled, the change is only drawn; it is saved when let go.
  const [trial, setTrial] = useState<{ id: string; items: Placed[] } | null>(null);
  const items = trial?.items ?? saved;
  const now = useRef({ items, editing });
  now.current = { items, editing };
  // The elements stay in the order they first came in: moving one in the page would start its app again.
  const order = useRef(new Map<string, number>());
  for (const i of items) if (!order.current.has(i.id)) order.current.set(i.id, order.current.size);
  const drawn = [...items].sort((a, b) => order.current.get(a.id)! - order.current.get(b.id)!);

  // ---- the view: written to the page by hand, so a scroll does not draw every card again
  const win = useRef<HTMLDivElement>(null);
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
  const onCanvas = (e: { clientX: number; clientY: number }) => {
    const p = at(e), v = view.current;
    return { x: (p.x - v.x) / v.z, y: (p.y - v.y) / v.z };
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
  const carrying = useRef(false);
  const busy = (on: boolean) => win.current?.classList.toggle("busy", on);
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

  /** Follows a drag that changes a card: `to` gives the cards as they would be, from how they were. */
  const change = (e: PointerEvent, i: Placed, held: boolean, to: (items: Placed[], p: { x: number; y: number }) => Placed[]) => {
    const from = at(e), was = now.current.items;
    let last = was;
    const start = () => {
      carrying.current = true;
      busy(true);
      setTrial({ id: i.id, items: was });
    };
    const timer = held ? setTimeout(start, HOLD_MS) : undefined;
    follow(
      e.pointerId,
      (m) => {
        const p = at(m);
        if (!carrying.current) {
          if (Math.hypot(p.x - from.x, p.y - from.y) < SLACK) return true;
          if (held) return false; // the finger moves the view
          start();
        }
        const v = view.current, { width, height } = size(), edge = 40;
        const push = (n: number, room: number) => (n < edge ? 12 : n > room - edge ? -12 : 0);
        const by = { x: push(p.x, width), y: push(p.y, height) };
        if (by.x || by.y) look({ ...v, x: v.x + by.x, y: v.y + by.y });
        last = to(was, onCanvas(m));
        setTrial({ id: i.id, items: last });
        return true;
      },
      (done) => {
        clearTimeout(timer);
        const on = carrying.current;
        carrying.current = false;
        if (!on) return;
        busy(false);
        noClick();
        const end = last.find((x) => x.id === i.id)!;
        if (done && last !== was) onChange((all) => sizeTo(putAt(all, i.id, end.x, end.y), i.id, end.w, end.h));
        setTrial(null);
      },
    );
  };

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || carrying.current || (e.button !== 0 && e.button !== 1)) return;
    const item = items.find((i) => i.id === target.closest<HTMLElement>("[data-item]")?.dataset.item);
    const touch = e.pointerType === "touch";
    if (e.button === 0 && item && !target.closest(OWN_DRAG) && (!touch || editing) && !target.closest(".bd-remove")) {
      const p = onCanvas(e), b = boxOf(item);
      const pulled = !!target.closest(".bd-resize");
      const off = { x: p.x - b.left, y: p.y - b.top };
      if (pulled) e.preventDefault();
      change(e, item, touch && !pulled, pulled
        ? (all, q) => sizeTo(all, item.id, (q.x - b.left + CARD_GAP) / CELL.w, (q.y - b.top + CARD_GAP) / CELL.h)
        : (all, q) => putAt(all, item.id, (q.x - off.x) / CELL.w, (q.y - off.y) / CELL.h));
      if (!touch || pulled) return;
    } else if (!touch && e.button === 0 && target.closest(OWN_DRAG)) return;
    pan(e);
  };

  const onKey = (e: KeyboardEvent<HTMLElement>, i: Placed) => {
    const way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    if (way) {
      e.preventDefault();
      const [x, y] = way.map((n) => n * CELL_STEP) as [number, number];
      const fn = (all: Placed[]) => (e.shiftKey ? sizeTo(all, i.id, i.w + x, i.h + y) : putAt(all, i.id, i.x + x, i.y + y));
      const next = fn(items).find((c) => c.id === i.id)!;
      onChange(fn);
      look(showing(view.current, next, size(), PAD));
      say(e.shiftKey ? t("board.size", { name: nameOf(i), w: next.w, h: next.h }) : t("board.at", { name: nameOf(i), x: next.x, y: next.y }));
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      const next = e.currentTarget.nextElementSibling ?? e.currentTarget.previousElementSibling;
      onChange((all) => all.filter((c) => c.id !== i.id));
      if (next instanceof HTMLElement) next.focus();
    }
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
      <ul ref={plane}>
        {drawn.map((i) => {
          const name = nameOf(i);
          return (
            <li
              key={i.id}
              data-item={i.id}
              data-kind={parseRef(i.ref)?.kind}
              className={`bd-item${trial?.id === i.id ? " carried" : ""}`}
              style={boxOf(i)}
              {...(editing ? { tabIndex: 0, "aria-label": t("board.at", { name, x: i.x, y: i.y }), "aria-describedby": "bd-keys", onKeyDown: (e: KeyboardEvent<HTMLElement>) => onKey(e, i) } : {})}
            >
              <div className="bd-inside" inert={editing}>
                {card(i)}
              </div>
              {editing && (
                <button type="button" className="bd-remove" aria-label={t("board.remove", { name })} title={t("board.remove", { name })} onClick={() => onChange((all) => all.filter((c) => c.id !== i.id))}>
                  <Glyph name="close" size={10} weight={2.2} />
                </button>
              )}
              <span className="bd-resize" aria-hidden="true" title={t("board.resize", { name })} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The click that ends a drag is not a click on what was dragged. */
function noClick(): void {
  const stop = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  addEventListener("click", stop, { capture: true });
  setTimeout(() => removeEventListener("click", stop, { capture: true }));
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
