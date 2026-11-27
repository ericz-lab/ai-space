import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { askWords, isQuestion } from "../../shared/things.ts";
import { durationWords, type StopTarget, type ThreadItem } from "../../shared/thread.ts";
import { clock, instant, rowTime, whenLabel } from "../../shared/time.ts";
import type { Approval, TopicState } from "../../shared/types.ts";
import { bridge, useApp, useNow, usePolled, useRenderedSignal } from "../app-context.ts";
import { useAction } from "../components/actions.ts";
import { Composer } from "../components/Composer.tsx";
import { BackArrow, Chevron, HelperChevron, HelperMark, LeafMark, MicSmall, StepGlyph } from "../components/icons.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { Loading, ProblemScreen } from "../components/StateScreen.tsx";
import { nowWords, stepWords } from "../components/steps.ts";
import { Window } from "../components/Window.tsx";

const STATUS_CLASS: Record<TopicState, string> = { done: "as-detail__status--success", "needs-you": "as-detail__status--warning", failed: "as-detail__status--warning", working: "as-detail__status--live" };
const STATE_WORD: Record<TopicState, string> = { done: "as-state--done", "needs-you": "as-state--confirm", failed: "as-state--failed", working: "as-state--live" };

/** A clock that ticks every second while `on` (the working line's seconds). */
function useSeconds(on: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/** An order's screenshot, fetched through the main process (the page loads nothing itself). */
function Shot({ orderId }: { orderId: number }) {
  const { t } = useApp();
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void bridge()
      .orders.image(orderId)
      .then((r) => live && r.ok && setSrc(r.data));
    return () => {
      live = false;
    };
  }, [orderId]);
  return src ? <img className="as-said__shot" src={src} alt={t("thread.screenshot")} title={t("thread.screenshot")} /> : null;
}

function Said({ item, now }: { item: Extract<ThreadItem, { kind: "said" }>; now: number }) {
  const { lang, t } = useApp();
  return (
    <div className="as-said">
      {item.image && item.orderId !== undefined && <Shot orderId={item.orderId} />}
      <p className="as-said__bubble">{item.text}</p>
      <span className="as-said__time" title={item.voice ? t("thread.voice") : undefined}>
        {item.voice && <MicSmall />}
        {item.at ? whenLabel(item.at, now, lang) : ""}
      </span>
    </div>
  );
}

