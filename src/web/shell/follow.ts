/** Follows one pointer until it is let go (`end(true)`), taken away, or `move` says to stop. */
export function follow(pointer: number, move: (e: PointerEvent) => boolean, end: (done: boolean) => void): void {
  const stop = (done: boolean) => {
    for (const [name, fn] of handlers) removeEventListener(name, fn);
    end(done);
  };
  const mine = (fn: (e: PointerEvent) => void) => (e: Event) => {
    if (e instanceof PointerEvent && e.pointerId === pointer) fn(e);
  };
  const handlers: [string, (e: Event) => void][] = [
    ["pointermove", mine((e) => void (move(e) || stop(false)))],
    ["pointerup", mine(() => stop(true))],
    ["pointercancel", mine(() => stop(false))],
  ];
  for (const [name, fn] of handlers) addEventListener(name, fn);
}

/** A finger has to rest this long before it carries a card, so the page still scrolls. */
export const HOLD_MS = 300;
/** A pointer that moved less, in px, was a click. */
export const SLACK = 6;
