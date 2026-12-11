import { Fragment, useEffect, useRef, useState } from "react";
import { Glyph } from "../ChatToolRow.tsx";
import { ConfirmButton } from "../Controls.tsx";
import { type PanelProps, peekRequest, takeRequest } from "../DevelopPanels.tsx";
import { type Selection, STATUS_LETTER, placeComments, rangeOf, selected, splitPath, tap } from "../changes-rules.ts";
import { LOCALE, useLang } from "../i18n.ts";
import { type DevelopCommentView, type Scope, type SessionDiff, addComment, commentsMessage, commentsSent, deleteComment, editComment, loadComments, loadDiff } from "./api.ts";
import { inSession } from "./rules.ts";

/**
 * The Develop page's Changes tab (docs/develop.md#changes): the session's diff in one of three
 * scopes (uncommitted, against the base, one turn), its files with status and counts, each file's
 * hunks with both line numbers. A tap on a line number starts a comment, a second tap in the same
 * hunk takes the lines between; comments are drafts until "Send to the session" sends them all as
 * one message (a steer while a turn runs, the next turn otherwise). The header says the branch and
 * how far it is from its upstream; nothing here commits or pushes.
 */

type T = ReturnType<typeof useLang>["t"];
type DiffFile = SessionDiff["files"][number];

const SCOPES: { id: Scope; label: "develop.p.scope.uncommitted" | "develop.p.scope.base" | "develop.p.scope.turn" }[] = [
  { id: "uncommitted", label: "develop.p.scope.uncommitted" },
  { id: "base", label: "develop.p.scope.base" },
  { id: "turn", label: "develop.p.scope.turn" },
];
const SIGN = { context: " ", add: "+", del: "−" } as const;

const anchor = (session: number, path: string) => `dpc-${session}-${Array.from(new TextEncoder().encode(path), (b) => b.toString(16).padStart(2, "0")).join("")}`;

