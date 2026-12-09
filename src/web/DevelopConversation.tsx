import { useEffect, useRef } from "react";
import { mdHtml } from "./chat-markdown.ts";
import { type ChatStep, historySteps, stepGroups } from "./chat-steps.ts";
import { NoticeStep, ToolGroup, WorkStep } from "./ChatToolRow.tsx";
import { ApprovalStep, QuestionStep } from "./ChatWork.tsx";
import type { HistoryMessage, SessionView } from "./develop-api.ts";
import { STATE_GLYPH } from "./develop-rules.ts";
import { useLang } from "./i18n.ts";
import { StatusGlyph } from "./OrdersBits.tsx";
import { type LiveRun, historyBeforeRun } from "./run-follow.ts";
import { Loading } from "./States.tsx";

/**
 * The Develop page's conversation (docs/develop.md#the-page): the session's transcript, the turn
 * that runs now, and how the last one ended. One component per turn (`PersonTurn`, `AgentTurn`,
 * `LiveTurn`) and one per step kind (`TextStep`, `ToolSteps`, `ApprovalView`, `NoticeStep`,
 * `SteerStep`), so a later part (a diff in an edit, a file link) changes one of them.
 */

export type Answer = (requestId: string, decision: "allow" | "deny", answers?: Record<string, string[]>) => Promise<string | null>;

function TextStep({ step }: { step: ChatStep }) {
  return step.text.trim() ? <div className={`md${step.state === "running" ? " live" : ""}`} dangerouslySetInnerHTML={{ __html: mdHtml(step.text) }} /> : null;
}

/** Tool calls in a row: folded into one group in history, each shown while the turn runs. */
function ToolSteps({ steps, folded }: { steps: ChatStep[]; folded: boolean }) {
  if (folded && steps.length > 1) return <ToolGroup steps={steps} folded />;
  return <div className="chat-tools">{steps.map((s) => <WorkStep key={s.id} step={s} />)}</div>;
}

/** An approval or a question, answered in place while the turn waits. */
function ApprovalView({ step, onAnswer }: { step: ChatStep; onAnswer?: Answer }) {
  const id = step.id.slice("approval:".length);
  if (step.questions) return <QuestionStep step={step} onAnswer={onAnswer ? (answers) => onAnswer(id, answers ? "allow" : "deny", answers ?? undefined) : undefined} />;
  return <ApprovalStep step={step} onAnswer={onAnswer ? (decision) => onAnswer(id, decision) : undefined} />;
}

function SteerStep({ step }: { step: ChatStep }) {
  const { t } = useLang();
  return <div className="chat-steer"><b>↳ {t("chat.steerYou")}</b> {step.text}</div>;
}

function Steps({ steps, folded, onAnswer }: { steps: ChatStep[]; folded: boolean; onAnswer?: Answer }) {
  return (
    <>
      {stepGroups(steps).map((s) =>
        Array.isArray(s) ? <ToolSteps key={s[0]!.id} steps={s} folded={folded} /> :
        s.kind === "text" ? <TextStep key={s.id} step={s} /> :
        s.kind === "approval" ? <ApprovalView key={s.id} step={s} onAnswer={onAnswer} /> :
        s.kind === "notice" ? <NoticeStep key={s.id} step={s} /> :
        s.kind === "steer" ? <SteerStep key={s.id} step={s} /> :
        null,
      )}
    </>
  );
}

function PersonTurn({ text }: { text: string }) {
  return <div className="msg user develop-person">{text}</div>;
}

function AgentTurn({ m }: { m: Extract<HistoryMessage, { role: "ai" }> }) {
  return (
    <div className="msg ai develop-agent">
      {m.steps?.length ? <Steps steps={historySteps(m.steps)} folded /> : <div className="md" dangerouslySetInnerHTML={{ __html: mdHtml(m.text) }} />}
    </div>
  );
}

function LiveTurn({ run, onAnswer, onStop, stopping }: { run: LiveRun; onAnswer: Answer; onStop: () => void; stopping: boolean }) {
  const { t } = useLang();
  const waits = run.steps.some((s) => s.kind === "approval" && s.state === "waiting");
  return (
    <>
      {run.message && <PersonTurn text={run.message} />}
      <div className="msg ai develop-agent">
        <Steps steps={run.steps} folded={false} onAnswer={onAnswer} />
        <div className="develop-live">
          <StatusGlyph kind={waits ? "needs" : "working"} />
          <span>{t(waits ? "develop.state.needs-you" : "develop.state.working")}</span>
          <button type="button" className="btn2 sm" disabled={stopping} onClick={onStop}>{t(stopping ? "chat.stopping" : "develop.stop")}</button>
        </div>
      </div>
    </>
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

export default function DevelopConversation({ session, messages, run, runError, queued, onAnswer, onStop, stopping }: {
  session: SessionView;
  /** The transcript; null while it is read. */
  messages: HistoryMessage[] | null;
  run: LiveRun;
  /** The newest run's error, when it failed. */
  runError: string | null;
  /** Messages waiting for the running turn to end. */
  queued: string[];
  onAnswer: Answer;
  onStop: () => void;
  stopping: boolean;
}) {
  const { t } = useLang();
  const box = useRef<HTMLDivElement>(null);
  const history = run.live ? historyBeforeRun(messages ?? [], run.message) : (messages ?? []);
  const size = history.length + run.steps.length + (run.steps.at(-1)?.text.length ?? 0);
  // Follow the bottom while the person is near it.
  const near = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (el && near.current) el.scrollTop = el.scrollHeight;
  }, [size, session.id]);
  return (
    <div className="develop-scroll" ref={box} onScroll={(e) => (near.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 80)}>
      <div className="develop-col">
        {session.missing && <p className="develop-err" role="alert">{t("develop.missing", { path: session.cwd })}</p>}
        {messages === null && session.sid && <Loading />}
        {!session.sid && !run.live && session.state !== "failed" && <p className="develop-quiet develop-first">{t("develop.first", { path: session.cwd })}</p>}
        {history.map((m, i) => (m.role === "user" ? <PersonTurn key={i} text={m.text} /> : <AgentTurn key={i} m={m} />))}
        {run.live && <LiveTurn run={run} onAnswer={onAnswer} onStop={onStop} stopping={stopping} />}
        {!run.live && <EndedTurn session={session} error={runError} />}
        {queued.map((q, i) => <div key={i} className="msg user develop-person queued"><small>{t("develop.queued")}</small>{q}</div>)}
      </div>
    </div>
  );
}
