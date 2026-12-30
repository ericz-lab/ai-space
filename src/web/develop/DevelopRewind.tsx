import { useEffect, useState } from "react";
import type { SessionView } from "./develop-api.ts";
import { type FileAction, type MissedSnapshot, type RestorePoint, type RewindDone, type RewindPreview, type RewindRecord, type RewindState, type RewindWhat, choices, defaultChoice, doRewind, loadRewind, previewRewind, restorePoint } from "./develop-rewind-api.ts";
import type { DevTurn } from "./develop-turns.ts";
import { PlusMinus } from "./transcript/Row.tsx";
import { LOCALE } from "../messages.ts";
import { useLang } from "../i18n.ts";
import type { Key } from "../messages.ts";
import { Loading } from "../States.tsx";
import { Dialog } from "../Window.tsx";

/**
 * Checkpoints and rewind on the Develop page (docs/develop.md#checkpoints-and-rewind): the "Rewind to
 * here" dialog of a message of the person's (files, conversation or both, each disabled with its
 * reason; the preview from the Server's plan), the "Rewound — Undo" strip above the box, the marker in
 * the transcript, and Restore points (every snapshot and undo point of the session, each restorable
 * through the same guarded path).
 */

const ACTION_KEY: Record<FileAction, Key> = { change: "develop.rw.change", remove: "develop.rw.remove", restore: "develop.rw.restore" };
const WHAT_KEY: Record<RewindWhat, Key> = { files: "develop.rw.files", conversation: "develop.rw.conversation", both: "develop.rw.both" };
const DONE_KEY: Record<RewindRecord["what"], Key> = { files: "develop.rw.didFiles", conversation: "develop.rw.didConversation", both: "develop.rw.didBoth", restore: "develop.rw.didRestore", undo: "develop.rw.didRestore" };

/** The session's restore points and rewinds, read again when a turn starts or ends and after each change. */
export function useRewindState(session: SessionView | null): { state: RewindState | null; reload: () => void } {
  const [state, setState] = useState<RewindState | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!session) return setState(null);
    let live = true;
    loadRewind(session.id).then((s) => live && setState(s), () => live && setState(null));
    return () => void (live = false);
  }, [session?.id, session?.runId, session?.state, session?.sid, tick]);
  return { state, reload: () => setTick((n) => n + 1) };
}

/** The preview's files: counts first, then each path with what happens to it and its +/-. */
export function PlanView({ preview }: { preview: RewindPreview }) {
  const { t } = useLang();
  const p = preview.plan;
  if (!p) return null;
  const total = p.counts.change + p.counts.remove + p.counts.restore;
  if (!total) return <p className="develop-rw-note">{t(p.leftOut.length ? "develop.rw.sameBut" : "develop.rw.same")}</p>;
  return (
    <div className="develop-rw-plan">
      <p className="develop-rw-counts">
        {(["change", "remove", "restore"] as const).filter((a) => p.counts[a]).map((a) => <span key={a} className={`develop-rw-count ${a}`}>{t(`develop.rw.${a}N`, { n: p.counts[a] })}</span>)}
      </p>
      <ul className="develop-rw-files">
        {p.files.slice(0, 200).map((f) => (
          <li key={f.path} className={f.action}>
            <span className="develop-rw-act">{t(ACTION_KEY[f.action])}</span>
            <span className="develop-rw-path" title={f.path}>{f.path}</span>
            {f.mode && f.oldMode && f.mode !== f.oldMode && <span className="develop-rw-mode">{f.oldMode.slice(-3)}→{f.mode.slice(-3)}</span>}
            {f.additions !== null && f.deletions !== null && !f.binary && f.additions + f.deletions > 0 && <PlusMinus added={f.additions} removed={f.deletions} />}
          </li>
        ))}
      </ul>
      {p.files.length > 200 && <p className="develop-rw-note">{t("develop.rw.more", { n: p.files.length - 200 })}</p>}
    </div>
  );
}

/** What stays as it was, said before the button: commits, staged changes, ignored files. */
export function Keeps({ preview, what }: { preview: RewindPreview; what: RewindWhat | null }) {
  const { t } = useLang();
  const p = preview.plan;
  const files = what !== "conversation" && !!p;
  const large = (p?.leftOut ?? []).filter((f) => !f.gone);
  const gone = (p?.leftOut ?? []).filter((f) => f.gone);
  const named = (of: { path: string }[]) => ({ n: of.length, paths: of.slice(0, 3).map((f) => f.path).join(", ") + (of.length > 3 ? ", …" : "") });
  return (
    <ul className="develop-rw-keeps">
      {files && p.commitsAfter > 0 && <li>{t(p.commitsAfter === 1 ? "develop.rw.commits1" : "develop.rw.commits", { n: p.commitsAfter })}</li>}
      {files && p.staged.length > 0 && <li>{t("develop.rw.staged", { n: p.staged.length, paths: p.staged.slice(0, 3).join(", ") })}</li>}
      {files && large.length > 0 && <li className="develop-rw-large">{t("develop.rw.large", named(large))}</li>}
      {files && gone.length > 0 && <li className="develop-rw-large">{t("develop.rw.largeGone", named(gone))}</li>}
      {files && <li>{t("develop.rw.ignored")}</li>}
      {files && p.prefix && <li>{t("develop.rw.inside", { dir: p.prefix })}</li>}
      {what !== "files" && preview.conversation.ok && <li>{t(preview.conversation.how === "new" ? "develop.rw.convNew" : "develop.rw.convFork")}</li>}
      <li>{t("develop.rw.undoable")}</li>
    </ul>
  );
}

