import { useEffect, useState } from "react";
import { instant, whenLabel } from "../../shared/time.ts";
import type { Approval, Order, TopicState } from "../../shared/types.ts";
import { bridge, useApp, useNow, usePolled, useRenderedSignal } from "../app-context.ts";
import { Alert, BackArrow, LeafMark } from "../components/icons.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { Loading, ProblemScreen } from "../components/StateScreen.tsx";
import { useAction } from "../components/ThingCard.tsx";
import { Window, quote } from "../components/Window.tsx";

const STATUS_CLASS: Record<TopicState, string> = { done: "as-detail__status--success", "needs-you": "as-detail__status--warning", failed: "as-detail__status--warning", working: "as-detail__status--live" };

/** An order's screenshot, fetched through the main process (the page loads nothing itself). */
function Shot({ order }: { order: Order }) {
  const { t } = useApp();
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void bridge()
      .orders.image(order.id)
      .then((r) => live && r.ok && setSrc(r.data));
    return () => {
      live = false;
    };
  }, [order.id]);
  return src ? <img className="as-rail__shot" src={src} alt={t("detail.screenshot")} title={t("detail.screenshot")} /> : null;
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
            <p className="as-ask__q">{q.question || q.header}</p>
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
      <div className="as-detail__actions">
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

export function Thing({ id, from }: { id: number; from: "home" | "all" }) {
  const { info, lang, t, go } = useApp();
  const now = useNow();
  const detail = usePolled(() => bridge().orders.detail(id), [id]);
  const act = useAction(detail.reload);
  useRenderedSignal(!detail.loading);
  // The key's words go into this thing while it is shown (接着说).
  const title = detail.data?.topic.title;
  useEffect(() => {
    bridge().reportRoute(title !== undefined ? { thing: { id, title } } : {});
    return () => bridge().reportRoute({});
  }, [id, title]);
  const back = () => go(from === "all" ? { name: "all" } : { name: "home" });
  const backLabel = from === "all" ? t("home.all") : t("detail.back");

  const shell = (inner: React.ReactNode) => (
    <Window>
      <main className="as-main as-detail">
        <section className="as-detail__main">
          <a className="as-back" onClick={back}>
            <BackArrow />
            {backLabel}
          </a>
          {inner}
        </section>
      </main>
    </Window>
  );
  if (detail.loading) return shell(<Loading />);
  if (detail.problem || !detail.data) return shell(<ProblemScreen problem={detail.problem ?? { kind: "error" }} onRetry={detail.reload} />);

  const { topic, orders, result, approvals } = detail.data;
  const state = topic.state;
  const approval = approvals[0] ?? null;
  const asksQuestions = !!approval?.questions?.length;
  const strip = state !== "needs-you" ? null : approval ? (asksQuestions ? t("detail.ask") : approval.title || approval.detail || t("detail.ask")) : t("detail.askReply");
  const said = [...orders].sort((a, b) => (instant(a.createdAt) || 0) - (instant(b.createdAt) || 0) || a.id - b.id);
  const answer = (decision: "allow" | "deny", answers?: Record<string, string[]>) => act.run(() => bridge().orders.answer(approval!.key, decision, answers));
  const remove = () =>
    act.run(async () => {
      const r = await bridge().orders.remove(topic.id, topic.title);
      if (r.ok && r.data) back();
      return r;
    });

  return (
    <Window>
      <main className="as-main as-detail">
        <section className="as-detail__main">
          <a className="as-back" onClick={back}>
            <BackArrow />
            {backLabel}
          </a>

          <div className="as-detail__head">
            <div>
              <h1 className="as-detail__title">{topic.title}</h1>
              <p className={`as-detail__status ${STATUS_CLASS[state] ?? ""}`}>
                <LeafMark state={state} />
                <b>{t(`state.${state}`)}</b>
                <span className="as-detail__sep">·</span>
                <span>{whenLabel(instant(topic.lastActiveAt), now, lang)}</span>
              </p>
            </div>
          </div>

          {strip && (
            <p className="as-ask-strip">
              <Alert />
              {strip}
            </p>
          )}

          <div className="as-frame">
            <div className="as-frame__page">{result ? <Markdown text={result} /> : <p className="as-frame__page--empty">{state === "working" ? t("detail.working") : t("detail.noResult")}</p>}</div>
          </div>

          {approval && asksQuestions && <Questions key={approval.key} approval={approval} busy={act.busy} onAnswer={answer} />}
          {approval && !asksQuestions && (
            <div className="as-detail__actions">
              <button className="as-btn" disabled={act.busy} onClick={() => answer("allow")}>
                {t("action.confirm")}
              </button>
              <button className="as-btn as-btn--quiet" disabled={act.busy} onClick={() => answer("deny")}>
                {t("action.cancel")}
              </button>
            </div>
          )}
          {act.err && <p className="as-note as-note--danger as-detail__actions">{act.err}</p>}
        </section>

        <aside className="as-rail">
          {said.length > 0 && (
            <div className="as-rail__block">
              <h2 className="as-rail__label">{t("detail.said")}</h2>
              {said.map((o) => (
                <div key={o.id}>
                  <p className="as-rail__said" style={lang === "zh" ? undefined : { textIndent: 0 }}>
                    {quote(o.text, lang)}
                  </p>
                  {o.image && <Shot order={o} />}
                </div>
              ))}
            </div>
          )}
          <div className="as-rail__block">
            <h2 className="as-rail__label">{t("detail.followup")}</h2>
            <div className="as-followup">
              <span className="as-keycap as-keycap--sm">{info.hotkey}</span>
              <p>{info.pressMode === "hold" ? t("detail.followupHint") : t("detail.followupHint.toggle")}</p>
            </div>
          </div>
          <div className="as-rail__foot">
            {(state === "done" || state === "failed") && (
              <>
                <button className="as-btn as-btn--text" disabled={act.busy} onClick={() => act.run(() => bridge().orders.resend(topic.id))}>
                  {state === "failed" ? t("action.retry") : t("action.redo")}
                </button>
                <span>·</span>
              </>
            )}
            <button className="as-btn as-btn--text as-btn--muted-text" disabled={act.busy} onClick={remove}>
              {t("action.delete")}
            </button>
          </div>
        </aside>
      </main>
    </Window>
  );
}
