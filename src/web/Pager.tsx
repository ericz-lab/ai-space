import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { downwards, EdgePull, missedTurn, SwipeGoal, WheelGesture } from "./pager-rules.ts";

// The row of pages inside the desktop client (docs/panel.md#the-row-in-the-desktop-client): one
// scroller, sideways between the pages (scroll snap, one page a swipe) and down the page in front.
// The browser scrolls it, so a page follows the fingers, a swipe during the last one's momentum
// counts, and a busy page does not hold it up. It is one scroller for both ways on purpose: Chromium
// gives a whole gesture to the innermost scroller its first event can move, so pages that scrolled
// themselves would take every swipe that starts a little downwards.
//
// Only the page in front (`.front`) is as tall as its content. The others are one window tall, cut
// there and held at the top of the window, so a page comes in from its top however far down the
// one in front is. `front` follows once the row has come to rest, or sooner when that moves nothing.

/** How long the row takes to scroll to a page by itself, in ms. */
const GLIDE = 320;

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** True when something between `el` and the row scrolls sideways itself (a wide table, a code block). */
function scrollsSideways(el: Element | null, row: Element): boolean {
  for (let n = el; n && n !== row; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 1 && /^(auto|scroll)$/.test(getComputedStyle(n).overflowX)) return true;
  }
  return false;
}

export type PagerPage = { key: string; body: () => ReactNode };

