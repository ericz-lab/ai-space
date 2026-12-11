import { useEffect, useRef } from "react";
import { type NativeEvent, type NativePlace, probePoints } from "../../../space/develop/preview-native.ts";

/**
 * The Preview tab's way to the desktop client (docs/develop.md#preview,
 * docs/electron-desktop.md#the-develop-preview). In the client the panel's frame has a bridge
 * (`window.space`, desktop/electron/src/renderer/panel/frame-bridge.ts) and its root says
 * `data-panel-host="desktop"`; a client that answers `preview.hello` draws the previewed page in a
 * view of its own over the place this tab reports. Anywhere else (a browser, an older client) there
 * is none, and the tab frames the page itself.
 */

type HostBridge = { invoke(channel: string, ...args: unknown[]): Promise<unknown>; on(event: string, fn: (payload: unknown) => void): () => void };

function bridge(): HostBridge | null {
  if (typeof window === "undefined" || typeof document === "undefined" || document.documentElement.dataset.panelHost !== "desktop") return null;
  const s = (window as unknown as { space?: Partial<HostBridge> }).space;
  return s && typeof s.invoke === "function" && typeof s.on === "function" ? (s as HostBridge) : null;
}

/** A call to the client; its `{ ok, data }` unwrapped, `{ ok: false, error }` thrown. */
export async function hostCall<T>(channel: string, ...args: unknown[]): Promise<T> {
  const b = bridge();
  if (!b) throw new Error("no desktop client");
  const r = (await b.invoke(channel, ...args)) as { ok?: boolean; data?: unknown; error?: unknown } | null | undefined;
  if (r && typeof r === "object" && "ok" in r) {
    if (r.ok) return r.data as T;
    throw new Error(typeof r.error === "string" ? r.error : "failed");
  }
  return r as T;
}

/** A call whose answer does not matter (a place, a command). */
export function hostTell(channel: string, ...args: unknown[]): void {
  bridge()
    ?.invoke(channel, ...args)
    .catch(() => {});
}

let hello: Promise<boolean> | null = null;
/** True when the panel runs in a desktop client that draws the Preview itself; asked once per page. */
export function nativePreview(): Promise<boolean> {
  if (!bridge()) return Promise.resolve(false);
  hello ??= hostCall<{ v: number }>("preview.hello", performance.timeOrigin).then(
    (d) => d?.v === 1,
    () => false,
  );
  return hello;
}

/** True when there is a host bridge at all (the answer to `nativePreview` may still be on its way). */
export const inDesktop = (): boolean => bridge() !== null;

/** The client's events for one session of this panel. */
export function useNativeEvents(session: number, on: (e: NativeEvent) => void): void {
  const fn = useRef(on);
  fn.current = on;
  useEffect(() => {
    const b = bridge();
    if (!b) return;
    return b.on("preview", (raw) => {
      const e = raw as NativeEvent | null;
      if (e && typeof e === "object" && e.session === session) fn.current(e);
    });
  }, [session]);
}

/** What may come over the tab: a dialog, a menu, a list, a tooltip, a window's scrim, a popover. */
const OVER = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[role="tooltip"],dialog[open],[popover],.overlay';

/**
 * Something of the panel's is drawn over the element (a dialog, a menu): a native view there would
 * hide it. Looked for twice: what is on top at a grid of points over it, and each dialog-like
 * element that overlaps it and is on top where it does (a small menu between the points).
 */
function covered(el: HTMLElement, r: { x: number; y: number; width: number; height: number }): boolean {
  const mine = (top: Element | null) => top === null || top === el || el.contains(top);
  const inView = (x: number, y: number) => x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;
  // 8 px in: the panels' resize handle overlaps the tab's edge by a few pixels and is no cover.
  const inner = { x: r.x + 8, y: r.y + 8, width: Math.max(1, r.width - 16), height: Math.max(1, r.height - 16) };
  if (probePoints(inner).some(({ x, y }) => inView(x, y) && !mine(document.elementFromPoint(x, y)))) return true;
  for (const c of document.querySelectorAll(OVER)) {
    if (c.contains(el) || el.contains(c)) continue;
    const b = c.getBoundingClientRect();
    const x0 = Math.max(b.left, r.x);
    const y0 = Math.max(b.top, r.y);
    const x1 = Math.min(b.right, r.x + r.width);
    const y1 = Math.min(b.bottom, r.y + r.height);
    if (x1 - x0 < 1 || y1 - y0 < 1 || !c.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })) continue;
    const x = (x0 + x1) / 2;
    const y = (y0 + y1) / 2;
    const top = inView(x, y) ? document.elementFromPoint(x, y) : null;
    if (top && (top === c || c.contains(top))) return true;
  }
  return false;
}

/** The part of an element that is on screen: its box cut by the window and by every ancestor that clips what overflows it. */
function visibleBox(el: HTMLElement): [number, number, number, number] {
  const b = el.getBoundingClientRect();
  let [x0, y0, x1, y1] = [Math.max(0, b.left), Math.max(0, b.top), Math.min(window.innerWidth, b.right), Math.min(window.innerHeight, b.bottom)];
  for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
    const r = p.getBoundingClientRect();
    x0 = Math.max(x0, r.left + p.clientLeft);
    y0 = Math.max(y0, r.top + p.clientTop);
    x1 = Math.min(x1, r.left + p.clientLeft + p.clientWidth);
    y1 = Math.min(y1, r.top + p.clientTop + p.clientHeight);
  }
  return [x0, y0, x1, y1];
}

/**
 * Reports where the session's page goes: the element's box in this frame, cut to the frame, each
 * time it moves or changes size (a resize, a scroll, a drawer, the width switch), with `covered`
 * while something of the panel is over it, and null while it is not shown (another tab, a hidden
 * page) and when the tab goes. Looked at every frame while shown; the cover every fourth frame.
 */
export function usePlacement(el: HTMLElement | null, session: number, width: number | null): void {
  useEffect(() => {
    if (!el || !bridge()) return;
    let raf = 0;
    let last = "";
    let n = 0;
    let over = false;
    let force = false;
    const look = () => {
      const shown = el.isConnected && (el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true) && document.visibilityState === "visible";
      const [x0, y0, x1, y1] = visibleBox(el);
      const rect = shown && x1 - x0 >= 1 && y1 - y0 >= 1 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
      const key0 = JSON.stringify(rect);
      if (rect && (force || n++ % 4 === 0 || !last.startsWith(key0))) over = covered(el, rect);
      force = false;
      const place: NativePlace = { rect, covered: !!rect && over, width };
      const key = `${key0}|${place.covered}|${width}`;
      if (key === last) return;
      last = key;
      hostTell("preview.place", session, place);
    };
    const tick = () => {
      raf = requestAnimationFrame(tick);
      look();
    };
    // A menu or a dialog that opens is looked for at once, not at the next frames (fewer when the window is throttled).
    let soon = 0;
    const changed = () => {
      if (soon) return;
      soon = window.setTimeout(() => {
        soon = 0;
        force = true;
        look();
      }, 0);
    };
    const watch = new MutationObserver(changed);
    watch.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open", "hidden", "aria-expanded"] });
    tick();
    return () => {
      watch.disconnect();
      clearTimeout(soon);
      cancelAnimationFrame(raf);
      hostTell("preview.place", session, { rect: null, covered: false, width });
    };
  }, [el, session, width]);
}
