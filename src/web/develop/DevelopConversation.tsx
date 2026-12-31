import { Fragment, memo, useCallback, useEffect, useMemo, useRef } from "react";
import type { SessionView } from "./develop-api.ts";
import { STATE_GLYPH } from "./develop-rules.ts";
import type { DevTurn } from "./develop-turns.ts";
import type { Answer } from "./transcript/ApprovalCard.tsx";
import { sentImageURL } from "../chat-images.ts";
import { developerBase } from "./develop-api.ts";
import { TranscriptContext, noop, type TranscriptActions } from "./transcript/context.ts";
import type { Transcript } from "./transcript/live.ts";
import { AgentTurn, PersonMessage, useNow, useSummary } from "./transcript/Turn.tsx";
import { useLang } from "../i18n.ts";
import { longWords } from "../shell/failure-words.ts";
import { StatusGlyph } from "../OrdersBits.tsx";
// Rewind (docs/develop.md#checkpoints-and-rewind)
import type { MissedSnapshot, RewindRecord } from "./develop-rewind-api.ts";
import { MissedNote, RewindMarker, placeMarkers, placeMissed } from "./DevelopRewind.tsx";
import { Loading } from "../States.tsx";
import { CliMark } from "./panels/CliMark.tsx";
import { type Stretch, placeStretches } from "./panels/cli-rules.ts";

/**
 * The Develop page's conversation (docs/develop.md#transcript): the session's turns, each the
 * person's message and the agent's work folded under a summary line once it ended; the running turn
 * with its last steps, approvals and questions answered in place, and Stop; how the last turn ended
 * when it failed. The pieces are in `transcript/`: a renderer per tool, the turn, the
 * approval card, and what the shell mounts above the message box (`DevelopWaitingStrip`,
 * `DevelopTodoBar`).
 */

export type { Answer };

function LiveStatus({ turn, onStop, stopping }: { turn: DevTurn; onStop: () => void; stopping: boolean }) {
  const { t } = useLang();
  const waits = turn.steps.some((s) => s.kind === "approval" && s.state === "waiting");
  const summary = useSummary(turn, useNow(true));
  return (
    <div className="develop-live">
      <StatusGlyph kind={waits ? "needs" : "working"} />
      <span className="develop-live-text">{waits ? t("develop.state.needs-you") : summary}</span>
      <button type="button" className="btn2 sm" disabled={stopping} onClick={onStop}>{t(stopping ? "chat.stopping" : "develop.stop")}</button>
    </div>
  );
}

/** How the last turn ended, when it did not end well: the run's own error. */
function EndedTurn({ session, error }: { session: SessionView; error: string | null }) {
  const { t } = useLang();
  if (session.state !== "failed") return null;
  const long = error ? longWords(error) : undefined;
  return (
    <div className="develop-failed" role="alert">
      <StatusGlyph kind={STATE_GLYPH.failed} />
      <div>
        <p>{t("develop.failed")}{long && ` ${t(long)}`}</p>
        {error && <pre className="develop-failed-why">{error}</pre>}
      </div>
    </div>
  );
}

/** Memoised: a turn of the history keeps its identity while another one runs, so a word that comes draws only that one. */
const TurnView = memo(function TurnView({ turn, onAnswer, onFork, last, onRewind }: { turn: DevTurn; onAnswer?: Answer; onFork?: () => void; last: boolean; onRewind?: (turn: DevTurn) => void }) {
  const { t } = useLang();
  // Rewind: "Rewind to here" on a message of the person's that the record names.
  const rewind = onRewind && turn.uuid ? <button type="button" className="develop-copy" title={t("develop.rw.hereHint")} onClick={() => onRewind(turn)}>{t("develop.rw.here")}</button> : null;
  return (
    <>
      {turn.person !== null && <PersonMessage text={turn.person} images={turn.images} extra={rewind} />}
      <AgentTurn turn={turn} onAnswer={onAnswer} onFork={onFork} last={last} />
    </>
  );
});

const NO_STRETCHES: Stretch[] = [];

