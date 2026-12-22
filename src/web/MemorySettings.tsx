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

/** What the editor holds: a file opened (`name` fixed) or a new one (`name` typed). */
type Draft = { name: string; text: string; isNew: boolean; saved: string };

export default function MemorySettings() {
  const { lang, t } = useLang();
  const [scopes, setScopes] = useState<ScopeView[] | null>(null);
  const [scope, setScope] = useState("shared");
  // The scope shown now: an answer for one left meanwhile is dropped, or its file would be saved into this one.
  const shown = useRef(scope);
  shown.current = scope;
  const [view, setView] = useState<ScopeFiles | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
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
    setDraft(null);
    loadFiles(scope);
  }, [scope, loadFiles]);

  const current = scopes?.find((s) => scopeKey(s) === scope);
  const scopeTitle = (s: ScopeView) => (s.scope === "shared" ? t("memory.shared") : t("memory.app", { name: localized(lang, { title: s.title ?? s.app ?? "", ...(s.i18n ? { i18n: s.i18n } : {}) }).title }));

  const open = async (name: string) => {
    setError("");
    try {
      const d = await getJson<{ text: string }>(`${scopePath(scope)}/${encodeURIComponent(name)}`);
      if (shown.current === scope) setDraft({ name, text: d.text, isNew: false, saved: d.text });
    } catch (e) {
      if (shown.current === scope) setError((e as Error).message);
    }
  };
  const refresh = () => {
    loadFiles(scope);
    loadScopes();
  };
  const save = async () => {
    if (!draft) return;
    const name = draft.isNew ? withMd(draft.name) : draft.name;
    if (!fileNameOk(name)) return setError(t("memory.badName"));
    if (draft.isNew && view?.files.some((f) => f.name === name)) return setError(t("memory.exists", { name }));
    setBusy(true);
    setError("");
    try {
      await sendJson("PUT", `${scopePath(scope)}/${encodeURIComponent(name)}`, { text: draft.text });
      if (shown.current === scope) setDraft({ name, text: draft.text, isNew: false, saved: draft.text });
      refresh();
    } catch (e) {
      setError((e as Error).message);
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
  const dirty = !!draft && (draft.isNew ? !!draft.name.trim() || !!draft.text : draft.text !== draft.saved);
  // The index is generated from the files' frontmatter (memory.ts `refreshIndex`): read only.
  const index = !!draft && !draft.isNew && draft.name === "MEMORY.md";

  return <>
    <div className="setcard">
      <label className="setrow">
        {t("memory.scope")}
        <select className="setselect" value={scope} onChange={(e) => setScope(e.target.value)}>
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
        <button className="btn2" disabled={busy} onClick={() => { setError(""); setDraft({ name: "", text: "", isNew: true, saved: "" }); }}>{t("memory.new")}</button>
        <button className="btn2" disabled={busy} onClick={refresh}>{t("memory.refresh")}</button>
      </div>
    </div>

    {draft && <div className="setcard memory-editor" ref={editor}>
      <p className="sethead">{draft.isNew ? t("memory.newTitle") : t("memory.editing")}</p>
      {!draft.isNew && <p className="setnote"><code>{draft.name}</code></p>}
      {index && <p className="setnote">{t("memory.generated")}</p>}
      {draft.isNew && <div className="setfield">
        <input className="field" aria-label={t("memory.name")} placeholder={t("memory.namePlaceholder")} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
      </div>}
      <div className="setfield">
        <textarea className="field memory-area" aria-label={t("memory.text")} spellCheck={false} readOnly={index} value={draft.text} placeholder={draft.isNew ? t("memory.textPlaceholder") : ""} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
      </div>
      <div className="setbtns">
        {!draft.isNew && !index && <button className="btn2 danger" disabled={busy} onClick={() => void remove()}>{t("memory.delete")}</button>}
        <span className="setbtns-gap" />
        <button className="btn2" disabled={busy} onClick={() => setDraft(null)}>{t("memory.close")}</button>
        {!index && <button className="btn2 primary" disabled={busy || !dirty} onClick={() => void save()}>{t("memory.save")}</button>}
      </div>
    </div>}
    {error && <p className="setnote err" role="alert">{error}</p>}
    {dialog}
  </>;
}
