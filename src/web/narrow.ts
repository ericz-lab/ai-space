/**
 * How wide a conversation, a Develop panel or the Develop page is, told to its own CSS
 * (docs/unified-shell.md#the-shell): `data-narrow` on the element names every limit its width is
 * within, and what `@container (max-width: 560px)` would hold stands under
 * `:where([data-narrow~="560"])`, which weighs nothing, as a container query does.
 *
 * Not a size container, because these hold what scrolls while an answer is written: inside one,
 * WebKit takes back what the page scrolls, some 60 ms later: following an answer as it was written, the
 * view jumped back 25 times in 5 s. phone-layout.test.ts keeps containers away from them.
 */
export const LIMITS = [560, 700, 1100];

export const narrowAt = (width: number): string => LIMITS.filter((limit) => width <= limit).join(" ");

/** A ref for such an element. The observer is heard before the first paint and in the frame of each change. */
export function tellNarrow(el: HTMLElement | null) {
  if (!el) return;
  const seen = new ResizeObserver(([entry]) => {
    const width = entry?.contentRect.width;
    // Not shown (a pane's tab behind another): what it was stays.
    if (width) el.dataset.narrow = narrowAt(width);
  });
  seen.observe(el);
  return () => seen.disconnect();
}
