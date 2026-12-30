import { useContext, useEffect, useState } from "react";
import { markOfIcon } from "../../space/agents/builtin-marks.ts";
import { type DelegationView, parseResultHeader } from "../../space/agents/delegation-view.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { APPROVAL_SCOPES } from "../../space/runtimes/types.ts";
import { type AppInfo, isImgIcon } from "../api.ts";
import { AskedText } from "../AskedText.tsx";
import { mdHtml } from "../chat-markdown.ts";
import type { ChatStep } from "../../space/agents/steps.ts";
import { DelegationStep, QuestionStep, delegateName, isEnded } from "../ChatWork.tsx";
import { type DevStep, waitingFor } from "../develop/develop-turns.ts";
import { sessionPath } from "../develop/develop-rules.ts";
import type { Answer } from "../develop/transcript/ApprovalCard.tsx";
import { TranscriptContext } from "../develop/transcript/context.ts";
import { Glyph } from "../Glyph.tsx";
import { type Key, localized, useLang } from "../i18n.ts";
import { monogram } from "../orders-rules.ts";
import { agentPath, postAnswer } from "../run-follow.ts";
import { useShell } from "./context.ts";
import { AgentGlyph } from "./entries.tsx";
import { TalkMenu } from "./TalkMenu.tsx";
import { agentOf, useAsking } from "./talk-live.ts";
import { talkTitle } from "./talk-title.ts";
import { askWords } from "./talk-turns.ts";

/** The things in a conversation that stand on their own: a question for the person, a child, an app to open. */