export default function Pager({ pages, index, onIndex, locked }: { pages: PagerPage[]; index: number; onIndex: (index: number) => void; /** No swipes (edit mode). */ locked: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const [front, setFront] = useState(index);
  // The page the panel opens on is drawn first, the rest once it is on the screen.
  const [all, setAll] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setAll(true), 300);
    return () => clearTimeout(timer);
  }, []);

  /** The page the row is scrolling to by itself, if it is: the pages it passes are not reported. */
  const auto = useRef<number | null>(null);
  /** The page the last render, or a scroll since, is at. */
  const at = useRef(index);
  /** Pages reported and not drawn yet: a late render of one the row has left since is no move to it. */
  const reported = useRef(new Set<number>());
  const live = useRef({ index, front, locked, count: pages.length, onIndex });
  live.current = { index, front, locked, count: pages.length, onIndex };

  const nearest = () => {
    const row = el.current;
    return row && row.clientWidth ? Math.max(0, Math.min(live.current.count - 1, Math.round(row.scrollLeft / row.clientWidth))) : null;
  };
  /** Gives the page the row is at its full height, from its top. */
  const settle = (to: number) => {
    const row = el.current;
    if (!row || to === live.current.front) return;
    flushSync(() => setFront(to));
    if (row.scrollTop) row.scrollTop = 0;
  };
  const frame = useRef(0);
  /** Stops the row's own scroll where it is. Snapping is still off: at once, it would jump to a page. */
  const halt = () => {
    cancelAnimationFrame(frame.current);
    auto.current = null;
  };
  /** Gives the row back to the browser's snapping. */
  const stop = () => {
    halt();
    if (el.current) el.current.style.scrollSnapType = "";
  };
  /**
   * The row scrolls to a page by itself. Frame by frame, not the browser's smooth scroll: that one
   * goes on under a swipe, and the two of them shake the page. This one stops for it.
   */
  const glide = (to: number) => {
    const row = el.current!;
    halt();
    const from = row.scrollLeft;
    const left = to * row.clientWidth;
    if (Math.abs(left - from) < 1 || reducedMotion()) {
      row.scrollLeft = left;
      stop();
      return settle(to);
    }
    auto.current = to;
    // The browser would move each frame's place to a page.
    row.style.scrollSnapType = "none";
    let began = 0;
    const draw = (t: number) => {
      began ||= t;
      const p = Math.min(1, (t - began) / GLIDE);
      row.scrollLeft = p < 1 ? from + (left - from) * (1 - (1 - p) ** 3) : left;
      if (p < 1) {
        frame.current = requestAnimationFrame(draw);
        return;
      }
      stop();
      calls.current.settle(to);
      arrived.current();
    };
    frame.current = requestAnimationFrame(draw);
  };
  const report = (to: number) => {
    if (to === at.current) return;
    at.current = to;
    reported.current.add(to);
    live.current.onIndex(to);
  };
  const calls = useRef({ nearest, settle, report, glide, halt, stop });
  calls.current = { nearest, settle, report, glide, halt, stop };
  /** Told when the row got to a page by itself. */
  const arrived = useRef(() => {});

  // The panel moved to a page (an arrow, an edge, a link): the row scrolls there. A move that came
  // from the row's own scrolling is left to it.
  const shown = useRef(false);
  useLayoutEffect(() => {
    const row = el.current;
    if (!row) return;
    const first = !shown.current;
    shown.current = true;
    const own = reported.current.has(index);
    if (at.current === index) reported.current.clear();
    if (!first && (own || at.current === index)) return;
    reported.current.clear();
    at.current = index;
    if (first) row.scrollLeft = index * row.clientWidth;
    if (!first) glide(index);
  }, [index]);

  // PageDown, Space and the arrows scroll the element with the focus; with none, only the document.
  // A page that is left (`inert`) drops the focus it had.
  useEffect(() => {
    if (document.activeElement === document.body) el.current?.focus({ preventScroll: true });
  }, [index]);

  useEffect(() => {
    const row = el.current;
    if (!row) return;
    const now = () => calls.current;
    const restsAt = (page: number) => Math.abs(row.scrollLeft - page * row.clientWidth) <= 1;
    const goal = new SwipeGoal();
    /** The pages short of `aim` are no places to stop at until the row is at rest (none: all are). */
    let aimed = "";
    const aimAt = (aim: ReturnType<SwipeGoal["aim"]>) => {
      const key = aim ? `${aim.page},${aim.dir}` : "";
      if (key === aimed) return;
      aimed = key;
      [...row.firstElementChild!.children].forEach((page, i) => {
        (page as HTMLElement).style.scrollSnapAlign = aim && (aim.page - i) * aim.dir > 0 ? "none" : "";
      });
    };
    // Where the row was when the gesture began, and whether it was at rest there.
    let from = row.scrollLeft;
    let resting = true;
    // The page the row was scrolling to by itself when the gesture stopped it, and the check that it got on.
    let caught: number | null = null;
    let check: ReturnType<typeof setTimeout> | undefined;
    let left = row.scrollLeft;
    const onScroll = () => {
      if (row.scrollLeft === left) return;
      left = row.scrollLeft;
      // The browser scrolls for the gesture that stopped the row: it snaps once that lets go.
      if (caught !== null && auto.current === null && left !== from) now().stop();
      const to = now().nearest();
      if (to !== null && auto.current === null) now().report(to);
    };
    const onScrollEnd = () => {
      // Each frame of its own scroll, or the scroll that one took over from.
      if (auto.current !== null) return;
      const to = now().nearest();
      // Fingers that catch the row between two pages end its scroll there: it is still on its way.
      if (to === null || !restsAt(to)) return;
      goal.rest();
      aimAt(null);
      now().report(to);
      now().settle(to);
    };
    arrived.current = () => {
      // A gesture since it set out has moved nothing so far.
      from = row.scrollLeft;
      resting = true;
      caught = null;
      goal.rest();
      aimAt(null);
    };
    // The window (or the row, hidden behind a built-in page) changed size: the same page stays.
    let width = row.clientWidth;
    const size = new ResizeObserver(() => {
      if (!row.clientWidth || row.clientWidth === width) return;
      width = row.clientWidth;
      now().stop();
      row.scrollTo({ left: at.current * width, behavior: "instant" });
      setFront(at.current);
    });
    size.observe(row);

    const gesture = new WheelGesture();
    const pull = new EdgePull();
    let pulling = 0;
    let drawn = 0;
    const draw = (t: number) => {
      const x = pull.step(t - drawn, performance.now(), row.clientWidth);
      drawn = t;
      row.style.translate = x ? `${x}px` : "";
      pulling = pull.active ? requestAnimationFrame(draw) : 0;
    };
    const onWheel = (e: WheelEvent) => {
      // A pinch, or a part of the page took it (Chromium then leaves all of the gesture cancelable).
      if (e.ctrlKey || e.defaultPrevented) return;
      if (gesture.feed(e.deltaX, e.deltaY, e.timeStamp, e.cancelable)) {
        from = row.scrollLeft;
        const page = now().nearest() ?? at.current;
        resting = auto.current === null && restsAt(page);
        goal.begin(gesture.last, page, resting, live.current.count, auto.current);
        caught = null;
      }
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        // Down the page the row is coming to rest at: it gets its height now. Only for a gesture
        // that is clearly down: a new layout under a swipe (its first events may go down) shakes it.
        const to = now().nearest();
        if (to !== null && auto.current === null && downwards(gesture)) now().settle(to);
        return;
      }
      if (live.current.locked || !e.deltaX || scrollsSideways(e.target instanceof Element ? e.target : null, row)) return;
      if (auto.current !== null && !gesture.coasting && !gesture.done) {
        caught = auto.current;
        now().halt();
        from = row.scrollLeft;
        // Something else took the gesture, and it was too short for a page: on to where it was going.
        clearTimeout(check);
        check = setTimeout(() => {
          if (caught !== null && auto.current === null && row.scrollLeft === from) now().glide(caught);
        }, 300);
      }
      if (gesture.coasting) pull.release();
      else if (!resting) {
        const aim = goal.aim(gesture, row.scrollLeft / row.clientWidth, live.current.count);
        if (aim) aimAt(aim);
        // Turned round before it let go: the pages it came past are places to stop at again.
        else if (aimed && gesture.x * Number(aimed.split(",")[1]) < 0) aimAt(null);
      }
      pull.back(e.deltaX);
      const end = row.scrollWidth - row.clientWidth;
      const past = e.deltaX < 0 ? row.scrollLeft <= 1 : row.scrollLeft >= end - 1;
      if (past) {
        if (gesture.coasting || auto.current !== null || reducedMotion()) return;
        pull.add(e.deltaX, performance.now());
        if (!pulling) {
          drawn = performance.now();
          pulling = requestAnimationFrame(draw);
        }
        return;
      }
      // Scrolled by the browser; or on its way there, unless the gesture itself stopped it.
      const still = () => auto.current === null && row.scrollLeft === from && (resting || caught !== null);
      if (!still()) return;
      const turn = missedTurn(gesture, e.timeStamp);
      if (!turn) return;
      gesture.done = true;
      const { start } = gesture;
      // After a busy moment a whole swipe's events come at once, before this page hears of the
      // scrolling they did: two frames on it has.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!row.isConnected || gesture.start !== start || !still()) return;
          const to = Math.max(0, Math.min(live.current.count - 1, (caught ?? live.current.index) + turn));
          caught = null;
          if (to === at.current) now().glide(to);
          else live.current.onIndex(to);
        });
      });
    };
    row.addEventListener("scroll", onScroll, { passive: true });
    row.addEventListener("scrollend", onScrollEnd);
    // Nothing is prevented, but to a passive listener no event is the first (pager-rules.ts). Only
    // that one waits for this page; the rest of the gesture does not.
    row.addEventListener("wheel", onWheel, { passive: false });
    // The client's own swipe (one page per swipe, for a panel without this row) stands back.
    document.documentElement.dataset.panelSwipe = "own";
    return () => {
      row.removeEventListener("scroll", onScroll);
      row.removeEventListener("scrollend", onScrollEnd);
      row.removeEventListener("wheel", onWheel);
      size.disconnect();
      cancelAnimationFrame(pulling);
      clearTimeout(check);
      now().stop();
      arrived.current = () => {};
      row.style.translate = "";
      delete document.documentElement.dataset.panelSwipe;
    };
  }, []);

  return (
    <div className={`pager${locked ? " locked" : ""}`} ref={el} tabIndex={-1}>
      <div className="pager-row">
        {pages.map((p, i) => (
          <div className={`page${i === front ? " front" : ""}`} key={p.key} inert={i !== index}>
            {(all || i === index) && p.body()}
          </div>
        ))}
      </div>
    </div>
  );
}
