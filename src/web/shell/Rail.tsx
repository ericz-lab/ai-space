/**
 * The rail (docs/unified-shell.md): New and Search, the pinned entries in the person's order, the
 * recent conversations of every machine, and All, Inbox and Settings at the foot. Narrow, only the
 * icons stay; on a phone the shell draws it as a drawer.
 */
import { useEffect, useRef, useState } from "react";
import type { ConversationPatch, ConversationView } from "../../space/conversations/types.ts";
import { DEFAULT_INTERFACE, type LayoutOf } from "../../space/interface/types.ts";
import { IN_PHONE_APP } from "../front.ts";
import { Glyph, type GlyphName } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { IconButton } from "../Window.tsx";
import { imeKey } from "../ime-keys.ts";
import { SHEET_LINK } from "./client-window.ts";
import { useShell } from "./context.ts";
import { type Entry, EntryIcon, isCurrent, pageOfWork } from "./entries.tsx";
import { RAIL_WIDTH, clampRail } from "./interface-rules.ts";
import Parts from "./Parts.tsx";
import { type MenuItem, type OpenMenu, rowKeys, useHold } from "./RailMenu.tsx";
import { type Route, routeHash } from "./route.ts";
import { type Mark, PIN_ROWS, RAIL_ROWS, type RailRow, markOf, moveRef, railRows, somethingWaits } from "./shell-rules.ts";
import { useKnown } from "./talk-state.ts";
import { talkTitle } from "./talk-title.ts";
import { workGlance } from "../../space/work/list.ts";
import UpdatePill from "./UpdatePill.tsx";
import { stored } from "../storage.ts";
import { pageZoom } from "../zoom.ts";

const PINS_KEY = "shell-rail-pins";
/** Kept while the page is open: a phone's drawer makes the rail anew each time, and a person goes through the children one by one. */
let openedFamilies: ReadonlySet<string> = new Set();

export type RailProps = {
  /** The pinned entries that are here, in the rail's order. */
  pins: Entry[];
  /** Counts on an entry's row (the Store's updates, the sessions that wait), by ref. */
  badges: Record<string, number>;
  unread: number;
  narrow: boolean;
  onNarrow: (narrow: boolean) => void;
  /** Its side, width, and what it leaves out (docs/interface.md); the shell's own without one. */
  layout?: LayoutOf;
  /** Absent where the width does not apply: a drawer. */
  onWidth?: (px: number) => void;
  onNew: () => void;
  onSearch: () => void;
  /** The desktop client on a phone has a sheet as the phone clients do. */
  sheet?: boolean;
  /** The window's top over the open rail, in the desktop client. */
  top?: React.ReactNode;
  onOpen: (e: Entry) => void;
  /** An entry's menu, with what moves its row among it. */
  entryMenu: (e: Entry, moves: MenuItem[]) => MenuItem[];
  talkMenu: (c: ConversationView) => MenuItem[];
  openMenu: OpenMenu;
  patch: (id: string, change: ConversationPatch) => void;
  renaming: string | null;
  onRenamed: () => void;
};

/** A plain click goes there in this page; one with a modifier is the browser's (a new tab). */
export const plainClick = (e: React.MouseEvent, go: () => void) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  go();
};

export function StateMark({ mark }: { mark: Mark }) {
  const { t } = useLang();
  if (!mark) return null;
  return <span className={`sh-mark ${mark}`} role="img" aria-label={t(`shell.state.${mark}`)} title={t(`shell.state.${mark}`)} />;
}

