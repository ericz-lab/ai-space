/**
 * What one task asks the person, and their answer (docs/work.md#what-is-asked): all of the request, Allow and Refuse,
 * and a box for a sentence, typed or spoken. The request on the page never changes under the finger: what came
 * meanwhile is said, and shown when asked for.
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ApprovalScope } from "../../space/runtimes/types.ts";
import { workTask } from "../../space/work/list.ts";
import type { AskedRequest, WorkAnswered, WorkDetail } from "../../space/work/types.ts";
import { getJson, sendJson } from "../api.ts";
import { AskedText } from "../AskedText.tsx";
import { relTime } from "../format.ts";
import { Glyph } from "../Glyph.tsx";
import { type Key, useLang } from "../i18n.ts";
import { pollWhileVisible } from "../poll.ts";
import { Loading, Notice } from "../States.tsx";
import { useShell } from "./context.ts";
import { plainClick } from "./Rail.tsx";
import { routeHash } from "./route.ts";
import { AskLine } from "./WorkLine.tsx";
import { type Refusal, refusalOf, standing, toolWord } from "./work-rules.ts";
import WorkSay from "./WorkSay.tsx";

const POLL_MS = 4_000;
/** What the answer was, as `POST /api/work/:id/answer` takes it. */
type Answer = { decision: "allow" | "deny"; answers?: Record<string, string[]>; scope?: ApprovalScope; message?: string };

