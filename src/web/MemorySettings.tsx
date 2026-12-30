import { useCallback, useEffect, useRef, useState } from "react";
import { getJson, sendJson } from "./api.ts";
import { relTime } from "./format.ts";
import { type I18n, localized, useLang } from "./i18n.ts";
import { Loading } from "./States.tsx";
import { useConfirm } from "./Window.tsx";

/**
 * Settings → Memory (docs/app-spec.md#memory): what the agents remember between conversations, as
 * the plain files they keep. One scope at a time (the workspace memory, or an app's own), its files
 * with the index first, and one file open to read, edit or delete.
 */

export type ScopeView = { scope: "shared" | "app"; app?: string; title?: string; i18n?: I18n; dir: string; files: number; agents: string[] };
export type FileView = { name: string; size: number; modifiedAt: number; title: string; description: string; indexed: boolean; machine?: string };
type ScopeFiles = { dir: string; index: string; limits: { indexLines: number; indexChars: number; fileBytes: number }; files: FileView[] };

/** The scope's key in the menu and its API path. */
export const scopeKey = (s: Pick<ScopeView, "scope" | "app">) => (s.scope === "shared" ? "shared" : `app:${s.app}`);
export const scopePath = (key: string) => (key === "shared" ? "/api/memory/shared" : `/api/memory/apps/${encodeURIComponent(key.slice(4))}`);

/** A memory file name the server takes: a flat `.md` name (memory.ts `isMemoryName`). */
export const fileNameOk = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.md$/.test(name) && !name.includes("..");

/** A new file's name from what was typed: `.md` added when left out. */
export const withMd = (name: string) => (name.trim() && !name.trim().endsWith(".md") ? `${name.trim()}.md` : name.trim());

/**
 * What the editor holds: a file opened (`name` fixed) or a new one (`name` typed). `base` is the hash
 * of the version it was opened from, null for a file that is not there. `theirs` is what the file says
 * now, when it changed since it was opened (null: it was deleted): shown beside the text, not merged.
 */
export type Draft = { name: string; text: string; isNew: boolean; saved: string; base: string | null; theirs?: string | null };

export const isDirty = (d: Draft | null) => !!d && (d.isNew ? !!d.name.trim() || !!d.text : d.text !== d.saved);

/** The editor after `sent` was saved: what was typed while the save ran stays, still unsaved; another file opened meanwhile too. */
export function afterSave(cur: Draft | null, sent: Draft, name: string, hash: string): Draft | null {
  if (!cur || cur.isNew !== sent.isNew || cur.name !== sent.name) return cur;
  return { name, text: cur.text, isNew: false, saved: sent.text, base: hash };
}

/** Unsaved text outlives the section: another section of Settings, or closing the window, does not drop it. */
let kept: { scope: string; draft: Draft } | null = null;

