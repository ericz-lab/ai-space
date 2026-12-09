import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import type { CommentView } from "../space/worktrees/comments.ts";
import type { DiffFile, DiffHunk, WorktreeDiff } from "../space/worktrees/diff.ts";
import type { WorktreeView } from "../space/worktrees/service.ts";
import { Glyph } from "./ChatToolRow.tsx";
import { ConfirmButton } from "./Controls.tsx";
import { IconButton } from "./Window.tsx";
import { getJson, sendJson } from "./api.ts";
import { type Selection, STATUS_LETTER, fileAnchor, placeComments, rangeOf, selected, splitPath, tap } from "./changes-rules.ts";
import { useLang } from "./i18n.ts";

/**
 * A worktree's Changes (docs/worktrees.md#in-the-panel-1), a sheet over the Orders window opened
 * from its chip: the changed files, then each file's hunks with both line numbers. A tap on a line
 * number starts a comment there; a second tap in the same hunk takes the lines between. Comments
 * are drafts until "Send to agent" sends them all as one message to the topic; sent ones stay,
 * marked with their order. No syntax colouring: the diff's own colours carry it, and no dependency
 * is added for one view.
 */

type T = ReturnType<typeof useLang>["t"];

/** `switcher`: drawn under the head, to open another worktree in its place (a race's racers, OrdersRace.tsx). */
export function ChangesView({ worktree, onClose, initial, switcher }: { worktree: WorktreeView; onClose: () => void; initial?: { diff: WorktreeDiff; comments: CommentView[] }; switcher?: ReactNode }) {
  const { t } = useLang();
  const [diff, setDiff] = useState<WorktreeDiff | null>(initial?.diff ?? null);
  const [comments, setComments] = useState<CommentView[]>(initial?.comments ?? []);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [sel, setSel] = useState<Selection | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const base = `/api/worktrees/${worktree.id}`;
  const fail = (e: unknown) => setErr(String((e as Error).message || e));
  const loadComments = () => getJson<{ comments: CommentView[] }>(`${base}/comments`).then((d) => setComments(d.comments)).catch(fail);
  useEffect(() => {
    if (initial) return;
    getJson<{ diff: WorktreeDiff }>(`${base}/diff`).then((d) => setDiff(d.diff)).catch(fail);
    void loadComments();
  }, [worktree.id]);
  useEffect(() => root.current?.focus(), []);
  // Escape cancels a selection first, then closes; before the Orders window sees it.
  const selRef = useRef(sel);
  selRef.current = sel;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      e.preventDefault();
      if (selRef.current) setSel(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const drafts = comments.filter((c) => c.state === "draft").length;
  const add = (file: DiffFile) => {
    const r = sel && rangeOf(file, sel);
    if (!r || !draft.trim()) return;
    setBusy(true);
    sendJson<{ comment: CommentView }>("POST", `${base}/comments`, { path: file.path, ...(file.oldPath ? { oldPath: file.oldPath } : {}), side: r.side, start: r.start, end: r.end, body: draft })
      .then((d) => {
        setComments((cs) => [...cs, d.comment]);
        setSel(null);
        setDraft("");
        setErr("");
      })
      .catch(fail)
      .finally(() => setBusy(false));
  };
  const send = () => {
    setBusy(true);
    sendJson<{ order: number; sent: number; comments: CommentView[] }>("POST", `${base}/comments/send`)
      .then((d) => {
        setComments(d.comments);
        setNote(t("changes.sent", { n: String(d.sent), order: String(d.order) }));
        setErr("");
      })
      .catch(fail)
      .finally(() => setBusy(false));
  };
  const jump = (path: string) => {
    setFilesOpen(false);
    document.getElementById(fileAnchor(worktree.id, path))?.scrollIntoView({ block: "start" });
  };
  const totals = diff?.totals;
  const noTopic = worktree.topicId === null;
  return (
    <div className="orders-sheet-scrim chg-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="chg" role="dialog" aria-modal="true" aria-label={`${t("changes.title")} · ${worktree.repoName} · ${worktree.branch}`} tabIndex={-1} ref={root}>
        <header className="chg-head">
          <Glyph name="branch" size={16} weight={1.4} />
          <div className="chg-head-text">
            <b>{t("changes.title")} · {worktree.repoName}</b>
            <span className="chg-sub">{t("changes.against", { branch: worktree.branch, base: worktree.baseRef, sha: worktree.baseSha.slice(0, 7) })}</span>
          </div>
          {totals && (
            <span className="chg-totals">
              {totals.files === 1 ? t("changes.oneFile") : t("changes.files", { n: String(totals.files) })} <span className="chg-plus">+{totals.additions}</span> <span className="chg-minus">−{totals.deletions}</span>
            </span>
          )}
          <button type="button" className="btn2 sm primary chg-send" disabled={busy || !drafts || noTopic} title={noTopic ? t("changes.noTopic") : t("changes.sendTitle")} onClick={send}>
            <Glyph name="send" size={13} weight={1.4} />
            {drafts ? t("changes.sendCount", { n: String(drafts) }) : t("changes.send")}
          </button>
          <IconButton icon="close" label={t("common.close")} onClick={onClose} />
        </header>
        {switcher}
        {(err || note || noTopic) && (
          <p className={`chg-note${err ? " err" : ""}`} role={err ? "alert" : "status"}>
            {err || note || t("changes.noTopic")}
          </p>
        )}
        {!diff ? (
          !err && <p className="chg-quiet">{t("changes.loading")}</p>
        ) : (
          <div className="chg-body">
            <nav className={`chg-files${filesOpen ? " open" : ""}`} aria-label={t("changes.fileList")}>
              <button type="button" className="chg-files-toggle" aria-expanded={filesOpen} onClick={() => setFilesOpen(!filesOpen)}>
                <Glyph name="chevron" size={12} className="chg-files-chev" />
                {t("changes.fileList")} · {diff.files.length}
              </button>
              <ul>
                {diff.files.map((f) => {
                  const { dir, name } = splitPath(f.path);
                  const n = comments.filter((c) => c.path === f.path).length;
                  return (
                    <li key={f.path}>
                      <button type="button" onClick={() => jump(f.path)} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
                        <span className={`chg-st ${f.status}`}>{STATUS_LETTER[f.status]}</span>
                        <span className="chg-fname"><span className="chg-dir">{dir}</span>{name}</span>
                        {n > 0 && <span className="chg-ccount">{n}</span>}
                        {f.additions !== null && <span className="chg-counts"><span className="chg-plus">+{f.additions}</span> <span className="chg-minus">−{f.deletions ?? 0}</span></span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {diff.more > 0 && <p className="chg-quiet">{t("changes.more", { n: String(diff.more) })}</p>}
            </nav>
            <div className="chg-diff">
              {diff.source === "branch" && <p className="chg-quiet">{t("changes.branchOnly")}</p>}
              {!diff.files.length && <p className="chg-quiet">{t("changes.empty", { base: diff.base.ref })}</p>}
              <p className="chg-quiet chg-hint">{t("changes.hint")}</p>
              {diff.files.map((f) => (
                <FileView
                  key={f.path}
                  id={fileAnchor(worktree.id, f.path)}
                  file={f}
                  diff={diff}
                  comments={comments}
                  sel={sel}
                  onTap={(hunk, index) => setSel(tap(sel, { path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}), hunk, index }))}
                  composer={sel?.path === f.path ? <Composer t={t} file={f} sel={sel} text={draft} busy={busy} onText={setDraft} onAdd={() => add(f)} onCancel={() => setSel(null)} /> : null}
                  onChanged={(c) => setComments((cs) => cs.map((x) => (x.id === c.id ? c : x)))}
                  onDeleted={(id) => setComments((cs) => cs.filter((x) => x.id !== id))}
                  base={base}
                  onError={fail}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const SIGN = { context: " ", add: "+", del: "−" } as const;

function FileView({ id, file, diff, comments, sel, onTap, composer, onChanged, onDeleted, base, onError }: {
  id: string;
  file: DiffFile;
  diff: WorktreeDiff;
  comments: CommentView[];
  sel: Selection | null;
  onTap: (hunk: number, index: number) => void;
  composer: ReactNode;
  onChanged: (c: CommentView) => void;
  onDeleted: (id: number) => void;
  base: string;
  onError: (e: unknown) => void;
}) {
  const { t } = useLang();
  const { at, elsewhere } = placeComments(file, comments);
  const range = sel?.path === file.path ? rangeOf(file, sel) : undefined;
  const card = (c: CommentView) => <CommentCard key={c.id} c={c} base={base} onChanged={onChanged} onDeleted={onDeleted} onError={onError} />;
  let omitted = "";
  if (file.omitted === "binary") omitted = t("changes.binary");
  else if (file.omitted === "large") omitted = file.additions !== null && file.deletions !== null ? t("changes.large", { n: String(file.additions + file.deletions) }) : t("changes.largeBytes");
  else if (file.omitted === "budget") omitted = t("changes.budget", { mb: String(Math.round(diff.limits.totalBytes / 1024 / 1024)) });
  else if (!file.hunks.length) omitted = t("changes.noHunks");
  return (
    <section className="chg-file" id={id}>
      <h3 className="chg-file-head">
        <span className={`chg-st ${file.status}`}>{STATUS_LETTER[file.status]}</span>
        <span className="chg-path">{file.path}</span>
        {file.oldPath && <span className="chg-quiet">{t("changes.renamedFrom", { path: file.oldPath })}</span>}
        {file.untracked && <span className="chg-tag">{t("changes.untracked")}</span>}
        {file.additions !== null && <span className="chg-counts"><span className="chg-plus">+{file.additions}</span> <span className="chg-minus">−{file.deletions ?? 0}</span></span>}
      </h3>
      {elsewhere.length > 0 && (
        <div className="chg-elsewhere">
          <p className="chg-quiet">{t("changes.elsewhere")}</p>
          {elsewhere.map(card)}
        </div>
      )}
      {omitted && <p className="chg-quiet chg-omitted">{omitted}</p>}
      {file.hunks.map((h, hi) => (
        <Hunk key={hi} h={h} hi={hi} file={file} sel={sel} onTap={onTap} at={at} card={card} composerAt={range && sel?.hunk === hi ? range.to : -1} composer={composer} t={t} />
      ))}
    </section>
  );
}

function Hunk({ h, hi, file, sel, onTap, at, card, composerAt, composer, t }: {
  h: DiffHunk;
  hi: number;
  file: DiffFile;
  sel: Selection | null;
  onTap: (hunk: number, index: number) => void;
  at: Map<string, CommentView[]>;
  card: (c: CommentView) => ReactNode;
  composerAt: number;
  composer: ReactNode;
  t: T;
}) {
  return (
    <div className="chg-hunk">
      <div className="chg-hunk-head">{h.header}</div>
      {h.lines.map((l, i) => {
        const on = selected(sel, file.path, hi, i);
        const here = at.get(`${hi}:${i}`);
        return (
          <Fragment key={i}>
            <div className={`chg-row ${l.kind}${on ? " sel" : ""}`}>
              <button type="button" className="chg-gutter" aria-pressed={on} aria-label={l.kind === "del" ? t("changes.commentOnOld", { n: String(l.old ?? "") }) : t("changes.commentOn", { n: String(l.new ?? "") })} onClick={() => onTap(hi, i)}>
                <span className="chg-no">{l.old ?? ""}</span>
                <span className="chg-no">{l.new ?? ""}</span>
              </button>
              <span className="chg-sign" aria-hidden="true">{SIGN[l.kind]}</span>
              <code className="chg-code">{l.text || " "}{l.noEol && <span className="chg-noeol" title={t("changes.noEol")}>⊘</span>}</code>
            </div>
            {here && <div className="chg-cards">{here.map(card)}</div>}
            {composerAt === i && composer}
          </Fragment>
        );
      })}
    </div>
  );
}

function rangeLabel(t: T, side: "old" | "new", start: number, end: number): string {
  const one = start === end;
  if (side === "old") return one ? t("changes.oldLine", { start: String(start) }) : t("changes.oldLineRange", { start: String(start), end: String(end) });
  return one ? t("changes.line", { start: String(start) }) : t("changes.lineRange", { start: String(start), end: String(end) });
}

function Composer({ t, file, sel, text, busy, onText, onAdd, onCancel }: { t: T; file: DiffFile; sel: Selection | null; text: string; busy: boolean; onText: (s: string) => void; onAdd: () => void; onCancel: () => void }) {
  const r = sel && rangeOf(file, sel);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), [sel?.anchor, sel?.hunk]);
  if (!r) return null;
  return (
    <div className="chg-composer">
      <label className="chg-quiet" htmlFor={`chg-c-${file.path}`}>{rangeLabel(t, r.side, r.start, r.end)}</label>
      <textarea
        id={`chg-c-${file.path}`}
        ref={ref}
        rows={3}
        value={text}
        placeholder={t("changes.placeholder")}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onAdd();
          }
        }}
      />
      <div className="chg-actions">
        <button type="button" className="btn2 sm" onClick={onCancel}>{t("changes.cancel")}</button>
        <button type="button" className="btn2 sm primary" disabled={busy || !text.trim()} onClick={onAdd}>{t("changes.add")}</button>
      </div>
    </div>
  );
}

function CommentCard({ c, base, onChanged, onDeleted, onError }: { c: CommentView; base: string; onChanged: (c: CommentView) => void; onDeleted: (id: number) => void; onError: (e: unknown) => void }) {
  const { t } = useLang();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(c.body);
  const save = () =>
    sendJson<{ comment: CommentView }>("PATCH", `${base}/comments/${c.id}`, { body: text })
      .then((d) => {
        onChanged(d.comment);
        setEditing(false);
      })
      .catch(onError);
  const remove = () => sendJson("DELETE", `${base}/comments/${c.id}`).then(() => onDeleted(c.id)).catch(onError);
  return (
    <div className={`chg-card ${c.state}`}>
      <div className="chg-card-head">
        <span className={`chg-state ${c.state}`}>{c.state === "sent" && c.orderId !== null ? t("changes.sentAs", { order: String(c.orderId) }) : t("changes.draft")}</span>
        <span className="chg-quiet">{rangeLabel(t, c.side, c.startLine, c.endLine)}</span>
        {!editing && (
          <span className="chg-card-actions">
            <button type="button" className="btn2 sm ghost" aria-label={`${t("changes.edit")} · ${rangeLabel(t, c.side, c.startLine, c.endLine)}`} onClick={() => { setText(c.body); setEditing(true); }}>{t("changes.edit")}</button>
            <ConfirmButton className="btn2 sm ghost" label={t("changes.delete")} ask={t("changes.deleteAsk")} onConfirm={() => void remove()} />
          </span>
        )}
      </div>
      {editing ? (
        <>
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} aria-label={t("changes.edit")} />
          <div className="chg-actions">
            <button type="button" className="btn2 sm" onClick={() => setEditing(false)}>{t("changes.cancel")}</button>
            <button type="button" className="btn2 sm primary" disabled={!text.trim()} onClick={() => void save()}>{t("changes.save")}</button>
          </div>
        </>
      ) : (
        <p className="chg-card-body">{c.body}</p>
      )}
    </div>
  );
}
