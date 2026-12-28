import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { useLang } from "../i18n.ts";
import type { Older } from "./talk-live.ts";

/** This much above the view, in px, older turns are read: a person going up seldom meets the end of what is here. */
const AHEAD = 1600;

/**
 * Over the oldest turn on the page while there are older ones (`older`): they are read as the person comes
 * near, and by its button. It stands in `box`, which scrolls, before `col`, the turns: talk-follow.ts holds
 * the reader by the turn at the top of the view, and this line goes as the turns come. `from`: where the
 * turns that are here begin.
 */
export default function TalkOlder({ older, from, box, col }: { older: Older | null; from: number; box: RefObject<HTMLElement | null>; col: RefObject<HTMLElement | null> }) {
  const { t } = useLang();
  const line = useRef<HTMLDivElement>(null);
  const read = useRef(older?.read);
  read.current = older?.read;
  const oldest = useRef<{ row: Element; top: number } | null>(null);
  // What comes above is made up for before anything is drawn or told: while a finger scrolls, the next scroll event is here before the change of size is, and would take what stands at the top then for what is read.
  useLayoutEffect(() => {
    const el = box.current, row = col.current?.firstElementChild;
    if (!el || !row) return;
    const topOf = (x: Element) => x.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    const was = oldest.current;
    if (was && was.row !== row && was.row.isConnected) el.scrollTop += topOf(was.row) - was.top;
    oldest.current = { row, top: topOf(row) };
  }, [from]);
  const state = older?.state;
  // A new look after each part: one that did not fill the view is followed by the next.
  useEffect(() => {
    if (state !== "there" || !line.current) return;
    const near = new IntersectionObserver((seen) => seen.some((e) => e.isIntersecting) && read.current?.(), { root: box.current, rootMargin: `${AHEAD}px 0px 0px 0px` });
    near.observe(line.current);
    return () => near.disconnect();
  }, [state, from]);
  return older && (
    <div className="tk-older" ref={line}>
      <button type="button" className="tk-pill" disabled={state === "reading"} onClick={() => older.read()}>{t(state === "reading" ? "talk.olderReading" : "talk.older")}</button>
    </div>
  );
}