export default function WorkAsk({ id }: { id: string }) {
  const { t, lang } = useLang();
  const { go, conversations, machines, outside, listed, reload, putDraft } = useShell();
  const task = workTask(id, { conversations, machines, outside }, { here: t("work.here"), now: Date.now() });
  const place = task?.place ?? id.split("/")[0]!;
  const api = `/api/work/${encodeURIComponent(id)}`;

  const [now, setNow] = useState<WorkDetail | null>(null);
  const [asked, setAsked] = useState<AskedRequest | null>(null);
  const [failed, setFailed] = useState<{ why: Refusal; error: string } | null>(null);
  const [sending, setSending] = useState(false);
  /** How the answer fared: taken, in words, or refused and why. */
  const [done, setDone] = useState<{ key: Key; words?: string } | null>(null);
  const [refused, setRefused] = useState<{ why: Refusal; error: string; answer: Answer } | null>(null);
  const settled = useRef(false);
  const reads = useRef(0);

  const read = async () => {
    const mine = ++reads.current;
    try {
      const d = await getJson<WorkDetail>(api);
      if (mine !== reads.current) return;
      setNow(d);
      setFailed(null);
      // The first one shows; after it, only what the person asks for.
      if (!settled.current && d.requests[0]) {
        settled.current = true;
        setAsked(d.requests[0]);
      }
    } catch (e) {
      if (mine === reads.current) setFailed({ why: refusalOf(e, false), error: (e as Error).message });
    }
  };
  useEffect(() => {
    void read();
    return pollWhileVisible(read, POLL_MS);
  }, [id]);

  const showNow = () => {
    setRefused(null);
    setDone(null);
    setAsked(now?.requests[0] ?? null);
    settled.current = !!now?.requests[0];
    void read();
  };
  const answer = async (a: Answer) => {
    if (!asked || sending) return;
    setSending(true);
    setRefused(null);
    try {
      const r = await sendJson<WorkAnswered>("POST", `${api}/answer`, { run: asked.run, request: asked.id, shown: asked.shown, ...a });
      const key: Key = r.again ? "work.again" : a.decision === "allow" ? (a.answers ? "work.answered" : "work.allowed") : asked.questions?.length ? "work.skipped" : task?.outside ? "work.refusedOutside" : a.message === undefined ? "work.refused" : r.said ? "work.refusedSaid" : "work.refusedUnsaid";
      setDone({ key, ...(a.message !== undefined && r.said === false ? { words: a.message } : {}) });
      reload();
    } catch (e) {
      setRefused({ why: refusalOf(e, true), error: (e as Error).message, answer: a });
    } finally {
      setSending(false);
      void read();
    }
  };

  const others = now && asked ? now.requests.filter((r) => r.shown !== asked.shown) : [];
  const stands = asked && !done ? standing(asked, now) : "same";
  const offline = failed?.why === "offline" || (task !== undefined && !task.online);
  const away = task?.heardAt ? t("work.away", { place, time: relTime(task.heardAt, lang) }) : t("work.away.never", { place });
  const saying = (why: Refusal, error: string): string => (why === "other" ? t("work.error", { error }) : why === "broken" ? t("work.error", { error }) : why === "none" ? t("work.none.here") : why === "gone" && task?.outside ? t("work.goneOutside") : t(`work.${why}`, { place }));
  const toTalk = (
    <a className="btn2 wk-open" href={routeHash({ at: "talk", id })} onClick={(e) => plainClick(e, () => go({ at: "talk", id }))}>
      {t("work.open")}
    </a>
  );
  const nextButton = others.length > 0 && (
    <button type="button" className="btn2 primary" onClick={showNow}>
      {t("work.next", { n: others.length })}
    </button>
  );

  let body: ReactNode;
  if (done)
    body = (
      <div className="wk-done" role="status">
        <p>
          <Glyph name="check" size={16} weight={1.6} />
          {t(done.key)}
        </p>
        <div className="wk-actions">
          {nextButton}
          {done.words !== undefined && putDraft && (
            <button type="button" className="btn2" onClick={() => putDraft(done.words!, id)}>
              {t("work.putWords")}
            </button>
          )}
          {!others.length && (
            <button type="button" className="btn2" onClick={() => go({ at: "work" })}>
              {t("work.back")}
            </button>
          )}
        </div>
      </div>
    );
  else if (asked)
    body = (
      <>
        <Asked key={asked.shown} id={id} ask={asked} outside={task?.outside === true} disabled={sending || stands !== "same" || offline || refused?.why === "changed" || refused?.why === "gone" || refused?.why === "old"} onAnswer={(a) => void answer(a)} />
        {sending && <p className="wk-quiet" role="status">{t("work.sending")}</p>}
        {refused ? (
          <div className="wk-refused" role="alert">
            <p>{saying(refused.why, refused.error)}</p>
            {refused.why === "unsure" && (
              <button type="button" className="btn2" disabled={sending} onClick={() => void answer(refused.answer)}>
                {t("work.sendAgain")}
              </button>
            )}
            {(refused.why === "changed" || refused.why === "gone") && !!now?.requests.length && (
              <button type="button" className="btn2" onClick={showNow}>
                {t("work.changed.now")}
              </button>
            )}
          </div>
        ) : stands !== "same" ? (
          <div className="wk-refused" role="alert">
            <p>{t(stands === "changed" ? "work.changedSeen" : task?.outside ? "work.goneOutside" : "work.goneSeen")}</p>
            {stands === "changed" && (
              <button type="button" className="btn2" onClick={showNow}>
                {t("work.changed.now")}
              </button>
            )}
          </div>
        ) : null}
      </>
    );
  else if (failed && !offline)
    body = (
      <Notice tone={failed.why === "none" || failed.why === "old" ? "muted" : "danger"} action={failed.why === "none" || failed.why === "old" ? undefined : { label: t("work.retry"), onClick: () => void read() }}>
        {saying(failed.why, failed.error)}
      </Notice>
    );
  else if (offline) body = task?.ask && <p className="wk-last" dir="auto"><AskLine ask={task.ask} /></p>;
  else if (now) body = <p className="wk-quiet">{t("work.nothing")}</p>;
  else body = <Loading />;

  return (
    <div className="wk wk-one">
      <header className="sh-head">
        <a className="icon-btn" href={routeHash({ at: "work" })} title={t("work.back")} aria-label={t("work.back")} onClick={(e) => plainClick(e, () => go({ at: "work" }))}>
          <Glyph name="back" size={16} weight={1.6} />
        </a>
        <h1>{t(task?.group === "waiting" || asked ? "work.waiting" : "work.title")}</h1>
      </header>
      <div className="wk-body">
        {task && (
          <p className="wk-where">
            <span className="wk-machine">{task.place}</span>
            {task.project && <span className="wk-project">{task.project}</span>}
          </p>
        )}
        <p className="wk-about" dir="auto">{task?.title ?? (listed === false ? "" : t("work.none.here"))}</p>
        {offline && (
          <Notice tone="warning" action={{ label: t("work.retry"), onClick: () => void read() }}>
            {away}
          </Notice>
        )}
        {body}
        {task && <div className="wk-foot">{task.outside ? <p className="wk-quiet">{t("work.outside")}</p> : toTalk}</div>}
      </div>
    </div>
  );
}

function Asked({ id, ask, outside, disabled, onAnswer }: { id: string; ask: AskedRequest; outside: boolean; disabled: boolean; onAnswer: (a: Answer) => void }) {
  const { t, lang } = useLang();
  const said = lang === "zh" && ask.zh ? ask.zh : { title: ask.title, detail: ask.detail };
  const box = `work:${id}:${ask.id}`, word = toolWord(ask.tool);
  if (ask.atComputer) return <AtComputer ask={ask} />;
  if (ask.questions?.length) return <Questions box={box} ask={ask} disabled={disabled} onAnswer={onAnswer} />;
  return (
    <section className="wk-card" aria-label={t("work.wantsTo")}>
      <p className="wk-what">
        <span>{ask.who ? t("work.from", { who: ask.who }) : t("work.wantsTo")}</span>
        <b>{word ? t(word) : ask.tool}</b>
      </p>
      {said.title && <AskedText className="wk-title-text" text={said.title} />}
      {ask.body && <AskedText text={ask.body} />}
      {said.detail && (
        <p className="wk-why">
          <b>{t("work.why")}</b> {said.detail}
        </p>
      )}
      <div className="wk-actions two">
        <button type="button" className="btn2" disabled={disabled} onClick={() => onAnswer({ decision: "deny" })}>
          {t("work.refuse")}
        </button>
        <button type="button" className="btn2 primary" disabled={disabled} onClick={() => onAnswer({ decision: "allow" })}>
          {t("work.allow")}
        </button>
      </div>
      {!!ask.scopes?.length && (
        <div className="wk-actions">
          {ask.scopes.map((s) => (
            <button key={s} type="button" className="btn2 wk-more" disabled={disabled} onClick={() => onAnswer({ decision: "allow", scope: s })}>
              {t(s === "session" ? "develop.t.allowSession" : "perms.always")}
            </button>
          ))}
        </div>
      )}
      {!outside && <WorkSay box={box} label={t("work.instead")} send={t("work.instead.send")} disabled={disabled} onSend={(message) => onAnswer({ decision: "deny", message })} />}
    </section>
  );
}

