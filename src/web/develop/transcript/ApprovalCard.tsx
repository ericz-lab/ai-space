import { useState } from "react";
import { AskedText } from "../../AskedText.tsx";
import { Glyph } from "../../Glyph.tsx";
import type { ApprovalScope } from "../../../space/runtimes/types.ts";
import type { ChatStep } from "../../../space/agents/steps.ts";
import { QuestionStep } from "../../ChatWork.tsx";
import type { DevStep, DevTurn } from "../develop-turns.ts";
import { waitingFor } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";
import { scrollBehavior } from "../../motion.ts";

type Approval = Extract<DevStep, { kind: "approval" }>;

/** Answer a request: `scope: "session"` allows for the rest of the session, `"always"` from now on (only when the request offered it). */
export type Answer = (requestId: string, decision: "allow" | "deny", answers?: Record<string, string[]>, scope?: ApprovalScope) => Promise<string | null>;

/** The DOM id of a request's card, for the strip above the message box to scroll to. */
export const askId = (requestId: string) => `develop-ask-${requestId.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/**
 * An approval the turn waits on, in place: what the agent wants to do and why, then Allow, "Allow
 * for this session" (only when the runtime's request offers that scope: Claude Code's suggested
 * rules, Codex's session approval), "Always allow" (ai-space's own question: docs/permissions.md#asking) and Deny. A question is the chat's question card.
 */
export default function ApprovalCard({ step, onAnswer }: { step: Approval; onAnswer?: Answer }) {
  const { t, lang } = useLang();
  const said = lang === "zh" && step.zh ? step.zh : step;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  if (step.questions?.length) {
    const asChat: ChatStep = { id: `approval:${step.id}`, kind: "approval", name: step.name, text: step.title, output: step.detail, state: step.state, questions: step.questions, ...(step.answers ? { answers: step.answers } : {}) };
    return (
      <div id={askId(step.id)}>
        <QuestionStep step={asChat} onAnswer={onAnswer ? (answers) => onAnswer(step.id, answers ? "allow" : "deny", answers ?? undefined) : undefined} />
      </div>
    );
  }
  const reply = async (decision: "allow" | "deny", scope?: ApprovalScope) => {
    setSending(true);
    setError("");
    const failed = await onAnswer!(step.id, decision, undefined, scope);
    setSending(false);
    if (failed) setError(failed);
  };
  const waiting = step.state === "waiting" && !!onAnswer;
  return (
    <section id={askId(step.id)} className={`chat-work chat-approval develop-approval ${step.state}`} aria-label={step.name}>
      <div className="chat-work-head">
        <span className="chat-work-icon" aria-hidden="true"><Glyph name="shield" /></span>
        <strong>{step.name}</strong>
        <span className="chat-work-state">{t(`chat.step.${step.state}`)}</span>
      </div>
      {said.title && <AskedText className="chat-work-input" text={said.title} />}
      {step.body && <AskedText text={step.body} />}
      {said.detail && <p className="chat-approval-why">{said.detail}</p>}
      {waiting && (
        <div className="chat-approval-actions">
          <button type="button" className="btn2 sm" disabled={sending} onClick={() => void reply("deny")}>{t("chat.approval.deny")}</button>
          {step.scopes.includes("session") && (
            <button type="button" className="btn2 sm" disabled={sending} onClick={() => void reply("allow", "session")}>{t("develop.t.allowSession")}</button>
          )}
          {step.scopes.includes("always") && (
            <button type="button" className="btn2 sm" disabled={sending} onClick={() => void reply("allow", "always")}>{t("perms.always")}</button>
          )}
          <button type="button" className="btn2 sm primary" disabled={sending} onClick={() => void reply("allow")}>{t("chat.approval.allow")}</button>
        </div>
      )}
      {error && <small className="form-err" role="alert">{error}</small>}
    </section>
  );
}

/**
 * "Waiting for you: <what>" above the message box while a turn waits on an approval or a question
 * (the shell mounts it); a click scrolls to the card and puts the focus on its first button.
 */
export function DevelopWaitingStrip({ live }: { live: DevTurn | null }) {
  const { t } = useLang();
  const asks = waitingFor(live);
  const first = asks[0];
  if (!first) return null;
  const what = first.questions?.length ? first.questions[0]!.question : `${first.name}: ${first.title.split("\n")[0]}`;
  const jump = () => {
    const card = document.getElementById(askId(first.id));
    card?.scrollIntoView({ block: "center", behavior: scrollBehavior() });
    card?.querySelector<HTMLElement>("button:not(:disabled), textarea, input")?.focus({ preventScroll: true });
  };
  return (
    <button type="button" className="develop-waiting" onClick={jump}>
      <span className="develop-waiting-dot" aria-hidden="true" />
      <span className="develop-waiting-text">{t("develop.t.waiting", { what })}</span>
      {asks.length > 1 && <span className="develop-waiting-more">{t("develop.t.waitingMore", { n: asks.length - 1 })}</span>}
      <Glyph name="down" size={13} />
    </button>
  );
}
