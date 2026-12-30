import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { scrollBehavior } from "../motion.ts";

/**
 * Where the reader is in a conversation (docs/unified-shell.md#the-shell). At the newest words the
 * view follows them; anywhere else it stays on what is being read, whatever changes above or below it:
 * an older part of the transcript arrives, a picture gets its height, a turn takes another form.
 * The page does this itself, with the browser's own scroll anchoring off: Safari before 27 has none.
 */

/** This close to the end, a reader coming down is at the end. */
const NEAR = 60;
/** Differences below this are rounding. */
const SAME = 1.5;

/** Moves up smaller than this may be the content's own, when it changed since the last look. */
const OWN = 200;

/** A finger that went this far is not a tap that shook: browsers begin to scroll at about 10. */
const PULL = 8;

/** A view that goes on after the finger left it, or springs back from past its end (iOS), is at rest when no scroll was told for this long. */
const REST_MS = 200;

export type Place = { top: number; height: number; view: number };
/**
 * Whether the view follows the newest words after a scroll. Coming down to the end it does again, and
 * only so: at the end because what stood there got shorter, a reader who had let go stays let go. The
 * smallest move up lets go. Content that got shorter moves the view up too, and may have
 * grown again by the time the scroll is told: with another height a small move says nothing of the
 * person, whose finger and wheel are heard on their own. Nor does one while the view springs back
 * from past its end: the browser goes on from where it was, over a new end the page has moved to.
 */
export function follows(was: boolean, before: Place, now: Place, springing = false): boolean {
  const left = now.height - now.view - now.top;
  if (was && (springing || left <= SAME)) return true;
  const changed = now.height !== before.height || now.view !== before.view;
  if (now.top < before.top - (changed && was ? OWN : 0.5)) return false;
  return was || (now.top > before.top + SAME && left < NEAR);
}

type Mark = { el: Element; top: number }[];

/** How far down the view the line is that stays: about where one reads. What grows in view above it (a picture that loads) goes up, not the line down. */
const READ = 1 / 3;

/** What stands on that line, from the turn down to the words, each with where it is. */
function markOf(box: HTMLElement, col: HTMLElement): Mark {
  const { top: edge, height } = box.getBoundingClientRect();
  const line = edge + height * READ;
  const mark: Mark = [];
  let el: Element | undefined = col;
  for (let depth = 0; el && depth < 8; depth++) {
    // Children stand one under another: the first whose foot is under the line, found by halves.
    const kids: HTMLCollection = el.children;
    let lo = 0;
    let hi = kids.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (kids[mid]!.getBoundingClientRect().bottom > line) hi = mid;
      else lo = mid + 1;
    }
    // What says that something is still to come goes away with it, and would take the reader's place along.
    while (kids[lo]?.matches(".loading, .tk-earlier")) lo++;
    el = kids[lo];
    if (el) mark.push({ el, top: el.getBoundingClientRect().top - edge });
  }
  return mark;
}

