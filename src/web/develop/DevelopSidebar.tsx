import { useEffect, useRef, useState } from "react";
import { type ModelChoice } from "../api.ts";
import { Glyph } from "../Glyph.tsx";
import { type DirListing, type LimitView, PERMISSIONS, type Permission, type ProjectView, type RuntimeFeatures, type SessionView, addProject, createSession, listDirs, loadBranches } from "./develop-api.ts";
import { type SessionChoice, type Where, choiceBody, choiceKey, decodeChoice, encodeChoice, fitChoice, modelGroups, runtimeOf } from "./develop-new-session.ts";
import { PERMISSION_KEYS, STATE_GLYPH, STATE_KEYS, type SideSort, crumbs, placesOf, rowModel, showsUnread, sidebarGroups, whereOf } from "./develop-rules.ts";
import { useLang } from "../i18n.ts";
import { reasonKey } from "../model-choices.tsx";
import { EFFORT_KEY, EFFORTS } from "../run-options.ts";
import { relTime } from "../format.ts";
import { StatusGlyph } from "../OrdersBits.tsx";
import { type SideFilter, filterSessions, needsYou } from "./develop-status.ts";
import { LimitMeter, NeedsYouFilter, NotifyChoice, SessionSearch } from "./DevelopStatus.tsx";
import { Loading } from "../States.tsx";
import { stored } from "../storage.ts";
import { Dialog, IconButton } from "../Window.tsx";

/**
 * The Develop page's left column (docs/develop.md#the-page): pinned sessions, then each project with
 * its sessions, newest first. A row shows the session's state, its title (bold while unread) and its
 * branch; its menu renames, pins and archives it. "Add project" opens the directory picker; a
 * project's "New session" makes one on its checkout or a new worktree; the New session row at the top
 makes one in the project kept from last time, its chooser beside it. On a phone it is a drawer.
 */

type Patch = { title?: string; pinned?: boolean; archived?: boolean };

