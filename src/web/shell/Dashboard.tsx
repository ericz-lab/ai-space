import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DASHBOARD_LAYOUTS, type DashboardItem, type DashboardView, HOME_DASHBOARD, boardTitle, defaultSize, parseRef } from "../../space/dashboards/types.ts";
import { sendJson } from "../api.ts";
import { LOCALE, useLang } from "../i18n.ts";
import { EmptyState, Notice } from "../States.tsx";
import { IconButton, useConfirm } from "../Window.tsx";
import { imeKey } from "../ime-keys.ts";
import BoardAdd from "./BoardAdd.tsx";
import BoardCanvas, { type CanvasHandle } from "./BoardCanvas.tsx";
import BoardCard, { type Thing, useThings } from "./BoardCard.tsx";
import BoardList from "./BoardList.tsx";
import BoardPage, { type PageHandle } from "./BoardPage.tsx";
import { newItemId, saveBoard, useBoardNews, useWidgetsFor } from "./board-data.ts";
import { BoardDraft, MAX_LIVE, addItem, isList, openLive } from "./board-rules.ts";
import { placed } from "./canvas-rules.ts";
import { useShell } from "./context.ts";
import { useFraming } from "./client-frames.ts";
import { TalkMenu } from "./TalkMenu.tsx";

/** A dashboard: a page of cards, a canvas where the person chose it, a list on a phone, and its Edit mode (docs/dashboards.md#the-page). */
export default function Dashboard({ id }: { id: string }) {
  const { t } = useLang();
  const { dashboards, reload } = useShell();
  useBoardNews(reload);
  const d = dashboards.find((x) => x.id === id);
  if (!d) return dashboards.length ? <EmptyState title={t("board.missing")} /> : null;
  return <Board key={id} saved={d} />;
}

