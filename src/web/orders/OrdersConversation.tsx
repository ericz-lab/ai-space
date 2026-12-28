import { Fragment, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { parseResultHeader, type DelegationView } from "../../space/agents/delegation-view.ts";
import { stripStatus } from "../../space/orders/status.ts";
import { mdHtml } from "../chat-markdown.ts";
import { historySteps, stepGroups } from "../chat-steps.ts";
import { NoticeStep, ToolGroup, WorkStep } from "../ChatToolRow.tsx";
import { Glyph } from "../Glyph.tsx";
import { IconButton } from "../Window.tsx";
import { Loading } from "../States.tsx";
import { DelegationResult, DelegationStep, RunSteps, SayFate, isEnded, useScrollToWaiting } from "../ChatWork.tsx";
import { type ModelChoice, sendJson } from "../api.ts";
import { type Key, useLang } from "../i18n.ts";
import { scrollBehavior } from "../motion.ts";
import { Avatar, LeadChip, StatusGlyph, useDelegateName } from "../OrdersBits.tsx";
import { SayBox } from "./OrdersComposer.tsx";
import { type ImportedTranscript, type Message, type OrderView, type TopicState, type TopicView, DIRECTOR_AGENT, TOPIC_GLYPH, elapsed, leadOf, liveWords, missingSays, nameIn, parseBrief, personWords, stepLine, steeredOrders, isInterruptMark } from "../orders-rules.ts";
import { dateTime, relTime } from "../format.ts";
import { type LiveRun, agentPath, historyBeforeRun, postAnswer } from "../run-follow.ts";
import { WorktreeChips } from "./OrdersWorktrees.tsx";
import { RaceBlocks } from "./OrdersRace.tsx";
import { IssueLink } from "./OrdersIssues.tsx";
import { GoalCheckNote, GoalStrip } from "./OrdersGoal.tsx";
import { parseGoalCheck } from "./orders-goal.ts";

/**
 * The Orders window's centre (docs/orders.md#the-page): one conversation under a title bar, its
 * message box pinned at the bottom. A topic: the lead's conversation (the Director's, or the member
 * the topic was given to), its running turn and the orders still waiting, with the composer
 * (OrdersComposer.tsx). A delegation: the delegate's own conversation, its running turn followed, with
 * a box that adds a line to the delegate's own run while it runs. New order: a centred hero with the
 * composer, the team as quick To chips and a few example orders. Data comes in as props; the window
 * fetches it.
 */

const STATE_KEY: Record<TopicState, Key> = { working: "orders.working", "needs-you": "orders.needsYou", done: "orders.done", failed: "orders.failed" };

/**
 * The models the message box offers (docs/orders.md#the-model-of-a-topic): the team route's options
 * for this Space, and the Director's setting a topic without a model of its own follows.
 */
export type ModelsView = { options: ModelChoice[]; director: { model: string | null; runtime: string | null } };

/** What the title bar does besides its title: Back where the centre replaced the list, the rail's switch where there is a rail. */
export type HeadActions = { onBack: () => void; rail?: { on: boolean; toggle: () => void } };

/** The centre's title bar. */
export function OrdersHead({ onBack, rail, backAlways, children }: HeadActions & { /** Back shows at every width (the settings page), not only where the centre replaced the list. */ backAlways?: boolean; children: ReactNode }) {
  const { t } = useLang();
  return (
    <div className="orders-main-head">
      <IconButton icon="back" label={t("common.back")} className={`orders-back${backAlways ? " always" : ""}`} onClick={onBack} />
      <div className="orders-main-title">{children}</div>
      {rail && <IconButton icon="rail" label={t("orders.info")} className="orders-rail-btn" pressed={rail.on} onClick={rail.toggle} />}
    </div>
  );
}

/**
 * The centre's scrolling body, its content in a centred reading column. It starts at the newest
 * content and stays there as content arrives while the person was at the bottom; scrolled up, a
 * "Jump to latest" button floats over the box and nothing moves under the person.
 */
export function OrdersScroll({ resetKey, colRef, children }: { resetKey: string; colRef?: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const { t } = useLang();
  const box = useRef<HTMLDivElement>(null);
  const own = useRef<HTMLDivElement>(null);
  const col = colRef ?? own;
  const atBottom = useRef(true);
  const [away, setAway] = useState(false);
  useEffect(() => {
    atBottom.current = true;
    setAway(false);
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [resetKey]);
  useEffect(() => {
    const el = box.current;
    const inner = col.current;
    if (!el || !inner) return;
    const onScroll = () => {
      atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      setAway(!atBottom.current);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const grown = new ResizeObserver(() => { if (atBottom.current) el.scrollTop = el.scrollHeight; });
    grown.observe(inner);
    return () => {
      el.removeEventListener("scroll", onScroll);
      grown.disconnect();
    };
  }, []);
  const jump = () => {
    const el = box.current;
    if (!el) return;
    atBottom.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: scrollBehavior() });
  };
  return (
    <div className="orders-scrollwrap">
      <div className="orders-scroll" ref={box}>
        <div className="orders-col" ref={col}>
          {children}
        </div>
      </div>
      {away && (
        <button type="button" className="orders-jump" onClick={jump}>
          <Glyph name="down" size={12} weight={1.6} /> {t("orders.jump")}
        </button>
      )}
    </div>
  );
}

/**
 * The person's words, right-aligned; with `from`, words given on someone's behalf (a delegation's
 * brief in the delegate's conversation), that someone named above them.
 */
const PersonBubble = ({ text, note, added, from, fate }: { text: string; note?: string; added?: boolean; from?: string; fate?: ReactNode }) => (
  <div className={`orders-msg person${from ? " from" : note ? (added ? " added" : " waiting") : ""}`}>
    {from && <small>{from}</small>}
    {text}
    {note && <small>{note}{fate}</small>}
  </div>
);

/** A message the lead was given: a delivered result, a goal's round (docs/orders.md#goals), or the person's words. */
function GivenMessage({ text }: { text: string }) {
  if (parseResultHeader(text)) return <div className="msg ai orders-ai"><DelegationResult text={text} /></div>;
  const goal = parseGoalCheck(text);
  return goal ? <GoalCheckNote {...goal} /> : <PersonBubble text={personWords(text)} />;
}

/** A restored message of the lead's conversation: the person's words, a delivered result, a goal's round, or the lead's steps. */
function HistoryMessageView({ m, known }: { m: Message; known: DelegationView[] }) {
  const { t } = useLang();
  if (m.role === "user" && isInterruptMark(m.text)) return <p className="orders-quiet orders-stopped-mark">{t("orders.stoppedHere")}</p>;
  if (m.role === "user") return <GivenMessage text={m.text} />;
  if (!m.steps?.length) return <div className="msg ai orders-ai"><div className="md" dangerouslySetInnerHTML={{ __html: mdHtml(stripStatus(m.text)) }} /></div>;
  return <div className="msg ai orders-ai">
    {stepGroups(historySteps(m.steps)).map((step) => Array.isArray(step) ?
      step.length > 1 ? <ToolGroup key={step[0]!.id} steps={step} folded /> : <div key={step[0]!.id} className="chat-tools">{step.map((tool) => <WorkStep key={tool.id} step={tool} />)}</div> :
      step.kind === "text" ? (stripStatus(step.text).trim() ? <div key={step.id} className="md" dangerouslySetInnerHTML={{ __html: mdHtml(stripStatus(step.text)) }} /> : null) :
      step.kind === "delegation" ? <DelegationStep key={step.id} id={step.delegationId} delegation={known.find((d) => d.id === step.delegationId)} /> :
      step.kind === "notice" ? <NoticeStep key={step.id} step={step} /> : null,
    )}
  </div>;
}

/** An imported room's conversation (hive): read-only, folded; the first new turn in the topic was given it. */
function ImportedView({ transcript: tr }: { transcript: ImportedTranscript }) {
  const { lang, t } = useLang();
  return (
    <details className="orders-imported">
      <summary>{t("orders.imported", { source: tr.source, n: tr.lines.length })}</summary>
      <p className="task-desc">{t(tr.given ? "orders.importedGiven" : "orders.importedNote")}</p>
      {tr.lines.map((l, i) => (
        <div key={i} className={`orders-msg${l.who === "person" ? " person" : ""}`}>
          <small title={dateTime(l.at, lang)}>{l.who === "person" ? t("orders.importedPerson") : l.who} · {relTime(l.at, lang)}</small>
          <div className="inbox-text">{l.text}</div>
        </div>
      ))}
    </details>
  );
}

/** A running turn's elapsed time, ticking once a second. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return <span className="orders-elapsed" aria-label={elapsed(since, now)}>{elapsed(since, now)}</span>;
}

/** The title bar's facts about a topic: its state (no spinner while working: the label says it), its lead, plan mode, the running turn's time. */
export function TopicFacts({ topic, run }: { topic: TopicView; run?: LiveRun }) {
  const { t } = useLang();
  return (
    <>
      {topic.state !== "working" && <StatusGlyph kind={TOPIC_GLYPH[topic.state]} />}
      <span className="orders-title" title={topic.title}>{topic.title}</span>
      <span className={`orders-state ${topic.state}`}>{t(STATE_KEY[topic.state])}</span>
      <span className="orders-head-facts">
        <LeadChip lead={leadOf(topic)} />
        {topic.mode === "plan" && <span className="orders-chip-mode"><Glyph name="plan" size={12} /> {t("orders.mode.plan")}</span>}
        {topic.issue && <IssueLink issue={topic.issue} />}
        {run?.live && run.startedAt ? <Elapsed since={run.startedAt} /> : null}
      </span>
    </>
  );
}

/**
 * A topic's conversation: what it asks, the imported room, the lead's conversation, its running turn
 * (followed: steps, approvals and questions answered here, Stop), and the orders not handed to the
 * lead yet. Never blank: a topic whose transcript cannot be read here shows its orders and the
 * lead's last words. The composer is the window's.
 */
export function TopicCentre({ open, topic, messages, imported, orders, known, run, stopping, onStop, err, focusAt, head, composer, onChanged, goalEditAt, note }: {
  /** The Orders window is open; closed, it stays mounted and what is polled here stops. */
  open: boolean;
  topic: TopicView;
  messages: Message[] | null;
  imported: ImportedTranscript | null;
  orders: OrderView[] | null;
  /** The topic's delegations, for the steps of a restored transcript. */
  known: DelegationView[];
  run: LiveRun;
  stopping: boolean;
  onStop: () => void;
  err: string;
  /** When a link opened this topic: scroll to what waits for the person. */
  focusAt: number | null;
  head: HeadActions;
  composer: ReactNode;
  /** The topic changed here (its goal): read it again. */
  onChanged?: () => void;
  /** The box's Goal pill: open the goal's form, once per value. */
  goalEditAt?: number;
  /** A word about Orders itself, over the conversation. */
  note?: ReactNode;
}) {
  const { lang, t } = useLang();
  const root = useRef<HTMLDivElement>(null);
  useScrollToWaiting(root, focusAt, topic.state === "needs-you" || !!topic.asking?.length);
  const lead = leadOf(topic);
  const leadName = nameIn(lang, lead) || lead.agent;
  const base = agentPath(lead.agent);
  // The transcript may already hold the running turn: cut it at the run's own message.
  const history = run.live ? historyBeforeRun(messages ?? [], run.message) : messages ?? [];
  // Waiting orders not queued are drawn as the person's bubbles; queued ones wait as chips over the box.
  const waiting = (orders ?? []).filter((o) => o.waiting && !o.queued);
  // Orders added to a turn while it ran: the transcript does not hold them.
  const steered = steeredOrders(history, orders ?? [], run.live ? { runId: topic.runId, message: run.message } : undefined);
  // Never blank: no transcript here, but the topic has orders: they and the lead's last words.
  const fallback = messages !== null && history.length === 0 && !run.live && !imported && (orders ?? []).some((o) => !o.waiting);
  const loading = messages === null && orders === null;
  const step = run.live ? stepLine(run.steps) : "";
  const waits = run.steps.some((s) => s.kind === "approval" && s.state === "waiting");
  return (
    <>
      <OrdersHead {...head}>
        <TopicFacts topic={topic} run={run} />
      </OrdersHead>
      {note}
      <WorktreeChips topicId={topic.id} archived={topic.archived} working={topic.state === "working"} open={open} refreshKey={`${topic.lastActiveAt}:${topic.state}`} />
      <RaceBlocks session={topic.sessionId} working={topic.state === "working"} open={open} refreshKey={`${topic.lastActiveAt}:${topic.state}:${(known ?? []).map((d) => d.state).join(",")}`} />
      <GoalStrip key={`goal:${topic.id}:${topic.goal?.setAt ?? ""}`} topicId={topic.id} goal={topic.goal} archived={topic.archived} onChanged={() => onChanged?.()} editAt={goalEditAt} />
      <OrdersScroll resetKey={`topic:${topic.id}`} colRef={root}>
        {err && <p className="orders-err" role="alert">{err}</p>}
        {/* While the running turn shows its own approval or question card, that card is the question. */}
        {topic.asking?.length && !(run.live && waits) ? (
          <div className="orders-asking" role="status">
            <StatusGlyph kind="needs" />
            <div>{topic.asking.map((a, i) => <p key={i}>{a}</p>)}</div>
          </div>
        ) : null}
        {loading && <Loading />}
        {imported && <ImportedView transcript={imported} />}
        {history.map((m, i) => (
          <Fragment key={i}>
            <HistoryMessageView m={m} known={known} />
            {steered.after.get(i)?.map((o) => <PersonBubble key={`s${o.id}`} text={o.text} note={t("orders.steered")} added />)}
          </Fragment>
        ))}
        {fallback && (
          <>
            {(orders ?? []).filter((o) => !o.waiting).map((o) => <GivenMessage key={o.id} text={o.text} />)}
            {topic.summary.trim() && <div className="msg ai orders-ai"><div className="md" dangerouslySetInnerHTML={{ __html: mdHtml(stripStatus(topic.summary)) }} /></div>}
            <p className="orders-quiet">{t("orders.noTranscript")}</p>
          </>
        )}
        {run.live && (
          <>
            {run.message && <GivenMessage text={run.message} />}
            {steered.live.map((o) => <PersonBubble key={`s${o.id}`} text={o.text} note={t("orders.steered")} added />)}
            <div className="msg ai orders-ai">
              <RunSteps steps={run.steps} live={run.live} text={liveWords} onAnswer={(rid, decision, answers, scope) => postAnswer(base, topic.runId!, rid, decision, answers, scope).then((e) => (e === null ? null : t("chat.approval.failed", { error: e })))} />
              <div className="orders-live-foot">
                <span className="orders-live-line">
                  <StatusGlyph kind={waits ? "needs" : "working"} />
                  <span>{t(waits ? "orders.leadWaits" : "orders.leadWorking", { name: leadName })}</span>
                  {step && !waits && <span className="orders-live-step">{step}</span>}
                </span>
                <button type="button" className="btn2 sm orders-stop-pill" disabled={stopping} onClick={onStop}>
                  <Glyph name="stop" size={11} /> {t(stopping ? "chat.stopping" : "orders.stop")}
                </button>
              </div>
            </div>
          </>
        )}
        {!run.live && topic.state === "working" && (
          <p className="orders-live-line quiet">
            <StatusGlyph kind="working" />
            <span>{run.error ? t("common.unavailable", { error: run.error }) : t("orders.leadWorking", { name: leadName })}</span>
          </p>
        )}
        {waiting.map((o) => {
          const goal = o.via === "goal" ? parseGoalCheck(o.text) : undefined;
          return goal ? <GoalCheckNote key={o.id} {...goal} /> : <PersonBubble key={o.id} text={o.text} note={t("orders.waitingFor", { name: leadName })} />;
        })}
      </OrdersScroll>
      {composer}
    </>
  );
}

/** A delegation's state in the title bar's words and colour (the topic's `orders-state` classes). */
const DLG_STATE_CLASS: Record<DelegationView["state"], string> = { running: "working", waiting: "needs-you", done: "done", stopped: "", error: "failed", timeout: "failed", interrupted: "failed" };

/**
 * One delegation of a topic, drawn as the delegate's own conversation in the reading column, the
 * way a topic draws its lead's: the delegate's session read from its agent's route (on its machine
 * through the peer route), the brief as the delegator's message, the running turn followed (steps,
 * approvals and questions answered on the delegate's run, Stop stopping the delegation), and what
 * the transcript does not hold in the flow: messages added to it and how they fared, the stop, the
 * held result, an unreachable machine, what it waits on. Never blank: without a transcript, the
 * brief and the result. While it runs, the box adds a line to the delegate's own run as the owner;
 * once it ended, further work goes through the topic's lead. The window reads the session and
 * follows the run (Orders.tsx).
 */
export function DelegationCentre({ topic, d, messages, unread, run, focusAt, onTopic, onChanged, head }: {
  topic: TopicView;
  d: DelegationView;
  /** The delegate's session; null while it is read, empty when there is none. */
  messages: Message[] | null;
  /** The session could not be read (the route failed, the machine does not answer). */
  unread: boolean;
  /** The delegate's running turn, followed. */
  run: LiveRun;
  focusAt: number | null;
  onTopic: () => void;
  onChanged: () => void;
  head: HeadActions;
}) {
  const { lang, t } = useLang();
  const delegateName = useDelegateName();
  const root = useRef<HTMLDivElement>(null);
  useScrollToWaiting(root, focusAt, d.state === "waiting");
  const ended = isEnded(d);
  const name = delegateName(d);
  const lead = leadOf(topic);
  // Who gave the brief and the added messages: the topic's lead when it delegated, else the Director or the agent.
  const delegator = d.from.agent === lead.agent ? nameIn(lang, lead) || lead.agent : d.from.agent === DIRECTOR_AGENT ? t("dlg.director") : d.from.agent;
  const base = agentPath(d.to.agent, d.to.machine);
  const [stopping, setStopping] = useState(false);
  const [err, setErr] = useState("");
  const all = d.notes.filter((n) => n.kind === "say");
  const brief = d.notes.find((n) => n.kind === "brief");
  const stop = d.notes.find((n) => n.kind === "stop");
  const result = d.notes.findLast((n) => n.kind === "result");
  const history = run.live ? historyBeforeRun(messages ?? [], run.message) : messages ?? [];
  const steers = run.live ? run.steps.filter((s) => s.kind === "steer").map((s) => s.text) : [];
  const says = missingSays(all, [...history.filter((m) => m.role === "user").map((m) => m.text), ...steers, ...(run.live ? [run.message ?? ""] : [])]);
  const fallback = messages !== null && history.length === 0 && !run.live;
  // An ended delegation's added messages go before its final reply.
  const sayAt = run.live ? -1 : history.at(-1)?.role === "ai" ? history.length - 1 : history.length;
  const step = run.live ? stepLine(run.steps) : "";
  const waits = run.steps.some((s) => s.kind === "approval" && s.state === "waiting");
  const stopIt = () => {
    setStopping(true);
    setErr("");
    sendJson("POST", `/api/delegations/${d.id}/stop`)
      .then(() => onChanged())
      .catch((e) => { setStopping(false); setErr(t("dlg.stopFailed", { error: (e as Error).message })); });
  };
  const stopPill = (
    <button type="button" className="btn2 sm orders-stop-pill" disabled={stopping} onClick={stopIt}>
      <Glyph name="stop" size={11} /> {t(stopping ? "chat.stopping" : "orders.stop")}
    </button>
  );
  const added = says.map((n) => <PersonBubble key={`say${n.seq}`} text={n.text} note={t("orders.dlg.addedBy", { name: delegator })} added fate={<SayFate note={n} />} />);
  const userLine = (text: string, key?: number) => {
    if (isInterruptMark(text)) return <p key={key} className="orders-quiet orders-stopped-mark">{t("orders.stoppedHere")}</p>;
    const b = parseBrief(text);
    return b ? <PersonBubble key={key} text={b.text} from={t("orders.dlg.briefFrom", { name: delegator })} /> : <PersonBubble key={key} text={personWords(text)} />;
  };
  return (
    <>
      <OrdersHead {...head}>
        <span className="orders-title orders-title-topic" title={topic.title}>{topic.title}</span>
        <span className="orders-title-sep" aria-hidden="true">›</span>
        <Avatar name={name} size="sm" />
        <span className="orders-title">{name}</span>
        <span className={`orders-state ${DLG_STATE_CLASS[d.state]}`}>{t(`dlg.state.${d.state}`)}</span>
        <button type="button" className="btn2 sm orders-to-topic" onClick={onTopic}>
          {t("orders.backToTopic")}
        </button>
      </OrdersHead>
      <OrdersScroll resetKey={`delegation:${d.id}`} colRef={root}>
        {(err || run.error) && <p className="orders-err" role="alert">{err || t("common.unavailable", { error: run.error })}</p>}
        {d.asking.length > 0 && !(run.live && waits) ? (
          <div className="orders-asking" role="status">
            <StatusGlyph kind="needs" />
            <div>{d.asking.map((a, i) => <p key={i}>{a}</p>)}</div>
          </div>
        ) : null}
        {!ended && d.unreachableSince && <p className="orders-quiet" role="status" title={dateTime(d.unreachableSince, lang)}>{t("dlg.unreachable", { machine: d.to.machine, time: relTime(d.unreachableSince, lang) })}</p>}
        {messages === null && <Loading />}
        {history.map((m, i) => (
          <Fragment key={i}>
            {i === sayAt && added}
            {m.role === "user" ? userLine(m.text) : <HistoryMessageView m={m} known={[]} />}
          </Fragment>
        ))}
        {messages !== null && !fallback && sayAt === history.length && added}
        {fallback && (
          <>
            {brief && <PersonBubble text={brief.text} from={t("orders.dlg.briefFrom", { name: delegator })} />}
            {added}
            {result && <div className="msg ai orders-ai"><div className="md" dangerouslySetInnerHTML={{ __html: mdHtml(result.text) }} /></div>}
            {unread && <p className="orders-quiet">{t("orders.dlg.noTranscript")}</p>}
          </>
        )}
        {run.live && (
          <>
            {run.message && userLine(run.message)}
            {added}
            <div className="msg ai orders-ai">
              <RunSteps steps={run.steps} live={run.live} steerBy={(text) => (all.some((n) => n.text.trim() === text.trim()) ? delegator : t("chat.steerYou"))} onAnswer={(rid, decision, answers, scope) => postAnswer(base, d.to.runId!, rid, decision, answers, scope).then((e) => (e === null ? null : t("chat.approval.failed", { error: e })))} />
              <div className="orders-live-foot">
                <span className="orders-live-line">
                  <StatusGlyph kind={waits ? "needs" : "working"} />
                  <span>{t(waits ? "orders.leadWaits" : "orders.leadWorking", { name })}</span>
                  {step && !waits && <span className="orders-live-step">{step}</span>}
                </span>
                {stopPill}
              </div>
            </div>
          </>
        )}
        {!run.live && !ended && (
          <div className="orders-live-foot">
            <p className="orders-live-line quiet">
              <StatusGlyph kind={d.state === "waiting" ? "needs" : "working"} />
              <span>{t(d.state === "waiting" ? "orders.leadWaits" : "orders.leadWorking", { name })}</span>
            </p>
            {stopPill}
          </div>
        )}
        {stop && <p className="orders-quiet">{t(stop.reason === "person" ? "dlg.stoppedByYou" : stop.reason === "delegator" ? "dlg.stoppedByDelegator" : "dlg.stopNote")}{stop.text ? ` · ${stop.text}` : ""}</p>}
        {d.delivered === "held" && <p className="orders-quiet">{t("dlg.held")}</p>}
      </OrdersScroll>
      {ended ? (
        <div className="orders-compose orders-ended">
          <p>{t("orders.delegationEnded")}</p>
          <button type="button" className="btn2 sm" onClick={onTopic}>
            {t("orders.backToTopic")}
          </button>
        </div>
      ) : d.to.runId ? (
        <SayBox key={d.id} base={base} runId={d.to.runId} />
      ) : null}
    </>
  );
}

/** A quick "To" chip of the hero: a member of this Space. */
export type QuickTo = { role: string; name: string; on: boolean };

/** The hero's example orders; the last one opens the schedule form. */
const EXAMPLES: Key[] = ["orders.hero.ex1", "orders.hero.ex2", "orders.hero.ex3", "orders.hero.ex4"];

/**
 * New order: a centred hero (headline, one sentence, the composer at a readable width), the team as
 * quick To chips and example orders under it. The page opens on it when there are no topics.
 */
export function NewCentre({ head, composer, quick, onQuick, onExample, onSchedule, archivedEmpty, extra }: { head: HeadActions; composer: ReactNode; quick: QuickTo[]; onQuick: (role: string) => void; onExample: (text: string) => void; onSchedule: (text: string) => void; archivedEmpty?: boolean; extra?: ReactNode }) {
  const { t } = useLang();
  return (
    <>
      <OrdersHead {...head}>
        <span className="orders-title">{t("orders.newOrder")}</span>
      </OrdersHead>
      <div className="orders-hero">
        <div className="orders-hero-col">
          <h2 className="orders-hero-title">{t("orders.hero.title")}</h2>
          <p className="orders-hero-blurb">{t(archivedEmpty ? "orders.emptyArchived" : "orders.hero.blurb")}</p>
          {composer}
          {quick.length > 1 && (
            <div className="orders-hero-team" role="group" aria-label={t("orders.hero.giveTo")}>
              <span className="orders-hero-team-label" aria-hidden="true">{t("orders.hero.giveTo")}</span>
              {quick.map((q) => (
                <button key={q.role} type="button" className={`orders-hero-to${q.on ? " on" : ""}`} aria-pressed={q.on} onClick={() => onQuick(q.role)}>
                  <Avatar name={q.name} size="sm" />
                  <span>{q.name}</span>
                </button>
              ))}
            </div>
          )}
          <div className="orders-hero-examples" role="group" aria-label={t("orders.hero.examples")}>
            {EXAMPLES.map((k, i) => (
              <button key={k} type="button" className="orders-hero-ex" onClick={() => (i === EXAMPLES.length - 1 ? onSchedule(t(k)) : onExample(t(k)))}>
                <Glyph name={i === EXAMPLES.length - 1 ? "calendar" : i === 0 ? "web" : i === 1 ? "read" : "code"} size={14} />
                <span>{t(k)}</span>
              </button>
            ))}
          </div>
          {extra}
        </div>
      </div>
    </>
  );
}
