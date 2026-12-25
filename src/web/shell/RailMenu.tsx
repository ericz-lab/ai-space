/**
 * The shell's one menu for a row or a tile: a right click, a long press or its "..." button opens it
 * (docs/unified-shell.md). It floats over the page, so no scrolling list clips it; the arrows move in
 * it, Escape and a click outside close it, and the focus goes back to what opened it.
 */
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { pageZoom } from "../zoom.ts";

export type MenuItem = { key: string; label: string; run: () => void; danger?: boolean };
type Open = { label: string; items: MenuItem[]; x: number; y: number; back: HTMLElement | null };

/** Where the menu's corner goes so all of it stays on the page. */
export function menuPlace(at: { x: number; y: number }, box: { w: number; h: number }, page: { w: number; h: number }, edge = 8): { left: number; top: number } {
  return { left: Math.max(edge, Math.min(at.x, page.w - box.w - edge)), top: at.y + box.h + edge <= page.h ? at.y : Math.max(edge, at.y - box.h) };
}

export type OpenMenu = (e: { clientX: number; clientY: number; currentTarget: EventTarget | null }, label: string, items: MenuItem[], under?: boolean) => void;

export function useMenu(): { menu: ReactNode; openMenu: OpenMenu } {
  const [open, setOpen] = useState<Open | null>(null);
  const openMenu: OpenMenu = (e, label, items, under) => {
    const el = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
    const r = el?.getBoundingClientRect();
    // From a button or the keyboard's menu key, under the element; from a pointer, at the pointer.
    const at = r && (under || (e.clientX === 0 && e.clientY === 0)) ? { x: r.left, y: r.bottom + 4 } : { x: e.clientX, y: e.clientY };
    if (items.length) setOpen({ label, items, ...at, back: el?.matches("a, button") ? el : (el?.querySelector<HTMLElement>("a, button") ?? null) });
  };
  const menu = open && typeof document !== "undefined" ? createPortal(<Menu open={open} onClose={() => setOpen(null)} />, document.body) : null;
  return { menu, openMenu };
}

function Menu({ open, onClose }: { open: Open; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: open.x, top: open.y });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const z = pageZoom();
    setPlace(menuPlace({ x: open.x / z, y: open.y / z }, { w: el.offsetWidth, h: el.offsetHeight }, { w: innerWidth / z, h: innerHeight / z }));
    el.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    const out = (e: Event) => {
      if (!(e.target instanceof Node && box.current?.contains(e.target))) onClose();
    };
    document.addEventListener("pointerdown", out, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("pointerdown", out, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, []);
  const close = () => {
    onClose();
    open.back?.focus({ preventScroll: true });
  };
  return (
    <div
      ref={box}
      className="sh-menu"
      role="menu"
      aria-label={open.label}
      style={place}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "Escape" || e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          return close();
        }
        const list = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
        const at = list.indexOf(document.activeElement as HTMLElement);
        const to = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : e.key === "ArrowDown" ? (at + 1) % list.length : e.key === "ArrowUp" ? (at + list.length - 1) % list.length : -1;
        if (to < 0) return;
        e.preventDefault();
        list[to]?.focus();
      }}
    >
      {open.items.map((i) => (
        <button key={i.key} type="button" role="menuitem" tabIndex={-1} className={i.danger ? "danger" : undefined} onClick={() => (close(), i.run())}>
          {i.label}
        </button>
      ))}
    </div>
  );
}

const HOLD_MS = 500;
const HOLD_PX = 8;

/**
 * A finger held on a row opens its menu, as a right click does (iOS sends no `contextmenu`). The
 * click that ends the press is dropped; a finger that moves is scrolling.
 */
export function useHold(onHold: (e: { clientX: number; clientY: number; currentTarget: EventTarget | null }) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const from = useRef({ x: 0, y: 0 });
  const held = useRef(false);
  const stop = () => clearTimeout(timer.current);
  useEffect(() => stop, []);
  return {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      held.current = false;
      if (e.pointerType === "mouse") return;
      const at = { clientX: e.clientX, clientY: e.clientY, currentTarget: e.currentTarget };
      from.current = { x: e.clientX, y: e.clientY };
      stop();
      timer.current = setTimeout(() => {
        held.current = true;
        onHold(at);
      }, HOLD_MS);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (Math.hypot(e.clientX - from.current.x, e.clientY - from.current.y) > HOLD_PX) stop();
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      stop();
      // Android sends its own after the press that already opened the menu.
      if (!held.current) onHold(e);
      held.current = true;
    },
    onClickCapture: (e: React.MouseEvent) => {
      if (!held.current || e.detail === 0) return;
      held.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}

/** Up and Down, Home and End move the focus between the rows of a list. */
export function rowKeys(e: React.KeyboardEvent, list: RefObject<HTMLElement | null>, selector: string) {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const rows = [...(list.current?.querySelectorAll<HTMLElement>(selector) ?? [])];
  const at = rows.indexOf(e.target as HTMLElement);
  if (at < 0) return;
  e.preventDefault();
  rows[e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
}
