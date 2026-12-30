import { type ReactNode, useEffect, useRef, useState } from "react";
import type { CommentView } from "../../space/worktrees/comments.ts";
import type { DiffFile, WorktreeDiff } from "../../space/worktrees/diff.ts";
import type { WorktreeView } from "../../space/worktrees/service.ts";
import { Glyph } from "../Glyph.tsx";
import { CommentCard, Composer, FileDiff } from "../ChangesParts.tsx";
import { IconButton } from "../Window.tsx";
import { getJson, sendJson } from "../api.ts";
import { seenText } from "../../space/worktrees/seen-lines.ts";
import { type Selection, STATUS_LETTER, fileAnchor, follow, rangeOf, splitPath, tap } from "../changes-rules.ts";
import { useLang } from "../i18n.ts";
import { imeKey } from "../ime-keys.ts";

/**
 * A worktree's Changes (docs/worktrees.md#in-the-panel-1), a sheet over the Orders window opened
 * from its chip: the changed files, then each file's hunks with both line numbers. A tap on a line
 * number starts a comment there; a second tap in the same hunk takes the lines between. Comments
 * are drafts until "Send to agent" sends them all as one message to the topic; sent ones stay,
 * marked with their order. What is typed and not added yet is kept per worktree while the sheet is closed;
 * a comment on lines that changed meanwhile follows them, or asks for them again. No syntax colouring: the diff's own colours carry it, and no dependency
 * is added for one view.
 */

/** A comment being written: its lines, picked on `file` as the diff had it then, and its text. */
type Draft = { sel: Selection | null; file: DiffFile | null; text: string };
const NO_DRAFT: Draft = { sel: null, file: null, text: "" };
/** What was written and not added, by worktree; the edits open on comments, by comment. */
const written = new Map<number, Draft>();
const edits = new Map<number, string>();

/** `switcher`: drawn under the head, to open another worktree in its place (a race's racers, OrdersRace.tsx). */
export function ChangesView({ worktree, onClose, initial, switcher }: { worktree: WorktreeView; onClose: () => void; initial?: { diff: WorktreeDiff; comments: CommentView[] }; switcher?: ReactNode }) {
  const { t } = useLang();
  const [diff, setDiff] = useState<WorktreeDiff | null>(initial?.diff ?? null);
  const [comments, setComments] = useState<CommentView[]>(initial?.comments ?? []);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [, redraw] = useState(0);
  const [busy, setBusy] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const base = `/api/worktrees/${worktree.id}`;
  const fail = (e: unknown) => setErr(String((e as Error).message || e));
  const { sel, file: selFile, text: draft } = written.get(worktree.id) ?? NO_DRAFT;
  const write = (d: Partial<Draft>) => {
    const next = { ...(written.get(worktree.id) ?? NO_DRAFT), ...d };
    if (next.sel || next.text) written.set(worktree.id, next);
    else written.delete(worktree.id);
    redraw((x) => x + 1);
  };
  const unpick = () => write({ sel: null, file: null });
  /** Show a diff just read, the open comment box on the same lines in it; those lines, or null when they changed. */
  const show = (d: WorktreeDiff): { sel: Selection; file: DiffFile } | null => {
    setDiff(d);
    const w = written.get(worktree.id);
    if (!w?.sel || !w.file) return null;
    const file = d.files.find((f) => f.path === w.sel!.path) ?? null;
    const sel = file && follow(w.file, file, w.sel);
    write({ sel, file: sel && file });
    if (!sel && w.text.trim()) setErr(t("changes.linesMoved"));
    return sel && file && { sel, file };
  };
  const loadDiff = () => getJson<{ diff: WorktreeDiff }>(`${base}/diff`).then((d) => d.diff);
  const loadComments = () => getJson<{ comments: CommentView[] }>(`${base}/comments`).then((d) => setComments(d.comments)).catch(fail);
  useEffect(() => {
    if (initial) return;
    loadDiff().then(show).catch(fail);
    void loadComments();
  }, [worktree.id]);
  useEffect(() => root.current?.focus(), []);
  // Escape cancels a selection first, then closes; before the Orders window sees it.
  const unpickRef = useRef<(() => void) | null>(null);
  unpickRef.current = sel ? unpick : null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || imeKey(e)) return;
      e.stopPropagation();
      e.preventDefault();
      if (unpickRef.current) unpickRef.current();
      else onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const drafts = comments.filter((c) => c.state === "draft").length;
  const save = (sel: Selection, file: DiffFile) => {
    const r = rangeOf(file, sel);
    if (!r) throw new Error(t("changes.linesMoved"));
    const seen = seenText(file.hunks[sel.hunk]!.lines, r.side, r.start, r.end);
    return sendJson<{ comment: CommentView }>("POST", `${base}/comments`, { path: file.path, ...(file.oldPath ? { oldPath: file.oldPath } : {}), side: r.side, start: r.start, end: r.end, body: draft, ...(seen !== undefined ? { seen } : {}) }).then((d) => d.comment);
  };
  const add = async () => {
    if (!sel || !selFile || !draft.trim()) return;
    setBusy(true);
    try {
      let c: CommentView;
      try {
        c = await save(sel, selFile);
      } catch (e) {
        const { reason } = e as { reason?: string };
        if (reason !== "stale" && reason !== "not-in-diff") throw e;
        // The file was written again since: the same lines, where they are now. Once: an agent may be writing still.
        const now = show(await loadDiff());
        if (!now) return;
        c = await save(now.sel, now.file);
      }
      setComments((cs) => [...cs, c]);
      write(NO_DRAFT);
      setErr("");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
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
            <span className="chg-sub">{t("changes.against", { branch: worktree.branch, base: worktree.baseRef, sha: (diff?.base.sha ?? worktree.baseSha).slice(0, 7) })}</span>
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
                <FileDiff
                  key={f.path}
                  id={fileAnchor(worktree.id, f.path)}
                  t={t}
                  file={f}
                  limitMb={Math.round(diff.limits.totalBytes / 1024 / 1024)}
                  comments={comments}
                  sel={sel}
                  onTap={(hunk, index) => (setErr(""), write({ sel: tap(sel, { path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}), hunk, index }), file: f }))}
                  composer={sel?.path === f.path ? <Composer t={t} idPrefix="chg-c-" file={f} sel={sel} text={draft} busy={busy} onText={(text) => write({ text })} onAdd={() => void add()} onCancel={unpick} /> : null}
                  card={(c) => (
                    <CommentCard
                      key={c.id}
                      t={t}
                      c={c}
                      stateLabel={c.state === "sent" && c.orderId !== null ? t("changes.sentAs", { order: c.orderId }) : t("changes.draft")}
                      onSave={(body) => sendJson<{ comment: CommentView }>("PATCH", `${base}/comments/${c.id}`, { body }).then((d) => setComments((cs) => cs.map((x) => (x.id === d.comment.id ? d.comment : x))))}
                      onDelete={() => sendJson("DELETE", `${base}/comments/${c.id}`).then(() => setComments((cs) => cs.filter((x) => x.id !== c.id)))}
                      onError={fail}
                      edits={edits}
                    />
                  )}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
