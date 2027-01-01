import { type RefObject, useLayoutEffect } from "react";

/** Fits a box to its text now and whenever its width changes: one drawn while hidden (`display: none`) measures 0, and would stay that low. */
export function refit(box: HTMLElement, fit: () => void): () => void {
  fit();
  let width = box.clientWidth;
  const sizes = new ResizeObserver(() => {
    if (box.clientWidth === width) return;
    width = box.clientWidth;
    fit();
  });
  sizes.observe(box);
  return () => sizes.disconnect();
}

const grows = () => typeof CSS === "undefined" || CSS.supports("field-sizing", "content");

/** As high as its text; `min-height` and `max-height` stay the stylesheet's. */
function fit(box: HTMLTextAreaElement): void {
  const around = box.parentElement!, held = around.style.minHeight, was = box.offsetHeight;
  // Measured at no height, and what is around it keeps its own meanwhile: a transcript beside it would lose its place.
  around.style.minHeight = `${around.offsetHeight}px`;
  box.style.minHeight = box.style.height = "0";
  const height = box.scrollHeight + box.offsetHeight - box.clientHeight;
  box.style.minHeight = "";
  box.style.height = `${height}px`;
  around.style.minHeight = held;
  // The browser brought the caret into view before the box was higher.
  if (box.offsetHeight > was && box.matches(":focus")) box.scrollIntoView({ block: "nearest" });
}

/**
 * Does what `field-sizing: content` does in the stylesheet, where the browser has none: an Android web view before
 * Chromium 123. Elsewhere nothing. `shown`: the box's text, or the placeholder in an empty one.
 */
export function useGrow(box: RefObject<HTMLTextAreaElement | null>, shown: string): void {
  useLayoutEffect(() => {
    const el = box.current;
    if (el && !grows()) return refit(el, () => fit(el));
  }, [shown]);
}