export function Rail(p: RailProps) {
  const { t } = useLang();
  const { route, go, conversations, machines, outside, rail, setRail } = useShell();
  const root = useRef<HTMLElement>(null);
  const layout = p.layout ?? DEFAULT_INTERFACE.layout;
  const hidden = new Set(layout.hide);
  const [more, setMore] = useState(0);
  const limit = layout.recent + more;
  // While its edge is dragged or stepped, the width is only drawn; it is saved when let go.
  const [width, setWidth] = useState<number | null>(null);
  const [said, setSaid] = useState("");
  const [drag, setDrag] = useState<{ ref: string; to: number } | null>(null);
  // The families whose folded children are shown.
  const [opened, setOpened] = useState(openedFamilies);
  const unfold = (id: string, on: boolean) => {
    const next = new Set(opened);
    if (on) next.add(id);
    else next.delete(id);
    openedFamilies = next;
    setOpened(next);
  };
  const talks = railRows(conversations, limit, { current: route.at === "talk" ? route.id : undefined, open: opened });
  // Many pinned entries: a part of them in a list of its own that scrolls, or all when opened.
  const [allPins, setAllPins] = useState(() => stored.get(PINS_KEY) === "all");
  const long = !p.narrow && p.pins.length > PIN_ROWS + 2;
  // Narrow, there is no room for "Show all": the part always scrolls, and All is right under it.
  const folded = p.narrow || (long && !allPins);
  const list = useRef<HTMLUListElement>(null);
  const here = p.pins.find((e) => isCurrent(e, route))?.ref;
  useEffect(() => {
    // The open entry shows in the part; scrollIntoView would move the rail as well.
    const ul = list.current, row = ul?.querySelector<HTMLElement>("[aria-current]")?.parentElement;
    if (!folded || !ul || !row) return;
    const top = row.offsetTop, end = top + row.offsetHeight;
    if (top < ul.scrollTop) ul.scrollTop = top;
    else if (end > ul.scrollTop + ul.clientHeight) ul.scrollTop = end - ul.clientHeight;
  }, [folded, here]);
  const offline = new Set(machines.filter((m) => !m.online).map((m) => m.name));

  const place = (e: Entry, to: number) => {
    const next = moveRef(rail, e.ref, to);
    if (next === rail) return;
    void setRail(next);
    setSaid(t("shell.moved", { name: e.title, n: next.indexOf(e.ref) + 1, total: next.length }));
  };
  /** The place of the pin beside this one: refs whose entry is not here now are stepped over. */
  const beside = (i: number, by: 1 | -1) => {
    const ref = p.pins[i + by]?.ref;
    return ref ? rail.indexOf(ref) : -1;
  };
  const pinMenu = (e: Entry, i: number): MenuItem[] => {
    const up = beside(i, -1), down = beside(i, 1);
    return p.entryMenu(e, [...(up >= 0 ? [{ key: "up", label: t("shell.moveUp"), run: () => place(e, up) }] : []), ...(down >= 0 ? [{ key: "down", label: t("shell.moveDown"), run: () => place(e, down) }] : [])]);
  };
  // While a row is dragged the list shows the order it would leave.
  const order = drag ? moveRef(rail, drag.ref, drag.to) : rail;
  const pins = drag ? [...p.pins].sort((a, b) => order.indexOf(a.ref) - order.indexOf(b.ref)) : p.pins;

  // The work on every machine (docs/work.md): a row once there is another machine, something waits, or a session runs outside ai-space.
  const work = pageOfWork(t), waiting = workGlance({ conversations, machines, outside }, Date.now()).counts.waiting;
  const foot = (to: Route, icon: GlyphName, label: string, count = 0) => (
    <a className="sh-foot-item" href={routeHash(to)} title={p.narrow ? label : undefined} aria-current={route.at === to.at ? "page" : undefined} onClick={(e) => plainClick(e, () => go(to))}>
      <Glyph name={icon} size={16} weight={1.3} />
      <span className="sh-label">{label}</span>
      {count > 0 && <b>{count}</b>}
    </a>
  );
  return (
    <nav ref={root} className={`sh-rail${p.narrow ? " narrow" : ""}${width === null ? "" : " sizing"}`} style={{ "--sh-rail": `${width ?? layout.railWidth}px` } as React.CSSProperties} aria-label={t("shell.nav")} onKeyDown={(e) => rowKeys(e, root, ".sh-row-main, .sh-update-pill, .sh-foot-item")}>
      {p.top}
      <div className="sh-rail-head">
        <a className="sh-new" href={routeHash({ at: "start" })} title={p.narrow ? t("shell.new") : undefined} aria-current={route.at === "start" && !route.agent ? "page" : undefined} onClick={(e) => plainClick(e, p.onNew)}>
          <Glyph name="compose" size={16} weight={1.4} />
          <span className="sh-label">{t("shell.new")}</span>
        </a>
        <span className="sh-narrow">
          <button type="button" className="icon-btn" title={`${t("shell.search")} (⌘K)`} aria-label={t("shell.search")} aria-keyshortcuts="Meta+K Control+K" onClick={p.onSearch}>
            <Glyph name="search" size={16} weight={1.4} />
          </button>
          {!p.narrow && hidden.has("recent") && somethingWaits(conversations) && <i className="sh-dot" role="img" aria-label={t("shell.state.needs-you")} />}
        </span>
        <span className="sh-narrow">
          <IconButton icon="side" label={t(p.narrow ? "shell.expand" : "shell.collapse")} onClick={() => p.onNarrow(!p.narrow)} />
          {p.narrow && somethingWaits(conversations) && <i className="sh-dot" aria-hidden="true" />}
        </span>
      </div>
      <div className="sh-rail-body">
        {!p.narrow && <Parts place="rail-top" />}
        {(machines.length > 0 || waiting > 0 || !!outside?.length) && (
          <ul className="sh-rows">
            <li className="sh-row">
              <a className="sh-row-main" href={routeHash(work.route)} title={p.narrow ? work.title : undefined} aria-current={route.at === "work" ? "page" : undefined} onClick={(e) => plainClick(e, () => go(work.route))}>
                <EntryIcon entry={work} />
                <span className="sh-label">{work.title}</span>
                {waiting > 0 && <b className="sh-count">{waiting}</b>}
              </a>
            </li>
          </ul>
        )}
        {pins.length > 0 && (
          <ul ref={list} className={`sh-rows${folded ? " folded" : ""}`} style={folded ? ({ "--rows": PIN_ROWS } as React.CSSProperties) : undefined} aria-label={t("shell.pinned")} onDragOver={(e) => drag && e.preventDefault()} onDrop={(e) => {
            e.preventDefault();
            const e0 = drag && p.pins.find((x) => x.ref === drag.ref);
            if (e0 && drag) place(e0, drag.to);
            setDrag(null);
          }}>
            {pins.map((e, i) => (
              <PinRow
                key={e.ref}
                entry={e}
                narrow={p.narrow}
                badge={p.badges[e.ref] ?? 0}
                current={isCurrent(e, route)}
                dragged={drag?.ref === e.ref}
                onOpen={() => p.onOpen(e)}
                onMenu={(at, under) => p.openMenu(at, e.title, pinMenu(e, i), under)}
                onMove={(by) => {
                  const to = beside(i, by);
                  if (to >= 0) place(e, to);
                }}
                onDrag={(over) => setDrag(over ? { ref: e.ref, to: rail.indexOf(e.ref) } : null)}
                onOver={() => drag && drag.ref !== e.ref && setDrag({ ...drag, to: order.indexOf(e.ref) })}
              />
            ))}
          </ul>
        )}
        {long && (
          <button
            type="button"
            className="sh-more"
            aria-expanded={allPins}
            onClick={() => {
              setAllPins(!allPins);
              stored.set(PINS_KEY, allPins ? "part" : "all");
            }}
          >
            {allPins ? t("shell.showLess") : t("shell.showAll", { n: p.pins.length })}
          </button>
        )}
        {talks.rows.length > 0 && !p.narrow && !hidden.has("recent") && (
          <>
            <h2 className="sh-quiet">{t("shell.recent")}</h2>
            <ul className="sh-rows" aria-label={t("shell.recent")}>
              {talks.rows.map((r) => {
                if ("under" in r) return <FoldRow key={`${r.under.id} rest`} row={r} onOpen={() => unfold(r.under.id, !r.open)} />;
                const c = r.talk;
                return (
                  <TalkRow
                    key={c.id}
                    talk={c}
                    depth={r.depth}
                    mark={markOf(c, conversations)}
                    current={route.at === "talk" && route.id === c.id}
                    offline={!!c.machine && offline.has(c.machine)}
                    onOpen={() => go({ at: "talk", id: c.id })}
                    onMenu={(at, under) => p.openMenu(at, talkTitle(c) || t("shell.untitled"), p.talkMenu(c), under)}
                    renaming={p.renaming === c.id}
                    onRename={(title) => {
                      p.onRenamed();
                      if (title && title !== talkTitle(c)) p.patch(c.id, { title });
                    }}
                  />
                );
              })}
            </ul>
            {talks.more && (
              <button type="button" className="sh-more" onClick={() => setMore(more + RAIL_ROWS)}>
                {t("shell.showMore")}
              </button>
            )}
          </>
        )}
      </div>
      {!p.narrow && <Parts place="rail-bottom" />}
      <UpdatePill narrow={p.narrow} />
      <div className="sh-rail-foot">
        {!hidden.has("all") && foot({ at: "all" }, "grid", t("shell.all"))}
        {!hidden.has("inbox") && foot({ at: "inbox" }, "inbox", t("inbox.title"), p.unread)}
        {foot({ at: "settings" }, "sliders", t("shell.settings"))}
        {(IN_PHONE_APP || p.sheet) && (
          // The client's own sheet: its Spaces, and what it keeps on the phone.
          <a className="sh-foot-item" href={SHEET_LINK}>
            <Glyph name="screen" size={16} weight={1.3} />
            <span className="sh-label">{t("shell.spaces")}</span>
          </a>
        )}
      </div>
      <span className="sr-only" role="status">
        {said}
      </span>
      {p.onWidth && !p.narrow && <RailEdge side={layout.railSide} width={width ?? layout.railWidth} saved={layout.railWidth} onDraw={setWidth} onSave={p.onWidth} />}
    </nav>
  );
}

