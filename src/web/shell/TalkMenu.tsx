import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { imeKey } from "../ime-keys.ts";
import { pageZoom } from "../zoom.ts";

/** One line of a menu; `sub` opens in the menu's place, with a way back. */
export type TalkMenuItem = {
  key: string;
  label: string;
  hint?: string;
  /** Its tooltip, and more words the search finds it by. */
  title?: string;
  lead?: ReactNode;
  /** Set (also to false): one choice of several. */
  selected?: boolean;
  disabled?: boolean;
  /** A line above it. */
  apart?: boolean;
  /** The heading of a part of the list, not a choice: with `sub`, its hint is the button that opens it. */
  head?: boolean;
  /** A second line under its name. */
  says?: string;
  /** In place of a choice: a line with a control of its own. */
  body?: ReactNode;
  /** `label`: the sub-menu's own title, when it is not the row's. */
  sub?: { items: TalkMenuItem[]; foot?: string; label?: string };
  /** In a sub-menu: picking it goes back to the first page instead of closing the menu. */
  back?: boolean;
  onPick?: () => void;
};

/** Below this the menu opens to the other side of its button, where that has more room. */
const LOW = 200;
/** The side a menu opens to and the height it has there, from the room over and under its button. */
export function menuRoom(over: number, under: number, up: boolean): { up: boolean; height: number } {
  const side = up ? over >= LOW || over >= under : under < LOW && over > under;
  return { up: side, height: Math.max(0, Math.floor(side ? over : under)) };
}

/** The rows whose label or title holds every word of `q`, case ignored. */
export function findItems(items: TalkMenuItem[], q: string): TalkMenuItem[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((i) => !i.head && words.every((w) => `${i.label} ${i.title ?? ""}`.toLowerCase().includes(w)));
}

