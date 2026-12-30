import { useEffect, useState } from "react";
import { useLang } from "../i18n.ts";
import { Loading } from "../States.tsx";
import { Dialog } from "../Window.tsx";
import { imeKey } from "../ime-keys.ts";
import { type DirListing, type ProjectView, addProject, listDirs, makeProject } from "./develop-api.ts";
import { crumbs } from "./develop-rules.ts";

/**
 * Choosing a project's folder, or the folder a new one is made in: the machine's directories from
 * `start` (else the home directory) down, git repositories marked. The one place the page looks
 * outside its projects (docs/develop.md#paths). `machine` is a peer's name; none is this one.
 */

function useFolders(machine: string | null, start?: string) {
  const [listing, setListing] = useState<DirListing | null>(null);
  const [typed, setTyped] = useState("");
  const [err, setErr] = useState("");
  const show = (l: DirListing) => (setListing(l), setTyped(l.path));
  const go = (path?: string | null) => {
    setErr("");
    listDirs(path, machine).then(show, (e: Error) => setErr(e.message));
  };
  useEffect(() => {
    // The folder to begin in may be gone by now.
    if (start) listDirs(start, machine).then(show, () => go());
    else go();
  }, []);
  return { listing, typed, setTyped, go, err, setErr, path: typed.trim() || listing?.path || "" };
}

/** `path` with one more name, as its machine writes paths. */
const below = (path: string, name: string) => `${path.replace(/[\\/]$/, "")}${/^[A-Za-z]:[\\/]/.test(path) ? "\\" : "/"}${name}`;

function Folders({ f, label }: { f: ReturnType<typeof useFolders>; label: string }) {
  const { t } = useLang();
  const [hidden, setHidden] = useState(false);
  const { listing, go } = f;
  const entries = (listing?.entries ?? []).filter((e) => hidden || !e.hidden);
  return (
    <>
      <div className="field">
        <label htmlFor="develop-path">{label}</label>
        <input id="develop-path" value={f.typed} spellCheck={false} onChange={(e) => f.setTyped(e.target.value)} onKeyDown={(e) => {
          if (e.key === "Enter" && !imeKey(e)) {
            e.preventDefault();
            go(f.typed.trim());
          }
        }} />
      </div>
      {listing && (
        <nav className="develop-crumbs" aria-label={label}>
          {crumbs(listing.path).map((c, i, all) => <button key={c.path} type="button" className="develop-crumb" aria-current={i === all.length - 1 ? "location" : undefined} onClick={() => go(c.path)}>{c.name}</button>)}
          {listing.git && <span className="develop-git">git</span>}
        </nav>
      )}
      <ul className="develop-dirs" aria-label={t("develop.folders")}>
        {!listing && !f.err && <li><Loading small /></li>}
        {listing?.parent && <li><button type="button" onClick={() => go(listing.parent)}>..</button></li>}
        {listing && entries.map((e) => (
          <li key={e.name}>
            <button type="button" className={e.hidden ? "hidden" : ""} onClick={() => go(below(listing.path, e.name))}>
              <span>{e.name}</span>
              {e.git && <span className="develop-git">git</span>}
            </button>
          </li>
        ))}
        {listing && entries.length === 0 && <li className="develop-quiet">{t("develop.noFolders")}</li>}
        {listing?.truncated && <li className="develop-quiet">{t("develop.truncated")}</li>}
      </ul>
      <label className="develop-hidden-toggle"><input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} /> {t("develop.showHidden")}</label>
    </>
  );
}

/** A folder that is there becomes a project; one of the `known` is taken as it is. */
export function DirectoryPicker({ machine = null, known = [], onAdded, onCancel }: { machine?: string | null; known?: ProjectView[]; onAdded: (p: ProjectView) => void; onCancel: () => void }) {
  const { t } = useLang();
  const f = useFolders(machine);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (!f.path) return;
    setBusy(true);
    try {
      // A project's path is the real one, which a typed path need not be.
      const real = known.length && f.path !== f.listing?.path ? (await listDirs(f.path, machine)).path : f.path;
      onAdded(known.find((p) => p.path === real) ?? (await addProject(f.path, machine)).project);
    } catch (e) {
      f.setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog kind="form" title={t("develop.pickTitle")} subtitle={machine ? t("develop.pickSubOn", { name: machine }) : t("develop.pickSub")} onCancel={onCancel} busy={busy} className="develop-dirpicker">
      <Folders f={f} label={t("develop.path")} />
      {f.err && <p className="develop-err" role="alert">{f.err}</p>}
      <div className="actions">
        <button type="button" className="btn2" data-cancel="" onClick={onCancel} disabled={busy}>{t("common.cancel")}</button>
        <button type="button" className="btn2 primary" onClick={() => void add()} disabled={busy || !f.path}>{t("develop.addThis")}</button>
      </div>
    </Dialog>
  );
}

/** A new project: its name, and the folder its own folder is made in. The Server refuses a name that is taken. */
export function NewProject({ machine = null, start, onMade, onCancel }: { machine?: string | null; start?: string; onMade: (p: ProjectView) => void; onCancel: () => void }) {
  const { t } = useLang();
  const f = useFolders(machine, start);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const own = name.trim();
  const taken = f.path === f.listing?.path && f.listing.entries.some((e) => e.name === own);
  const ready = !!own && !!f.path && !taken && !busy;
  const make = async () => {
    if (!ready) return;
    setBusy(true);
    f.setErr("");
    try {
      onMade((await makeProject(f.path, own, machine)).project);
    } catch (e) {
      f.setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog kind="form" title={t("develop.newProject")} subtitle={machine ?? undefined} onCancel={onCancel} busy={busy} holding={!!own} className="develop-dirpicker">
      <div className="field">
        <label htmlFor="develop-project-name">{t("develop.projectName")}</label>
        <input id="develop-project-name" value={name} maxLength={80} spellCheck={false} autoComplete="off" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => {
          if (e.key !== "Enter" || imeKey(e)) return;
          e.preventDefault();
          void make();
        }} />
      </div>
      <Folders f={f} label={t("develop.saveIn")} />
      <p className={taken ? "develop-err" : "develop-quiet develop-will"} role="status">{taken ? t("develop.nameTaken", { name: own }) : own && f.path ? t("develop.willMake", { path: below(f.path, own) }) : ""}</p>
      {f.err && <p className="develop-err" role="alert">{f.err}</p>}
      <div className="actions">
        <button type="button" className="btn2" data-cancel="" onClick={onCancel} disabled={busy}>{t("common.cancel")}</button>
        <button type="button" className="btn2 primary" onClick={() => void make()} disabled={!ready}>{t("develop.make")}</button>
      </div>
    </Dialog>
  );
}