/** An agent: a circle with its drawing when it is a built-in one, its picture, else its first letter. */
export function AgentMark({ icon, name, size = 24 }: { icon?: string; name: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  const mark = markOfIcon(icon);
  useEffect(() => setBroken(false), [icon]);
  return (
    <span className="tk-mark" style={{ width: size, height: size, fontSize: Math.round(size * 0.46) }} aria-hidden="true">
      {mark ? <AgentGlyph name={mark} /> : isImgIcon(icon) && !broken ? <img src={icon} alt="" onError={() => setBroken(true)} /> : monogram(name)}
    </span>
  );
}

/** An app: a square with its icon. */
export function AppMark({ app, size = 24 }: { app: Pick<AppInfo, "icon" | "title">; size?: number }) {
  return (
    <span className="tk-mark app" style={{ width: size, height: size, fontSize: Math.round(size * 0.56) }} aria-hidden="true">
      {isImgIcon(app.icon) ? <img src={app.icon} alt="" /> : app.icon || monogram(app.title)}
    </span>
  );
}

type Approval = Extract<DevStep, { kind: "approval" }>;
const HEAD: Record<"run" | "change" | "open" | "use", Key> = { run: "talk.ask.run", change: "talk.ask.change", open: "talk.ask.open", use: "talk.ask.use" };

/** The DOM id of a waiting request, to bring it into view from elsewhere. */
export const askId = (id: string) => `tk-ask-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/**
 * What the agent waits for: a question with its choices, or something to allow. Two answers; how long
 * an "Allow" lasts is behind its arrow, and only the lengths the request offers.
 */
export function Ask({ step, onAnswer }: { step: Approval; onAnswer: Answer }) {
  const { t, lang } = useLang();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  if (step.questions?.length) {
    const asChat: ChatStep = { id: `approval:${step.id}`, kind: "approval", name: step.name, text: step.title, output: step.detail, state: step.state, questions: step.questions, ...(step.answers ? { answers: step.answers } : {}) };
    return <div id={askId(step.id)} className="tk-question"><QuestionStep step={asChat} onAnswer={(answers) => onAnswer(step.id, answers ? "allow" : "deny", answers ?? undefined)} /></div>;
  }
  const { cwd } = useContext(TranscriptContext);
  const asked = askWords(step, lang);
  const path = asked.head === "change" ? sessionPath(cwd, asked.what) : asked.what;
  // "Edit README.md" under the path of README.md says nothing more.
  const words = { ...asked, what: path, why: asked.head === "change" && asked.why.endsWith(path.split("/").at(-1) || "?") ? "" : asked.why };
  const head = words.head === "title" ? words.name : t(HEAD[words.head], { name: words.name });
  const reply = async (decision: "allow" | "deny", scope?: Parameters<Answer>[3]) => {
    setSending(true);
    setError("");
    const failed = await onAnswer(step.id, decision, undefined, scope);
    setSending(false);
    if (failed) setError(t("talk.answerFailed", { error: failed }));
  };
  const longer = APPROVAL_SCOPES.filter((s) => step.scopes.includes(s)).map((s) => ({ key: s, label: t(s === "session" ? "talk.allowSession" : "talk.allowAlways"), onPick: () => void reply("allow", s) }));
  return (
    <section id={askId(step.id)} className="tk-ask" aria-label={head}>
      <div className="tk-ask-words">
        <strong>{head}</strong>
        {words.what && <AskedText text={words.what} title={words.what !== step.title && step.title.length <= 300 ? step.title : undefined} />}
        {step.body && <AskedText className="tk-ask-body" text={step.body} />}
        {words.why && <p>{words.why}</p>}
        {error && <p className="tk-error" role="alert">{error}</p>}
      </div>
      <div className="tk-ask-answers">
        <button type="button" className="tk-pill" disabled={sending} onClick={() => void reply("deny")}>{t("talk.deny")}</button>
        <span className="tk-allow">
          <button type="button" className={`tk-pill ink${longer.length ? " split" : ""}`} disabled={sending} onClick={() => void reply("allow")}>{t("talk.allow")}</button>
          {longer.length > 0 && <TalkMenu label={t("talk.allowMore")} button={<Glyph name="chevron" size={12} weight={1.6} />} items={longer} align="end" buttonClass="tk-pill ink arrow" disabled={sending} />}
        </span>
      </div>
    </section>
  );
}

type ChildState = ConversationView["state"];
const DELEGATION_STATE: Record<DelegationView["state"], ChildState> = { running: "working", waiting: "needs-you", done: "idle", stopped: "idle", error: "failed", timeout: "failed", interrupted: "failed" };

/**
 * A child conversation, one block: who works on it and how it stands; a click opens it beside this
 * one, and one the list does not have unfolds here. What it asks is answered here, on its own run.
 */
export function Child({ parent, delegation: d, conversation }: { parent: ConversationView; delegation?: DelegationView; conversation?: ConversationView }) {
  const { t, lang } = useLang();
  const shell = useShell();
  const [more, setMore] = useState(false);
  const conv = conversation ?? (d ? shell.conversations.find((c) => c.machine === (d.to.machine || parent.machine) && ((!!d.to.session && c.sid === d.to.session) || (!!d.to.runId && c.runId === d.to.runId))) : undefined);
  const run = useAsking(conv);
  const asks = waitingFor(run.turn);
  const agent = conv ? agentOf(shell.agents, conv) : shell.agents.find((a) => `${a.app}/${a.name}` === d?.to.agent && (a.peer ?? "") === (d?.to.machine ?? ""));
  const name = agent ? localized(lang, agent).title : d ? delegateName(d) : (conv?.agent ?? "…");
  const state: ChildState = conv && !(d && isEnded(d)) ? conv.state : d ? DELEGATION_STATE[d.state] : (conv?.state ?? "working");
  const about = (state === "needs-you" && !asks.length && d?.asking[0]) || (conv && talkTitle(conv)) || t(`talk.child.${state}`);
  const answer: Answer = (id, decision, answers, scope) => (conv?.runId ? postAnswer(agentPath(conv.agent, conv.machine), conv.runId, id, decision, answers, scope) : Promise.resolve("HTTP 404"));
  return (
    <section className={`tk-child ${state}`} aria-label={name}>
      <div className="tk-child-head">
        <button type="button" className="tk-child-open" disabled={!conv} aria-label={t("talk.childOpen", { name })} onClick={() => conv && shell.openTab({ kind: "talk", id: conv.id })}>
          <AgentMark icon={agent?.avatar} name={name} size={32} />
          <span className="tk-child-words">
            <strong>{name}{(conv?.machine || d?.to.machine) && <small>{conv?.machine || d?.to.machine}</small>}</strong>
            <span title={conv?.title}>{about}</span>
          </span>
          {!asks.length && <StateMark state={state} />}
        </button>
        {d && !conv && <button type="button" className="tk-icon" aria-expanded={more} aria-label={t("talk.child.more")} title={t("talk.child.more")} onClick={() => setMore(!more)}><Glyph name="chevron" size={12} weight={1.6} /></button>}
      </div>
      {asks.map((step) => <Ask key={step.id} step={step} onAnswer={answer} />)}
      {more && d && !conv && <div className="tk-child-more"><DelegationStep delegation={d} /></div>}
    </section>
  );
}

/** A turning ring: working; amber: needs you; red: failed; blue: ended and not read; nothing: at rest. */
export function StateMark({ state }: { state: ChildState }) {
  const { t } = useLang();
  if (state === "idle") return null;
  return <span className={`tk-state ${state}`} role="img" aria-label={t(`talk.child.${state}`)} title={t(`talk.child.${state}`)} />;
}

/** What came back from another agent, folded to one line; it was given to the agent as a message. */
export function Result({ text }: { text: string }) {
  const { t, lang } = useLang();
  const { agents } = useShell();
  const head = parseResultHeader(text);
  const agent = agents.find((a) => a.app === "space" && a.name === head?.role && !a.peer);
  const name = agent ? localized(lang, agent).title : (head?.role ?? "");
  return (
    <details className="tk-result">
      <summary>{t("talk.resultOf", { name })}<Glyph name="chevron" size={11} /></summary>
      <div className="md" dangerouslySetInnerHTML={{ __html: mdHtml(text.trimStart().replace(/^〔[^〕]*〕\s*/, "")) }} />
    </details>
  );
}

/** The answers a reply ends with, the recommended one first; a press sends the words. Any other answer is written in the box. */
export function Choices({ choices, onChoose }: { choices: string[]; onChoose: (answer: string) => void }) {
  const { t } = useLang();
  return (
    <div className="tk-choices" role="group" aria-label={t("talk.choices")}>
      {choices.map((c, i) => <button key={c} type="button" className={`tk-pill${i ? "" : " ink"}`} onClick={() => onChoose(c)}>{c}</button>)}
    </div>
  );
}

/** The app a turn made or changed, one click from being beside the conversation. */
export function AppOffer({ app }: { app: AppInfo }) {
  const { t, lang } = useLang();
  const shell = useShell();
  const name = localized(lang, app).title;
  return (
    <button type="button" className="tk-offer" aria-label={t("talk.openApp", { name })} onClick={() => shell.openTab({ kind: "app", id: app.id })}>
      <AppMark app={{ icon: app.icon, title: name }} size={28} />
      <strong>{name}</strong>
      <span>{t("talk.openBeside")}</span>
    </button>
  );
}

/** What the app beside this conversation shows, above the box: it goes with the next message unless taken off. */
export function Looking({ what, onDrop }: { what: string; onDrop: () => void }) {
  const { t } = useLang();
  return (
    <p className="tk-looking" title={what}>
      <span>{t("talk.looking", { what })}</span>
      <button type="button" className="tk-icon" aria-label={t("talk.drop")} title={t("talk.drop")} onClick={onDrop}><Glyph name="close" size={10} weight={1.6} /></button>
    </p>
  );
}