/** What a session outside ai-space can be told only at its own prompt: read here, answered there. */
function AtComputer({ ask }: { ask: AskedRequest }) {
  const { t } = useLang();
  return (
    <section className="wk-card" aria-label={t("work.asks")}>
      <p className="wk-what">{ask.who ? t("work.from", { who: ask.who }) : t("work.asks")}</p>
      {ask.questions?.map((q) => (
        <div key={q.id} className="wk-question">
          <p dir="auto">{q.question}</p>
          {q.options.length > 0 && <ul className="wk-read">{q.options.map((o) => <li key={o.label} dir="auto">{o.label}</li>)}</ul>}
        </div>
      ))}
      {!ask.questions?.length && ask.title && <AskedText className="wk-title-text" text={ask.title} />}
      {!ask.questions?.length && ask.body && <AskedText text={ask.body} />}
      <p className="wk-quiet">{t("work.atComputer")}</p>
    </section>
  );
}

/** One question with one choice goes on the tap; others with Send. */
function Questions({ box, ask, disabled, onAnswer }: { box: string; ask: AskedRequest; disabled: boolean; onAnswer: (a: Answer) => void }) {
  const { t } = useLang();
  const questions = ask.questions!;
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const alone = questions.length === 1 && !questions[0]!.multiSelect;
  const answerOf = (q: (typeof questions)[number]): string[] => {
    const own = (typed[q.id] ?? "").trim();
    if (!q.multiSelect) return own ? [own] : (picked[q.id] ?? []);
    return [...(picked[q.id] ?? []), ...(own ? [own] : [])];
  };
  const send = (answers: Record<string, string[]>) => onAnswer({ decision: "allow", answers });
  const choose = (q: (typeof questions)[number], label: string) => {
    if (alone) return send({ [q.id]: [label] });
    const was = picked[q.id] ?? [];
    setPicked({ ...picked, [q.id]: q.multiSelect ? (was.includes(label) ? was.filter((l) => l !== label) : [...was, label]) : [label] });
    if (!q.multiSelect) setTyped({ ...typed, [q.id]: "" });
  };
  return (
    <section className="wk-card" aria-label={t("work.asks")}>
      <p className="wk-what">{ask.who ? t("work.from", { who: ask.who }) : t("work.asks")}</p>
      {questions.map((q) => (
        <div key={q.id} className="wk-question">
          <p dir="auto">{q.question}</p>
          {q.options.length > 0 && (
            <div className="wk-options" role={q.multiSelect ? "group" : "radiogroup"} aria-label={q.question}>
              {q.options.map((o) => {
                const on = (picked[q.id] ?? []).includes(o.label) && (q.multiSelect || !(typed[q.id] ?? "").trim());
                return (
                  <button key={o.label} type="button" role={q.multiSelect ? "checkbox" : "radio"} aria-checked={on} className={on ? "on" : ""} disabled={disabled} onClick={() => choose(q, o.label)}>
                    <b>{o.label}</b>
                    {o.description && <small>{o.description}</small>}
                  </button>
                );
              })}
            </div>
          )}
          <WorkSay box={`${box}:${q.id}`} label={t(q.options.length ? "work.own" : "work.type")} disabled={disabled} {...(alone ? { send: t("work.send"), onSend: (own: string) => send({ [q.id]: [own] }) } : { onText: (own: string) => setTyped((all) => ({ ...all, [q.id]: own })) })} />
        </div>
      ))}
      <div className="wk-actions">
        <button type="button" className="btn2" disabled={disabled} onClick={() => onAnswer({ decision: "deny" })}>
          {t("work.skip")}
        </button>
        {!alone && (
          <button type="button" className="btn2 primary" disabled={disabled || questions.some((q) => !answerOf(q).length)} onClick={() => send(Object.fromEntries(questions.map((q) => [q.id, answerOf(q)])))}>
            {t("work.send")}
          </button>
        )}
      </div>
    </section>
  );
}
