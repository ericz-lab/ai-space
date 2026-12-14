import { describe } from "./capture.ts";

/**
 * Picking an element on the page (docs/feedback.md#the-button): while on, the element under the
 * pointer is outlined with its selector beside it, a bar says how to pick and how to cancel, the
 * page's own presses and clicks are held back, and a click (a tap) picks. Drawn into the caller's
 * shadow root with the button's stylesheet (`.pickbar`, `.outline`, `.tag`). Shared by the Fix this
 * button and its framed mode, which picks for the Develop page's Preview tab (frame.ts).
 */

export type PickerOptions = {
  /** Where the bar and the outline are drawn: an element inside the caller's shadow root. */
  root: HTMLElement;
  /** The caller's own element on the page, never picked. */
  host: Element;
  words: () => { click: string; tap: string; toCancel: string; cancel: string };
  coarse: () => boolean;
  /** A click picked this element; picking has stopped. */
  onPick: (el: Element) => void;
  /** Picking stopped (after a pick, or cancelled). */
  onStop: () => void;
  /**
   * Only the person's own pointer counts (`isTrusted`): a click or move a script of the page makes
   * picks and outlines nothing. The desktop client's Preview sets it, as its picker runs in a world
   * of its own beside a page it does not trust (docs/develop.md#preview).
   */
  trustedOnly?: boolean;
};

export type Picker = { start(): void; stop(): void; draw(): void; readonly active: boolean };

const HELD = ["pointerdown", "mousedown", "mouseup", "pointerup", "touchstart", "touchend", "submit"] as const;

export function createPicker(o: PickerOptions): Picker {
  const make = (tag: string, cls: string) => {
    const e = document.createElement(tag);
    e.className = cls;
    return e;
  };
  const bar = make("div", "pickbar");
  bar.setAttribute("role", "status");
  const outline = make("div", "outline");
  const tag = make("div", "tag");
  o.root.append(bar, outline, tag);
  let active = false;
  let hover: Element | null = null;

  const draw = () => {
    bar.hidden = outline.hidden = tag.hidden = !active;
    if (!active) return;
    const w = o.words();
    const lead = document.createElement("span");
    lead.textContent = o.coarse() ? w.tap : w.click;
    let tail: HTMLElement;
    if (o.coarse()) {
      tail = document.createElement("button");
      (tail as HTMLButtonElement).type = "button";
      tail.textContent = w.cancel;
      tail.addEventListener("click", () => stop());
    } else {
      tail = document.createElement("span");
      const kbd = document.createElement("kbd");
      kbd.textContent = "Esc";
      tail.append(kbd, w.toCancel);
    }
    bar.replaceChildren(lead, tail);
    if (!hover) {
      outline.hidden = tag.hidden = true;
      return;
    }
    const r = hover.getBoundingClientRect();
    outline.style.cssText = `left:${r.left - 2}px; top:${r.top - 2}px; width:${r.width + 4}px; height:${r.height + 4}px;`;
    tag.textContent = describe(hover).selector;
    tag.style.cssText = `left:${Math.max(4, r.left)}px; top:${r.top > 64 ? r.top - 28 : r.bottom + 6}px;`;
  };
  const target = (x: number, y: number): Element | null => {
    const e = document.elementFromPoint(x, y);
    return e && e !== o.host && !o.host.contains(e) && e !== document.documentElement && e !== document.body ? e : null;
  };
  const onMove = (e: PointerEvent) => {
    if (o.trustedOnly && !e.isTrusted) return;
    hover = target(e.clientX, e.clientY);
    draw();
  };
  const block = (e: Event) => {
    if (e.composedPath().includes(o.host)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onClick = (e: MouseEvent) => {
    if (e.composedPath().includes(o.host)) return;
    e.preventDefault();
    e.stopPropagation();
    if (o.trustedOnly && !e.isTrusted) return;
    const hit = target(e.clientX, e.clientY);
    if (!hit) return;
    stop(false);
    o.onPick(hit);
    o.onStop();
  };
  const start = () => {
    if (active) return;
    active = true;
    hover = null;
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("click", onClick, true);
    for (const ev of HELD) document.addEventListener(ev, block, true);
    draw();
  };
  const stop = (tell = true) => {
    if (!active) return;
    active = false;
    hover = null;
    document.removeEventListener("pointermove", onMove, true);
    document.removeEventListener("click", onClick, true);
    for (const ev of HELD) document.removeEventListener(ev, block, true);
    draw();
    if (tell) o.onStop();
  };
  draw();
  return {
    start,
    stop: () => stop(),
    draw,
    get active() {
      return active;
    },
  };
}
