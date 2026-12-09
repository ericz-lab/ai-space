import { Fragment, useEffect, useMemo, useRef } from "react";
import type { SessionView } from "./develop-api.ts";
import { STATE_GLYPH } from "./develop-rules.ts";
import type { DevTurn } from "./develop-turns.ts";
import type { Answer } from "./develop-transcript/ApprovalCard.tsx";
import { TranscriptContext, noop, type TranscriptActions } from "./develop-transcript/context.ts";
import type { Transcript } from "./develop-transcript/live.ts";
import { AgentTurn, PersonMessage, useNow, useSummary } from "./develop-transcript/Turn.tsx";
import { useLang } from "./i18n.ts";
import { StatusGlyph } from "./OrdersBits.tsx";
import { Loading } from "./States.tsx";
import { CliMark } from "./develop-panels/CliMark.tsx";
import { type Stretch, placeStretches } from "./develop-panels/cli-rules.ts";

/**
 * The Develop page's conversation (docs/develop.md#transcript): the session's turns, each the
 * person's message and the agent's work folded under a summary line once it ended; the running turn
 * with its last steps, approvals and questions answered in place, and Stop; how the last turn ended
 * when it failed. The pieces are in `develop-transcript/`: a renderer per tool, the turn, the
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
  return (
    <div className="develop-failed" role="alert">
      <StatusGlyph kind={STATE_GLYPH.failed} />
      <div>
        <p>{t("develop.failed")}</p>
        {error && <pre className="develop-failed-why">{error}</pre>}
      </div>
    </div>
  );
}

function TurnView({ turn, onAnswer, onFork, last }: { turn: DevTurn; onAnswer?: Answer; onFork?: () => void; last: boolean }) {
  return (
    <>
      {turn.person !== null && <PersonMessage text={turn.person} />}
      <AgentTurn turn={turn} onAnswer={onAnswer} onFork={onFork} last={last} />
    </>
  );
}

const NO_STRETCHES: Stretch[] = [];

export default function DevelopConversation({ session, transcript, runError, queued, onAnswer, onStop, stopping, onOpenFile = noop, onReview = noop, onFork, cliStretches = NO_STRETCHES }: {
  session: SessionView;
  transcript: Transcript;
  /** The newest run's error, when it failed. */
  runError: string | null;
  /** Messages waiting for the running turn to end. */
  queued: string[];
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
}) {
  const { t } = useLang();
  const box = useRef<HTMLDivElement>(null);
  const { history, live } = transcript;
  const turns = history ?? [];
  const actions = useMemo<TranscriptActions>(() => ({ cwd: session.cwd, onOpenFile, onReview }), [session.cwd, onOpenFile, onReview]);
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
              <TurnView turn={turn} last={i === lastReply && !session.forkOf} {...(session.sid ? { onFork } : {})} />
            </Fragment>
          ))}
          {marks.after.map((m) => <CliMark key={m.from} stretch={m} />)}
          {session.forkOf && !session.sid && !live && <p className="develop-forked" role="note">{t("develop.t.forked")}</p>}
          {live && (
            <>
              <TurnView turn={live} onAnswer={onAnswer} last={false} />
              <LiveStatus turn={live} onStop={onStop} stopping={stopping} />
            </>
          )}
          {!live && <EndedTurn session={session} error={runError} />}
          {queued.map((q, i) => <PersonMessage key={i} text={q} queued />)}
        </div>
      </div>
    </TranscriptContext.Provider>
  );
}
