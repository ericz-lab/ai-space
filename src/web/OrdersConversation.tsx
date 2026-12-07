import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { parseResultHeader, type DelegationView } from "../space/agents/delegation-view.ts";
import { stripStatus } from "../space/orders/status.ts";
import { type ChatImage, imageURL, readChatImages } from "./chat-images.ts";
import { mdHtml } from "./chat-markdown.ts";
import { historySteps, stepGroups } from "./chat-steps.ts";
import { Glyph, NoticeStep, ToolGroup, WorkStep } from "./ChatToolRow.tsx";
import { DelegationResult, DelegationStep, RunSteps, delegateName, isEnded, useScrollToWaiting } from "./ChatWork.tsx";
import { type ModelChoice, dateTime, relTime, sendJson } from "./api.ts";
import { type Key, useLang } from "./i18n.ts";
import { type ImportedTranscript, type Message, type OrderView, type TopicState, type TopicView, liveWords, personWords } from "./orders-rules.ts";
import { reasonKey } from "./model-choices.tsx";
import { type LiveRun, agentPath, historyBeforeRun, postAnswer } from "./run-follow.ts";

/**
 * The Orders window's centre (docs/orders.md#the-page): one conversation under a title bar, its
 * message box pinned at the bottom. A topic: the Director's conversation, its running turn and the
 * orders still waiting, with a box that sends a follow-up into the topic. A delegation: the
 * delegation as the topic's step draws it, followed, with a box that adds a line to the delegate's
 * own run while it runs. New order: a box that gives one. Data comes in as props; the window
 * fetches it.
 */

const DIRECTOR_BASE = "/api/agents/space/director";
const STATE_KEY: Record<TopicState, Key> = { working: "orders.working", "needs-you": "orders.needsYou", done: "orders.done", failed: "orders.failed" };

/**
 * The models the message box offers (docs/orders.md#the-model-of-a-topic): the team route's options
 * for this Space, and the Director's setting a topic without a model of its own follows.
 */
export type ModelsView = { options: ModelChoice[]; director: { model: string | null; runtime: string | null } };

/** What the title bar does besides its title: Back where the centre replaced the list, the rail's switch where there is a rail. */
export type HeadActions = { onBack: () => void; rail?: { on: boolean; toggle: () => void } };

/** The centre's title bar. */
export function OrdersHead({ onBack, rail, children }: HeadActions & { children: ReactNode }) {
  const { t } = useLang();
  return (
    <div className="orders-main-head">
      <button type="button" className="chat-hbtn back orders-back" title={t("common.back")} aria-label={t("common.back")} onClick={onBack}>
        ‹
      </button>
      <div className="orders-main-title">{children}</div>
      {rail && (
        <button type="button" className={`inbox-pill orders-rail-btn${rail.on ? " on" : ""}`} aria-pressed={rail.on} onClick={rail.toggle}>
          {t("orders.info")}
        </button>
      )}
    </div>
  );
}

/**
 * The centre's scrolling body, its content in a centred reading column. It starts at the newest
 * content and stays there as content arrives while the person was at the bottom.
 */