export default function DevelopConversation({ session, transcript, runError, onAnswer, onStop, stopping, onOpenFile = noop, onReview = noop, onFork, cliStretches = NO_STRETCHES, rewinds, missed, onRewind }: {
  session: SessionView;
  transcript: Transcript;
  /** The newest run's error, when it failed. */
  runError: string | null;
  onAnswer: Answer;
  onStop: () => void;
  stopping: boolean;
  /** Open a file of the session in the Files panel (no-op until the shell has one). */
  onOpenFile?: (path: string, line?: number) => void;
  /** Open the Changes panel at a turn (`turn:<n>`); no-op until the shell has one. */
  onReview?: (turnId: string) => void;
  /** A new session on a copy of this conversation (fork from here); absent: not offered. */
  onFork?: () => void;
  /** Chat or CLI: the stretches spent in the CLI, marked where they fall among the turns. */
  cliStretches?: Stretch[];
  /** Rewind: the session's rewinds (markers), and "Rewind to here" on a message (absent: not offered, as while a turn runs). */
  rewinds?: RewindRecord[];
  /** Its turns that started without a snapshot of the files. */
  missed?: MissedSnapshot[];
  onRewind?: (turn: DevTurn) => void;
}) {
  const { t } = useLang();
  const box = useRef<HTMLDivElement>(null);
  const { history, live } = transcript;
  const turns = history ?? [];
  // The page's handlers are new on every render; what the turns get stays the same and calls the newest.
  const handlers = useRef({ onOpenFile, onReview, onFork, onRewind });
  handlers.current = { onOpenFile, onReview, onFork, onRewind };
  const sid = session.sid ?? session.forkOf;
  const actions = useMemo<TranscriptActions>(() => ({ cwd: session.cwd, onOpenFile: (path, line) => handlers.current.onOpenFile(path, line), onReview: (turnId) => handlers.current.onReview(turnId), ...(sid ? { sentImage: (id) => sentImageURL(developerBase, sid, id) } : {}) }), [session.cwd, sid]);
  const fork = useCallback(() => handlers.current.onFork?.(), []);
  const rewind = useCallback((turn: DevTurn) => handlers.current.onRewind?.(turn), []);
  const lastSteps = live?.steps ?? [];
  const lastStep = lastSteps.at(-1);
  const size = turns.length + lastSteps.length + (lastStep?.kind === "text" ? lastStep.text.length : 0);
  // Follow the bottom while the person is near it.
  const near = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (el && near.current) el.scrollTop = el.scrollHeight;
  }, [size, session.id]);
  const lastReply = live ? -1 : turns.findLastIndex((x) => x.steps.some((s) => s.kind === "text"));
  const marks = useMemo(() => placeStretches(turns, cliStretches), [turns, cliStretches]);
  const markers = useMemo(() => placeMarkers(turns, rewinds), [turns, rewinds]);
  const bare = useMemo(() => placeMissed(turns, missed, rewinds), [turns, missed, rewinds]);
  return (
    <TranscriptContext.Provider value={actions}>
      <div className="develop-scroll" ref={box} onScroll={(e) => (near.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 80)}>
        <div className="develop-col">
          {session.missing && <p className="develop-err" role="alert">{t("develop.missing", { path: session.cwd })}</p>}
          {history === null && (session.sid || session.forkOf) && <Loading />}
          {!session.sid && !session.forkOf && !live && session.state !== "failed" && <p className="develop-quiet develop-first">{t("develop.first", { path: session.cwd })}</p>}
          {turns.map((turn, i) => (
            <Fragment key={turn.id}>
              {marks.before.get(i)?.map((m) => <CliMark key={m.from} stretch={m} />)}
              {markers.get(turn.id)?.map((r) => <RewindMarker key={r.id} record={r} here={r.turnUuid === turn.uuid} />)}
              {bare.has(turn.id) && <MissedNote missed={bare.get(turn.id)!} />}
              <TurnView turn={turn} last={i === lastReply && !session.forkOf} {...(session.sid && onFork ? { onFork: fork } : {})} {...(!live && onRewind ? { onRewind: rewind } : {})} />
            </Fragment>
          ))}
          {marks.after.map((m) => <CliMark key={m.from} stretch={m} />)}
          {markers.get("end")?.map((r) => <RewindMarker key={r.id} record={r} here={false} />)}
          {session.forkOf && !session.sid && !live && !(rewinds?.[0]?.open && rewinds[0].what !== "files") && <p className="develop-forked" role="note">{t("develop.t.forked")}</p>}
          {bare.has("end") && <MissedNote missed={bare.get("end")!} />}
          {live && (
            <>
              <TurnView turn={live} onAnswer={onAnswer} last={false} />
              <LiveStatus turn={live} onStop={onStop} stopping={stopping} />
            </>
          )}
          {!live && <EndedTurn session={session} error={runError} />}
        </div>
      </div>
    </TranscriptContext.Provider>
  );
}
