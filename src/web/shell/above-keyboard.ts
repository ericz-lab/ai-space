import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { byFinger, phoneScreen } from "../by-finger.ts";
import { IN_PHONE_APP } from "../front.ts";
import { inDesktopClient } from "../SettingsNav.tsx";
import { pageZoom } from "../zoom.ts";

/**
 * A phone's view that gives way to the keyboard (the iPhone client's, ShellView.swift; Android's) is cut in one
 * step, and the page is laid out for it a frame or two later: what is laid out by the view's height jumps, and
 * what stood at its lower edge is gone until then. So the page knows the keyboard's height before it opens.
 * Safari lays its keyboard over the page instead and says so in its visual viewport only. It also scrolls the page
 * until the box typed into is in the middle of what is left, even one that was in full view (`stay`).
 * The desktop client on a Linux phone cuts the view too, for a keyboard that is much lower than a phone's usual one.
 */

/** Less than any phone's keyboard takes of its screen, and more than a browser's own bars do. */
const LEAST = 240;
/** The same in the desktop client on a Linux phone, where no browser's bars come and go. */
export const LEAST_LINUX = 120;
/** What a keyboard takes of a phone's height until one was seen here: an iPhone's nine-key Pinyin one, the tallest of the usual. */
const USUAL = 0.43;
/** The same in Safari, whose own bar stands on the keyboard and whose page is lower than the screen. */
const USUAL_SAFARI = 0.53;
/** In the client on a Linux phone, in pixels: Phosh's keyboard, squeekboard, on a phone held upright. */
const USUAL_LINUX = 210;
/** A phone on its side has no room for both: its page scrolls instead. */
const LOW = 560;
/** A keyboard that did not come by then does not: a real one is connected. */
const COMES_MS = 600;
const KEPT = "shell-keyboard";

/** What the keyboard takes of a view that is `full` high without one: nothing while there is none. */
export const keyboardOf = (view: number, full: number, least = LEAST): number => (full - view > least ? full - view : 0);

/** The height that stays free above a keyboard, for a page whose top is at `top`; null where there is too little of it. */
export function heightAbove(full: number, top: number, seen: number, usual = USUAL, least = LEAST): number | null {
  if (full < LOW) return null;
  const keyboard = seen > least && seen < full * 0.6 ? seen : Math.round(full * usual);
  return Math.max(0, full - keyboard - top);
}

/** What a keyboard is taken to take of a page `full` high before one was seen. Safari's page ends at its bars; a phone client's has the screen, but for the system's own bars on Android. */
export const usualOf = (full: number, screenHigh: number, client: boolean): number => (!client && screenHigh - full > 60 ? USUAL_SAFARI : USUAL);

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

/** What is in view, over a keyboard laid on the page too; a page zoomed with two fingers counts as if it were not. */
const inView = () => (visualViewport ? Math.round(visualViewport.height * visualViewport.scale) : innerHeight);
/** The desktop client on a phone. On a computer a window made lower is no keyboard. */
const linuxPhone = () => inDesktopClient() && phoneScreen(screen);
const least = () => (linuxPhone() ? LEAST_LINUX : LEAST);
/** Whether the keyboard lies on the page (Safari) instead of cutting it. */
const covers = () => keyboardOf(inView(), innerHeight, least()) > 0;
const usual = () => (linuxPhone() ? USUAL_LINUX / whole!.full : usualOf(whole!.full, screen.height, IN_PHONE_APP));
/** The room above the keyboard `seen` for what is at `top`, on this phone. */
const roomAbove = (top: number, seen: number) => heightAbove(whole!.full, top, seen, usual(), least());

/** The view without a keyboard. */
let whole: { wide: number; full: number } | undefined;
/** What the keyboard takes of the view now; the view and the keyboard are remembered. */
function look(): number {
  // Opened with the keyboard there: the screen tells what the view was. Not on a Linux phone, where the system's
  // bars take a part of it that nobody tells the page: there the view is known once the keyboard goes.
  whole ??= { wide: innerWidth, full: !linuxPhone() && keyboardOf(innerHeight, screen.height) ? screen.height : innerHeight };
  const keyboard = innerWidth === whole.wide ? keyboardOf(inView(), whole.full, least()) : 0;
  if (!keyboard) whole = { wide: innerWidth, full: innerHeight };
  else if (keyboard !== keyboards().last) {
    seen = { last: keyboard, most: Math.max(keyboard, keyboards().most) };
    try {
      localStorage.setItem(KEPT, `${seen.last} ${seen.most}`);
    } catch {}
  }
  return keyboard;
}