/** A small menu behind a row's "…" button; Escape and a press outside close it. */
function RowMenu({ label, items }: { label: string; items: { key: string; label: string; run: () => void; danger?: boolean }[] }) {
  const [open, setOpen] = useState(false);
  // Opens upwards where the room below is too short (the list's last rows, a phone).
  const [up, setUp] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const entries = () => [...(wrap.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    entries()[0]?.focus();
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  /** An item that takes the row away (Archive): focus goes to the list's first row, not to the page. */
  const keepFocus = () => {
    const mine = button.current;
    const list = mine?.closest(".develop-side-list");
    window.setTimeout(() => {
      if (mine && !mine.isConnected && document.activeElement === document.body) list?.querySelector<HTMLButtonElement>(".develop-row-main")?.focus();
    }, 400);
  };
  const toggle = () => {
    if (!open) {
      // The scrolling list clips what hangs below it: open upwards when the menu would not fit under the button.
      const r = button.current?.getBoundingClientRect();
      const box = button.current?.closest(".develop-side-list")?.getBoundingClientRect();
      const bottom = Math.min(box?.bottom ?? window.innerHeight, window.innerHeight);
      setUp(!!r && bottom - r.bottom < items.length * 34 + 16 && r.top - (box?.top ?? 0) > bottom - r.bottom);
    }
    setOpen(!open);
  };
  return (
    <div className="develop-rowmenu" ref={wrap} onKeyDown={(e) => {
      if (!open) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        button.current?.focus();
      } else if (e.key === "Tab") setOpen(false);
      else if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
        e.preventDefault();
        const list = entries();
        const at = list.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : (at + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length;
        list[next]?.focus();
      }
    }}>
      <button ref={button} type="button" className="develop-more" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={(e) => (e.stopPropagation(), toggle())}>⋯</button>
      {open && (
        <div className={`develop-menu${up ? " up" : ""}`} role="menu" aria-label={label}>
          {items.map((i) => (
            <button key={i.key} type="button" role="menuitem" tabIndex={-1} className={i.danger ? "danger" : ""} onClick={(e) => (e.stopPropagation(), setOpen(false), button.current?.focus(), i.run(), keepFocus())}>{i.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

type Rename = { current: string; save: (name: string) => void };

/** ↑/↓/Home/End on a session row move the focus to the previous, next, first or last row. */
function rowKeys(e: React.KeyboardEvent<HTMLElement>) {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(".develop-row-main")];
  const at = rows.indexOf(e.target as HTMLElement);
  if (at < 0) return;
  e.preventDefault();
  const next = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
  rows[next]?.focus();
}

/** A right click (or a long press) on a row opens the row's own menu. */
function menuAt(e: React.MouseEvent<HTMLElement>) {
  const more = e.currentTarget.querySelector<HTMLButtonElement>(".develop-more");
  if (!more) return;
  e.preventDefault();
  if (more.getAttribute("aria-expanded") !== "true") more.click();
}

/** The session's title edited in its row (a double click): Enter or leaving the box saves, Escape cancels. */
function InlineTitle({ current, onSave, onDone }: { current: string; onSave: (title: string) => void; onDone: () => void }) {
  const { t } = useLang();
  const [value, setValue] = useState(current);
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const v = value.trim();
    if (save && v && v !== current) onSave(v);
    onDone();
  };
  return (
    <input
      className="develop-row-edit"
      value={value}
      autoFocus
      maxLength={200}
      aria-label={t("develop.renameAsk")}
      spellCheck={false}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter" && !e.nativeEvent.isComposing) (e.preventDefault(), finish(true));
        else if (e.key === "Escape") (e.preventDefault(), finish(false));
      }}
    />
  );
}

/** The runtime's mark on a row: its initial, the runtime's name on hover. */
function RuntimeMark({ runtime }: { runtime: string }) {
  if (!runtime) return null;
  return <span className="develop-rt" title={runtime} aria-hidden>{runtime.slice(0, 1).toUpperCase()}</span>;
}

function SessionRow({ s, openId, onOpen, onPatch, onRename, onPoints, models = [], defaultRuntime = "", where: showWhere = true }: { s: SessionView; openId: number | null; onOpen: (id: number) => void; onPatch: (id: number, patch: Patch) => void; onRename: (r: Rename) => void; onPoints?: (id: number) => void; models?: ModelChoice[]; defaultRuntime?: string; /** Say where it works (a pinned row; under its place the place says it). */ where?: boolean }) {
  const { lang, t } = useLang();
  const where = whereOf(s);
  const title = s.title || t("develop.untitled");
  const [editing, setEditing] = useState(false);
  // Leaving the title's box gives the focus back to the row.
  const main = useRef<HTMLButtonElement>(null);
  const edited = useRef(false);
  useEffect(() => {
    if (editing) edited.current = true;
    else if (edited.current) (main.current?.focus({ preventScroll: true }), (edited.current = false));
  }, [editing]);
  const ran = rowModel(s, models, defaultRuntime);
  const when = s.missing && s.kind === "worktree" ? <span className="develop-row-gone">{t("develop.worktreeGone")}</span> : relTime(s.lastActiveAt, lang);
  return (
    <li className={`develop-row${s.id === openId ? " on" : ""}${showsUnread(s, openId) ? " unread" : ""}${s.missing ? " gone" : ""}${s.archived ? " archived" : ""}`} onContextMenu={menuAt}>
      {editing ? (
        <div className="develop-row-main editing">
          <StatusGlyph kind={STATE_GLYPH[s.state]} label={t(STATE_KEYS[s.state])} still />
          <InlineTitle current={s.title} onSave={(v) => onPatch(s.id, { title: v })} onDone={() => setEditing(false)} />
        </div>
      ) : (
        <button ref={main} type="button" className="develop-row-main" aria-current={s.id === openId ? "page" : undefined} onClick={() => onOpen(s.id)} onDoubleClick={() => setEditing(true)} title={`${title} · ${t(STATE_KEYS[s.state])}${s.archived ? ` · ${t("develop.archivedTag")}` : ""}`}>
          <StatusGlyph kind={STATE_GLYPH[s.state]} label={t(STATE_KEYS[s.state])} still />
          <span className="develop-row-text">
            <span className="develop-row-line">
              <span className="develop-row-title">{title}</span>
              <span className="develop-row-when">{when}</span>
            </span>
            <span className="develop-row-sub">
              {/* An archived session shown with the others, dimmed and tagged */}
              {s.archived && <span className="develop-tag">{t("develop.archivedTag")}</span>}
              {showWhere && <span className="develop-row-where">{where.kind === "branch" ? <><Glyph name="branch" size={11} /> {where.branch}</> : t("develop.checkout")}</span>}
              {ran.model && (
                <span className="develop-row-model" title={ran.runtime}>
                  <RuntimeMark runtime={ran.runtime} />
                  {ran.model}
                </span>
              )}
            </span>
          </span>
        </button>
      )}
      <RowMenu
        label={t("develop.sessionMenu", { title })}
        items={[
          { key: "rename", label: t("develop.rename"), run: () => onRename({ current: s.title, save: (title) => onPatch(s.id, { title }) }) },
          { key: "pin", label: t(s.pinned ? "develop.unpin" : "develop.pin"), run: () => onPatch(s.id, { pinned: !s.pinned }) },
          { key: "archive", label: t(s.archived ? "develop.unarchive" : "develop.archive"), run: () => onPatch(s.id, { archived: !s.archived }) },
          // Rewind: the session's snapshots and undo points (docs/develop.md#checkpoints-and-rewind).
          ...(onPoints ? [{ key: "points", label: t("develop.rw.points"), run: () => onPoints(s.id) }] : []),
        ]}
      />
    </li>
  );
}

/**
 * The sidebar's view options behind its head's sliders button (as Orca keeps them out of the list):
 * when the page notifies, and whether archived sessions show. Escape or a press outside closes it.
 */
function ViewOptions({ archived, onArchived, sort, onSort }: { archived: boolean; onArchived: (on: boolean) => void; sort: SideSort; onSort: (s: SideSort) => void }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    wrap.current?.querySelector<HTMLElement>(".develop-viewopts select, .develop-viewopts input")?.focus();
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <div className="develop-viewwrap" ref={wrap} onKeyDown={(e) => {
      if (open && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }
    }}>
      <IconButton icon="sliders" label={t("develop.viewOptions")} pressed={open} buttonRef={button} className="develop-head-icon" onClick={() => setOpen(!open)} />
      {open && (
        <div className="develop-viewopts" role="group" aria-label={t("develop.viewOptions")}>
          <label className="develop-notify">
            <span>{t("develop.sort")}</span>
            <select value={sort} onChange={(e) => onSort(e.target.value === "attention" ? "attention" : "recent")}>
              <option value="recent">{t("develop.sort.recent")}</option>
              <option value="attention">{t("develop.sort.attention")}</option>
            </select>
          </label>
          <NotifyChoice />
          <label className="develop-viewopts-check">
            <input type="checkbox" checked={archived} onChange={(e) => onArchived(e.target.checked)} /> {t("develop.showArchived")}
          </label>
        </div>
      )}
    </div>
  );
}

/**
 * New session in the project kept from last time (docs/develop.md#the-page): the button, and beside it
 * the project as a small chooser, one click to change; the sidebar's top and the empty page show it.
 */
export function NewSessionStart({ projects, start, onPick, onNew, onNewWorktree }: { projects: ProjectView[]; start: ProjectView | null; onPick: (id: number) => void; onNew: (p: ProjectView) => void; /** The empty page's second button: New session on a new worktree. */ onNewWorktree?: (p: ProjectView) => void }) {
  const { t } = useLang();
  const usable = projects.filter((p) => !p.missing);
  if (!start || usable.length === 0) return null;
  return (
    <div className="develop-start">
      <button type="button" className="btn2 sm primary develop-start-new" aria-label={t("develop.newSessionIn", { name: start.name })} onClick={() => onNew(start)}>
        <Glyph name="plus" size={12} /> {t("develop.newSession")}
      </button>
      {onNewWorktree && (
        <button type="button" className="btn2 sm develop-start-new" aria-label={t("develop.newWorktreeIn", { name: start.name })} onClick={() => onNewWorktree(start)}>
          <Glyph name="branch" size={12} /> {t("develop.newWorktree")}
        </button>
      )}
      <select className="setselect develop-start-project" value={start.id} title={start.path} aria-label={t("develop.startProject")} onChange={(e) => onPick(Number(e.target.value))}>
        {usable.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </div>
  );
}

export default function DevelopSidebar({ projects, sessions, openId, archived, onArchived, onOpen, onPatch, onProject, onRemoveProject, onNewSession, onAddProject, limits = [], onOpenAt, onRestorePoints, start = null, onStart, models = [], defaultRuntime = "", onHide, searchRef, resizer, sort = "recent", onSort }: {
  projects: ProjectView[] | null;
  sessions: SessionView[];
  openId: number | null;
  archived: boolean;
  onArchived: (on: boolean) => void;
  onOpen: (id: number) => void;
  onPatch: (id: number, patch: Patch) => void;
  onProject: (id: number, patch: { pinned?: boolean; name?: string }) => void;
  onRemoveProject: (p: ProjectView) => void;
  onNewSession: (p: ProjectView) => void;
  onAddProject: () => void;
  // usage and status: the limit windows for the foot, and a search hit opened at its message
  limits?: LimitView[];
  onOpenAt?: (id: number, seq: number | null) => void;
  /** Rewind: open a session's Restore points. */
  onRestorePoints?: (id: number) => void;
  /** The project New session starts in, and picking another (`NewSessionStart`). */
  start?: ProjectView | null;
  onStart?: (id: number) => void;
  /** The Developer's model choices and default runtime, for what each row says ran it. */
  models?: ModelChoice[];
  defaultRuntime?: string;
  /** Hide the sidebar (a wide page; on a phone it is a drawer). */
  onHide?: () => void;
  /** The search box, for ⌘/Ctrl K. */
  searchRef?: React.RefObject<HTMLInputElement | null>;
  /** The handle at the right edge that drags the width (the page holds the width). */
  resizer?: React.ReactNode;
  /** The order of the rows, from the view options (the page keeps it, for its keys). */
  sort?: SideSort;
  onSort?: (s: SideSort) => void;
}) {
  const { t } = useLang();
  const [renaming, setRenaming] = useState<Rename | null>(null);
  const [filter, setFilter] = useState<SideFilter>("all");
  if (!projects) return <nav className="develop-side"><Loading /></nav>;
  const waiting = needsYou(sessions);
  const g = sidebarGroups(projects, filterSessions(sessions, filter), archived, sort);
  return (
    <nav className="develop-side" aria-label={t("develop.sessions")}>
      <div className="develop-side-head">
        <h2>{t("develop.title")}</h2>
        <div className="develop-head-icons">
          <ViewOptions archived={archived} onArchived={onArchived} sort={sort} onSort={onSort ?? (() => {})} />
          <IconButton icon="folderAdd" label={t("develop.addProject")} className="develop-head-icon develop-add-project" onClick={onAddProject} />
          {onHide && <IconButton icon="side" label={t("develop.sideHide")} className="develop-head-icon develop-side-hide" onClick={onHide} />}
        </div>
      </div>
      {onStart && <NewSessionStart projects={projects} start={start} onPick={onStart} onNew={onNewSession} />}
      <div className="develop-side-tools">
        <SessionSearch inputRef={searchRef} archived={archived} onOpen={(id, seq) => (onOpenAt ? onOpenAt(id, seq) : onOpen(id))} />
        <NeedsYouFilter count={waiting} filter={filter} onFilter={setFilter} />
      </div>
      {/* ↑ ↓ Home End move between the sessions, as a list of links does in the repository's other lists */}
      <div className="develop-side-list" onKeyDown={rowKeys}>
        {projects.length === 0 && <p className="develop-quiet develop-side-empty">{t("develop.noProjects")}</p>}
        {filter === "needs-you" && waiting === 0 && <p className="develop-quiet develop-side-empty">{t("develop.noneNeedYou")}</p>}
        {g.pinned.length > 0 && (
          <section className="develop-group">
            <h3 className="develop-group-head"><span className="develop-group-name">{t("develop.pinned")}</span></h3>
            <ul>{g.pinned.map((s) => <SessionRow key={s.id} s={s} openId={openId} onOpen={onOpen} onPatch={onPatch} onRename={setRenaming} onPoints={onRestorePoints} models={models} defaultRuntime={defaultRuntime} />)}</ul>
          </section>
        )}
        {g.projects.filter(({ sessions: list }) => filter === "all" || list.length > 0).map(({ project: p, sessions: list }) => (
          <section key={p.id} className={`develop-group${p.missing ? " gone" : ""}`}>
            <h3 className="develop-group-head" title={p.path}>
              <span className="develop-group-name">{p.pinned ? "📌 " : ""}{p.name}</span>
              <button type="button" className="develop-new" title={t("develop.newSession")} aria-label={t("develop.newSessionIn", { name: p.name })} disabled={p.missing} onClick={() => onNewSession(p)}>
                <Glyph name="plus" size={12} />
              </button>
              <RowMenu
                label={t("develop.projectMenu", { name: p.name })}
                items={[
                  { key: "new", label: t("develop.newSession"), run: () => onNewSession(p) },
                  { key: "rename", label: t("develop.rename"), run: () => setRenaming({ current: p.name, save: (name) => onProject(p.id, { name }) }) },
                  { key: "pin", label: t(p.pinned ? "develop.unpin" : "develop.pin"), run: () => onProject(p.id, { pinned: !p.pinned }) },
                  { key: "remove", label: t("develop.removeProject"), run: () => onRemoveProject(p), danger: true },
                ]}
              />
            </h3>
            {p.missing && <p className="develop-quiet develop-gone">{t("develop.projectGone")}</p>}
            {/* Under the project, its checkout and each worktree with their sessions (as Orca's worktree cards) */}
            {list.length ? (
              <ul className="develop-places">
                {placesOf(list).map((place) => (
                  <li key={place.key} className={`develop-place ${place.kind}`}>
                    <p className="develop-place-head" title={place.sessions[0]?.cwd}>
                      {place.kind === "worktree" ? <><Glyph name="branch" size={11} /> <span className="develop-place-name">{place.branch ?? t("develop.worktree")}</span></> : <span className="develop-place-name">{t("develop.checkout")}</span>}
                    </p>
                    <ul>{place.sessions.map((s) => <SessionRow key={s.id} s={s} openId={openId} onOpen={onOpen} onPatch={onPatch} onRename={setRenaming} onPoints={onRestorePoints} models={models} defaultRuntime={defaultRuntime} where={false} />)}</ul>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ))}
      </div>
      {/* The limits live in the page's status bar; on a phone, where the bar is not drawn, the drawer's foot keeps them. */}
      <div className="develop-side-status">
        <LimitMeter limits={limits} />
      </div>
      {resizer}
      {renaming && <RenameDialog current={renaming.current} onSave={(name) => (renaming.save(name), setRenaming(null))} onCancel={() => setRenaming(null)} />}
    </nav>
  );
}

function RenameDialog({ current, onSave, onCancel }: { current: string; onSave: (name: string) => void; onCancel: () => void }) {
  const { t } = useLang();
  const [name, setName] = useState(current);
  const save = () => name.trim() && name.trim() !== current && onSave(name.trim());
  return (
    <Dialog kind="form" title={t("develop.rename")} onCancel={onCancel} holding={name !== current}>
      <div className="field">
        <label htmlFor="develop-rename">{t("develop.renameAsk")}</label>
        <input id="develop-rename" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && save()} />
      </div>
      <div className="actions">
        <button type="button" className="btn2" data-cancel="" onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" className="btn2 primary" disabled={!name.trim() || name.trim() === current} onClick={save}>{t("common.save")}</button>
      </div>
    </Dialog>
  );
}

/**
 * The directory picker: the Server's machine's directories from the home directory down, git
 * repositories marked. The one place the page looks outside its projects (docs/develop.md#paths).
 */
export function DirectoryPicker({ onAdded, onCancel }: { onAdded: (p: ProjectView) => void; onCancel: () => void }) {
  const { t } = useLang();
  const [listing, setListing] = useState<DirListing | null>(null);
  const [typed, setTyped] = useState("");
  const [hidden, setHidden] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const go = (path?: string | null) => {
    setErr("");
    listDirs(path).then((l) => (setListing(l), setTyped(l.path)), (e: Error) => setErr(e.message));
  };
  useEffect(() => go(), []);
  const add = async () => {
    const path = typed.trim() || listing?.path;
    if (!path) return;
    setBusy(true);
    try {
      onAdded((await addProject(path)).project);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const entries = (listing?.entries ?? []).filter((e) => hidden || !e.hidden);
  return (
    <Dialog kind="form" title={t("develop.pickTitle")} subtitle={t("develop.pickSub")} onCancel={onCancel} busy={busy} className="develop-dirpicker">
      <div className="field">
        <label htmlFor="develop-path">{t("develop.path")}</label>
        <input id="develop-path" value={typed} spellCheck={false} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            go(typed.trim());
          }
        }} />
      </div>
      {listing && (
        <nav className="develop-crumbs" aria-label={t("develop.path")}>
          {crumbs(listing.path).map((c, i, all) => <button key={c.path} type="button" className="develop-crumb" aria-current={i === all.length - 1 ? "location" : undefined} onClick={() => go(c.path)}>{c.name}</button>)}
          {listing.git && <span className="develop-git">git</span>}
        </nav>
      )}
      <ul className="develop-dirs" aria-label={t("develop.folders")}>
        {!listing && !err && <li><Loading small /></li>}
        {listing?.parent && <li><button type="button" onClick={() => go(listing.parent)}>..</button></li>}
        {entries.map((e) => (
          <li key={e.name}>
            <button type="button" className={e.hidden ? "hidden" : ""} onClick={() => go(`${listing!.path.replace(/[\\/]$/, "")}${listing!.path.includes("\\") ? "\\" : "/"}${e.name}`)}>
              <span>{e.name}</span>
              {e.git && <span className="develop-git">git</span>}
            </button>
          </li>
        ))}
        {listing && entries.length === 0 && <li className="develop-quiet">{t("develop.noFolders")}</li>}
        {listing?.truncated && <li className="develop-quiet">{t("develop.truncated")}</li>}
      </ul>
      <label className="develop-hidden-toggle"><input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} /> {t("develop.showHidden")}</label>
      {err && <p className="develop-err" role="alert">{err}</p>}
      <div className="actions">
        <button type="button" className="btn2" data-cancel="" onClick={onCancel} disabled={busy}>{t("common.cancel")}</button>
        <button type="button" className="btn2 primary" onClick={() => void add()} disabled={busy || !(typed.trim() || listing)}>{t("develop.addThis")}</button>
      </div>
    </Dialog>
  );
}

/**
 * A new session on a project: on its checkout, or on a new worktree with a branch of its own; then
 * the model, with effort and permission under More: the composer's choices and defaults. The last
 * where, model, effort and permission are remembered per project (docs/develop.md#the-page), so
 * Start, focused, is all a session made as last time needs.
 */
export function NewSession({ project, onMade, onCancel, models = [], defaultModel = "", runtimes, where }: {
  project: ProjectView;
  /** Where the session works, chosen before the dialog opened (the empty page's New worktree); else as last time. */
  where?: Where;
  onMade: (s: SessionView) => void;
  onCancel: () => void;
  /** The Developer's model choices, as the composer gets them. */
  models?: ModelChoice[];
  /** What Default stands for: the Developer's own runtime. */
  defaultModel?: string;
  /** What each runtime's chat can do (`GET /api/develop`'s `runtimes`); undefined: not known, every choice offered. */
  runtimes?: Record<string, RuntimeFeatures>;
}) {
  const { t } = useLang();
  const [branch, setBranch] = useState("");
  // Orca's "create from": the branch or pull request the worktree starts from; empty is the default branch.
  const [base, setBase] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  useEffect(() => {
    loadBranches(project.id).then((d) => setBranches(d.branches), () => setBranches([]));
  }, [project.id]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState<SessionChoice>(() => {
    const kept = decodeChoice(stored.get(choiceKey(project.id)), models);
    return where ? { ...kept, where } : kept;
  });
  const features = runtimes?.[runtimeOf(choice.model, models, defaultModel)];
  const sent = fitChoice(choice, features);
  const mode = choice.where;
  const setMode = (where: Where) => setChoice({ ...choice, where });
  const make = async () => {
    setBusy(true);
    setErr("");
    try {
      const made = (await createSession({ project: project.id, mode, ...(mode === "worktree" && branch.trim() ? { branch: branch.trim() } : {}), ...(mode === "worktree" && base.trim() ? { base: base.trim() } : {}), ...choiceBody(sent) })).session;
      stored.set(choiceKey(project.id), encodeChoice(choice));
      onMade(made);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const groups = modelGroups(models);
  const option = (o: ModelChoice) => (
    <option key={o.value} value={o.value} disabled={!!o.unavailable && o.value !== choice.model}>
      {`${o.model} · ${t(`modelTier.${o.tier}`)}${o.unavailable ? ` · ${t(reasonKey(o.unavailable))}` : ""}`}
    </option>
  );
  const effortName = sent.effort ? t(EFFORT_KEY[sent.effort] ?? "orders.model.default") : t("orders.model.default");
  return (
    <Dialog kind="form" title={t("develop.newSessionIn", { name: project.name })} subtitle={project.path} onCancel={onCancel} busy={busy} className="develop-new-session">
      <fieldset className="develop-modes">
        <legend>{t("develop.where")}</legend>
        <label><input type="radio" name="develop-mode" checked={mode === "checkout"} onChange={() => setMode("checkout")} /> <span><b>{t("develop.onCheckout")}</b><small>{t("develop.checkoutHint")}</small></span></label>
        <label><input type="radio" name="develop-mode" checked={mode === "worktree"} onChange={() => setMode("worktree")} /> <span><b>{t("develop.worktree")}</b><small>{t("develop.worktreeHint")}</small></span></label>
      </fieldset>
      {mode === "worktree" && (
        <div className="field">
          <label htmlFor="develop-branch">{t("develop.branch")}</label>
          <input id="develop-branch" value={branch} placeholder={t("develop.branchAuto")} spellCheck={false} onChange={(e) => setBranch(e.target.value)} />
        </div>
      )}
      {mode === "worktree" && (
        <div className="field">
          <label htmlFor="develop-base">{t("develop.base")}</label>
          <input id="develop-base" value={base} list="develop-base-list" placeholder={t("develop.baseDefault")} spellCheck={false} autoComplete="off" aria-describedby="develop-base-hint" onChange={(e) => setBase(e.target.value)} />
          <datalist id="develop-base-list">{branches.map((b) => <option key={b} value={b} />)}</datalist>
          <small id="develop-base-hint" className="develop-quiet">{t("develop.baseHint")}</small>
        </div>
      )}
      {/* The dialog's third step, the model (docs/develop.md#what-the-other-apps-show); effort and permission under More */}
      <div className="field develop-ns-model">
        <label htmlFor="develop-ns-model">{t("orders.team.model")}</label>
        <select id="develop-ns-model" value={choice.model ?? ""} aria-describedby="develop-ns-kept" onChange={(e) => setChoice({ ...choice, model: e.target.value || null })}>
          <option value="">{defaultModel ? t("develop.ns.default", { model: defaultModel }) : t("orders.model.default")}</option>
          {groups.length > 1 ? groups.map((g) => <optgroup key={g.runtime} label={g.runtime}>{g.models.map(option)}</optgroup>) : models.map(option)}
        </select>
        <small id="develop-ns-kept" className="develop-quiet">{t("develop.ns.kept")}</small>
      </div>
      <details className="develop-ns-more">
        <summary>
          {t("develop.ns.more")}
          <span className="develop-quiet"> · {t("develop.effort")}: {features?.effort === false ? t("develop.ns.noEffortShort") : effortName} · {t("develop.permission")}: {t(PERMISSION_KEYS[sent.permission].label)}</span>
        </summary>
        <div className="develop-ns-more-body">
          {features?.effort === false ? (
            <p className="develop-quiet">{t("develop.ns.noEffort")}</p>
          ) : (
            <div className="field">
              <label htmlFor="develop-ns-effort">{t("develop.effort")}</label>
              <select id="develop-ns-effort" value={choice.effort ?? ""} onChange={(e) => setChoice({ ...choice, effort: e.target.value || null })}>
                <option value="">{t("orders.model.default")}</option>
                {EFFORTS.map((x) => <option key={x} value={x}>{t(EFFORT_KEY[x]!)}</option>)}
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="develop-ns-perm">{t("develop.permission")}</label>
            <select id="develop-ns-perm" value={sent.permission} aria-describedby="develop-ns-perm-hint" onChange={(e) => setChoice({ ...choice, permission: e.target.value as Permission })}>
              {PERMISSIONS.map((p) => (
                <option key={p} value={p} disabled={p === "plan" && features?.plan === false}>
                  {t(PERMISSION_KEYS[p].label)}{p === "plan" && features?.plan === false ? ` · ${t("develop.cmd.why.noPlan")}` : ""}
                </option>
              ))}
            </select>
            <small id="develop-ns-perm-hint" className="develop-quiet">{t(PERMISSION_KEYS[sent.permission].hint)}</small>
          </div>
        </div>
      </details>
      {err && <p className="develop-err" role="alert">{err}</p>}
      <div className="actions">
        <button type="button" className="btn2" data-cancel="" onClick={onCancel} disabled={busy}>{t("common.cancel")}</button>
        {/* Everything is preselected from last time: Start takes the focus, Enter starts. */}
        <button type="button" className="btn2 primary" autoFocus onClick={() => void make()} disabled={busy}>{t("develop.start")}</button>
      </div>
    </Dialog>
  );
}

