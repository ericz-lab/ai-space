import { type CSSProperties, type KeyboardEvent, type PointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type DashboardItem, type DashboardView, HOME_DASHBOARD, boardTitle, defaultSize, parseRef } from "../../space/dashboards/types.ts";
import { sendJson } from "../api.ts";
import { Glyph } from "../Glyph.tsx";
import { LOCALE, useLang } from "../i18n.ts";
import { EmptyState, Notice } from "../States.tsx";
import { useConfirm } from "../Window.tsx";
import BoardAdd from "./BoardAdd.tsx";
import BoardCard, { type Thing, useThings } from "./BoardCard.tsx";
import { newItemId, saveBoard, useBoardNews } from "./board-data.ts";
import { BoardDraft, MAX_LIVE, addItem, columnsFor, moveItem, openLive, resizeItem } from "./board-rules.ts";
import { useShell } from "./context.ts";
import { canFrame } from "./shell-rules.ts";
import { pageZoom } from "../zoom.ts";

/** A row's height and the gap, as board.css has them. */
const ROW = 132;
const GAP = 16;
/** A finger has to rest this long before it carries a card, so the page still scrolls. */
const HOLD_MS = 300;

/** A dashboard: a page of cards, and its Edit mode (docs/dashboards.md#the-page). */
export default function Dashboard({ id }: { id: string }) {
  const { t } = useLang();
  const { dashboards, reload } = useShell();
  useBoardNews(reload);
  const d = dashboards.find((x) => x.id === id);
  if (!d) return dashboards.length ? <EmptyState title={t("board.missing")} /> : null;
  return <Board key={id} saved={d} />;
}

type Carry = { id: string; over: string | null } | null;

