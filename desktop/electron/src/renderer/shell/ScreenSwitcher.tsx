/**
 * The Panel tab's screen switcher: the pointer resting on the tab (or a click on it while the Panel
 * is in front, or ↓ on it) opens a card under the tab with a preview of each screen, drawn from what
 * the panel reports it holds (src/web/host-preview.ts): its tiles' icons in a grid, its widget cards
 * as blocks, its name and the one on show marked; then a ＋ card. A preview shows that screen (the
 * Panel comes to the front), ＋ makes a new one. It closes 200 ms after the pointer leaves the tab
 * and the card, on Escape, on a click elsewhere and when the window loses the focus.
 *
 * The card is part of the window's page, so it draws over the panel's frame. An app's tab is a view
 * over the page: while the card is open the tab's view is taken off and its picture shown in its
 * place (src/main/views.ts `freeze`), so the card is over it too.
 */
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { space, spaceImage, useShell } from "./bridge.ts";
import { IconPlus } from "./icons.tsx";
import type { PreviewScreen } from "./panel-reports.ts";

/** How long the pointer rests on the tab before the card opens, and how long after it leaves both it closes. */
export const OPEN_MS = 150;
export const CLOSE_MS = 200;

// ------------------------------------------------------------ the tab's picture while the card is open
let frozen: string | null = null;
const frozenListeners = new Set<() => void>();
const setFrozen = (v: string | null) => {
  frozen = v;
  for (const l of frozenListeners) l();
};
/** The picture of the app's tab in front while the switcher is open (ViewHost draws it). */
export const useFrozenView = () =>
  useSyncExternalStore(
    (l) => {
      frozenListeners.add(l);
      return () => frozenListeners.delete(l);
    },
    () => frozen,
  );

/**
 * While `active`, the app's tab in front is a picture (src/main/views.ts `freeze`), so a card of the
 * window's page (the screen switcher, the downloads list) draws over it; put back after. The view
 * leaves only once the picture is drawn here ("view.frozen"), and the picture goes only once the view
 * is back ("view.thaw" resolves), so neither swap shows a frame without both. Several cards may hold
 * it at once: the view comes back when the last lets go.
 */
let holders = 0;
const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
export function useFrozenTab(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    holders++;
    if (holders === 1)
      void space.invoke("view.freeze").then(async (url) => {
        if (!url) return;
        if (holders === 0) return;
        // Decoded before it is put in, so its first frame is the whole picture.
        await new Promise<void>((r) => {
          const img = new Image();
          img.onload = img.onerror = () => r();
          img.src = url;
          void img.decode?.().then(r, r);
        });
        if (holders === 0) return;
        setFrozen(url);
        await nextFrame();
        if (holders > 0) void space.invoke("view.frozen");
      });
    return () => {
      holders--;
      if (holders > 0) return;
      void space.invoke("view.thaw").then(() => {
        if (holders === 0) requestAnimationFrame(() => setFrozen(null));
      });
    };
  }, [active]);
}

/** The switcher's open state and the pointer timing, for the tab and the card. */
export function useSwitcher(tabOver: boolean) {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const later = (fn: () => void, ms: number) => {
    clear();
    timer.current = setTimeout(fn, ms);
  };
  // An app's tab in front is frozen into a picture while the card is open, and put back after.
  useFrozenTab(open && tabOver);
  useEffect(() => clear, []);
  return {
    open,
    show: () => {
      clear();
      setOpen(true);
    },
    close: () => {
      clear();
      setOpen(false);
    },
    toggle: () => {
      clear();
      setOpen((o) => !o);
    },
    /** The pointer came onto the tab or the card: open soon (or stay open). */
    enter: () => (open ? clear() : later(() => setOpen(true), OPEN_MS)),
    /** The pointer left the tab or the card: close soon, unless it comes back. */
    leave: () => later(() => setOpen(false), open ? CLOSE_MS : 0),
  };
}

type Props = {
  anchor: RefObject<HTMLElement | null>;
  connId: string;
  spaceUrl: string;
  screens: PreviewScreen[];
  /** The screen on show (its index), or null when the panel is not in front or shows the library. */
  current: number | null;
  onPick: (screen: number) => void;
  onNew: () => void;
  onClose: (refocus: boolean) => void;
  onEnter: () => void;
  onLeave: () => void;
  /** Focus the card's current preview when it opens (opened from the keyboard or a click). */
  focusOnOpen: boolean;
};

