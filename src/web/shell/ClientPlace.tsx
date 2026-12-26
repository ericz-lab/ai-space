/**
 * The place of the desktop client's settings on this page (client-settings.ts): empty, and told to
 * the client whenever it moves or something comes over it. A stop for Tab at each end hands the
 * keyboard to the client's view, which hands it back past the other end.
 */
import { useEffect, useLayoutEffect, useRef } from "react";
import { probePoints } from "../../space/develop/preview-native.ts";
import { areaFor, type ClientPlace as Place, PLACE_ATTR } from "./client-settings.ts";

/** What can stand over the content area; anything else over it is found by looking at points of it. */
const OVER = '.overlay:not(.off), [role="menu"], [role="dialog"], [role="alertdialog"], dialog[open], .sh-drawer';
const NOTICE = ".toast, .lib-toast";
const boxes = (selector: string, but: Element) => [...document.querySelectorAll(selector)].filter((e) => !e.contains(but) && e.checkVisibility()).map((e) => e.getBoundingClientRect());

/** What stands here next is drawn first, then the client's view goes: no empty moment between them. */
let leaving: ReturnType<typeof setTimeout> | undefined;
function leave(): void {
  const gone = () => {
    clearTimeout(leaving);
    if (leaving === undefined) return;
    leaving = undefined;
    document.documentElement.setAttribute(PLACE_ATTR, "");
  };
  // A page behind others draws no frame.
  leaving = setTimeout(gone, 100);
  // A frame is on the screen some frames after it was asked for; after two, a page opened for the first time was not.
  let frames = 4;
  const next = () => void (frames-- > 0 ? requestAnimationFrame(next) : gone());
  next();
}
function stay(): void {
  clearTimeout(leaving);
  leaving = undefined;
}

export default function ClientPlace({ id, title }: { id: string; title: string }) {
  const el = useRef<HTMLDivElement>(null);
  const focus = useRef({ focus: 0, end: false });
  const look = useRef(() => {});
  look.current = () => {
    const at = el.current;
    if (!at) return;
    // Another page is in front: Settings stays mounted, hidden (ToolView.tsx).
    if (!at.checkVisibility()) {
      if (leaving === undefined && document.documentElement.getAttribute(PLACE_ATTR)) leave();
      return;
    }
    stay();
    const box = at.getBoundingClientRect();
    const place = areaFor(box, { width: innerWidth, height: innerHeight }, boxes(OVER, at), boxes(NOTICE, at));
    const free =
      place &&
      probePoints({ x: place.left, y: place.top, width: innerWidth - place.left - place.right, height: innerHeight - place.top - place.bottom }).every(({ x, y }) => {
        const top = document.elementFromPoint(x, y);
        return !top || at.contains(top) || !!top.closest(NOTICE);
      });
    const said = free ? JSON.stringify({ section: id, ...place, ...focus.current } satisfies Place) : "";
    const root = document.documentElement;
    if (root.getAttribute(PLACE_ATTR) !== said) root.setAttribute(PLACE_ATTR, said);
  };
  useLayoutEffect(() => {
    stay();
    // In the same turn as the change, so the client's view is on its way before the page has drawn a dialog under it.
    const see = () => look.current();
    const changes = new MutationObserver(see);
    changes.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style", "hidden", "inert", "open", "role"] });
    const size = new ResizeObserver(see);
    size.observe(el.current!);
    window.addEventListener("resize", see);
    // Something that came in sliding stands elsewhere once it is still.
    for (const e of ["transitionend", "animationend"]) document.addEventListener(e, see, true);
    return () => {
      changes.disconnect();
      size.disconnect();
      window.removeEventListener("resize", see);
      for (const e of ["transitionend", "animationend"]) document.removeEventListener(e, see, true);
      leave();
    };
  }, []);
  useLayoutEffect(() => look.current(), [id]);
  // Only Tab leads into the view; a stop given the focus by the client, on the way out, does not lead back in.
  const byTab = useRef(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => void (byTab.current = e.key === "Tab" && !e.defaultPrevented);
    const up = () => void (byTab.current = false);
    document.addEventListener("keydown", key);
    document.addEventListener("keyup", up);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("keyup", up);
    };
  }, []);
  const enter = (end: boolean) => () => {
    if (!byTab.current) return;
    byTab.current = false;
    focus.current = { focus: focus.current.focus + 1, end };
    look.current();
  };
  return (
    <div ref={el} className="set-client" role="group" aria-label={title} data-section={`client:${id}`}>
      <span tabIndex={0} data-client-settings-edge="start" onFocus={enter(false)} />
      <span tabIndex={0} data-client-settings-edge="end" onFocus={enter(true)} />
    </div>
  );
}