function Board({ saved }: { saved: DashboardView }) {
  const { t, lang } = useLang();
  const shell = useShell();
  const { things, ready } = useThings();
  const [, redraw] = useState(0);
  const [draft] = useState(() => new BoardDraft(saved, saveBoard, () => redraw((n) => n + 1)));
  useEffect(() => draft.heard(saved), [draft, saved]);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  // Edit and Done take each other's place, and the empty page's Add leaves with Edit mode: the keyboard stays in the bar.
  const toggle = useRef<HTMLButtonElement>(null);
  const drawn = useRef(false);
  useEffect(() => {
    if (drawn.current && document.activeElement === document.body) toggle.current?.focus({ preventScroll: true });
    drawn.current = true;
  }, [editing, adding]);
  const { ask, dialog } = useConfirm();
  const [said, say] = useState("");
  const [notDeleted, setNotDeleted] = useState<string | null>(null);
  // While a card is carried or an edge pulled, the change is only drawn; it is saved when let go.
  const [trial, setTrial] = useState<DashboardItem[] | null>(null);
  const [carry, setCarry] = useState<Carry>(null);

  const page = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(4);
  useLayoutEffect(() => {
    const el = page.current;
    if (!el) return;
    const measure = () => setColumns(columnsFor(el.clientWidth - 2 * parseFloat(getComputedStyle(el).paddingLeft)));
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);

  const view = draft.view;
  const title = boardTitle(view, lang === "zh");
  const items = trial ?? view.items;
  const nameOf = (i: DashboardItem) => things.get(i.ref)?.title ?? parseRef(i.ref)?.id ?? i.ref;
  const change = (fn: (items: DashboardItem[]) => DashboardItem[]) => draft.edit((b) => ({ ...b, items: fn(b.items) }));

  // The first whole apps run at once; opening another lets the oldest one go.
  const whole = items.filter((i) => i.ref.startsWith("app:") && (i.w > 1 || i.h > 1));
  const [opened, setOpened] = useState<string[] | null>(null);
  const framed = whole.filter((i) => {
    const app = shell.apps.find((a) => a.id === i.ref.slice(4)), url = shell.appUrl(i.ref.slice(4));
    return app && url && canFrame(app, url, location);
  }).map((i) => i.id);
  const live = opened ?? framed.slice(0, MAX_LIVE);

  const move = (i: DashboardItem, to: number) => {
    change((all) => moveItem(all, i.id, to));
    say(t("board.place", { name: nameOf(i), n: Math.max(0, Math.min(items.length - 1, to)) + 1, total: items.length }));
  };
  const resize = (i: DashboardItem, w: number, h: number) => {
    const next = resizeItem([i], i.id, w, h)[0]!;
    change((all) => resizeItem(all, i.id, w, h));
    say(t("board.size", { name: nameOf(i), w: next.w, h: next.h }));
  };
  const remove = (i: DashboardItem) => change((all) => all.filter((x) => x.id !== i.id));
  const add = (x: Thing) => {
    const it = { id: newItemId(), ref: x.ref, ...defaultSize(x.kind, x.widgetSize) };
    change((all) => addItem(all, it));
  };

  const onKey = (e: KeyboardEvent, i: DashboardItem, n: number) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    if (step) {
      e.preventDefault();
      if (e.shiftKey) resize(i, i.w + step[0]!, i.h + step[1]!);
      else move(i, n + step[0]! + step[1]!);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      const next = e.currentTarget.nextElementSibling ?? e.currentTarget.previousElementSibling;
      remove(i);
      if (next instanceof HTMLElement) next.focus();
    }
  };

  // ---- carrying a card: it takes the place under the pointer as it goes
  const now = useRef({ items, carry });
  now.current = { items, carry };
  const grid = useRef<HTMLUListElement>(null);
  useEffect(() => {
    // A finger that carries a card must not scroll the page too.
    const el = grid.current;
    const hold = (e: TouchEvent) => now.current.carry && e.preventDefault();
    el?.addEventListener("touchmove", hold, { passive: false });
    return () => el?.removeEventListener("touchmove", hold);
  }, [editing]);

  const cardAt = (x: number, y: number) => (document.elementFromPoint(x, y)?.closest("[data-item]") as HTMLElement | null)?.dataset.item ?? null;
  const pick = (e: PointerEvent<HTMLElement>, id: string) => {
    if (!editing || e.button !== 0 || (e.target instanceof Element && e.target.closest("button"))) return;
    const from = { x: e.clientX, y: e.clientY };
    const touch = e.pointerType === "touch";
    const start = () => setCarry({ id, over: id });
    const timer = touch ? setTimeout(start, HOLD_MS) : undefined;
    follow(
      e.pointerId,
      (m) => {
        const c = now.current.carry;
        if (!c) {
          if (Math.hypot(m.clientX - from.x, m.clientY - from.y) < 6) return true;
          if (touch) return false; // a scroll
          start();
          return true;
        }
        scrollNear(page.current, m.clientY);
        const over = cardAt(m.clientX, m.clientY);
        if (!over || over === c.over) return true;
        if (over !== id) setTrial(moveItem(now.current.items, id, now.current.items.findIndex((x) => x.id === over)));
        setCarry({ id, over });
        return true;
      },
      (done) => {
        clearTimeout(timer);
        const { items: at, carry: c } = now.current;
        if (done && c) change((all) => moveItem(all, id, at.findIndex((x) => x.id === id)));
        setCarry(null);
        setTrial(null);
      },
    );
  };

  const stretch = (e: PointerEvent<HTMLElement>, i: DashboardItem) => {
    const card = e.currentTarget.closest<HTMLElement>("[data-item]");
    if (e.button !== 0 || !card || !grid.current) return;
    e.preventDefault();
    const box = card.getBoundingClientRect();
    const cell = (grid.current.clientWidth + GAP) / columns, z = pageZoom();
    let size = { w: i.w, h: i.h };
    follow(
      e.pointerId,
      (m) => {
        size = { w: Math.round(((m.clientX - box.left) / z + GAP) / cell), h: Math.round(((m.clientY - box.top) / z + GAP) / (ROW + GAP)) };
        setTrial(resizeItem(now.current.items, i.id, size.w, size.h));
        return true;
      },
      (done) => {
        setTrial(null);
        if (done && (size.w !== i.w || size.h !== i.h)) resize(i, size.w, size.h);
      },
    );
  };

  const del = async () => {
    if (!(await ask({ title: t("board.deleteAsk", { name: title }), body: t("board.deleteBody"), confirmLabel: t("board.delete"), danger: true }))) return;
    try {
      setNotDeleted(null);
      await sendJson("DELETE", `/api/dashboards/${encodeURIComponent(view.id)}`);
    } catch (e) {
      return setNotDeleted((e as Error).message);
    }
    shell.go({ at: "dashboard", id: HOME_DASHBOARD });
    shell.reload();
  };

  const today = new Intl.DateTimeFormat(LOCALE[lang], { month: "long", day: "numeric", weekday: "short" }).format(new Date());
  return (
    <div className="bd" ref={page}>
      <header className="bd-bar">
        {editing ? <TitleField title={title} onChange={(next) => draft.edit((b) => ({ ...b, title: next }))} /> : <h1>{title}</h1>}
        {view.id === HOME_DASHBOARD && <span className="bd-date">{today}</span>}
        <div className="bd-bar-end">
          {editing ? (
            <>
              {view.id !== HOME_DASHBOARD && (
                <button key="delete" type="button" className="btn2 ghost bd-delete" onClick={() => void del()}>
                  {t("board.delete")}
                </button>
              )}
              <button key="add" type="button" className="btn2" onClick={() => setAdding(true)}>
                {t("board.add")}
              </button>
              <button key="done" ref={toggle} type="button" className="btn2 primary" onClick={() => setEditing(false)}>
                {t("board.done")}
              </button>
            </>
          ) : (
            items.length > 0 && (
              <button key="edit" ref={toggle} type="button" className="bd-edit" onClick={() => setEditing(true)}>
                {t("board.edit")}
              </button>
            )
          )}
        </div>
      </header>
      {draft.error !== null && (
        <Notice tone="danger" {...(draft.waiting ? { action: { label: t("board.retry"), onClick: () => void draft.save() } } : {})}>
          {t("board.unsaved")}
          {draft.error && `: ${draft.error}`}
        </Notice>
      )}
      {notDeleted !== null && <Notice tone="danger">{t("board.notDeleted", { error: notDeleted })}</Notice>}
      {!items.length && <EmptyState title={t("board.empty")} {...(editing ? {} : { action: { label: t("board.add"), onClick: () => (setEditing(true), setAdding(true)) } })} />}
      <ul ref={grid} className={`bd-grid c${columns}${editing ? " editing" : ""}`}>
        {items.map((i, n) => {
          const at: CSSProperties = columns === 1 ? { "--rows": i.h } as CSSProperties : { gridColumn: `span ${Math.min(i.w, columns)}`, gridRow: `span ${i.h}` };
          const name = nameOf(i);
          return (
            <li
              key={i.id}
              data-item={i.id}
              data-kind={parseRef(i.ref)?.kind}
              className={`bd-item${carry?.id === i.id ? " carried" : ""}`}
              style={at}
              {...(editing ? { tabIndex: 0, "aria-label": t("board.place", { name, n: n + 1, total: items.length }), "aria-describedby": "bd-keys", onKeyDown: (e: KeyboardEvent) => onKey(e, i, n), onPointerDown: (e: PointerEvent<HTMLElement>) => pick(e, i.id) } : {})}
            >
              <div className="bd-inside" inert={editing}>
                <BoardCard item={i} thing={things.get(i.ref)} ready={ready} flow={columns === 1} live={!editing && live.includes(i.id)} onLive={() => setOpened(openLive(live, i.id))} />
              </div>
              {editing && (
                <>
                  <button type="button" className="bd-remove" aria-label={t("board.remove", { name })} title={t("board.remove", { name })} onClick={() => remove(i)}>
                    <Glyph name="close" size={10} weight={2.2} />
                  </button>
                  {columns > 1 && <span className="bd-resize" aria-hidden="true" title={t("board.resize", { name })} onPointerDown={(e) => stretch(e, i)} />}
                </>
              )}
            </li>
          );
        })}
      </ul>
      {editing && (
        <p id="bd-keys" className="sr-only">
          {t("board.keys")}
        </p>
      )}
      <p className="sr-only" role="status">
        {said}
      </p>
      {adding && <BoardAdd self={view.id} has={new Set(items.map((i) => i.ref))} onAdd={add} onClose={() => setAdding(false)} />}
      {dialog}
    </div>
  );
}

