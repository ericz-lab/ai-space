import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { AIM_PX, crosses, downwards, EdgePull, missedTurn, SwipeGoal, turns, WheelGesture } from "./pager-rules.ts";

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

/** A swipe whose latest delta is this much, in px, was not slowing down to stop. */
const FAST = 12;
/** How long, in ms, a gesture that caught the row has to show that it is a swipe. */
const UNDECIDED = 50;

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** True when something between `el` and the row scrolls that way itself (a wide table; a widget's list). */
function scrollsItself(el: Element | null, row: Element, way: "x" | "y"): boolean {
  for (let n = el; n && n !== row; n = n.parentElement) {
    const over = way === "x" ? n.scrollWidth - n.clientWidth : n.scrollHeight - n.clientHeight;
    if (over > 1 && /^(auto|scroll)$/.test(getComputedStyle(n)[way === "x" ? "overflowX" : "overflowY"])) return true;
  }
  return false;
}

export type PagerPage = { key: string; body: () => ReactNode };

export default function Pager({ pages, index, onIndex, locked }: { pages: PagerPage[]; index: number; onIndex: (index: number) => void; /** No swipes (edit mode). */ locked: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const [front, setFront] = useState(index);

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
  /** Lets the row stop at other pages again (the gesture that was held to its page is over). */
  const letGo = useRef(() => {});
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
    letGo.current();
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
    /** The pages the row may stop at: only some until it is at rest (`key` names which; "": all). */
    let places = "";
    const stopAt = (key: string, may: (page: number) => boolean) => {
      if (key === places) return;
      places = key;
      [...row.firstElementChild!.children].forEach((page, i) => {
        (page as HTMLElement).style.scrollSnapAlign = may(i) ? "" : "none";
      });
    };
    /** The way of the swipe that the pages short of `aim` are no places for (0: none). */
    let aimed = 0;
    const aimAt = (aim: ReturnType<SwipeGoal["aim"]>) => {
      aimed = aim?.dir ?? 0;
      stopAt(aim ? `${aim.page},${aim.dir}` : "", (page) => !aim || (aim.page - page) * aim.dir <= 0);
    };
    /** The page a gesture is held to: it has not gone far enough to turn one, and the browser takes the row back. */
    let held: number | null = null;
    const hold = (page: number) => {
      held = page;
      stopAt(`only ${page}`, (i) => i === page);
    };
    letGo.current = () => {
      if (held === null && !waiting) return;
      held = null;
      waiting = false;
      aimAt(null);
    };
    /** The gesture went far enough. */
    let meant = false;
    /** The page the browser last said it is snapping to, until the row rests or a gesture catches it. */
    let snapping: number | null = null;
    let resume: ReturnType<typeof setTimeout> | undefined;
    /** The row scrolls on by itself to the page it was going to. */
    const goOn = (page: number) => {
      const to = Math.min(live.current.count - 1, page);
      now().report(to);
      now().glide(to);
      return to;
    };
    const onSnap = (e: Event) => {
      const page = (e as Event & { snapTargetInline?: Element | null }).snapTargetInline;
      const i = page ? [...row.firstElementChild!.children].indexOf(page) : -1;
      snapping = i < 0 ? null : i;
    };
    /** Where the row was going when the gesture caught it between pages. */
    let bound: number | null = null;
    /** The gesture goes up or down, and the row went on to its page by itself. */
    let crossed = false;
    /** The row may stop only at `bound`, until the gesture that caught it turns out to be a swipe. */
    let waiting = false;
    // Where the row was when the gesture began, and whether it was at rest there.
    let from = row.scrollLeft;
    let resting = true;
    // The page the row was scrolling to by itself when the gesture stopped it, and the check that it got on.
    let caught: number | null = null;
    let check: ReturnType<typeof setTimeout> | undefined;
    let left = row.scrollLeft;
    /** Between pages, or pulled past an end (`x`): the edges are hidden (styles.css). */
    const moving = (x: number) => row.toggleAttribute("data-moving", x !== 0 || !restsAt(now().nearest() ?? at.current));
    let pulledX = 0;
    let movedAt = Number.NEGATIVE_INFINITY;
    const onScroll = () => {
      if (row.scrollLeft === left) return;
      left = row.scrollLeft;
      movedAt = performance.now();
      moving(pulledX);
      // The browser scrolls for the gesture that stopped the row: it snaps once that lets go.
      if (caught !== null && auto.current === null && left !== from) now().stop();
      const to = now().nearest();
      if (to !== null && auto.current === null) now().report(to);
    };
    const atRest = () => {
      goal.rest();
      snapping = null;
      bound = null;
      waiting = false;
      held = null;
      // What is left of a gesture up or down, its momentum too, turns no page.
      if (crossed) hold(now().nearest() ?? at.current);
      else aimAt(null);
    };
    const onScrollEnd = () => {
      // Each frame of its own scroll, or the scroll that one took over from.
      if (auto.current !== null) return;
      const to = now().nearest();
      // Fingers that catch the row between two pages end its scroll there: it is still on its way.
      if (to === null || !restsAt(to)) return;
      atRest();
      now().report(to);
      now().settle(to);
    };
    arrived.current = () => {
      // A gesture since it set out has moved nothing so far.
      from = row.scrollLeft;
      resting = true;
      caught = null;
      atRest();
    };
    // The window (or the row, hidden behind a built-in page) changed size: the same page stays.
    let width = row.clientWidth;
    const size = new ResizeObserver(() => {
      if (!row.clientWidth || row.clientWidth === width) return;
      width = row.clientWidth;
      letGo.current();
      now().stop();
      row.scrollTo({ left: at.current * width, behavior: "instant" });
      setFront(at.current);
      left = row.scrollLeft;
      moving(pulledX);
    });
    size.observe(row);

    const gesture = new WheelGesture();
    const pull = new EdgePull();
    // The same gesture up and down, and the page pulled past its top or bottom.
    const down = new WheelGesture();
    const pullDown = new EdgePull();
    let pulledDown = false;
    let pulling = 0;
    let drawn = 0;
    const draw = (t: number) => {
      const x = pull.step(t - drawn, performance.now(), row.clientWidth);
      const y = pullDown.step(t - drawn, performance.now(), row.clientHeight);
      drawn = t;
      row.style.translate = x || y ? `${x}px ${y}px` : "";
      if (!x !== !pulledX) moving(x);
      pulledX = x;
      pulling = pull.active || pullDown.active ? requestAnimationFrame(draw) : 0;
    };
    const drawPull = () => {
      if (pulling) return;
      drawn = performance.now();
      pulling = requestAnimationFrame(draw);
    };
    const onDown = (e: WheelEvent) => {
      // Between pages, or at one that has not got its height yet, the row does not end where the page does.
      if (auto.current !== null || live.current.front !== at.current || !restsAt(at.current)) return;
      if (reducedMotion() || scrollsItself(e.target instanceof Element ? e.target : null, row, "y")) return;
      if (down.coasting) pullDown.release();
      pullDown.back(e.deltaY);
      const past = e.deltaY < 0 ? row.scrollTop <= 1 : row.scrollTop >= row.scrollHeight - row.clientHeight - 1;
      if (!past || (down.coasting && pulledDown)) return;
      // Momentum that runs into the end pushes once; the rest of it does not hold the page there.
      if (down.coasting) pullDown.hit(e.deltaY);
      else pullDown.add(e.deltaY, performance.now());
      pulledDown = true;
      drawPull();
    };
    const onWheel = (e: WheelEvent) => {
      // A pinch, or a part of the page took it (Chromium then leaves all of the gesture cancelable).
      if (e.ctrlKey || e.defaultPrevented) return;
      const { speed } = gesture;
      if (gesture.feed(e.deltaX, e.deltaY, e.timeStamp, e.cancelable)) {
        from = row.scrollLeft;
        const page = now().nearest() ?? at.current;
        resting = auto.current === null && restsAt(page);
        // One that was held to its page went nowhere.
        goal.begin(held === null ? gesture.last : { x: 0, y: 0 }, page, resting, live.current.count, auto.current);
        caught = null;
        // Caught before the browser said where to: a swipe still at speed goes on, others to the nearest.
        // A gesture that did not go sideways itself leaves where the row was going.
        if (resting || auto.current !== null) bound = null;
        else if (snapping !== null) bound = snapping;
        else if (gesture.last.x) bound = meant && Math.abs(speed) >= FAST ? goal.goal : null;
        snapping = null;
        meant = false;
        pulledDown = false;
        crossed = false;
        // A touch too short to say which way it goes ends in the browser taking the row back, in one
        // frame, to the last page it rested at: the only place to stop is where it was going.
        waiting = bound !== null;
        if (waiting) {
          held = null;
          aimed = 0;
          stopAt(`only ${bound}`, (i) => i === bound);
          // That is one frame too. Before the fingers leave, the row goes on by itself; a swipe stops it again.
          clearTimeout(resume);
          const { start } = gesture;
          const on = () => {
            if (!waiting || bound === null || gesture.start !== start || auto.current !== null) return;
            // A touch that moves nothing does not stop the browser: two scrolls at once would shake the row.
            if (performance.now() - movedAt < UNDECIDED / 2) resume = setTimeout(on, UNDECIDED);
            else if (!restsAt(bound)) goOn(bound);
          };
          resume = setTimeout(on, UNDECIDED);
        }
      }
      // It is a swipe: the rules for those say where it may stop.
      if (waiting && Math.abs(gesture.x) >= AIM_PX && Math.abs(gesture.x) > Math.abs(gesture.y)) {
        waiting = false;
        aimAt(null);
      }
      down.feed(e.deltaY, e.deltaX, e.timeStamp, e.cancelable);
      if (!meant && !live.current.locked && e.deltaX && (resting || held !== null)) {
        if (turns(gesture, e.deltaX)) {
          meant = true;
          letGo.current();
        } else if (held === null && !gesture.coasting) hold(at.current);
      }
      // Up or down while the row is between pages. The browser would leave it there until the gesture
      // ends, and then take it back. The fingers do not move it sideways, so the row can go on itself.
      if (!crossed && !live.current.locked && auto.current === null && crosses(gesture)) {
        const near = now().nearest();
        if (near !== null && !restsAt(near)) {
          crossed = true;
          const to = goOn(bound ?? near);
          // Snapping is off by now: with it, a new layout would take the row back to the last page it rested at.
          now().settle(to);
          return;
        }
      }
      if (crossed && auto.current !== null) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        // Down the page the row is coming to rest at: it gets its height now. Only for a gesture
        // that is clearly down: a new layout under a swipe (its first events may go down) shakes it.
        const to = now().nearest();
        if (to !== null && auto.current === null && restsAt(to) && downwards(gesture)) now().settle(to);
        onDown(e);
        return;
      }
      if (live.current.locked || !e.deltaX || scrollsItself(e.target instanceof Element ? e.target : null, row, "x")) return;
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
        else if (gesture.x * aimed < 0) aimAt(null);
      }
      pull.back(e.deltaX);
      const end = row.scrollWidth - row.clientWidth;
      const past = e.deltaX < 0 ? row.scrollLeft <= 1 : row.scrollLeft >= end - 1;
      if (past) {
        if (gesture.coasting || auto.current !== null || reducedMotion()) return;
        pull.add(e.deltaX, performance.now());
        drawPull();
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
    row.addEventListener("scrollsnapchanging", onSnap);
    // Nothing is prevented, but to a passive listener no event is the first (pager-rules.ts). Only
    // that one waits for this page; the rest of the gesture does not.
    row.addEventListener("wheel", onWheel, { passive: false });
    // The client's own swipe (one page per swipe, for a panel without this row) stands back.
    document.documentElement.dataset.panelSwipe = "own";
    return () => {
      row.removeEventListener("scroll", onScroll);
      row.removeEventListener("scrollend", onScrollEnd);
      row.removeEventListener("scrollsnapchanging", onSnap);
      row.removeEventListener("wheel", onWheel);
      size.disconnect();
      cancelAnimationFrame(pulling);
      clearTimeout(check);
      clearTimeout(resume);
      now().stop();
      arrived.current = () => {};
      letGo.current = () => {};
      row.style.translate = "";
      row.removeAttribute("data-moving");
      delete document.documentElement.dataset.panelSwipe;
    };
  }, []);

  return (
    <div className={`pager${locked ? " locked" : ""}`} ref={el} tabIndex={-1}>
      {/* All of them from the start: a page drawn later is drawn during the first swipe, which stutters. */}
      <div className="pager-row">
        {pages.map((p, i) => (
          <div className={`page${i === front ? " front" : ""}`} key={p.key} inert={i !== index}>
            {p.body()}
          </div>
        ))}
      </div>
    </div>
  );
}