/** "Rewind to here" on a message of the person's: pick files, conversation or both; see what changes; rewind. */
export function RewindDialog({ session, turn, onClose, onDone }: { session: SessionView; turn: DevTurn; onClose: () => void; onDone: (d: RewindDone) => void }) {
  const { t } = useLang();
  const [preview, setPreview] = useState<RewindPreview | null>(null);
  const [what, setWhat] = useState<RewindWhat | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!turn.uuid) return;
    previewRewind(session.id, { turn: turn.uuid }).then((d) => (setPreview(d.preview), setWhat(defaultChoice(d.preview))), (e: Error) => setErr(e.message));
  }, [session.id, turn.uuid]);
  const go = () => {
    if (!what || !turn.uuid) return;
    setBusy(true);
    setErr("");
    doRewind(session.id, turn.uuid, what, what !== "conversation" ? preview?.plan?.now : undefined).then(onDone, (e: Error) => (setBusy(false), setErr(e.message)));
  };
  const options = preview ? choices(preview) : [];
  return (
    <Dialog kind="form" title={t("develop.rw.title")} subtitle={<span className="develop-rw-quote">“{(turn.person ?? "").slice(0, 120)}”</span>} onCancel={onClose} busy={busy} className="develop-rw-dialog">
      {!preview && !err && <Loading />}
      {preview && (
        <>
          <fieldset className="develop-rw-choice">
            <legend>{t("develop.rw.what")}</legend>
            {options.map((o) => (
              <label key={o.what} className={o.ok ? "" : "off"}>
                <input type="radio" name="develop-rw-what" value={o.what} checked={what === o.what} disabled={!o.ok || busy} onChange={() => setWhat(o.what)} />
                <span>
                  {t(WHAT_KEY[o.what])}
                  {!o.ok && <small className="develop-rw-why">{o.why}</small>}
                </span>
              </label>
            ))}
          </fieldset>
          {what !== "conversation" && preview.files.ok && <PlanView preview={preview} />}
          {!preview.files.ok && preview.files.reason === "not-git" && <p className="develop-rw-note">{t("develop.rw.notGit")}</p>}
          {what && <Keeps preview={preview} what={what} />}
        </>
      )}
      {err && <p className="develop-err" role="alert">{err}</p>}
      <div className="actions">
        <button type="button" className="btn2" data-cancel="" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="button" className="btn2 primary" disabled={!what || busy} onClick={go}>{t(busy ? "develop.rw.going" : "develop.rw.go")}</button>
      </div>
    </Dialog>
  );
}

/** The strip above the box after a rewind, until the next turn starts: Undo puts everything back. */
export function RewindStrip({ record, onUndo, busy }: { record: RewindRecord; onUndo: () => void; busy: boolean }) {
  const { t } = useLang();
  return (
    <div className="develop-rw-strip" role="status">
      <span className="develop-rw-strip-text">
        {t("develop.rw.rewound")}
        <small>{t(DONE_KEY[record.what])}{record.exact ? "" : ` · ${t("develop.rw.notExact")}`}</small>
      </span>
      <button type="button" className="btn2 sm" disabled={busy} onClick={onUndo}>{t(busy ? "develop.rw.undoing" : "develop.rw.undo")}</button>
    </div>
  );
}

/** The marker in the transcript: before the turn it went back to, or where the conversation goes on. */
export function RewindMarker({ record, here }: { record: RewindRecord; /** Drawn above the turn it went back to (else where the conversation goes on). */ here: boolean }) {
  const { t, lang } = useLang();
  const when = new Date(record.at).toLocaleString(LOCALE[lang], { dateStyle: "short", timeStyle: "short" });
  const text = record.turnText.length > 60 ? `${record.turnText.slice(0, 60)}…` : record.turnText;
  return (
    <div className="develop-rw-marker" role="note">
      <span>{record.what === "restore" ? t("develop.rw.markerRestore", { point: record.point ?? "" }) : here ? t("develop.rw.marker") : t("develop.rw.markerAt", { text })}</span>
      <small>
        {t(DONE_KEY[record.what])} · {when}
        {record.undoneAt ? ` · ${t("develop.rw.undone")}` : ""}
      </small>
    </div>
  );
}

/** A turn that started without a snapshot of its files, said above it. */
export function MissedNote({ missed }: { missed: MissedSnapshot }) {
  const { t } = useLang();
  return <p className="develop-rw-note" role="note">{t(missed.why === "late" ? "develop.rw.missedLate" : "develop.rw.missedFailed")}</p>;
}