function Worked({ item, now }: { item: Extract<ThreadItem, { kind: "worked" }>; now: number }) {
  const { lang, t } = useApp();
  const [open, setOpen] = useState(item.running);
  const has = item.steps.length > 0 || item.more > 0;
  const label =
    item.startedAt === null
      ? t("thread.workedSteps")
      : item.running || item.endedAt === null
        ? t("thread.workedSoFar", { d: durationWords(now - item.startedAt, lang) })
        : t("thread.worked", { d: durationWords(item.endedAt - item.startedAt, lang) });
  return (
    <div className={`as-worked${open && has ? " as-worked--open" : ""}`}>
      <button className="as-worked__toggle" disabled={!has} onClick={() => setOpen(!open)}>
        {label}
        {has && <Chevron />}
      </button>
      {open && has && (
        <ul className="as-worked__steps">
          {item.steps.map((s, n) => {
            const words = stepWords(s, t);
            const named = s.name && (s.kind === "read" || s.kind === "edit" || s.kind === "app");
            return (
              <li key={n} className="as-wstep">
                <StepGlyph kind={s.kind} />
                <span>{named ? <StepNamed words={words} name={s.name!} lang={lang} /> : words}</span>
              </li>
            );
          })}
          {item.more > 0 && (
            <li className="as-wstep">
              <StepGlyph kind="more" />
              <span>{t("step.more", { n: item.more })}</span>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

/** "读了「name」" with the name in bold, as the board writes it. */
function StepNamed({ words, name, lang }: { words: string; name: string; lang: "zh" | "en" }) {
  const quoted = lang === "zh" ? `「${name}」` : `“${name}”`;
  const at = words.indexOf(quoted);
  if (at < 0) return <>{words}</>;
  return (
    <>
      {words.slice(0, at)}
      <b>{quoted}</b>
      {words.slice(at + quoted.length)}
    </>
  );
}

function Helper({ item, now }: { item: Extract<ThreadItem, { kind: "helper" }>; now: number }) {
  const { lang, t } = useApp();
  const [open, setOpen] = useState(item.open);
  const has = !!item.body;
  const name = <b>{item.title}</b>;
  const head =
    item.state === "running" ? (
      <span>
        {t("thread.helper.to")} {name}
      </span>
    ) : (
      <span>
        {name} {t(item.state === "done" ? "thread.helper.done" : item.state === "stopped" ? "thread.helper.stopped" : item.state === "waiting" ? "thread.helper.waiting" : "thread.helper.failed")}
      </span>
    );
  return (
    <div className="as-helper">
      <div className="as-helper__head" onClick={() => has && setOpen(!open)} style={has ? undefined : { cursor: "default" }}>
        <HelperMark state={item.state} />
        {head}
        <span className="as-helper__time">{item.at ? rowTime(item.at, now, lang) : ""}</span>
        {has && <HelperChevron open={open} />}
      </div>
      {open && has && (
        <div className="as-helper__body">
          <Markdown text={item.body} />
        </div>
      )}
    </div>
  );
}

/** A question the run asks, with its options to pick; 提交 sends the picks, 取消 declines. */
function Questions({ approval, busy, onAnswer }: { approval: Approval; busy: boolean; onAnswer: (decision: "allow" | "deny", answers?: Record<string, string[]>) => void }) {
  const { t } = useApp();
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const qs = approval.questions ?? [];
  const toggle = (qid: string, label: string, multi: boolean) =>
    setPicked((p) => {
      const cur = p[qid] ?? [];
      return { ...p, [qid]: multi ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : [label] };
    });
  const complete = qs.every((q) => (picked[q.id] ?? []).length > 0);
  return (
    <>
      <div className="as-asks">
        {qs.map((q) => (
          <div key={q.id}>
            <p className="as-askcard__q">{q.question || q.header}</p>
            <div className="as-ask__opts">
              {q.options.map((o) => (
                <button key={o.label} className={`as-filter as-ask__opt${(picked[q.id] ?? []).includes(o.label) ? " as-filter--selected" : ""}`} title={o.description} onClick={() => toggle(q.id, o.label, q.multiSelect)}>
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="as-askcard__actions">
        <button className="as-btn" disabled={busy || !complete} onClick={() => onAnswer("allow", picked)}>
          {t("action.send")}
        </button>
        <button className="as-btn as-btn--quiet" disabled={busy} onClick={() => onAnswer("deny")}>
          {t("action.cancel")}
        </button>
      </div>
    </>
  );
}

/** 等你确认 (thread-needs-you.html): what it wants to do in plain words, the reason, the one ink button. */
function Ask({ approval, onDone }: { approval: Approval; onDone: () => void }) {
  const { t } = useApp();
  const act = useAction(onDone);
  const w = askWords(approval);
  const answer = (decision: "allow" | "deny", answers?: Record<string, string[]>) => void act.run(() => bridge().orders.answer(approval.key, decision, answers));
  const q =
    w.kind === "question" ? null : w.kind === "edit" && w.name ? t("ask.edit.named", { name: w.name }) : w.kind === "web" && w.name ? t("ask.web.named", { name: w.name }) : t(`ask.${w.kind}`);
  return (
    <div className="as-askcard">
      {w.kind === "question" ? (
        <Questions approval={approval} busy={act.busy} onAnswer={answer} />
      ) : (
        <>
          <p className="as-askcard__q">{q}</p>
          {w.reason && <p className="as-askcard__why">{w.reason}</p>}
          <div className="as-askcard__actions">
            <button className="as-btn" disabled={act.busy} onClick={() => answer("allow")}>
              {t("action.confirm")}
            </button>
            <button className="as-btn as-btn--quiet" disabled={act.busy} onClick={() => answer("deny")}>
              {t("action.cancel")}
            </button>
          </div>
        </>
      )}
      {act.err && <p className="as-askcard__why as-note--danger">{act.err}</p>}
    </div>
  );
}

/** 正在做 (thread-working.html): the current step, the seconds, and 停下, which asks first, inline. */
function Working({ item, onDone }: { item: Extract<ThreadItem, { kind: "working" }>; onDone: () => void }) {
  const { lang, t } = useApp();
  const now = useSeconds(true);
  const act = useAction(onDone);
  const [asking, setAsking] = useState(false);
  const stop = (target: StopTarget) => void act.run(() => bridge().orders.stop(target)).then(() => setAsking(false));
  const words = item.helper ? t("thread.helperWorking", { name: item.helper }) : nowWords(item.step, t);
  return (
    <div className="as-working">
      <LeafMark state="working" />
      <span className="as-working__step">{words}</span>
      {item.since > 0 && <span className="as-working__sec">{durationWords(now - item.since, lang)}</span>}
      {item.stop &&
        (asking ? (
          <span className="as-working__ask">
            <span>{t("thread.stopAsk")}</span>
            <button className="as-btn as-btn--text as-btn--danger-text" disabled={act.busy} onClick={() => stop(item.stop!)}>
              {t("thread.stop")}
            </button>
            <button className="as-btn as-btn--text as-btn--muted-text" onClick={() => setAsking(false)}>
              {t("thread.stopKeep")}
            </button>
          </span>
        ) : (
          <button className="as-btn as-btn--text as-btn--muted-text" onClick={() => setAsking(true)}>
            {t("thread.stop")}
          </button>
        ))}
      {act.err && <span className="as-hrow__why">{act.err}</span>}
    </div>
  );
}

/**
 * A thing as a thread (thread-*.html): what the person said, what the work took and did, its
 * words, the helpers, what waits for the person and what is being done now, newest at the
 * bottom, with a composer to say more into it.
 */
export function Thing({ id }: { id: number }) {
  const { lang, t, go } = useApp();
  const now = useNow();
  const detail = usePolled(() => bridge().orders.detail(id), [id]);
  const act = useAction(detail.reload);
  const [deleting, setDeleting] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const first = useRef(true);
  useRenderedSignal(!detail.loading);
  // The key's words go into this thing while it is shown (接着说).
  const title = detail.data?.topic.title;
  useEffect(() => {
    bridge().reportRoute(title !== undefined ? { thing: { id, title } } : {});
    return () => bridge().reportRoute({});
  }, [id, title]);
  const items = detail.data?.items;
  const running = !!items?.some((i) => i.kind === "working" || (i.kind === "worked" && i.running));
  const tick = useSeconds(running);
  // Start at the newest item, and stay there as items arrive unless the person scrolled up.
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !items) return;
    if (first.current || atEnd.current) el.scrollTop = el.scrollHeight;
    first.current = false;
  }, [items]);
  const back = () => go({ name: "home" });

  const backLink = (
    <a className="as-back" onClick={back}>
      <BackArrow />
      {t("nav.home")}
    </a>
  );
  const shell = (inner: React.ReactNode) => (
    <Window>
      <main className="as-main as-thread">
        <div className="as-thead">
          <div className="as-tcol">{backLink}</div>
        </div>
        <div className="as-tscroll">
          <div className="as-tcol as-tflow">{inner}</div>
        </div>
      </main>
    </Window>
  );
  if (detail.loading) return shell(<Loading />);
  if (detail.problem || !detail.data) return shell(<ProblemScreen problem={detail.problem ?? { kind: "error" }} onRetry={detail.reload} />);

  const { topic, resend } = detail.data;
  const list = detail.data.items;
  const state = topic.state;
  const working = list.find((i): i is Extract<ThreadItem, { kind: "working" }> => i.kind === "working");
  const hasAsk = list.some((i) => i.kind === "ask");
  // As on the list: waiting with nothing to confirm (a question, or no approval yet) is 等你回答.
  const word = state === "needs-you" && !list.some((i) => i.kind === "ask" && !isQuestion(i.approval)) ? "asking" : state;
  const when = state === "working" && working?.since ? t("thread.started", { time: clock(working.since) }) : whenLabel(instant(topic.lastActiveAt), now, lang);
  const remove = () =>
    void act.run(async () => {
      const r = await bridge().orders.remove(topic.id);
      if (r.ok) back();
      return r;
    });
  const sent = () => {
    atEnd.current = true;
    detail.reload();
  };

  return (
    <Window>
      <main className="as-main as-thread">
        <div className="as-thead">
          <div className="as-tcol">
            {backLink}
            <div className="as-thead__row">
              <div className="as-thead__what">
                <h1 className="as-detail__title">{topic.title}</h1>
                <p className={`as-detail__status ${STATUS_CLASS[state] ?? ""}`}>
                  <LeafMark state={state} />
                  <b>
                    <span className={STATE_WORD[state]}>{t(`state.${word}`)}</span>
                  </b>
                  <span className="as-detail__sep">·</span>
                  <span>{when}</span>
                </p>
              </div>
              {!deleting && (
                <div className="as-thead__tools">
                  {resend !== null && state !== "working" && (
                    <>
                      <button className="as-btn as-btn--text as-btn--muted-text" disabled={act.busy} onClick={() => void act.run(() => bridge().orders.resend(topic.id))}>
                        {state === "failed" ? t("action.retry") : t("action.redo")}
                      </button>
                      <span>·</span>
                    </>
                  )}
                  <button className="as-btn as-btn--text as-btn--muted-text" disabled={act.busy} onClick={() => setDeleting(true)}>
                    {t("action.delete")}
                  </button>
                </div>
              )}
            </div>
            {deleting && (
              <div className="as-thead__confirm">
                <span>{t("thread.deleteAsk")}</span>
                <button className="as-btn as-btn--sm as-btn--quiet as-btn--danger-text" disabled={act.busy} onClick={remove}>
                  {t("action.delete")}
                </button>
                <button className="as-btn as-btn--sm as-btn--text as-btn--muted-text" onClick={() => setDeleting(false)}>
                  {t("thread.deleteKeep")}
                </button>
              </div>
            )}
            {act.err && <p className="as-thead__err">{act.err}</p>}
          </div>
        </div>

        <div
          className="as-tscroll"
          ref={scroll}
          onScroll={(e) => {
            const el = e.currentTarget;
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}
        >
          <div className="as-tcol as-tflow">
            {list.map((it) => {
              if (it.kind === "said") return <Said key={it.key} item={it} now={now} />;
              if (it.kind === "worked") return <Worked key={it.key} item={it} now={tick} />;
              if (it.kind === "reply")
                return (
                  <div key={it.key} className="as-reply">
                    <Markdown text={it.text} />
                  </div>
                );
              if (it.kind === "helper") return <Helper key={it.key} item={it} now={now} />;
              if (it.kind === "ask") return <Ask key={it.key} approval={it.approval} onDone={detail.reload} />;
              if (it.kind === "note")
                return (
                  <p key={it.key} className="as-tnote">
                    {t("thread.notStarted")}
                  </p>
                );
              return <Working key={it.key} item={it} onDone={detail.reload} />;
            })}
          </div>
        </div>

        <Composer topicId={topic.id} quiet={hasAsk} onSent={sent} />
      </main>
    </Window>
  );
}