export function OrdersScroll({ resetKey, colRef, children }: { resetKey: string; colRef?: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const own = useRef<HTMLDivElement>(null);
  const col = colRef ?? own;
  const atBottom = useRef(true);
  useEffect(() => {
    atBottom.current = true;
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [resetKey]);
  useEffect(() => {
    const el = box.current;
    const inner = col.current;
    if (!el || !inner) return;
    const onScroll = () => { atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; };
    el.addEventListener("scroll", onScroll, { passive: true });
    const grown = new ResizeObserver(() => { if (atBottom.current) el.scrollTop = el.scrollHeight; });
    grown.observe(inner);
    return () => {
      el.removeEventListener("scroll", onScroll);
      grown.disconnect();
    };
  }, []);
  return (
    <div className="orders-scroll" ref={box}>
      <div className="orders-col" ref={col}>
        {children}
      </div>
    </div>
  );
}

/** A topic's state beside its title: a mark when it needs the person or works, else the state in words. */
function TopicMark({ state }: { state: TopicState }) {
  const { t } = useLang();
  if (state === "needs-you") return <span className="orders-mark needs">{t("orders.needsYou")}</span>;
  if (state === "working") return <span className="orders-mark working">{t("orders.working")}</span>;
  return <span className={`orders-state${state === "failed" ? " orders-failed" : ""}`}>{t(STATE_KEY[state])}</span>;
}

/** The person's words, right-aligned. */
const PersonBubble = ({ text }: { text: string }) => <div className="orders-msg person">{text}</div>;

/** A restored message of the Director's conversation: the person's words, a delivered result, or the Director's steps. */
function HistoryMessageView({ m, known }: { m: Message; known: DelegationView[] }) {
  if (m.role === "user") return parseResultHeader(m.text) ? <div className="msg ai orders-ai"><DelegationResult text={m.text} /></div> : <PersonBubble text={personWords(m.text)} />;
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

/**
 * A topic's conversation: what it asks, the imported room, the Director's conversation, its running
 * turn (followed: steps, approvals and questions answered here, Stop), and the orders not handed
 * to the Director yet; the box sends a follow-up into the topic.
 */
export function TopicCentre({ topic, messages, imported, orders, known, run, stopping, onStop, err, focusAt, onSent, head, warning, models, onModel }: {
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
  onSent: () => void;
  head: HeadActions;
  warning?: ReactNode;
  /** The models to offer; absent until the team route answered: no control. */
  models?: ModelsView | null;
  /** Save the topic's model (null: the Director's setting); the promise rejects with the refusal. */
  onModel?: (model: string | null) => Promise<unknown>;
}) {
  const { t } = useLang();
  const root = useRef<HTMLDivElement>(null);
  useScrollToWaiting(root, focusAt, topic.state === "needs-you" || !!topic.asking?.length);
  // The model applies to the topic's next turn. A topic with a conversation takes only its runtime's
  // models: the chat route refuses another runtime on a session, so the turn would not start.
  const [model, setModel] = useState(topic.model ?? null);
  useEffect(() => setModel(topic.model ?? null), [topic.id, topic.model]);
  const [modelErr, setModelErr] = useState("");
  const pickModel = (v: string | null) => {
    const before = model;
    setModel(v);
    setModelErr("");
    onModel?.(v).catch((e) => { setModel(before); setModelErr(String((e as Error).message || e)); });
  };
  const picker: ModelPick | undefined = models ? {
    value: model,
    onChange: pickModel,
    options: topic.runtime ? models.options.filter((o) => runtimeOf(o.value) === topic.runtime) : models.options,
    // With a conversation and no model of its own, a turn keeps what the conversation last ran on.
    defaultName: topic.runtime ? t("orders.model.asBefore", { runtime: topic.runtime }) : directorName(models, t),
    notes: [t("orders.model.nextTurn"), ...(topic.runtime ? [t("orders.model.oneRuntime", { runtime: topic.runtime })] : [])],
  } : undefined;
  // The transcript may already hold the running turn: cut it at the run's own message.
  const history = run.live ? historyBeforeRun(messages ?? [], run.message) : messages ?? [];
  const waiting = (orders ?? []).filter((o) => o.waiting);
  return (
    <>
      <OrdersHead {...head}>
        <span className="orders-title" title={topic.title}>{topic.title}</span>
        <TopicMark state={topic.state} />
      </OrdersHead>
      {warning}
      <OrdersScroll resetKey={`topic:${topic.id}`} colRef={root}>
        {err && <p className="orders-err">{err}</p>}
        {topic.asking?.length ? (
          <div className="orders-asking">
            {topic.asking.map((a, i) => (
              <p key={i}>{a}</p>
            ))}
          </div>
        ) : null}
        {imported && <ImportedView transcript={imported} />}
        {history.map((m, i) => <HistoryMessageView key={i} m={m} known={known} />)}
        {run.live && (
          <>
            {run.message && (parseResultHeader(run.message) ? <div className="msg ai orders-ai"><DelegationResult text={run.message} /></div> : <PersonBubble text={personWords(run.message)} />)}
            <div className="msg ai orders-ai">
              <RunSteps steps={run.steps} live={run.live} text={liveWords} onAnswer={(rid, decision, answers) => postAnswer(DIRECTOR_BASE, topic.runId!, rid, decision, answers).then((e) => (e === null ? null : t("chat.approval.failed", { error: e })))} />
              <div className="orders-live-foot">
                <span className="msg-status">{t(run.steps.some((s) => s.kind === "approval" && s.state === "waiting") ? "orders.directorWaits" : "orders.directorWorking")}</span>
                <button type="button" className="inbox-pill" disabled={stopping} onClick={onStop}>
                  <Glyph name="stop" size={11} /> {t(stopping ? "chat.stopping" : "orders.stop")}
                </button>
              </div>
            </div>
          </>
        )}
        {!run.live && topic.state === "working" && <p className="task-desc">{run.error ? t("common.unavailable", { error: run.error }) : t("orders.directorWorking")}</p>}
        {waiting.map((o) => (
          <div key={o.id} className="orders-msg person waiting">
            {o.text}
            <small>{t("orders.waiting")}</small>
          </div>
        ))}
      </OrdersScroll>
      <OrderBox label={t("orders.followUpLabel")} placeholder={t("orders.followUp")} topic={topic.id} onSent={onSent} model={picker} error={modelErr} />
    </>
  );
}

/**
 * One delegation of a topic: the delegation as the topic's step draws it, followed while it runs.
 * While it runs, the box adds a line to the delegate's own run as the owner; once it ended, further
 * work goes through the Director.
 */
export function DelegationCentre({ topic, d, focusAt, onTopic, onChanged, head, warning }: { topic: TopicView; d: DelegationView; focusAt: number | null; onTopic: () => void; onChanged: () => void; head: HeadActions; warning?: ReactNode }) {
  const { t } = useLang();
  const root = useRef<HTMLDivElement>(null);
  useScrollToWaiting(root, focusAt, d.state === "waiting");
  const ended = isEnded(d);
  return (
    <>
      <OrdersHead {...head}>
        <span className="orders-title orders-title-topic" title={topic.title}>{topic.title}</span>
        <span className="orders-title-sep" aria-hidden="true">›</span>
        <span className="orders-title">{delegateName(d)}</span>
        <button type="button" className="inbox-pill orders-to-topic" onClick={onTopic}>
          {t("orders.backToTopic")}
        </button>
      </OrdersHead>
      {warning}
      <OrdersScroll resetKey={`delegation:${d.id}`} colRef={root}>
        <div className="msg ai orders-ai">
          <DelegationStep delegation={d} follow onChanged={onChanged} />
        </div>
      </OrdersScroll>
      {ended ? (
        <div className="orders-compose orders-ended">
          <p>{t("orders.delegationEnded")}</p>
          <button type="button" className="inbox-pill" onClick={onTopic}>
            {t("orders.backToTopic")}
          </button>
        </div>
      ) : d.to.runId ? (
        <SayBox key={d.id} base={agentPath(d.to.agent, d.to.machine)} runId={d.to.runId} />
      ) : null}
    </>
  );
}

/** New order: what the window is for, or that there is nothing yet, and the box that gives an order. */
export function NewCentre({ empty, onSent, head, warning, models }: { empty: string | null; onSent: (topic: number | null) => void; head: HeadActions; warning?: ReactNode; models?: ModelsView | null }) {
  const { t } = useLang();
  // The last choice for a new order, kept in the browser; Default unless one was made. A saved model
  // this Space no longer offers, or cannot run now, is not sent (the order follows the Director).
  const [saved, setSaved] = useState<string | null>(savedNewModel);
  const offered = models?.options.find((o) => o.value === saved && !o.unavailable);
  const pick = (v: string | null) => {
    setSaved(v);
    saveNewModel(v);
  };
  const picker: ModelPick | undefined = models ? { value: offered ? saved : null, onChange: pick, options: models.options, defaultName: directorName(models, t), notes: [t("orders.model.newNote")] } : undefined;
  return (
    <>
      <OrdersHead {...head}>
        <span className="orders-title">{t("orders.newOrder")}</span>
      </OrdersHead>
      {warning}
      <OrdersScroll resetKey="new">
        <p className="orders-hello">{empty ?? t("orders.blurb")}</p>
      </OrdersScroll>
      <OrderBox label={t("orders.newOrder")} placeholder={t("orders.placeholder")} onSent={onSent} model={picker} />
    </>
  );
}

/** The typed order: words, and a picture pasted or picked with it. Inside a topic it goes there. */
export function OrderBox({ label, placeholder, topic, onSent, model, error }: { label: string; placeholder: string; topic?: number; onSent: (topic: number | null) => void; model?: ModelPick; error?: string }) {
  const { t } = useLang();
  const [text, setText] = useState("");
  const [image, setImage] = useState<ChatImage | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const pick = useRef<HTMLInputElement>(null);
  const take = async (files: File[]) => {
    if (!files.length) return;
    try {
      setImage((await readChatImages(files.slice(0, 1), []))[0] ?? null);
      setErr("");
    } catch {
      setErr(t("orders.badImage"));
    }
  };
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      // In a topic the model is the topic's, saved when picked; a new order carries the choice with it.
      const d = await sendJson<{ order: OrderView }>("POST", "/api/orders", { text, id: crypto.randomUUID(), ...(image ? { image: { mediaType: image.mediaType, data: image.data } } : {}), ...(topic ? { topic } : model?.value ? { model: model.value } : {}) });
      setText("");
      setImage(null);
      setErr("");
      onSent(d.order.topic);
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="orders-compose">
      <div className="orders-composer">
        {image && (
          <div className="orders-thumb">
            <img src={imageURL(image)} alt="" />
            <button type="button" className="chat-hbtn" title={t("orders.removeImage")} aria-label={t("orders.removeImage")} onClick={() => setImage(null)}>
              ✕
            </button>
          </div>
        )}
        <textarea
          rows={2}
          value={text}
          placeholder={placeholder}
          aria-label={label}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
            if (files.length) {
              e.preventDefault();
              void take(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="orders-composer-bar">
          <div className="orders-composer-tools">
            <button type="button" className="chat-attach" title={t("orders.attach")} aria-label={t("orders.attach")} onClick={() => pick.current?.click()}>
              <Glyph name="attach" size={17} />
            </button>
            {model && <ModelMenu {...model} />}
          </div>
          <button type="button" className="chat-send" title={t("orders.send")} aria-label={t("orders.send")} disabled={!text.trim() || busy} onClick={() => void send()}>
            <Glyph name="send" size={16} weight={1.6} />
          </button>
        </div>
        <input ref={pick} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => { void take([...(e.target.files ?? [])]); e.target.value = ""; }} />
      </div>
      {(err || error) && <p className="orders-err" role="alert">{err || error}</p>}
    </div>
  );
}

type T = ReturnType<typeof useLang>["t"];
const runtimeOf = (value: string) => value.slice(0, Math.max(0, value.indexOf("/")));
const optionLabel = (o: ModelChoice, t: T) => `${o.runtime} · ${t(`modelTier.${o.tier}`)} · ${o.model}`;

/** The Director's setting by name: its team model, or the runtime a new conversation starts on. */
function directorName(models: ModelsView, t: T): string {
  const d = models.director;
  const o = d.model ? models.options.find((x) => x.value === d.model) : undefined;
  return o ? optionLabel(o, t) : d.model ?? d.runtime ?? t("orders.modelDefault");
}

const NEW_MODEL_KEY = "orders-new-model";
function savedNewModel(): string | null {
  try {
    return localStorage.getItem(NEW_MODEL_KEY) || null;
  } catch { /* storage blocked, or no browser */ }
  return null;
}
function saveNewModel(v: string | null): void {
  try {
    if (v) localStorage.setItem(NEW_MODEL_KEY, v);
    else localStorage.removeItem(NEW_MODEL_KEY);
  } catch { /* storage blocked */ }
}

/** What the box's model control shows and does. */
export type ModelPick = {
  /** The choice; null is Default. */
  value: string | null;
  onChange: (value: string | null) => void;
  options: ModelChoice[];
  /** What Default stands for here, named in the menu. */
  defaultName: string;
  /** One or two lines under the choices. */
  notes: string[];
  /** Drawn open (a static render: tests and the screenshot fixture). */
  initialOpen?: boolean;
};

/**
 * The model control beside the attach button: a quiet button with the choice's name and a chevron
 * that opens the choices upward, grouped by runtime as the chat's model menu groups them, an
 * unavailable one greyed (model-choices.tsx). Arrow keys move, Enter or Space picks, Escape and Tab
 * close; Escape is kept from the window, which would close too.
 */
export function ModelMenu({ value, onChange, options, defaultName, notes, initialOpen = false }: ModelPick) {
  const { t } = useLang();
  const [open, setOpen] = useState(initialOpen);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const current = value ? options.find((o) => o.value === value) : undefined;
  const label = value ? (current?.model ?? value) : t("orders.model.default");
  const items = () => [...(wrap.current?.querySelectorAll<HTMLButtonElement>("[role=option]:not(:disabled)") ?? [])];
  useEffect(() => {
    if (!open) return;
    // Focus the chosen line once the menu is drawn; a press outside closes it.
    (items().find((el) => el.getAttribute("aria-selected") === "true") ?? items()[0])?.focus();
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };
  const choose = (v: string | null) => {
    close(true);
    if (v !== value) onChange(v);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && open) {
      // The window closes on Escape too (Orders.tsx); this one only closes the menu.
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "Tab" && open) close(false);
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && open) {
      e.preventDefault();
      const list = items();
      const at = list.indexOf(document.activeElement as HTMLButtonElement);
      list[(at + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length]?.focus();
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !open && e.target === button.current) {
      e.preventDefault();
      setOpen(true);
    }
  };
  const runtimes = [...new Set(options.map((o) => o.runtime))];
  return (
    <div className="orders-model" ref={wrap} onKeyDown={onKey}>
      <button ref={button} type="button" className="orders-model-btn" aria-haspopup="listbox" aria-expanded={open} aria-label={`${t("orders.team.model")}: ${label}`} title={current ? optionLabel(current, t) : value ?? defaultName} onClick={() => setOpen((o) => !o)}>
        <span className="orders-model-name">{label}</span>
        <Glyph name="chevron" size={12} weight={1.4} />
      </button>
      {open && (
        <div className="orders-model-menu" role="listbox" aria-label={t("orders.team.model")}>
          <button type="button" role="option" aria-selected={!value} className={`orders-model-opt${!value ? " on" : ""}`} onClick={() => choose(null)}>
            <span>{t("orders.model.default")}</span>
            <small>{defaultName}</small>
          </button>
          {runtimes.map((rt) => (
            <div key={rt} className="orders-model-group" role="group" aria-label={rt}>
              {runtimes.length > 1 && <p className="orders-model-head">{rt}</p>}
              {options.filter((o) => o.runtime === rt).map((o) => (
                <button key={o.value} type="button" role="option" aria-selected={o.value === value} disabled={Boolean(o.unavailable)} className={`orders-model-opt${o.value === value ? " on" : ""}`} onClick={() => choose(o.value)}>
                  <span>{o.model}</span>
                  <small>{t(`modelTier.${o.tier}`)}{o.unavailable ? ` · ${t(reasonKey(o.unavailable))}` : ""}</small>
                </button>
              ))}
            </div>
          ))}
          {value && !current && (
            <button type="button" role="option" aria-selected disabled className="orders-model-opt on">
              <span>{value}</span>
              <small>{t("models.savedMissing")}</small>
            </button>
          )}
          {notes.map((n) => <p key={n} className="orders-model-foot">{n}</p>)}
        </div>
      )}
    </div>
  );
}

/**
 * One line for the delegate, added to its running turn through the run's own steer route, as the
 * owner does from the delegate's chat (here, or the peer's route for a delegate on another machine).
 * It shows in the run's steps as the person's message once the runtime reports it read.
 */
export function SayBox({ base, runId }: { base: string; runId: string }) {
  const { t } = useLang();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = async () => {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    try {
      const r = await fetch(`${base}/runs/${encodeURIComponent(runId)}/steer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message }) });
      if (r.ok) {
        setText("");
        setErr("");
      } else {
        const j = (await r.json().catch(() => ({}))) as { error?: string };
        setErr(t("orders.sayFailed", { error: j.error || `HTTP ${r.status}` }));
      }
    } catch (e) {
      setErr(t("orders.sayFailed", { error: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="orders-compose">
      <div className="orders-composer orders-composer-line">
        <input
          value={text}
          placeholder={t("orders.say")}
          aria-label={t("orders.say")}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="button" className="chat-send" title={t("orders.send")} aria-label={t("orders.send")} disabled={!text.trim() || busy} onClick={() => void send()}>
          <Glyph name="send" size={16} weight={1.6} />
        </button>
      </div>
      {err && <p className="orders-err" role="alert">{err}</p>}
    </div>
  );
}
