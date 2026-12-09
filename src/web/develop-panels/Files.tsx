import { useEffect, useRef, useState } from "react";
import { Glyph } from "../ChatToolRow.tsx";
import { type PanelProps, peekRequest, takeRequest } from "../DevelopPanels.tsx";
import { useLang } from "../i18n.ts";
import { IconButton } from "../Window.tsx";
import { type FileView, type TreeListing, loadFile, loadTree, rawUrl } from "./api.ts";
import { changedMarks, sizeWords } from "./rules.ts";

/**
 * The Develop page's Files tab (docs/develop.md#files), read-only: the session's directory as a tree
 * read one level at a time when a folder opens (ignored entries dimmed, every folder closed at first,
 * `.git` never there), the files changed and not committed marked, and a viewer with line numbers and
 * a wrap switch for text, the picture for an image, and the size for anything else. `openFile` (the
 * panels' function) opens a path here at a line.
 */

type T = ReturnType<typeof useLang>["t"];
type Entry = TreeListing["entries"][number];

export default function FilesPanel({ session, facts, request }: PanelProps) {
  const { t } = useLang();
  const first = peekRequest(request, "file");
  const [dirs, setDirs] = useState<Record<string, TreeListing | "loading" | { error: string }>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [file, setFile] = useState<{ path: string; line?: number } | null>(first ? { path: first.path, ...(first.line !== undefined ? { line: first.line } : {}) } : null);

  const read = (path: string) => {
    setDirs((d) => ({ ...d, [path]: "loading" }));
    loadTree(session.id, path).then(
      (l) => setDirs((d) => ({ ...d, [path]: l })),
      (e: Error) => setDirs((d) => ({ ...d, [path]: { error: e.message } })),
    );
  };
  useEffect(() => read(""), [session.id]);
  useEffect(() => {
    const r = takeRequest(request, "file");
    if (r) setFile({ path: r.path, ...(r.line !== undefined ? { line: r.line } : {}) });
  }, [request?.at]);

  const marks = facts?.git ? changedMarks(facts.prefix, facts.changedPaths) : { files: new Set<string>(), dirs: new Set<string>() };
  const toggle = (e: Entry) => {
    const next = new Set(open);
    if (next.has(e.path)) next.delete(e.path);
    else {
      next.add(e.path);
      const known = dirs[e.path];
      if (!known || (known !== "loading" && "error" in known)) read(e.path);
    }
    setOpen(next);
  };

  if (file) return <Viewer t={t} session={session.id} path={file.path} line={file.line} changed={marks.files.has(file.path)} onBack={() => setFile(null)} />;

  const level = (path: string, depth: number): React.ReactNode => {
    const l = dirs[path];
    if (!l || l === "loading") return <li className="develop-quiet dp-tree-note" style={{ paddingLeft: 12 + depth * 14 }}>{t("develop.p.reading")}</li>;
    if ("error" in l) return <li className="develop-err dp-tree-note" role="alert" style={{ marginLeft: 12 + depth * 14 }}>{l.error}</li>;
    if (!l.entries.length) return <li className="develop-quiet dp-tree-note" style={{ paddingLeft: 12 + depth * 14 }}>{t("develop.p.emptyDir")}</li>;
    return (
      <>
        {l.entries.map((e) => {
          const isOpen = open.has(e.path);
          const changed = e.kind === "dir" ? marks.dirs.has(e.path) : marks.files.has(e.path);
          const cls = `dp-node${e.ignored ? " ignored" : ""}${changed ? " changed" : ""}${e.outside ? " outside" : ""}`;
          return (
            <li key={e.path}>
              <button
                type="button"
                className={cls}
                style={{ paddingLeft: 8 + depth * 14 }}
                disabled={e.outside || e.kind === "other"}
                aria-expanded={e.kind === "dir" ? isOpen : undefined}
                title={e.outside ? t("develop.p.outside") : e.ignored ? t("develop.p.ignored") : e.path}
                onClick={() => (e.kind === "dir" ? toggle(e) : setFile({ path: e.path }))}
              >
                {e.kind === "dir" ? <Glyph name="chevron" size={11} className={`dp-chev${isOpen ? " open" : ""}`} /> : <span className="dp-chev-gap" />}
                <span className="dp-name">{e.name}{e.kind === "dir" ? "/" : ""}</span>
                {e.link && <span className="dp-tag">{t("develop.p.link")}</span>}
                {changed && <span className="dp-changed" role="img" aria-label={t("develop.p.changed")} />}
                {e.size !== null && <span className="dp-size">{sizeWords(e.size)}</span>}
              </button>
              {e.kind === "dir" && isOpen && <ul>{level(e.path, depth + 1)}</ul>}
            </li>
          );
        })}
        {l.truncated && <li className="develop-quiet dp-tree-note" style={{ paddingLeft: 12 + depth * 14 }}>{t("develop.p.truncated")}</li>}
      </>
    );
  };

  return (
    <div className="dp-files-tab" data-tab="files">
      <p className="develop-panel-where dp-pad-x" title={session.cwd}>{session.cwd}</p>
      <ul className="dp-tree" aria-label={t("develop.tab.files")}>
        {level("", 0)}
      </ul>
    </div>
  );
}