export default function MemorySettings() {
  const { lang, t } = useLang();
  const [scopes, setScopes] = useState<ScopeView[] | null>(null);
  const [scope, setScope] = useState(kept?.scope ?? "shared");
  // The scope shown now: an answer for one left meanwhile is dropped, or its file would be saved into this one.
  const shown = useRef(scope);
  shown.current = scope;
  const [view, setView] = useState<ScopeFiles | null>(null);
  const [draft, setDraft] = useState<Draft | null>(kept?.draft ?? null);
  const latest = useRef(draft);
  latest.current = draft;
  useEffect(() => {
    kept = draft && isDirty(draft) ? { scope, draft } : null;
  }, [scope, draft]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { ask, dialog } = useConfirm();
  // The editor opens under the list: bring it into view when a file is opened or a new one started.
  const editor = useRef<HTMLDivElement>(null);
  const opened = draft ? (draft.isNew ? "+new" : draft.name) : "";
  useEffect(() => {
    if (opened) editor.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [opened]);

  const loadScopes = useCallback(() => {
    getJson<{ scopes: ScopeView[] }>("/api/memory").then((d) => setScopes(d.scopes)).catch((e) => setError((e as Error).message));
  }, []);
  const loadFiles = useCallback((key: string) => {
    getJson<ScopeFiles>(scopePath(key))
      .then((d) => { if (shown.current === key) setView(d); })
      .catch((e) => { if (shown.current === key) setError((e as Error).message); });
  }, []);
  useEffect(loadScopes, [loadScopes]);
  useEffect(() => {
    setView(null);
    loadFiles(scope);
  }, [scope, loadFiles]);

  const current = scopes?.find((s) => scopeKey(s) === scope);
  const scopeTitle = (s: ScopeView) => (s.scope === "shared" ? t("memory.shared") : t("memory.app", { name: localized(lang, { title: s.title ?? s.app ?? "", ...(s.i18n ? { i18n: s.i18n } : {}) }).title }));

  /** Whether the editor may take something else: asked only when it holds unsaved text. */
  const leave = async () => !isDirty(latest.current) || await ask({ title: t("memory.discardTitle"), body: t("memory.discardBody"), confirmLabel: t("memory.discard"), danger: true });
  const read = (name: string) => getJson<{ text: string; hash: string }>(`${scopePath(scope)}/${encodeURIComponent(name)}`);
  const open = async (name: string) => {
    if (draft && !draft.isNew && draft.name === name && isDirty(draft)) return;
    if (!(await leave())) return;
    setError("");
    const before = latest.current;
    try {
      const d = await read(name);
      // Typed on while the file was on its way: that text stays.
      if (shown.current === scope && latest.current === before) setDraft({ name, text: d.text, isNew: false, saved: d.text, base: d.hash });
    } catch (e) {
      if (shown.current === scope) setError((e as Error).message);
    }
  };
  const refresh = () => {
    loadFiles(scope);
    loadScopes();
  };
  const pickScope = async (key: string) => {
    if (!(await leave())) return;
    setDraft(null);
    setError("");
    setScope(key);
  };
  const startNew = async () => {
    if (!(await leave())) return;
    setError("");
    setDraft({ name: "", text: "", isNew: true, saved: "", base: null });
  };
  const close = async () => {
    if (await leave()) setDraft(null);
  };
  /** The file is not the one the text was edited from: show it, and let the next save replace it. */
  const showTheirs = async (sent: Draft, deleted: boolean) => {
    const now = deleted ? null : await read(sent.name);
    if (shown.current === scope) setDraft((cur) => (cur && !cur.isNew && cur.name === sent.name ? { ...cur, base: now?.hash ?? null, theirs: now?.text ?? null } : cur));
  };
  const save = async () => {
    if (!draft) return;
    const name = draft.isNew ? withMd(draft.name) : draft.name;
    if (!fileNameOk(name)) return setError(t("memory.badName"));
    if (draft.isNew && view?.files.some((f) => f.name === name)) return setError(t("memory.exists", { name }));
    setBusy(true);
    setError("");
    try {
      const saved = await sendJson<{ hash: string }>("PUT", `${scopePath(scope)}/${encodeURIComponent(name)}`, { text: draft.text, base: draft.base });
      if (shown.current === scope) setDraft((cur) => afterSave(cur, draft, name, saved.hash));
      refresh();
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "changed" && draft.isNew) setError(t("memory.exists", { name }));
      else if (code === "changed" || code === "deleted") await showTheirs(draft, code === "deleted").catch((x) => setError((x as Error).message));
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!draft || draft.isNew) return;
    const ok = await ask({ title: t("memory.deleteTitle", { name: draft.name }), body: t("memory.deleteBody"), confirmLabel: t("memory.delete"), danger: true });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      await sendJson("DELETE", `${scopePath(scope)}/${encodeURIComponent(draft.name)}`);
      if (shown.current === scope) setDraft(null);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!scopes) return error ? <p className="setnote err" role="alert">{error}</p> : <Loading />;
  const dirty = isDirty(draft);
  // The index is generated from the files' frontmatter (memory.ts `refreshIndex`): read only.
  const index = !!draft && !draft.isNew && draft.name === "MEMORY.md";

  return <>
    <div className="setcard">
      <label className="setrow">
        {t("memory.scope")}
        <select className="setselect" value={scope} disabled={busy} onChange={(e) => void pickScope(e.target.value)}>
          {scopes.map((s) => <option key={scopeKey(s)} value={scopeKey(s)}>{`${scopeTitle(s)} (${s.files})`}</option>)}
        </select>
      </label>
      <p className="setnote">{t("memory.help", { lines: view?.limits.indexLines ?? 200 })}</p>
      {current && <p className="setnote memory-meta">
        <span>{t("memory.dir")} <code>{current.dir}</code></span>
        <span>{current.agents.length ? t("memory.agents", { list: current.agents.join(", ") }) : t("memory.noAgents")}</span>
      </p>}
    </div>

    <div className="setcard">
      <p className="sethead">{t("memory.files")}</p>
      {!view && <Loading />}
      {view && view.files.length === 0 && <p className="setnote">{t("memory.empty")}</p>}
      {view?.files.map((f) => (
        <button type="button" className={`setrow memory-row${draft?.name === f.name && !draft.isNew ? " on" : ""}`} key={f.name} onClick={() => void open(f.name)} aria-current={draft?.name === f.name && !draft.isNew ? "true" : undefined}>
          <span className="memory-text">
            <b>{f.name}</b>{f.title && f.name !== "MEMORY.md" ? ` ${f.title}` : ""}
            <small className="setsub">
              {f.name === "MEMORY.md" ? t("memory.index") : f.description || (f.indexed ? "" : t("memory.notIndexed"))}
              {f.name !== "MEMORY.md" && f.description && !f.indexed ? ` · ${t("memory.notIndexed")}` : ""}
              {f.machine ? ` · ${t("memory.machine", { name: f.machine })}` : ""}
            </small>
          </span>
          <small className="setsub memory-when">{relTime(f.modifiedAt, lang)}</small>
        </button>
      ))}
      <div className="setbtns">
        <span className="setbtns-gap" />
        <button className="btn2" disabled={busy} onClick={() => void startNew()}>{t("memory.new")}</button>
        <button className="btn2" disabled={busy} onClick={refresh}>{t("memory.refresh")}</button>
      </div>
    </div>

    {draft && <div className="setcard memory-editor" ref={editor}>
      <p className="sethead">{draft.isNew ? t("memory.newTitle") : t("memory.editing")}</p>
      {!draft.isNew && <p className="setnote"><code>{draft.name}</code></p>}
      {index && <p className="setnote">{t("memory.generated")}</p>}
      {draft.isNew && <div className="setfield">
        <input className="field" aria-label={t("memory.name")} placeholder={t("memory.namePlaceholder")} value={draft.name} readOnly={busy} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
      </div>}
      <div className="setfield">
        <textarea className="field memory-area" aria-label={t("memory.text")} spellCheck={false} readOnly={index} value={draft.text} placeholder={draft.isNew ? t("memory.textPlaceholder") : ""} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
      </div>
      {draft.theirs !== undefined && <div role="alert">
        <p className="setnote err">{t(draft.theirs === null ? "memory.deletedMeanwhile" : "memory.changedMeanwhile")}</p>
        {draft.theirs !== null && <div className="setfield">
          <textarea className="field memory-area" aria-label={t("memory.theirs")} readOnly value={draft.theirs} />
        </div>}
      </div>}
      <div className="setbtns">
        {!draft.isNew && !index && <button className="btn2 danger" disabled={busy} onClick={() => void remove()}>{t("memory.delete")}</button>}
        <span className="setbtns-gap" />
        {typeof draft.theirs === "string" && <button className="btn2" disabled={busy} onClick={() => setDraft({ name: draft.name, text: draft.theirs!, isNew: false, saved: draft.theirs!, base: draft.base })}>{t("memory.useTheirs")}</button>}
        <button className="btn2" disabled={busy} onClick={() => void close()}>{t("memory.close")}</button>
        {!index && <button className="btn2 primary" disabled={busy || !dirty} onClick={() => void save()}>{t(draft.theirs === undefined ? "memory.save" : "memory.saveMine")}</button>}
      </div>
    </div>}
    {error && <p className="setnote err" role="alert">{error}</p>}
    {dialog}
  </>;
}
