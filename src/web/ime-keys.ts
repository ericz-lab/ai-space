/**
 * Which key presses are the input method's and not the page's: the Enter that picks a candidate must not
 * send, submit or add a line, and the Escape that drops one must not close anything. Every Enter, Escape
 * and arrow handler of a text field asks `imeKey`; `public/browser.html`, which has no build, repeats it.
 *
 * Chrome and Firefox send the key first, with `isComposing`. Safari (every WebKit) ends the composition
 * first, and then its key comes in one of two ways:
 * - with key code 229, when the input method kept the key;
 * - as an ordinary key, when the input method passed it on (WeChat Input does): then only its time says that
 *   it was pressed before the composition ended, and not after it.
 */

type Key = Pick<KeyboardEvent, "key" | "isComposing" | "keyCode" | "timeStamp">;
/** What handlers have in hand: the browser's event, or React's around it. */
type AnyKey = { isComposing?: boolean; keyCode?: number } | { nativeEvent: { isComposing?: boolean; keyCode?: number } };

/** A key and the end it caused are milliseconds apart; clocks further apart than this do not compare. */
const APART_MS = 1_000;

/** The one key after a composition's end that caused it; apart from the window for its test. */
export function passedOn(): { ended(e: { timeStamp: number }): void; pressed(e: Key): boolean; is(e: unknown): boolean } {
  let end: number | null = null;
  let passed: unknown = null;
  return {
    ended: (e) => void (end = e.timeStamp),
    pressed(e) {
      const late = end === null ? -1 : end - e.timeStamp;
      end = null;
      const mine = late >= 0 && late < APART_MS && (e.key === "Enter" || e.key === "Escape") && !e.isComposing && e.keyCode !== 229;
      passed = mine ? e : null;
      return mine;
    },
    is: (e) => passed !== null && e === passed,
  };
}

const last = passedOn();
// WebKit alone, by the name it gives itself: in Chrome a press can be older than an end that an earlier key caused.
if (typeof window !== "undefined" && typeof navigator !== "undefined" && navigator.vendor?.startsWith("Apple")) {
  window.addEventListener("compositionend", (e) => last.ended(e), true);
  // Neither a new line nor a form sent by it: the browser does those by itself, so it is stopped here and not by each handler.
  window.addEventListener("keydown", (e) => last.pressed(e) && e.preventDefault(), true);
}

/** Whether the input method takes this key press: no handler does anything on it. */
export function imeKey(e: AnyKey): boolean {
  const key = "nativeEvent" in e ? e.nativeEvent : e;
  return !!key.isComposing || key.keyCode === 229 || last.is(key);
}

/** Whether a key press in a message box sends what is written. */
export const submitsChat = (e: AnyKey & { key: string; shiftKey: boolean }) => e.key === "Enter" && !e.shiftKey && !imeKey(e);