/** The rail's edge: dragged by the mouse, stepped with the arrow keys; a double click puts the shell's own width back. */
function RailEdge({ side, width, saved, onDraw, onSave }: { side: LayoutOf["railSide"]; width: number; saved: number; onDraw: (px: number | null) => void; onSave: (px: number) => void }) {
  const { t } = useLang();
  const at = useRef(width);
  at.current = width;
  const draw = (px: number) => {
    at.current = clampRail(px);
    onDraw(at.current);
  };
  const done = () => {
    if (at.current !== saved) onSave(at.current);
    onDraw(null);
  };
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    const rail = e.currentTarget.parentElement?.getBoundingClientRect();
    if (!rail || e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const z = pageZoom();
    el.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => draw((side === "left" ? m.clientX - rail.left : rail.right - m.clientX) / z);
    const end = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("lostpointercapture", end);
      done();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", end);
  };
  const arrow = (key: string) => (key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0) * (side === "left" ? 1 : -1);
  return (
    <div
      className="sh-rail-edge"
      role="separator"
      aria-orientation="vertical"
      aria-label={t("iface.width")}
      aria-valuemin={RAIL_WIDTH.min}
      aria-valuemax={RAIL_WIDTH.max}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={drag}
      onDoubleClick={() => onSave(DEFAULT_INTERFACE.layout.railWidth)}
      onKeyDown={(e) => {
        if (!arrow(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        draw(at.current + arrow(e.key) * RAIL_WIDTH.step);
      }}
      onKeyUp={(e) => arrow(e.key) && done()}
      onBlur={done}
    />
  );
}

const coarse = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

type RowMenu = (at: { clientX: number; clientY: number; currentTarget: EventTarget | null }, under?: boolean) => void;

const MoreButton = ({ name, onMenu }: { name: string; onMenu: RowMenu }) => {
  const { t } = useLang();
  return (
    <button type="button" className="sh-row-more" aria-label={t("shell.more", { name })} aria-haspopup="menu" onClick={(e) => onMenu(e, true)}>
      <Glyph name="more" size={16} weight={1.6} />
    </button>
  );
};

function PinRow({ entry: e, narrow, badge, current, dragged, onOpen, onMenu, onMove, onDrag, onOver }: {
  entry: Entry;
  narrow: boolean;
  badge: number;
  current: boolean;
  dragged: boolean;
  onOpen: () => void;
  onMenu: RowMenu;
  onMove: (by: 1 | -1) => void;
  onDrag: (on: boolean) => void;
  onOver: () => void;
}) {
  const hold = useHold(onMenu);
  return (
    <li
      className={`sh-row${dragged ? " dragged" : ""}${e.stale ? " offline" : ""}`}
      // A finger's long press is the menu's, so only a mouse drags; the menu moves a row too.
      draggable={!coarse()}
      onDragStart={(ev) => {
        ev.dataTransfer.effectAllowed = "move";
        ev.dataTransfer.setData("text/plain", e.title);
        onDrag(true);
      }}
      onDragOver={onOver}
      onDragEnd={() => onDrag(false)}
      {...hold}
    >
      <a
        className="sh-row-main"
        href={routeHash(e.route)}
        title={narrow ? e.title : undefined}
        aria-current={current ? "page" : undefined}
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
        draggable={false}
        onClick={(ev) => plainClick(ev, onOpen)}
        onKeyDown={(ev) => {
          if (!ev.altKey || (ev.key !== "ArrowUp" && ev.key !== "ArrowDown")) return;
          ev.preventDefault();
          onMove(ev.key === "ArrowDown" ? 1 : -1);
        }}
      >
        <EntryIcon entry={e} />
        <span className="sh-label">{e.title}</span>
        {e.peer && <span className="sh-machine">{e.peer}</span>}
        {badge > 0 && <b className="sh-count">{badge}</b>}
      </a>
      <MoreButton name={e.title} onMenu={onMenu} />
    </li>
  );
}

const indentOf = (depth: number) => (depth ? { marginInlineStart: Math.min(depth, 4) * 16 } : undefined);

/** The rest of a conversation's children, in one row that says how many and what the most urgent of them is at. */
function FoldRow({ row, onOpen }: { row: Extract<RailRow, { under: ConversationView }>; onOpen: () => void }) {
  const { t } = useLang();
  return (
    <li style={indentOf(row.depth)} aria-level={row.depth + 1} className="sh-row">
      <button type="button" className="sh-row-main talk sh-fold" aria-expanded={row.open} onClick={onOpen}>
        <span className="sh-label">{row.open ? t("shell.showLess") : t("shell.moreChildren", { n: row.hidden })}</span>
        <StateMark mark={row.mark} />
      </button>
    </li>
  );
}

function TalkRow({ talk: c, depth, mark, current, offline, onOpen, onMenu, renaming, onRename }: {
  talk: ConversationView;
  depth: number;
  mark: Mark;
  current: boolean;
  offline: boolean;
  onOpen: () => void;
  onMenu: RowMenu;
  renaming: boolean;
  onRename: (title: string | null) => void;
}) {
  const { t } = useLang();
  const hold = useHold(onMenu);
  const title = talkTitle(c) || t("shell.untitled");
  // The box that held the focus is gone once it is done: back to the row, unless a click took it elsewhere.
  const row = useRef<HTMLAnchorElement>(null);
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !renaming && document.activeElement === document.body) row.current?.focus({ preventScroll: true });
    was.current = renaming;
  }, [renaming]);
  const indent = indentOf(depth);
  // It waits for the person: a page that is gone left it, and nothing sends it by itself.
  const k = useKnown(c.id), unsent = !!k.held || k.going.some((g) => g.kept);
  if (renaming) return (
      <li className="sh-row" style={indent}>
        <RenameBox title={talkTitle(c)} onDone={onRename} />
      </li>
    );
  return (
    <li style={indent} aria-level={depth + 1} className={`sh-row${offline ? " offline" : ""}`} title={offline && c.machine ? t("shell.offline", { name: c.machine }) : c.title} {...hold}>
      <a ref={row} className={`sh-row-main talk${mark === "new" || mark === "failed" ? " unread" : ""}`} href={routeHash({ at: "talk", id: c.id })} aria-current={current ? "page" : undefined} draggable={false} onClick={(e) => plainClick(e, onOpen)}>
        {depth > 0 && <span className="sh-branch" aria-hidden="true" />}
        <span className="sh-label" dir="auto">{title}</span>
        {c.machine && <span className="sh-machine">{c.machine}</span>}
        {unsent ? <span className="sh-mark needs-you" role="img" aria-label={t("talk.kept.mark")} title={t("talk.kept.mark")} /> : <StateMark mark={mark} />}
      </a>
      <MoreButton name={title} onMenu={onMenu} />
    </li>
  );
}

/** A conversation's name edited in its row: Enter or leaving the box saves, Escape cancels (null). */
function RenameBox({ title, onDone }: { title: string; onDone: (title: string | null) => void }) {
  const { t } = useLang();
  const [value, setValue] = useState(title);
  const done = useRef(false);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(v);
  };
  return (
    <input
      className="field sm sh-rename"
      dir="auto"
      autoFocus
      value={value}
      maxLength={200}
      aria-label={t("shell.renameLabel")}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value.trim())}
      onKeyDown={(e) => {
        if (imeKey(e)) return;
        if (e.key === "Enter") finish(value.trim());
        else if (e.key === "Escape") {
          e.stopPropagation();
          finish(null);
        }
      }}
    />
  );
}
