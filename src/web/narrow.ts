/**
 * How wide an element is, told to its own CSS (docs/unified-shell.md#the-shell): an attribute names every
 * limit its width is within, and what `@container (max-width: 560px)` would hold stands under
 * `:where([data-narrow~="560"])`, which weighs nothing, as a container query does.
 *
 * Not a size container, because these hold what scrolls while an answer is written: inside one,
 * WebKit takes back what the page scrolls, some 60 ms later: following an answer as it was written, the
 * view jumped back 25 times in 5 s. phone-layout.test.ts keeps containers away from them.
 */

/** Of a conversation, a Develop panel or the Develop page: `data-narrow`. */
export const LIMITS = [560, 700, 1100];
/** Of the Orders window, its left column and a message box: `data-box`. They stand in one another, so a rule names whose width it asks: `:where(.orders-composer[data-box~="520"])`. */
export const BOX_LIMITS = [330, 400, 520, 639.98, 760, 999.98];

export const within = (width: number, limits: number[]): string => limits.filter((limit) => width <= limit).join(" ");

/** A ref for such an element. The observer is heard before the first paint and in the frame of each change. */
const teller = (name: "narrow" | "box", limits: number[]) => (el: HTMLElement | null) => {
  if (!el) return;
  const seen = new ResizeObserver(([entry]) => {
    const width = entry?.contentRect.width;
    // Not shown (a pane's tab behind another): what it was stays.
    if (width) el.dataset[name] = within(width, limits);
  });
  seen.observe(el);
  return () => seen.disconnect();
};
export const tellNarrow = teller("narrow", LIMITS);
export const tellBox = teller("box", BOX_LIMITS);