export default function ChangesPanel({ session, facts, request, api, onSend, reloadFacts }: PanelProps) {
  const { t, lang } = useLang();
  const first = peekRequest(request, "changes");
  const [scope, setScope] = useState<Scope>(first?.scope ?? "uncommitted");
  const [turn, setTurn] = useState<number | undefined>(first?.turn);
  const [diff, setDiff] = useState<SessionDiff | null>(null);
  const [err, setErr] = useState<{ text: string; reason?: string } | null>(null);
  const [comments, setComments] = useState<DevelopCommentView[]>([]);
  const [sel, setSel] = useState<Selection | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const loads = useRef(0);
  const fail = (e: unknown) => setNote({ ok: false, text: String((e as Error).message || e) });

  // A request (the transcript's Review): taken once, at mount or while the tab is open.
  useEffect(() => {
    const r = takeRequest(request, "changes");
    if (!r) return;
    setScope(r.scope);
    setTurn(r.turn);
  }, [request?.at]);

  const load = () => {
    const n = ++loads.current;
    loadDiff(session.id, scope, scope === "turn" ? turn : undefined).then(
      (d) => {
        if (n !== loads.current) return;
        setDiff(d);
        setErr(null);
      },
      (e: Error & { reason?: string }) => {
        if (n !== loads.current) return;
        setDiff(null);
        setErr({ text: e.message });
      },
    );
  };
  // Read again when the scope changes, and when git's facts say the files moved.
  const moved = facts?.git ? `${facts.head}|${facts.changedPaths.join("\0")}|${facts.turns.length}` : String(facts?.git);
  useEffect(load, [session.id, scope, turn, moved]);
  useEffect(() => {
    loadComments(session.id).then(setComments, fail);
  }, [session.id]);

  if (facts && !facts.git) {
    return (
      <div className="dp-pad" data-tab="changes">
        <p className="develop-panel-title">{t("develop.p.notGit")}</p>
        <p className="develop-quiet">{t("develop.p.notGitHint")}</p>
        <p className="develop-panel-where" title={session.cwd}>{session.cwd}</p>
      </div>
    );
  }

  const here = comments.filter((c) => c.scope === scope && (scope !== "turn" || c.turn === (diff?.turn ?? turn)));
  const drafts = comments.filter((c) => c.state === "draft");
  const prefix = facts?.git ? facts.prefix : "";

  const add = (file: DiffFile) => {
    const r = sel && rangeOf(file, sel);
    if (!r || !draft.trim()) return;
    setBusy(true);
    addComment(session.id, { scope, ...(scope === "turn" && diff?.turn ? { turn: diff.turn } : {}), path: file.path, ...(file.oldPath ? { oldPath: file.oldPath } : {}), side: r.side, start: r.start, end: r.end, body: draft })
      .then((c) => {
        setComments((cs) => [...cs, c]);
        setSel(null);
        setDraft("");
        setNote(null);
      }, fail)
      .finally(() => setBusy(false));
  };
  const send = async () => {
    setBusy(true);
    setNote(null);
    try {
      const m = await commentsMessage(session.id);
      const e = await onSend(m.message);
      if (e) throw new Error(e);
      const r = await commentsSent(session.id, m.ids);
      setComments(r.comments);
      setNote({ ok: true, text: t("develop.p.sent", { n: r.sent }) });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const jump = (path: string) => {
    setFilesOpen(false);
    document.getElementById(anchor(session.id, path))?.scrollIntoView({ block: "start" });
  };

  return (
    <div className="dp-changes" data-tab="changes">
      <Head t={t} facts={facts} />
      <div className="dp-scopes" role="radiogroup" aria-label={t("develop.p.scope")}>
        {SCOPES.map((s) => (
          <button key={s.id} type="button" role="radio" aria-checked={scope === s.id} className={`dp-scope${scope === s.id ? " on" : ""}`} onClick={() => (setScope(s.id), setTurn(undefined), setSel(null))}>
            {t(s.label)}
          </button>
        ))}
        {scope === "turn" && diff && diff.turns.length > 0 && (
          <select className="dp-turn" aria-label={t("develop.p.turnPick")} value={diff.turn ?? ""} onChange={(e) => setTurn(Number(e.target.value))}>
            {diff.turns.map((s) => (
              <option key={s.n} value={s.n}>{t("develop.p.turnN", { n: s.n, time: new Date(s.at).toLocaleTimeString(LOCALE[lang], { hour: "2-digit", minute: "2-digit" }) })}</option>
            ))}
          </select>
        )}
        <button type="button" className="dp-icon" aria-label={t("develop.p.reload")} title={t("develop.p.reload")} onClick={() => (load(), reloadFacts())}>
          <Glyph name="refresh" size={13} weight={1.3} />
        </button>
      </div>
      {diff && (
        <div className="dp-summary">
          <span className="dp-against" title={diff.from.sha}>{t("develop.p.against", { from: diff.from.label, to: diff.to.label === "working tree" ? t("develop.p.workingTree") : diff.to.label })}</span>
          <span className="chg-totals">
            {diff.totals.files === 1 ? t("changes.oneFile") : t("changes.files", { n: diff.totals.files })} <span className="chg-plus">+{diff.totals.additions}</span> <span className="chg-minus">−{diff.totals.deletions}</span>
          </span>
          <button type="button" className="btn2 sm primary dp-send" disabled={busy || !drafts.length} title={t("develop.p.sendTitle")} onClick={() => void send()}>
            <Glyph name="send" size={13} weight={1.4} />
            {drafts.length ? t("develop.p.sendCount", { n: drafts.length }) : t("develop.p.send")}
          </button>
        </div>
      )}
      {note && <p className={`chg-note${note.ok ? "" : " err"}`} role={note.ok ? "status" : "alert"}>{note.text}</p>}
      {err && <p className="develop-quiet dp-pad-x" role="status">{err.text}</p>}
      {!diff && !err && <p className="develop-quiet dp-pad-x">{t("changes.loading")}</p>}
      {diff && (
        <>
          {diff.files.length > 0 && (
            <nav className={`chg-files dp-files${filesOpen ? " open" : ""}`} aria-label={t("changes.fileList")}>
              <button type="button" className="chg-files-toggle" aria-expanded={filesOpen} onClick={() => setFilesOpen(!filesOpen)}>
                <Glyph name="chevron" size={12} className="chg-files-chev" />
                {t("changes.fileList")} · {diff.files.length}
              </button>
              <ul>
                {diff.files.map((f) => {
                  const { dir, name } = splitPath(f.path);
                  const n = here.filter((c) => c.path === f.path).length;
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
              {diff.more > 0 && <p className="chg-quiet">{t("changes.more", { n: diff.more })}</p>}
            </nav>
          )}
          <div className="dp-diff">
            {!diff.files.length && <p className="develop-quiet">{t("develop.p.noChanges")}</p>}
            {diff.files.length > 0 && <p className="chg-quiet chg-hint">{t("changes.hint")}</p>}
            {diff.files.map((f) => {
              const open = f.status === "deleted" ? null : inSession(prefix, f.path);
              return (
                <FileDiff
                  key={f.path}
                  id={anchor(session.id, f.path)}
                  t={t}
                  file={f}
                  limitMb={Math.round(diff.limits.totalBytes / 1024 / 1024)}
                  comments={here}
                  sel={sel}
                  onTap={(hunk, index) => setSel(tap(sel, { path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}), hunk, index }))}
                  onOpen={open === null ? null : () => api.openFile(open, firstLine(f))}
                  composer={sel?.path === f.path ? <Composer t={t} file={f} sel={sel} text={draft} busy={busy} onText={setDraft} onAdd={() => add(f)} onCancel={() => setSel(null)} /> : null}
                  card={(c) => <CommentCard key={c.id} t={t} c={c} onSave={(body) => editComment(session.id, c.id, body).then((x) => setComments((cs) => cs.map((y) => (y.id === x.id ? x : y))), fail)} onDelete={() => deleteComment(session.id, c.id).then(() => setComments((cs) => cs.filter((y) => y.id !== c.id)), fail)} />}
                />
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

/** The first line a file's diff touches on the new side, for "open". */
function firstLine(f: DiffFile): number | undefined {
  for (const h of f.hunks) for (const l of h.lines) if (l.kind === "add" && l.new !== null) return l.new;
  return f.hunks[0]?.newStart || undefined;
}

function Head({ t, facts }: { t: T; facts: PanelProps["facts"] }) {
  if (!facts?.git) return null;
  return (
    <div className="dp-head">
      <span className="develop-branch"><Glyph name="branch" size={11} /> {facts.branch ?? t("develop.p.detached")}</span>
      {facts.upstream ? (
        <span className="dp-ab" title={t("develop.p.aheadBehind", { up: facts.upstream, a: facts.ahead ?? 0, b: facts.behind ?? 0 })}>
          ↑{facts.ahead ?? 0} ↓{facts.behind ?? 0} <span className="develop-quiet">{facts.upstream}</span>
        </span>
      ) : (
        <span className="develop-quiet">{t("develop.p.noUpstream")}</span>
      )}
      {facts.base ? <span className="develop-quiet" title={facts.baseNote ?? facts.base.sha}>{t("develop.p.base", { ref: facts.base.ref, sha: facts.base.sha.slice(0, 7) })}</span> : <span className="develop-quiet" title={facts.baseNote ?? ""}>{t("develop.p.noBase")}</span>}
    </div>
  );
}

function FileDiff({ id, t, file, limitMb, comments, sel, onTap, onOpen, composer, card }: { id: string; t: T; file: DiffFile; limitMb: number; comments: DevelopCommentView[]; sel: Selection | null; onTap: (hunk: number, index: number) => void; onOpen: (() => void) | null; composer: React.ReactNode; card: (c: DevelopCommentView) => React.ReactNode }) {
  const { at, elsewhere } = placeComments(file, comments);
  const range = sel?.path === file.path ? rangeOf(file, sel) : undefined;
  let omitted = "";
  if (file.omitted === "binary") omitted = t("changes.binary");
  else if (file.omitted === "large") omitted = file.additions !== null && file.deletions !== null ? t("changes.large", { n: file.additions + file.deletions }) : t("changes.largeBytes");
  else if (file.omitted === "budget") omitted = t("changes.budget", { mb: limitMb });
  else if (!file.hunks.length) omitted = t("changes.noHunks");
  return (
    <section className="chg-file dp-file" id={id}>
      <h3 className="chg-file-head">
        <span className={`chg-st ${file.status}`}>{STATUS_LETTER[file.status]}</span>
        <span className="chg-path">{file.path}</span>
        {file.oldPath && <span className="chg-quiet">{t("changes.renamedFrom", { path: file.oldPath })}</span>}
        {file.untracked && <span className="chg-tag">{t("changes.untracked")}</span>}
        {file.additions !== null && <span className="chg-counts"><span className="chg-plus">+{file.additions}</span> <span className="chg-minus">−{file.deletions ?? 0}</span></span>}
        {onOpen && <button type="button" className="btn2 sm ghost dp-open" onClick={onOpen}>{t("develop.p.openFile")}</button>}
      </h3>
      {elsewhere.length > 0 && (
        <div className="chg-elsewhere">
          <p className="chg-quiet">{t("changes.elsewhere")}</p>
          {elsewhere.map(card)}
        </div>
      )}
      {omitted && <p className="chg-quiet chg-omitted">{omitted}</p>}
      {file.hunks.map((h, hi) => (
        <div className="chg-hunk" key={hi}>
          <div className="chg-hunk-head">{h.header}</div>
          {h.lines.map((l, i) => {
            const on = selected(sel, file.path, hi, i);
            const cards = at.get(`${hi}:${i}`);
            return (
              <Fragment key={i}>
                <div className={`chg-row ${l.kind}${on ? " sel" : ""}`}>
                  <button type="button" className="chg-gutter" aria-pressed={on} aria-label={l.kind === "del" ? t("changes.commentOnOld", { n: l.old ?? "" }) : t("changes.commentOn", { n: l.new ?? "" })} onClick={() => onTap(hi, i)}>
                    <span className="chg-no">{l.old ?? ""}</span>
                    <span className="chg-no">{l.new ?? ""}</span>
                  </button>
                  <span className="chg-sign" aria-hidden="true">{SIGN[l.kind]}</span>
                  <code className="chg-code">{l.text || " "}{l.noEol && <span className="chg-noeol" title={t("changes.noEol")}>⊘</span>}</code>
                </div>
                {cards && <div className="chg-cards">{cards.map(card)}</div>}
                {range && sel?.hunk === hi && range.to === i && composer}
              </Fragment>
            );
          })}
        </div>
      ))}
    </section>
  );
}

function rangeLabel(t: T, side: "old" | "new", start: number, end: number): string {
  const one = start === end;
  if (side === "old") return one ? t("changes.oldLine", { start }) : t("changes.oldLineRange", { start, end });
  return one ? t("changes.line", { start }) : t("changes.lineRange", { start, end });
}

function Composer({ t, file, sel, text, busy, onText, onAdd, onCancel }: { t: T; file: DiffFile; sel: Selection | null; text: string; busy: boolean; onText: (s: string) => void; onAdd: () => void; onCancel: () => void }) {
  const r = sel && rangeOf(file, sel);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), [sel?.anchor, sel?.hunk]);
  if (!r) return null;
  const fieldId = `dpc-c-${file.path}`;
  return (
    <div className="chg-composer">
      <label className="chg-quiet" htmlFor={fieldId}>{rangeLabel(t, r.side, r.start, r.end)}</label>
      <textarea
        id={fieldId}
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
          if (e.key === "Escape") {
            e.stopPropagation();
            onCancel();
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

function CommentCard({ t, c, onSave, onDelete }: { t: T; c: DevelopCommentView; onSave: (body: string) => Promise<unknown>; onDelete: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(c.body);
  const where = rangeLabel(t, c.side, c.startLine, c.endLine);
  return (
    <div className={`chg-card ${c.state}`}>
      <div className="chg-card-head">
        <span className={`chg-state ${c.state}`}>{c.state === "sent" ? t("develop.p.commentSent") : t("changes.draft")}</span>
        <span className="chg-quiet">{where}</span>
        {!editing && (
          <span className="chg-card-actions">
            <button type="button" className="btn2 sm ghost" aria-label={`${t("changes.edit")} · ${where}`} onClick={() => (setText(c.body), setEditing(true))}>{t("changes.edit")}</button>
            <ConfirmButton className="btn2 sm ghost" label={t("changes.delete")} ask={t("changes.deleteAsk")} onConfirm={onDelete} />
          </span>
        )}
      </div>
      {editing ? (
        <>
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} aria-label={t("changes.edit")} />
          <div className="chg-actions">
            <button type="button" className="btn2 sm" onClick={() => setEditing(false)}>{t("changes.cancel")}</button>
            <button type="button" className="btn2 sm primary" disabled={!text.trim()} onClick={() => void onSave(text).then(() => setEditing(false))}>{t("changes.save")}</button>
          </div>
        </>
      ) : (
        <p className="chg-card-body">{c.body}</p>
      )}
    </div>
  );
}