/** The dashboard's name while editing: saved on Enter and on leaving the field. Untouched, it follows a rename made elsewhere. */
function TitleField({ title, onChange }: { title: string; onChange: (t: string) => void }) {
  const { t } = useLang();
  const [typed, setTyped] = useState<string | null>(null);
  const text = typed ?? title;
  const keep = () => {
    const next = typed?.replace(/\s+/g, " ").trim();
    if (next && next !== title) onChange(next);
    setTyped(null);
  };
  // Leaving Edit mode with the field in focus takes it away without a blur.
  const last = useRef(keep);
  last.current = keep;
  useEffect(() => () => last.current(), []);
  return (
    <input
      className="bd-name"
      value={text}
      maxLength={60}
      size={Math.max(4, text.length + 1)}
      aria-label={t("board.name")}
      onChange={(e) => setTyped(e.target.value)}
      onBlur={keep}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") setTyped(null);
      }}
    />
  );
}

/** Follows one pointer until it is let go (`end(true)`), taken away, or `move` says to stop. */
function follow(pointer: number, move: (e: globalThis.PointerEvent) => boolean, end: (done: boolean) => void): void {
  const stop = (done: boolean) => {
    for (const [name, fn] of handlers) removeEventListener(name, fn);
    end(done);
  };
  const mine = (fn: (e: globalThis.PointerEvent) => void) => (e: Event) => {
    if (e instanceof globalThis.PointerEvent && e.pointerId === pointer) fn(e);
  };
  const handlers: [string, (e: Event) => void][] = [
    ["pointermove", mine((e) => void (move(e) || stop(false)))],
    ["pointerup", mine(() => stop(true))],
    ["pointercancel", mine(() => stop(false))],
  ];
  for (const [name, fn] of handlers) addEventListener(name, fn);
}

/** Near the page's top or bottom edge, a carried card scrolls it. */
function scrollNear(page: HTMLElement | null, y: number): void {
  if (!page) return;
  const { top, bottom } = page.getBoundingClientRect();
  if (y < top + 60) page.scrollBy(0, -16);
  else if (y > bottom - 60) page.scrollBy(0, 16);
}
