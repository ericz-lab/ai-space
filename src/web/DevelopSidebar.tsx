import { useEffect, useRef, useState } from "react";
import { relTime } from "./api.ts";
import { Glyph } from "./ChatToolRow.tsx";
import { type DirListing, type LimitView, type ProjectView, type SessionView, addProject, createSession, listDirs } from "./develop-api.ts";
import { STATE_GLYPH, STATE_KEYS, crumbs, showsUnread, sidebarGroups, whereOf } from "./develop-rules.ts";
import { useLang } from "./i18n.ts";
import { StatusGlyph } from "./OrdersBits.tsx";
import { type SideFilter, filterSessions, needsYou } from "./develop-status.ts";
import { LimitMeter, NeedsYouFilter, NotifyChoice, SessionSearch } from "./DevelopStatus.tsx";
import { Loading } from "./States.tsx";
import { Dialog } from "./Window.tsx";

/**
 * The Develop page's left column (docs/develop.md#the-page): pinned sessions, then each project with
 * its sessions, newest first. A row shows the session's state, its title (bold while unread) and its
 * branch; its menu renames, pins and archives it. "Add project" opens the directory picker; a
 * project's "New session" makes one on its checkout or a new worktree. On a phone it is a drawer.
 */

type Patch = { title?: string; pinned?: boolean; archived?: boolean };