/** Calls `sized` whenever a keyboard may have come or gone, on the page or over it. */
function onSize(sized: () => void): () => void {
  addEventListener("resize", sized);
  visualViewport?.addEventListener("resize", sized);
  return () => {
    removeEventListener("resize", sized);
    visualViewport?.removeEventListener("resize", sized);
  };
}

/**
 * Keeps Safari from scrolling the page for a box that just got the focus. Safari has no way to be told
 * (`preventScroll` does not reach its keyboard), but reads the box's place once, right after this event: there it
 * stands above the page, which needs no scrolling, and it is back before the next frame is drawn.
 */
function stay(box: HTMLElement): void {
  box.style.transform = "translateY(-100vh)";
  requestAnimationFrame(() => (box.style.transform = ""));
}

/** How much of `page` a keyboard leaves in view: what stands in there need not move when it opens. The tallest one seen counts, so another does not move it either. */
export function useAboveKeyboard(page: RefObject<HTMLElement | null>): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!byFinger()) return;
    const measure = () => {
      const keyboard = look();
      if (!page.current) return;
      const now = roomAbove(page.current.getBoundingClientRect().top, keyboards().most);
      // With the keyboard there, only one that would cover something moves it; a lower one is for the next time.
      setHeight((was) => (keyboard && was !== null && now !== null ? Math.min(was, now) : now));
    };
    const touched = (e: FocusEvent) => {
      const box = e.target;
      if (!(box instanceof HTMLTextAreaElement) || !page.current) return;
      look();
      const room = roomAbove(0, keyboards().last);
      // One that the keyboard would cover is Safari's to scroll to.
      if (room !== null && box.getBoundingClientRect().bottom <= room) stay(box);
    };
    /** Nothing brings the box typed into back into a page that was cut above it (the first-run card stands over it). */
    const sized = () => {
      measure();
      const box = document.activeElement;
      if (box instanceof HTMLTextAreaElement && page.current?.contains(box) && look() && !covers()) (box.closest(".tk-compose") ?? box).scrollIntoView({ block: "nearest" });
    };
    measure();
    const off = onSize(measure);
    const el = page.current;
    el?.addEventListener("focusin", touched);
    // The page's top is known once the phone's safe area is, after the first drawing; and a cut one can be scrolled
    // only once it is laid out lower, which the window tells too early.
    const sizes = new ResizeObserver(sized);
    if (page.current) sizes.observe(page.current);
    return () => {
      off();
      el?.removeEventListener("focusin", touched);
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
    let waits: ReturnType<typeof setTimeout> | undefined;
    const page = el.closest<HTMLElement>(".tk")!;
    const settle = () => {
      clearTimeout(waits);
      page.style.maxHeight = "";
      page.style.removeProperty("--sh-safe-bottom");
    };
    /** As high as a `keyboard` leaves it, the phone's safe area under it gone. */
    const lift = (keyboard: number) => {
      page.style.maxHeight = `${(whole!.full - keyboard - page.getBoundingClientRect().top) / pageZoom()}px`;
      page.style.setProperty("--sh-safe-bottom", "0px");
    };
    const rise = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLTextAreaElement)) return;
      stay(e.target);
      const there = look(), { last } = keyboards();
      if (there || !last) return;
      // Laid out the same before the view is cut and after, whenever the page hears of it.
      lift(last);
      clearTimeout(waits);
      waits = setTimeout(settle, COMES_MS);
    };
    const sized = () => {
      const keyboard = look();
      if (!keyboard || !covers()) return settle();
      // On a page that is not cut the box stays up for as long as the keyboard is there. The page is never at its
      // full height in between: that would take the conversation back from its end.
      clearTimeout(waits);
      lift(keyboard);
    };
    const left = () => {
      if (!covers()) settle();
    };
    // Opened with the keyboard there: the start's box went over to it.
    sized();
    el.addEventListener("focusin", rise);
    el.addEventListener("focusout", left);
    const off = onSize(sized);
    return () => {
      settle();
      off();
      el.removeEventListener("focusin", rise);
      el.removeEventListener("focusout", left);
    };
  }, []);
  return foot;
}
