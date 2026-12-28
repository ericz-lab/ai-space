import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { scrollBehavior } from "../motion.ts";

/**
 * Where the reader is in a conversation (docs/unified-shell.md#the-shell). At the newest words the
 * view follows them; anywhere else it stays on what is being read, whatever changes above or below it:
 * an older part of the transcript arrives, a picture gets its height, a turn takes another form.
 * The page does this itself, with the browser's own scroll anchoring off: Safari has none.
 */

/** This close to the end, a reader coming down is at the end. */
const NEAR = 60;
/** Differences below this are rounding. */
const SAME = 1.5;

/** Moves up smaller than this may be the content's own, when it changed since the last look. */
const OWN = 200;

export type Place = { top: number; height: number; view: number };
/**
 * Whether the view still follows the newest words after a scroll: at the end it does, and coming down
 * to it; the smallest move up lets go. Content that got shorter moves the view up too, and may have
 * grown again by the time the scroll is told: with another height a small move says nothing of the
 * person, whose finger and wheel are heard on their own.
 */
export function follows(was: boolean, before: Place, now: Place): boolean {
  const left = now.height - now.view - now.top;
  if (left <= SAME) return true;
  const changed = now.height !== before.height || now.view !== before.view;
  if (now.top < before.top - (changed && was ? OWN : 0.5)) return false;
  return was || (now.top > before.top && left < NEAR);
}

type Mark = { el: Element; top: number }[];

/** What stands at the top of the view, from the turn down to the line, each with where it is. */
function markOf(box: HTMLElement, col: HTMLElement): Mark {
  const edge = box.getBoundingClientRect().top;
  const mark: Mark = [];
  let el: Element | undefined = col;
  for (let depth = 0; el && depth < 8; depth++) {
    // Children stand one under another: the first whose foot is in view, found by halves.
    const kids: HTMLCollection = el.children;
    let lo = 0;
    let hi = kids.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (kids[mid]!.getBoundingClientRect().bottom > edge) hi = mid;
      else lo = mid + 1;
    }
    el = kids[lo];
    if (el) mark.push({ el, top: el.getBoundingClientRect().top - edge });
  }
  return mark;
}

/** Follow the newest content while the person is there; scrolled up, what they read stays put and a button leads back. */
export function useFollow(sent: number) {
  const box = useRef<HTMLDivElement>(null);
  const col = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [away, setAway] = useState(false);
  const toNewest = () => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(() => {
    following.current = true;
    setAway(false);
    toNewest();
  }, [sent]);
  useEffect(() => {
    const el = box.current;
    const inner = col.current;
    if (!el || !inner) return;
    const place = (): Place => ({ top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight });
    let last = place();
    let mark: Mark = [];
    let pulling = false;
    const seen = () => {
      last = place();
      if (last.height - last.view - last.top <= SAME && !pulling) following.current = true;
      mark = following.current ? [] : markOf(el, inner);
      setAway(!following.current && last.height - last.view - last.top >= NEAR);
    };
    const letGo = () => {
      if (!following.current || el.scrollHeight - el.clientHeight <= SAME) return;
      following.current = false;
      pulling = true;
      seen();
      pulling = false;
    };
    const onScroll = () => {
      following.current = follows(following.current, last, place());
      seen();
    };
    // A finger or a wheel that pulls back is heard before the scroll it causes, so no growth in between undoes it.
    let finger: number | null = null;
    const onTouchStart = (e: TouchEvent) => void (finger = e.touches[0]?.clientY ?? null);
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (finger !== null && y !== undefined && y - finger > 3) letGo();
    };
    // A tap that shook a little moved nothing.
    const onTouchEnd = () => {
      finger = null;
      seen();
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) letGo();
    };
    // What the person opens or closes stays where they pressed it.
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest("[aria-expanded]:not([aria-haspopup]), summary")) letGo();
    };
    const changed = new ResizeObserver(() => {
      if (following.current) toNewest();
      else {
        const kept = mark.findLast((m) => m.el.isConnected);
        const scale = el.offsetHeight ? el.getBoundingClientRect().height / el.offsetHeight : 1;
        const moved = kept ? (kept.el.getBoundingClientRect().top - el.getBoundingClientRect().top - kept.top) / (scale || 1) : 0;
        if (Math.abs(moved) >= SAME) el.scrollTop += moved;
      }
      seen();
    });
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    inner.addEventListener("click", onClick, true);
    changed.observe(inner);
    changed.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("wheel", onWheel);
      inner.removeEventListener("click", onClick, true);
      changed.disconnect();
    };
  }, []);
  const toEnd = () => {
    following.current = true;
    setAway(false);
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: scrollBehavior() });
  };
  /** The page itself takes the reader somewhere else. */
  const leave = () => void (following.current = false);
  return { box, col, away, toEnd, leave };
}