function Board({ saved }: { saved: DashboardView }) {
  const { t, lang } = useLang();
  const shell = useShell();
  const { things, ready: read } = useThings();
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
  const page = useRef<HTMLDivElement>(null);
  const [list, setList] = useState(false);
  const canvas = useRef<CanvasHandle>(null);
  const cards = useRef<PageHandle>(null);
  const [percent, setPercent] = useState(100);
  useLayoutEffect(() => {
    const el = page.current;
    if (!el) return;
    const measure = () => setList(isList(el.clientWidth));
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);

  const view = draft.view;
  const title = boardTitle(view, lang === "zh");
  const items = view.items;
  const ready = useWidgetsFor(items.map((i) => i.ref)) && read;
  const layout = view.layout ?? "page";
  const nameOf = (i: DashboardItem) => things.get(i.ref)?.title ?? parseRef(i.ref)?.id ?? i.ref;
  const change = (fn: (items: DashboardItem[]) => DashboardItem[]) => draft.edit((b) => ({ ...b, items: fn(b.items) }));

  // The first whole apps run at once; opening another lets the oldest one go.
  const whole = items.filter((i) => i.ref.startsWith("app:") && (i.w > 1 || i.h > 1));
  const [opened, setOpened] = useState<string[] | null>(null);
  const framing = useFraming();
  const framed = whole.filter((i) => {
    const app = shell.apps.find((a) => a.id === i.ref.slice(4)), url = shell.appUrl(i.ref.slice(4));
    return framing(app, url) === "frame";
  }).map((i) => i.id);
  const live = opened ?? framed.slice(0, MAX_LIVE);

  const add = (x: Thing) => {
    const it = { id: newItemId(), ref: x.ref, ...defaultSize(x.kind, x.widgetSize) };
    change((all) => addItem(layout === "canvas" && !list ? placed(all) : all, it));
    setAdded(it.id);
  };
  // A new card may stand below the window.
  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => void (added && (canvas.current ?? cards.current)?.show(added)), [added]);

  const startAdding = () => {
    setEditing(true);
    setAdding(true);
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

  const card = (i: DashboardItem, cell?: { w: number; h: number }) => <BoardCard item={i} cell={cell} thing={things.get(i.ref)} ready={ready} flow={list} live={!editing && live.includes(i.id)} onLive={() => setOpened(openLive(live, i.id))} />;

  const today = new Intl.DateTimeFormat(LOCALE[lang], { month: "long", day: "numeric", weekday: "short" }).format(new Date());
  return (
    <div className={`bd${list ? "" : " wide"}`} ref={page}>
      <header className="bd-bar">
        {editing ? <TitleField title={title} onChange={(next) => draft.edit((b) => ({ ...b, title: next }))} /> : <h1>{title}</h1>}
        {view.id === HOME_DASHBOARD && <span className="bd-date">{today}</span>}
        <div className="bd-bar-end">
          {!list && layout === "canvas" && items.length > 0 && (
            <div className="bd-zoom" role="group" aria-label={t("board.zoom")}>
              <IconButton icon="minus" label={t("board.zoomOut")} onClick={() => canvas.current?.zoomBy(-1)} />
              <button type="button" title={t("board.fit")} aria-label={`${percent}%, ${t("board.fit")}`} onClick={() => canvas.current?.fit()}>
                {percent}%
              </button>
              <IconButton icon="plus" label={t("board.zoomIn")} onClick={() => canvas.current?.zoomBy(1)} />
            </div>
          )}
          {editing ? (
            <>
              {view.id !== HOME_DASHBOARD && (
                <button key="delete" type="button" className="btn2 ghost bd-delete" onClick={() => void del()}>
                  {t("board.delete")}
                </button>
              )}
              {!list && (
                <span className="tk tk-paneacts">
                  <TalkMenu
                    label={t("board.layout")}
                    button={t("board.layout")}
                    buttonClass="bd-edit"
                    align="end"
                    items={DASHBOARD_LAYOUTS.map((l) => ({ key: l, label: t(`board.layout.${l}`), selected: l === layout, onPick: () => draft.edit((b) => ({ ...b, layout: l })) }))}
                  />
                </span>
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
      {!items.length &&
        (view.id === HOME_DASHBOARD ? (
          <HomeEmpty fills={!!saved.fills} {...(!editing && [...things.keys()].some((ref) => ref !== `dashboard:${view.id}`) ? { onAdd: startAdding } : {})} />
        ) : (
          <EmptyState title={t("board.empty")} {...(editing ? {} : { action: { label: t("board.add"), onClick: startAdding } })} />
        ))}
      {list ? (
        <BoardList page={page} items={items} editing={editing} nameOf={nameOf} card={card} onChange={change} say={say} />
      ) : (
        items.length > 0 &&
        (layout === "canvas" ? (
          <BoardCanvas ref={canvas} id={view.id} items={items} editing={editing} nameOf={nameOf} card={card} onChange={change} onZoom={setPercent} say={say} />
        ) : (
          <BoardPage ref={cards} items={items} editing={editing} nameOf={nameOf} card={card} onChange={change} say={say} />
        ))
      )}
      {editing && (
        <p id="bd-keys" className="sr-only">
          {t(list ? "board.keysList" : "board.keys")}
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

/** Home without a card: what it is for, and where a card comes from. `fills`: the first one comes by itself; `onAdd`: there is something here to add already. */
export function HomeEmpty({ fills, onAdd }: { fills: boolean; onAdd?: () => void }) {
  const { t } = useLang();
  const { go, putDraft } = useShell();
  return (
    <div className="bd-start">
      <h2>{t("board.home.title")}</h2>
      <p>
        {t("board.home.text")}
        {fills && t("board.home.fills")}
      </p>
      <div className="bd-start-acts">
        <button type="button" className="btn2 primary" onClick={() => go({ at: "tool", name: "store" })}>
          {t("board.home.store")}
        </button>
        <button type="button" className="btn2" onClick={() => putDraft?.(t("board.home.draft"), null)}>
          {t("board.home.ask")}
        </button>
        {onAdd && (
          <button type="button" className="btn2" onClick={onAdd}>
            {t("board.home.add")}
          </button>
        )}
      </div>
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
        if (imeKey(e)) return;
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") setTyped(null);
      }}
    />
  );
}
