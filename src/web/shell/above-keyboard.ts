import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { pageZoom } from "../zoom.ts";

/**
 * A phone's view that gives way to the keyboard (the iPhone client's, ShellView.swift; Android's) is cut in one
 * step, and the page is laid out for it a frame or two later: what is laid out by the view's height jumps, and
 * what stood at its lower edge is gone until then. So the page knows the keyboard's height before it opens.
 * Safari lays its keyboard over the page and is left alone.
 */

/** Less than any phone's keyboard takes of its screen, and more than a browser's own bars do. */
const LEAST = 240;
/** What a keyboard takes of a phone's height until one was seen here: an iPhone's nine-key Pinyin one, the tallest of the usual. */
const USUAL = 0.43;
/** A phone on its side has no room for both: its page scrolls instead. */
const LOW = 560;
/** A keyboard that did not come by then does not: a real one is connected. */
const COMES_MS = 600;
const KEPT = "shell-keyboard";

/** What the keyboard takes of a view that is `full` high without one: nothing while there is none. */
export const keyboardOf = (view: number, full: number): number => (full - view > LEAST ? full - view : 0);

/** The height that stays free above a keyboard, for a page whose top is at `top`; null where there is too little of it. */
export function heightAbove(full: number, top: number, seen: number): number | null {
  if (full < LOW) return null;
  const keyboard = seen > LEAST && seen < full * 0.6 ? seen : Math.round(full * USUAL);
  return Math.max(0, full - keyboard - top);
}

/** The keyboards seen on this phone: the last one, and the tallest. Kept as "last tallest". */
type Seen = { last: number; most: number };
let seen: Seen | undefined;
function keyboards(): Seen {
  if (seen) return seen;
  let kept = "";
  try {
    kept = localStorage.getItem(KEPT) ?? "";
  } catch {}
  const [last, most] = kept.split(" ").map(Number);
  return (seen = { last: last || 0, most: most || 0 });
}

/** The view without a keyboard. */
let whole: { wide: number; full: number } | undefined;
/** What the keyboard takes of the view now; the view and the keyboard are remembered. */
function look(): number {
  // Opened with the keyboard there: the screen tells what the view was.
  whole ??= { wide: innerWidth, full: keyboardOf(innerHeight, screen.height) ? screen.height : innerHeight };
  const keyboard = innerWidth === whole.wide ? keyboardOf(innerHeight, whole.full) : 0;
  if (!keyboard) whole = { wide: innerWidth, full: innerHeight };
  else if (keyboard !== keyboards().last) {
    seen = { last: keyboard, most: Math.max(keyboard, keyboards().most) };
    try {
      localStorage.setItem(KEPT, `${seen.last} ${seen.most}`);
    } catch {}
  }
  return keyboard;
}

const byFinger = () => matchMedia("(pointer: coarse)").matches;

/** How much of `page` a keyboard leaves in view: what stands in there need not move when it opens. The tallest one seen counts, so another does not move it either. */
export function useAboveKeyboard(page: RefObject<HTMLElement | null>): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!byFinger()) return;
    const measure = () => {
      const keyboard = look();
      if (!page.current) return;
      const now = heightAbove(whole!.full, page.current.getBoundingClientRect().top, keyboards().most);
      // With the keyboard there, only one that would cover something moves it; a lower one is for the next time.
      setHeight((was) => (keyboard && was !== null && now !== null ? Math.min(was, now) : now));
    };
    measure();
    addEventListener("resize", measure);
    // The page's top is known once the phone's safe area is, after the first drawing.
    const sizes = new ResizeObserver(measure);
    if (page.current) sizes.observe(page.current);
    return () => {
      removeEventListener("resize", measure);
      sizes.disconnect();
    };
  }, []);
  return height;
}

/** For a conversation's foot: with the touch the page takes the height that the keyboard will leave it, so its box goes there once and stays. */
export function useRise(): RefObject<HTMLDivElement | null> {
  const foot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = foot.current;
    if (!el || !byFinger()) return;
    look();
    let waits: ReturnType<typeof setTimeout> | undefined;
    const page = el.closest<HTMLElement>(".tk")!;
    const settle = () => {
      clearTimeout(waits);
      page.style.maxHeight = "";
      page.style.removeProperty("--sh-safe-bottom");
    };
    const rise = (e: FocusEvent) => {
      const { last } = keyboards();
      if (!(e.target instanceof HTMLTextAreaElement) || !last || look()) return;
      // As high as it will be, the phone's safe area under it gone: laid out the same before the view is cut and
      // after, whenever the page hears of it.
      page.style.maxHeight = `${(whole!.full - last - page.getBoundingClientRect().top) / pageZoom()}px`;
      page.style.setProperty("--sh-safe-bottom", "0px");
      clearTimeout(waits);
      waits = setTimeout(settle, COMES_MS);
    };
    const sized = () => {
      look();
      settle();
    };
    el.addEventListener("focusin", rise);
    el.addEventListener("focusout", settle);
    addEventListener("resize", sized);
    return () => {
      settle();
      el.removeEventListener("focusin", rise);
      el.removeEventListener("focusout", settle);
      removeEventListener("resize", sized);
    };
  }, []);
  return foot;
}