/** Follow the newest content while the person is there; scrolled up, what they read stays put and a button leads back. `hold`: do so now, for what was just put in and no scroll or size has told of yet. `sent`: with another one the view is at the newest words again. `given`: the ref of the content, where the page has one. */
export function useFollow(sent: number | string, given?: RefObject<HTMLDivElement | null>) {
  const box = useRef<HTMLDivElement>(null);
  const own = useRef<HTMLDivElement>(null);
  const col = given ?? own;
  const following = useRef(true);
  const settle = useRef(() => {});
  const [away, setAway] = useState(false);
  /** The person has let go, however near the end they are. */
  const [loose, setLoose] = useState(false);
  const toNewest = () => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(() => {
    following.current = true;
    setAway(false);
    setLoose(false);
    toNewest();
  }, [sent]);
  useEffect(() => {
    const el = box.current;
    const inner = col.current;
    if (!el || !inner) return;
    const place = (): Place => ({ top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight });
    let last = place();
    let mark: Mark = [];
    /** Where the finger on the glass came down. */
    let finger: number | null = null;
    /** Set while the view moves on its own. WebKit goes on from where it was then, and takes back what the page scrolls; under a finger it does too. */
    let glide: ReturnType<typeof setTimeout> | null = null;
    /** It was past its end, and springs back. */
    let past = false;
    const still = () => {
      if (glide) clearTimeout(glide);
      glide = null;
      past = false;
    };
    /** By how much the content is moved up instead (`--tk-owed`, talk.css) until the page can scroll: what came in above is out of reach for that long. */
    let owed = 0;
    const owe = (by: number) => {
      owed = by;
      el.style.setProperty("--tk-owed", `${-by}px`);
    };
    const glides = () => {
      if (glide) clearTimeout(glide);
      glide = setTimeout(() => {
        still();
        if (owed) {
          const by = owed;
          owe(0);
          el.scrollTop += by;
        }
        if (following.current) toNewest();
        seen();
      }, REST_MS);
    };
    const seen = () => {
      last = place();
      mark = following.current ? [] : markOf(el, inner);
      setAway(!following.current && last.height - last.view - last.top >= NEAR);
      setLoose(!following.current);
    };
    const letGo = () => {
      if (!following.current || el.scrollHeight - el.clientHeight <= SAME) return;
      following.current = false;
      seen();
    };
    // The person goes on down where there is no more to scroll: they are at the end, and mean it.
    const atEnd = () => {
      if (!following.current && el.scrollHeight - el.clientHeight - el.scrollTop <= SAME) following.current = true;
    };
    /** Puts the marked line back where it was, but for what the person scrolled since. */
    const keep = () => {
      const kept = mark.findLast((m) => m.el.isConnected);
      if (!kept) return;
      const scale = el.offsetHeight ? el.getBoundingClientRect().height / el.offsetHeight : 1;
      const moved = (kept.el.getBoundingClientRect().top - el.getBoundingClientRect().top - kept.top) / (scale || 1) + el.scrollTop - last.top;
      if (Math.abs(moved) < SAME) return;
      if (glide || finger !== null) owe(owed + moved);
      else el.scrollTop += moved;
    };
    const onScroll = () => {
      const now = place();
      following.current = follows(following.current, last, now, past);
      if (now.height - now.view - now.top < -SAME) past = true;
      if (finger === null && (glide || past)) glides();
      // A scroll is told before the observer is: a picture that loaded under a moving finger is seen here.
      if (!following.current && el.scrollHeight !== last.height) keep();
      seen();
    };
    /** Stop hearing the touch that goes on. */
    let lifted = () => {};
    // A finger or a wheel that pulls back is heard before the scroll it causes, so no growth in between undoes it.
    const onTouchStart = (e: TouchEvent) => {
      finger = e.touches[0]?.clientY ?? null;
      still();
      // A touch is told to what it began on to its end, also when that has left the page: a running answer is drawn again under the finger.
      lifted();
      const on = e.target;
      if (!on) return;
      on.addEventListener("touchmove", onTouchMove as EventListener, { passive: true });
      for (const end of ["touchend", "touchcancel"]) on.addEventListener(end, onTouchEnd, { passive: true });
      lifted = () => {
        on.removeEventListener("touchmove", onTouchMove as EventListener);
        for (const end of ["touchend", "touchcancel"]) on.removeEventListener(end, onTouchEnd);
      };
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (finger === null || y === undefined) return;
      if (y - finger > PULL) letGo();
      else if (y - finger < -PULL) atEnd();
    };
    const onTouchEnd = () => {
      lifted();
      finger = null;
      glides();
      seen();
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) letGo();
      else if (e.deltaY > 0) atEnd();
    };
    // What the person opens or closes stays where they pressed it.
    const onClick = (e: MouseEvent) => {
      const pressed = e.target instanceof Element ? e.target.closest("[aria-expanded]:not([aria-haspopup]), summary") : null;
      if (!pressed) return;
      letGo();
      // A button under what it opens would take the reader to the end of it: the beginning stays then.
      const stays = (pressed.getAttribute("aria-expanded") === "false" && pressed.closest("[data-opens-below]")) || pressed;
      if (!following.current) mark = [{ el: stays, top: stays.getBoundingClientRect().top - el.getBoundingClientRect().top }];
    };
    settle.current = () => {
      if (!following.current) keep();
      else if (!past) toNewest();
      seen();
    };
    const changed = new ResizeObserver(() => settle.current());
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    inner.addEventListener("click", onClick, true);
    changed.observe(inner);
    changed.observe(el);
    return () => {
      settle.current = () => {};
      still();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("touchstart", onTouchStart);
      lifted();
      el.removeEventListener("wheel", onWheel);
      inner.removeEventListener("click", onClick, true);
      changed.disconnect();
    };
  }, []);
  const toEnd = () => {
    following.current = true;
    setAway(false);
    setLoose(false);
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: scrollBehavior() });
  };
  /** The page itself takes the reader somewhere else. */
  const leave = () => void (following.current = false);
  const hold = useCallback(() => settle.current(), []);
  return { box, col, away, loose, toEnd, leave, hold };
}