function Viewer({ t, session, path, line, changed, onBack }: { t: T; session: number; path: string; line?: number | undefined; changed: boolean; onBack: () => void }) {
  const [f, setF] = useState<FileView | null>(null);
  const [err, setErr] = useState("");
  const [wrap, setWrap] = useState(() => {
    try {
      return localStorage.getItem("space.develop.wrap") === "1";
    } catch {
      return false;
    }
  });
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setF(null);
    setErr("");
    loadFile(session, path).then(setF, (e: Error) => setErr(e.message));
  }, [session, path]);
  // Scrolled to the line asked for, once the text is there.
  useEffect(() => {
    if (!f?.text || !line) return;
    body.current?.querySelector(`[data-line="${line}"]`)?.scrollIntoView({ block: "center" });
  }, [f, line]);
  const setWrapKept = (w: boolean) => {
    setWrap(w);
    try {
      localStorage.setItem("space.develop.wrap", w ? "1" : "0");
    } catch {
      /* private mode */
    }
  };
  const lines = f?.text !== null && f?.text !== undefined ? (f.text.endsWith("\n") ? f.text.slice(0, -1) : f.text).split("\n") : [];
  return (
    <div className="dp-viewer" data-tab="files">
      <div className="dp-viewer-head">
        <IconButton icon="back" label={t("develop.p.backToTree")} onClick={onBack} />
        <span className="dp-viewer-path" title={path}>{path}</span>
        {changed && <span className="dp-tag changed">{t("develop.p.changed")}</span>}
        {f && <span className="dp-size">{sizeWords(f.size)}</span>}
        {f?.text !== null && f && (
          <label className="dp-wrap">
            <input type="checkbox" checked={wrap} onChange={(e) => setWrapKept(e.target.checked)} />
            {t("develop.p.wrap")}
          </label>
        )}
      </div>
      {err && <p className="develop-err dp-pad-x" role="alert">{err}</p>}
      {!f && !err && <p className="develop-quiet dp-pad-x">{t("develop.p.reading")}</p>}
      {f?.image && <div className="dp-image"><img src={rawUrl(session, path)} alt={path} /></div>}
      {f && f.binary && !f.image && <p className="develop-quiet dp-pad-x">{t("develop.p.binary", { size: sizeWords(f.size) })}</p>}
      {f && f.text !== null && (
        <div className={`dp-code${wrap ? " wrap" : ""}`} ref={body} role="region" aria-label={path} tabIndex={0}>
          {lines.map((l, i) => (
            <div key={i} className={`dp-line${line === i + 1 ? " at" : ""}`} data-line={i + 1}>
              <span className="dp-ln" aria-hidden="true">{i + 1}</span>
              <code>{l || " "}</code>
            </div>
          ))}
          {f.truncated && <p className="develop-quiet dp-pad-x">{t("develop.p.cut", { shown: sizeWords(f.limit), size: sizeWords(f.size) })}</p>}
        </div>
      )}
    </div>
  );
}