/** A button and the menu under it (or over it, with `up`): arrows, Escape, a click outside. It stays inside the window and scrolls. */
export function TalkMenu({ label, button, items, first, search, tail = [], foot, className = "", buttonClass = "tk-quiet", up, align = "start", disabled, at = null, onAt }: {
  label: string;
  button: ReactNode;
  items: TalkMenuItem[];
  /** Only this many at first; "More" shows the rest under them. */
  first?: number;
  /** A search field over the rows, by this name; `none` is said when it finds nothing. */
  search?: { label: string; none: string };
  /** Rows after them all, always in sight: also while the rest scrolls, or a search hides some. */
  tail?: TalkMenuItem[];
  foot?: ReactNode;
  className?: string;
  buttonClass?: string;
  up?: boolean;
  align?: "start" | "end";
  disabled?: boolean;
  /** Opened from elsewhere (`/model`), at this item's sub-menu; "" for its first page. */
  at?: string | null;
  onAt?: (at: string | null) => void;
}) {
  const { t } = useLang();
  const [own, setOwn] = useState<string | null>(null);
  const page = at ?? own;
  const setPage = (p: string | null) => {
    setOwn(p);
    onAt?.(p);
  };
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const rows = () => [...(root.current?.querySelectorAll<HTMLButtonElement>(".tk-menu button:not(:disabled)") ?? [])];
  const open = page !== null;
  const parent = [...items, ...tail].find((i) => i.key === page && i.sub);
  const [whole, setWhole] = useState(false);
  const [q, setQ] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const finding = !!search && !parent && !!q.trim();
  // One row behind "More" would take the place "More" has.
  const cut = !parent && !finding && !whole && first !== undefined && items.length > first + 1;
  const shown = parent?.sub?.items ?? (finding ? findItems(items, q) : cut ? items.slice(0, first) : items);
  const [room, setRoom] = useState<{ up: boolean; height: number } | null>(null);
  useLayoutEffect(() => {
    if (!open) return (setWhole(false), setQ(""));
    const measure = () => {
      const r = trigger.current?.getBoundingClientRect();
      if (!r) return;
      // The page or the pane it is in cuts it off, and ends under a phone's status bar and over its home indicator.
      const frame = trigger.current?.closest(".sh-main, .sh-pane");
      const box = frame?.getBoundingClientRect(), pad = frame && getComputedStyle(frame);
      const top = box && pad ? box.top + Number.parseFloat(pad.paddingTop) * pageZoom() : 0;
      const bottom = box && pad ? box.bottom - Number.parseFloat(pad.paddingBottom) * pageZoom() : innerHeight;
      const gap = 12;
      setRoom(menuRoom((r.top - top) / pageZoom() - gap, (bottom - r.bottom) / pageZoom() - gap, !!up));
    };
    measure();
    addEventListener("resize", measure);
    return () => removeEventListener("resize", measure);
  }, [open, up]);
  useLayoutEffect(() => {
    // The choice in force is in sight, also in a list longer than the room it has. Only the menu scrolls, not the page.
    const on = root.current?.querySelector<HTMLElement>(".tk-menu-row[aria-checked=true]");
    const menu = on?.closest<HTMLElement>(".tk-menu");
    if (on && menu) menu.scrollTop = Math.max(0, on.offsetTop + on.offsetHeight / 2 - menu.clientHeight / 2);
  }, [page, room?.height]);
  useEffect(() => {
    // The first of those "More" brought, in the place it had.
    if (whole && first !== undefined) rows()[first]?.focus({ preventScroll: true });
  }, [whole]);
  useEffect(() => {
    if (!open) return;
    const all = rows();
    // Typing finds at once; a touch screen would open its keyboard over the list.
    if (field.current && matchMedia("(pointer: fine)").matches) field.current.focus({ preventScroll: true });
    else (all.find((b) => b.getAttribute("aria-checked") === "true") ?? all[parent ? 1 : 0] ?? all[0])?.focus({ preventScroll: true });
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setPage(null);
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [page]);
  const close = () => {
    setPage(null);
    trigger.current?.focus({ preventScroll: true });
  };
  const pick = (i: TalkMenuItem) => {
    if (i.sub) return setPage(i.key);
    if (i.back) setPage("");
    else close();
    i.onPick?.();
  };
  const more = <Glyph name="chevron" size={11} className="tk-menu-more" />;
  const head = (i: TalkMenuItem) => (
    <div key={i.key} className="tk-menu-head" role="presentation">
      <b>{i.label}</b>
      {i.sub ? <button type="button" role="menuitem" aria-haspopup="menu" onClick={() => pick(i)}><span>{i.hint}</span>{more}</button> : i.hint && <small>{i.hint}</small>}
    </div>
  );
  const row = (i: TalkMenuItem) => (i.head ? head(i) : i.body ? <div key={i.key} role="presentation">{i.body}</div> : (
    <button key={i.key} type="button" role={i.selected === undefined ? "menuitem" : "menuitemradio"} aria-checked={i.selected} aria-haspopup={i.sub ? "menu" : undefined} disabled={i.disabled} title={i.title} className={`tk-menu-row${i.apart ? " apart" : ""}`} onClick={() => pick(i)}>
      {i.lead}
      <span className="tk-menu-label">{i.label}{i.says && <em>{i.says}</em>}</span>
      {i.hint && <small>{i.hint}</small>}
      {i.sub && more}
      {i.selected && <Glyph name="check" size={13} weight={1.8} className="tk-menu-check" />}
    </button>
  ));
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open || imeKey(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (parent) setPage("");
      else close();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const all = rows();
      const i = all.findIndex((b) => b === document.activeElement);
      if (e.key === "ArrowDown") all[(i + 1) % all.length]?.focus();
      else if (i === 0 && field.current) field.current.focus();
      else all.at(i < 0 ? -1 : i - 1)?.focus();
    } else if (e.key === "Enter" && e.target === field.current) {
      e.preventDefault();
      const hit = finding ? shown.find((i) => !i.disabled) : undefined;
      if (hit) pick(hit);
    } else if (field.current && e.target !== field.current && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) field.current.focus();
    else if (e.key === "ArrowLeft" && parent) {
      e.preventDefault();
      setPage("");
    } else if (e.key === "Tab") setPage(null);
  };
  return (
    <div className={`tk-menuwrap ${className}`} ref={root} onKeyDown={onKeyDown}>
      <button ref={trigger} type="button" className={buttonClass} aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label} disabled={disabled} onClick={() => setPage(open ? null : "")}>
        {button}
      </button>
      {open && (
        <div className={`tk-menu${(room?.up ?? up) ? " up" : ""} ${align}`} style={room ? { maxHeight: `min(480px, ${room.height}px)` } : undefined}>
          {search && !parent && (
            <div className="tk-menu-find">
              <Glyph name="search" size={14} />
              <input ref={field} type="search" value={q} placeholder={search.label} aria-label={search.label} spellCheck={false} autoComplete="off" onChange={(e) => setQ(e.target.value)} />
            </div>
          )}
          <div role="menu" aria-label={parent?.sub?.label ?? parent?.label ?? label}>
            {parent && (
              <button type="button" role="menuitem" className="tk-menu-row tk-menu-back" aria-label={t("talk.back")} onClick={() => setPage("")}>
                <Glyph name="back" size={14} /> <span className="tk-menu-label">{parent.sub?.label ?? parent.label}</span>
              </button>
            )}
            {shown.map(row)}
            {cut && (
              <button type="button" role="menuitem" className="tk-menu-row tk-menu-rest" onClick={() => setWhole(true)}>
                <span className="tk-menu-label">{t("talk.more")}</span>
                <small>{items.length - first}</small>
              </button>
            )}
            {finding && !shown.length && <p className="tk-menu-none" role="status">{search.none}</p>}
            {!parent && tail.length > 0 && <div className="tk-menu-tail" role="group">{tail.map(row)}</div>}
          </div>
          {(parent?.sub ? parent.sub.foot : foot) && <p className="tk-menu-foot">{parent?.sub ? parent.sub.foot : foot}</p>}
        </div>
      )}
    </div>
  );
}
