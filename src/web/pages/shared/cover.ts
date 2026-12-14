/**
 * Choosing an element inside a framed HTML file without the frame taking the pointer. A cover sits
 * over each frame (a design's board, a slide, a preview), so the surface keeps every gesture; in
 * comment mode the viewer passes the point into the frame's overlay (src/overlay.ts), which answers
 * with a `pick` (or `pickNone` on the page's background) like a click in the page would.
 */
import "./cover.css";

/** A cover for the frame of `part`; put it after the frame, in the same positioned box. */
export function cover(part: string): HTMLElement {
  const c = document.createElement("div");
  c.className = "wp-cover";
  c.dataset.part = part;
  return c;
}

/** The part whose cover an element is (or is inside), if any. */
export function coverPart(target: Element | null): string | null {
  return (target?.closest?.(".wp-cover") as HTMLElement | null)?.dataset.part ?? null;
}

/** Comment mode: choose the element at a point (the frame's px). */
export function pickAt(win: Window | null | undefined, x: number, y: number) {
  win?.postMessage({ wpages: 1, type: "pickAt", x, y }, "*");
}

/** Comment mode: highlight the element at a point; no point hides the highlight. */
export function hoverAt(win: Window | null | undefined, x?: number, y?: number) {
  win?.postMessage(x === undefined ? { wpages: 1, type: "hoverAt" } : { wpages: 1, type: "hoverAt", x, y }, "*");
}