export function ScreenSwitcher({ anchor, connId, spaceUrl, screens, current, onPick, onNew, onClose, onEnter, onLeave, focusOnOpen }: Props) {
  const { w } = useShell();
  const card = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      const width = card.current?.offsetWidth ?? 560;
      setAt({ left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), top: r.bottom + 6 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, screens.length]);
  // The one on show in view, focused when opened from the keyboard.
  useEffect(() => {
    const el = card.current?.querySelector<HTMLElement>(`[data-screen="${current ?? 0}"]`);
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (focusOnOpen) el?.focus();
  }, []);
  // Escape, a click elsewhere, the window losing the focus (a click in the panel's frame).
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!card.current?.contains(t) && !anchor.current?.contains(t)) onClose(false);
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose(true);
      }
    };
    const blur = () => onClose(false);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [onClose]);
  // ←/→ (and Home/End) move between the cards; Enter or Space picks (they are buttons).
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(card.current?.querySelectorAll<HTMLElement>(".dk-shot") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const el = items[Math.max(0, Math.min(items.length - 1, to < 0 ? 0 : to))];
    el?.focus();
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  const nameOf = (s: PreviewScreen, i: number) => s.name.trim() || (i === 0 ? w.p("screens.home") : w.p("screens.defaultName", { n: i + 1 }));
  return createPortal(
    <div
      ref={card}
      className="dk-screens"
      role="group"
      aria-label={w.t("panelScreens")}
      style={at ? { left: at.left, top: at.top } : { visibility: "hidden" }}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onKeyDown={keys}
    >
      <div className="dk-screens-row">
        {screens.map((s, i) => (
          <button key={i} className={`dk-shot${i === current ? " on" : ""}`} data-screen={i} aria-current={i === current ? "page" : undefined} onClick={() => onPick(i)} title={nameOf(s, i)}>
            <Preview screen={s} connId={connId} spaceUrl={spaceUrl} />
            <span className="dk-shot-name">{nameOf(s, i)}</span>
          </button>
        ))}
        <button className="dk-shot dk-shot-new" onClick={onNew} title={w.t("newScreen")}>
          <span className="dk-shot-face">
            <IconPlus size={22} />
          </span>
          <span className="dk-shot-name">{w.t("newScreen")}</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** A screen in small: its tiles' icons in rows, then its widget cards as blocks in rows of their widths. */
function Preview({ screen, connId, spaceUrl }: { screen: PreviewScreen; connId: string; spaceUrl: string }) {
  const tiles = screen.tiles.slice(0, 16);
  // Widget cards flow in rows by their share of the width, as the panel lays them out.
  const rows: { w: number; h: number }[][] = [];
  let row: { w: number; h: number }[] = [];
  let used = 0;
  for (const c of screen.widgets) {
    if (row.length && used + c.w > 1.001) {
      rows.push(row);
      row = [];
      used = 0;
    }
    row.push(c);
    used += c.w;
  }
  if (row.length) rows.push(row);
  let body: ReactNode = null;
  if (!tiles.length && !rows.length) body = <span className="dk-shot-empty" />;
  return (
    <span className="dk-shot-face" aria-hidden="true">
      {!!tiles.length && (
        <span className="dk-shot-tiles">
          {tiles.map((t, i) => {
            const img = spaceImage(connId, spaceUrl, t.icon);
            const glyph = /^(\/|\.|https?:)/i.test(t.icon) ? t.title.slice(0, 1).toUpperCase() : t.icon || t.title.slice(0, 1).toUpperCase();
            return <span key={i} className="dk-shot-tile">{img ? <img src={img} alt="" draggable={false} /> : <i>{glyph}</i>}</span>;
          })}
        </span>
      )}
      {rows.slice(0, 3).map((r, i) => (
        <span key={i} className="dk-shot-widgets">
          {r.map((c, j) => (
            <span key={j} className="dk-shot-widget" style={{ flexGrow: c.w, height: Math.round(Math.min(40, Math.max(12, c.h / 12))) }} />
          ))}
        </span>
      ))}
      {body}
    </span>
  );
}
