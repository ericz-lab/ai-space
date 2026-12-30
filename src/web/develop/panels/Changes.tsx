import { useEffect, useRef, useState } from "react";
import { Glyph } from "../../Glyph.tsx";
import { CommentCard, Composer, FileDiff } from "../../ChangesParts.tsx";
import { type PanelProps, peekRequest, takeRequest } from "../DevelopPanels.tsx";
import { type Selection, STATUS_LETTER, rangeOf, splitPath, tap } from "../../changes-rules.ts";
import { LOCALE, useLang } from "../../i18n.ts";
import { type DevelopCommentView, type Scope, type SessionDiff, addComment, commentsMessage, commentsSent, deleteComment, editComment, loadComments, loadDiff } from "./api.ts";
import HandIn from "./HandIn.tsx";
import { inSession } from "./rules.ts";
import { stored } from "../../storage.ts";

/**
 * The Develop page's Changes tab (docs/develop.md#changes): the session's diff in one of three
 * scopes (uncommitted, against the base, one turn), its files with status and counts, each file's
 * hunks with both line numbers. A tap on a line number starts a comment, a second tap in the same
 * hunk takes the lines between; comments are drafts until "Send to the session" sends them all as
 * one message (a steer while a turn runs, the next turn otherwise). The header says the branch and
 * how far it is from its upstream; under it the work is handed in (HandIn.tsx).
 */

type T = ReturnType<typeof useLang>["t"];
type DiffFile = SessionDiff["files"][number];

const SCOPES: { id: Scope; label: "develop.p.scope.uncommitted" | "develop.p.scope.base" | "develop.p.scope.turn" }[] = [
  { id: "uncommitted", label: "develop.p.scope.uncommitted" },
  { id: "base", label: "develop.p.scope.base" },
  { id: "turn", label: "develop.p.scope.turn" },
];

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
  // Side by side (Orca's split diff), kept in this browser.
  const [split, setSplit] = useState(() => stored.get(SPLIT_KEY) === "1");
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
      <HandIn session={session} facts={facts} reloadFacts={reloadFacts} onMoved={load} />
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
        <button type="button" className={`dp-scope dp-split${split ? " on" : ""}`} aria-pressed={split} title={t("develop.p.splitHint")} onClick={() => (setSplit(!split), stored.set(SPLIT_KEY, split ? "0" : "1"))}>
          {t("develop.p.split")}
        </button>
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
                  className="dp-file"
                  split={split}
                  t={t}
                  file={f}
                  limitMb={Math.round(diff.limits.totalBytes / 1024 / 1024)}
                  comments={here}
                  sel={sel}
                  onTap={(hunk, index) => setSel(tap(sel, { path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}), hunk, index }))}
                  action={open === null ? null : <button type="button" className="btn2 sm ghost dp-open" onClick={() => api.openFile(open, firstLine(f))}>{t("develop.p.openFile")}</button>}
                  composer={sel?.path === f.path ? <Composer t={t} idPrefix="dpc-c-" file={f} sel={sel} text={draft} busy={busy} onText={setDraft} onAdd={() => add(f)} onCancel={() => setSel(null)} /> : null}
                  card={(c) => (
                    <CommentCard
                      key={c.id}
                      t={t}
                      c={c}
                      stateLabel={c.state === "sent" ? t("develop.p.commentSent") : t("changes.draft")}
                      onSave={(body) => editComment(session.id, c.id, body).then((x) => setComments((cs) => cs.map((y) => (y.id === x.id ? x : y))))}
                      onDelete={() => deleteComment(session.id, c.id).then(() => setComments((cs) => cs.filter((y) => y.id !== c.id)))}
                      onError={fail}
                    />
                  )}
                />
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

const SPLIT_KEY = "space.develop.diffSplit";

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