/**
 * Where the transcript draws each of those: above the first turn that started after it, else at the
 * end. One whose turn a rewind of the conversation took away is not drawn: the next turn there is another.
 */
export function placeMissed(turns: Pick<DevTurn, "id" | "startedAt">[], missed: MissedSnapshot[] | undefined, rewinds: Pick<RewindRecord, "at" | "conversation">[] = []): Map<string, MissedSnapshot> {
  const out = new Map<string, MissedSnapshot>();
  for (const m of missed ?? []) {
    const turn = turns.find((x) => x.startedAt !== undefined && x.startedAt >= m.at);
    if (!rewinds.some((r) => r.conversation && r.at > m.at && (turn?.startedAt ?? Infinity) > r.at)) out.set(turn?.id ?? "end", m);
  }
  return out;
}

/**
 * Where the transcript draws each rewind (the newest 10): before the turn it went back to when that
 * turn is still shown (by its message's id), else before the first turn that started after it (a
 * rewound conversation goes on there), else at the end. Keys are turn ids, `end` for the end.
 */
export function placeMarkers(turns: Pick<DevTurn, "id" | "uuid" | "startedAt">[], rewinds: RewindRecord[] | undefined): Map<string, RewindRecord[]> {
  const out = new Map<string, RewindRecord[]>();
  for (const r of [...(rewinds ?? [])].slice(0, 10).reverse()) {
    const at = (r.turnUuid && turns.find((x) => x.uuid === r.turnUuid)) || turns.find((x) => x.startedAt !== undefined && x.startedAt > r.at);
    const key = at ? at.id : "end";
    out.set(key, [...(out.get(key) ?? []), r]);
  }
  return out;
}

/** Restore points: every snapshot and undo point of the session, newest first, each restorable after its preview. */
export function RestorePoints({ session, onClose, onDone }: { session: SessionView; onClose: () => void; onDone: (d: RewindDone) => void }) {
  const { t, lang } = useLang();
  const [state, setState] = useState<RewindState | null>(null);
  const [picked, setPicked] = useState<RestorePoint | null>(null);
  const [preview, setPreview] = useState<RewindPreview | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    loadRewind(session.id).then(setState, (e: Error) => setErr(e.message));
  }, [session.id]);
  useEffect(() => {
    setPreview(null);
    setErr("");
    if (!picked) return;
    // A slower answer for a point left meanwhile must not be shown, or restored with, under this one.
    let gone = false;
    previewRewind(session.id, { point: picked.id }).then((d) => !gone && setPreview(d.preview), (e: Error) => !gone && setErr(e.message));
    return () => {
      gone = true;
    };
  }, [picked?.id]);
  const when = (at: string) => new Date(at).toLocaleString(LOCALE[lang], { dateStyle: "short", timeStyle: "medium" });
  const label = (p: RestorePoint) => (p.kind === "turn" ? t("develop.rw.pointTurn", { n: p.n }) : t("develop.rw.pointUndo", { n: p.n }));
  const go = () => {
    if (!picked) return;
    setBusy(true);
    restorePoint(session.id, picked.id, preview?.plan?.now).then(onDone, (e: Error) => (setBusy(false), setErr(e.message)));
  };
  return (
    <Dialog kind="form" title={t("develop.rw.points")} subtitle={t("develop.rw.pointsHint")} onCancel={onClose} busy={busy} className="develop-rw-dialog">
      {!state && !err && <Loading />}
      {state && !state.git && <p className="develop-rw-note">{t("develop.rw.notGit")}</p>}
      {state?.git && !state.points.length && <p className="develop-rw-note">{t("develop.rw.noPoints")}</p>}
      {state && !picked && state.points.length > 0 && (
        <ul className="develop-rw-points">
          {state.points.map((p) => (
            <li key={p.id}>
              <button type="button" className="develop-rw-point" onClick={() => setPicked(p)}>
                <strong>{label(p)}</strong>
                <span>{when(p.at)}</span>
                <small>{p.kind === "turn" ? t("develop.rw.beforeTurn") : p.trigger ?? ""}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
      {picked && (
        <>
          <p className="develop-rw-picked">
            <strong>{label(picked)}</strong> · {when(picked.at)}
          </p>
          {!preview && !err && <Loading />}
          {preview && !preview.files.ok && <p className="develop-err" role="alert">{preview.files.message}</p>}
          {preview?.files.ok && <PlanView preview={preview} />}
          {preview?.files.ok && <Keeps preview={preview} what="files" />}
        </>
      )}
      {err && <p className="develop-err" role="alert">{err}</p>}
      <div className="actions">
        {picked ? (
          <>
            <button type="button" className="btn2" disabled={busy} onClick={() => setPicked(null)}>{t("develop.rw.back")}</button>
            <button type="button" className="btn2 primary" disabled={!preview?.files.ok || busy} onClick={go}>{t(busy ? "develop.rw.going" : "develop.rw.restoreGo")}</button>
          </>
        ) : (
          <button type="button" className="btn2" data-cancel="" onClick={onClose}>{t("common.close")}</button>
        )}
      </div>
    </Dialog>
  );
}