/** A small menu behind a row's "…" button; Escape and a press outside close it. */
function RowMenu({ label, items }: { label: string; items: { key: string; label: string; run: () => void; danger?: boolean }[] }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    wrap.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <div className="develop-rowmenu" ref={wrap} onKeyDown={(e) => {
      if (e.key === "Escape" && open) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    }}>
      <button type="button" className="develop-more" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={(e) => (e.stopPropagation(), setOpen(!open))}>⋯</button>
      {open && (
        <div className="develop-menu" role="menu">
          {items.map((i) => (
            <button key={i.key} type="button" role="menuitem" className={i.danger ? "danger" : ""} onClick={(e) => (e.stopPropagation(), setOpen(false), i.run())}>{i.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

type Rename = { current: string; save: (name: string) => void };

function SessionRow({ s, openId, onOpen, onPatch, onRename, onPoints }: { s: SessionView; openId: number | null; onOpen: (id: number) => void; onPatch: (id: number, patch: Patch) => void; onRename: (r: Rename) => void; onPoints?: (id: number) => void }) {
  const { lang, t } = useLang();
  const where = whereOf(s);
  const title = s.title || t("develop.untitled");
  return (
    <li className={`develop-row${s.id === openId ? " on" : ""}${showsUnread(s, openId) ? " unread" : ""}${s.missing ? " gone" : ""}`}>
      <button type="button" className="develop-row-main" aria-current={s.id === openId ? "page" : undefined} onClick={() => onOpen(s.id)} title={`${title} · ${t(STATE_KEYS[s.state])}`}>
        <StatusGlyph kind={STATE_GLYPH[s.state]} label={t(STATE_KEYS[s.state])} still />
        <span className="develop-row-text">
          <span className="develop-row-title">{title}</span>
          <span className="develop-row-sub">
            {where.kind === "branch" ? <><Glyph name="branch" size={11} /> {where.branch}</> : t("develop.checkout")}
            <span aria-hidden> · </span>
            {s.missing && s.kind === "worktree" ? <span className="develop-row-gone">{t("develop.worktreeGone")}</span> : relTime(s.lastActiveAt, lang)}
          </span>
        </span>
      </button>
      <RowMenu
        label={t("develop.sessionMenu", { title })}
        items={[
          { key: "rename", label: t("develop.rename"), run: () => onRename({ current: s.title, save: (title) => onPatch(s.id, { title }) }) },
          { key: "pin", label: t(s.pinned ? "develop.unpin" : "develop.pin"), run: () => onPatch(s.id, { pinned: !s.pinned }) },
          { key: "archive", label: t(s.archived ? "develop.unarchive" : "develop.archive"), run: () => onPatch(s.id, { archived: !s.archived }) },
          // C1 rewind: the session's snapshots and undo points (docs/develop.md#checkpoints-and-rewind).
          ...(onPoints ? [{ key: "points", label: t("develop.rw.points"), run: () => onPoints(s.id) }] : []),
        ]}
      />
    </li>
  );
}

export default function DevelopSidebar({ projects, sessions, openId, archived, onArchived, onOpen, onPatch, onProject, onRemoveProject, onNewSession, onAddProject, limits = [], onOpenAt, onRestorePoints }: {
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
  /** C1 rewind: open a session's Restore points. */
  onRestorePoints?: (id: number) => void;
}) {
  const { t } = useLang();
  const [renaming, setRenaming] = useState<Rename | null>(null);
  const [filter, setFilter] = useState<SideFilter>("all");
  if (!projects) return <nav className="develop-side"><Loading /></nav>;
  const waiting = needsYou(sessions);
  const g = sidebarGroups(projects, filterSessions(sessions, filter), archived);
  return (
    <nav className="develop-side" aria-label={t("develop.sessions")}>
      <div className="develop-side-head">
        <h2>{t("develop.title")}</h2>
        <button type="button" className="btn2 sm" onClick={onAddProject}><Glyph name="plus" size={12} /> {t("develop.addProject")}</button>
      </div>
      <div className="develop-side-tools">
        <SessionSearch onOpen={(id, seq) => (onOpenAt ? onOpenAt(id, seq) : onOpen(id))} />
        <NeedsYouFilter count={waiting} filter={filter} onFilter={setFilter} />
      </div>
      <div className="develop-side-list">
        {projects.length === 0 && <p className="develop-quiet develop-side-empty">{t("develop.noProjects")}</p>}
        {filter === "needs-you" && waiting === 0 && <p className="develop-quiet develop-side-empty">{t("develop.noneNeedYou")}</p>}
        {g.pinned.length > 0 && (
          <section className="develop-group">
            <h3 className="develop-group-head"><span className="develop-group-name">{t("develop.pinned")}</span></h3>
            <ul>{g.pinned.map((s) => <SessionRow key={s.id} s={s} openId={openId} onOpen={onOpen} onPatch={onPatch} onRename={setRenaming} onPoints={onRestorePoints} />)}</ul>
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
            {list.length ? <ul>{list.map((s) => <SessionRow key={s.id} s={s} openId={openId} onOpen={onOpen} onPatch={onPatch} onRename={setRenaming} onPoints={onRestorePoints} />)}</ul> : null}
          </section>
        ))}
      </div>
      <div className="develop-side-status">
        <LimitMeter limits={limits} />
        <NotifyChoice />
      </div>
      <label className="develop-side-foot">
        <input type="checkbox" checked={archived} onChange={(e) => onArchived(e.target.checked)} /> {t("develop.showArchived")}
      </label>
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
    <Dialog kind="form" title={t("develop.pickTitle")} subtitle={t("develop.pickSub")} onCancel={onCancel} busy={busy} className="develop-picker">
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

/** A new session on a project: on its checkout, or on a new worktree with a branch of its own. */
export function NewSession({ project, onMade, onCancel }: { project: ProjectView; onMade: (s: SessionView) => void; onCancel: () => void }) {
  const { t } = useLang();
  const [mode, setMode] = useState<"checkout" | "worktree">("checkout");
  const [branch, setBranch] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const make = async () => {
    setBusy(true);
    setErr("");
    try {
      onMade((await createSession({ project: project.id, mode, ...(mode === "worktree" && branch.trim() ? { branch: branch.trim() } : {}) })).session);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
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
      {err && <p className="develop-err" role="alert">{err}</p>}
      <div className="actions">
        <button type="button" className="btn2" data-cancel="" onClick={onCancel} disabled={busy}>{t("common.cancel")}</button>
        <button type="button" className="btn2 primary" onClick={() => void make()} disabled={busy}>{t("develop.start")}</button>
      </div>
    </Dialog>
  );
}

