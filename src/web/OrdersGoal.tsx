import { useEffect, useRef, useState } from "react";
import { Glyph } from "./ChatToolRow.tsx";
import { ConfirmButton } from "./Controls.tsx";
import { sendJson } from "./api.ts";
import { dateTime, relTime } from "./format.ts";
import { useLang } from "./i18n.ts";
import { DEFAULT_ROUNDS, type GoalCheckView, type GoalDraft, type GoalView, MAX_GOAL_TEXT, MAX_ROUNDS, draftBody, draftOk, goalLive, lastCheck } from "./orders-goal.ts";

/**
 * A topic's goal on the Orders page (docs/orders.md#goals): the strip above the conversation (the goal,
 * when it is done, "round 2 of 3" or where it stands, the last verdict and every verdict folded, Edit and
 * Clear), the form that sets it (here and in New order's box), and the goal check's message in the
 * conversation, drawn as the check's and not as the person's words.
 */

/** The goal's two lines and its rounds; `compact` lays them out for the message box. */
export function GoalForm({ draft, onChange, compact }: { draft: GoalDraft; onChange: (d: GoalDraft) => void; compact?: boolean }) {
  const { t } = useLang();
  return (
    <div className={`orders-goal-form${compact ? " compact" : ""}`}>
      <label className="orders-goal-field">
        <span>{t("orders.goal.text")}</span>
        <input className="field sm" value={draft.text} maxLength={MAX_GOAL_TEXT} placeholder={t("orders.goal.textHint")} onChange={(e) => onChange({ ...draft, text: e.target.value })} />
      </label>
      <label className="orders-goal-field">
        <span>{t("orders.goal.doneWhen")}</span>
        <input className="field sm" value={draft.doneWhen} maxLength={MAX_GOAL_TEXT} placeholder={t("orders.goal.doneWhenHint")} onChange={(e) => onChange({ ...draft, doneWhen: e.target.value })} />
      </label>
      <label className="orders-goal-field rounds">
        <span>{t("orders.goal.rounds")}</span>
        <select className="field sm" value={draft.maxRounds} onChange={(e) => onChange({ ...draft, maxRounds: Number(e.target.value) })}>
          {Array.from({ length: MAX_ROUNDS }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
    </div>
  );
}

export const emptyDraft = (): GoalDraft => ({ text: "", doneWhen: "", maxRounds: DEFAULT_ROUNDS });

/** Where the goal stands, in one short phrase. */
function standing(g: GoalView, t: ReturnType<typeof useLang>["t"]): string {
  if (g.status === "checking") return t("orders.goal.st.checking");
  if (g.status === "active") return g.rounds ? t("orders.goal.round", { n: g.rounds, max: g.maxRounds }) : t("orders.goal.st.active");
  if (g.status === "stalled") return t("orders.goal.st.stalled", { n: g.rounds });
  return t(`orders.goal.st.${g.status}`);
}

function CheckLine({ c }: { c: GoalCheckView }) {
  const { lang, t } = useLang();
  return (
    <li className={`orders-goal-check ${c.verdict}`}>
      <span className="orders-goal-verdict">{t(`orders.goal.v.${c.verdict}`)}</span>
      <span className="orders-goal-when" title={dateTime(c.at, lang)}>{c.round ? t("orders.goal.after", { n: c.round }) : t("orders.goal.afterFirst")} · {relTime(c.at, lang)}</span>
      <span className="orders-goal-reason">{c.reason}</span>
    </li>
  );
}

/**
 * The strip above a topic's conversation: its goal and where it stands, nothing when it has none.
 * The box's Goal pill opens its form (`editAt`, once per value). Saving and clearing go to
 * `PUT|DELETE /api/orders/topics/:id/goal`; the window reads the topic again after.
 */
export function GoalStrip({ topicId, goal, archived, onChanged, editAt, initialEditing }: { topicId: number; goal?: GoalView; archived: boolean; onChanged: () => void; editAt?: number; /** Drawn with the form open (a static render: tests). */ initialEditing?: boolean }) {
  const { t } = useLang();
  const [editing, setEditing] = useState(initialEditing ?? false);
  const [draft, setDraft] = useState<GoalDraft>(goal ? { text: goal.text, doneWhen: goal.doneWhen, maxRounds: goal.maxRounds } : emptyDraft());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = (p: Promise<unknown>) => {
    setBusy(true);
    p.then(() => { setErr(""); setEditing(false); onChanged(); })
      .catch((e) => setErr(String((e as Error).message || e)))
      .finally(() => setBusy(false));
  };
  const open = () => {
    setDraft(goal ? { text: goal.text, doneWhen: goal.doneWhen, maxRounds: goal.maxRounds } : emptyDraft());
    setEditing(true);
  };
  // Only a press after this strip was drawn opens it: the value a strip starts with is an older topic's.
  const seen = useRef(editAt);
  useEffect(() => {
    if (editAt === seen.current) return;
    seen.current = editAt;
    if (!archived) open();
  }, [editAt]);
  if (!goal && !editing) return null;
  if (editing) {
    return (
      <section className="orders-goal editing" aria-label={t("orders.goal")}>
        <GoalForm draft={draft} onChange={setDraft} />
        <p className="orders-goal-note">{t("orders.goal.note")}</p>
        <div className="orders-goal-actions">
          <button type="button" className="btn2 sm" onClick={() => { setEditing(false); setErr(""); }}>{t("common.cancel")}</button>
          <button type="button" className="btn2 sm primary" disabled={!draftOk(draft) || busy} onClick={() => send(sendJson("PUT", `/api/orders/topics/${topicId}/goal`, draftBody(draft)))}>{t("orders.goal.save")}</button>
        </div>
        {err && <p className="orders-err" role="alert">{err}</p>}
      </section>
    );
  }
  const g = goal!;
  const last = lastCheck(g);
  const earlier = g.checks.slice(0, -1);
  return (
    <section className={`orders-goal st-${g.status}`} aria-label={t("orders.goal")}>
      <div className="orders-goal-head">
        <Glyph name="goal" size={14} className="orders-goal-glyph" />
        <span className="orders-goal-label">{t("orders.goal")}</span>
        <span className={`orders-goal-standing${goalLive(g) ? " live" : ""}`} role="status">{standing(g, t)}</span>
        {!archived && (
          <span className="orders-goal-tools">
            <button type="button" className="btn2 sm ghost" disabled={busy} onClick={open}>{t("orders.goal.edit")}</button>
            <ConfirmButton className="btn2 sm ghost" label={t("orders.goal.clear")} ask={t("orders.goal.clearAsk")} disabled={busy} onConfirm={() => send(sendJson("DELETE", `/api/orders/topics/${topicId}/goal`))} />
          </span>
        )}
      </div>
      <p className="orders-goal-text">{g.text}</p>
      <p className="orders-goal-done"><span>{t("orders.goal.doneWhen")}</span> {g.doneWhen}</p>
      {last && <ul className="orders-goal-checks last" aria-label={t("orders.goal.last")}><CheckLine c={last} /></ul>}
      {earlier.length > 0 && (
        <details className="orders-goal-more">
          <summary>{t("orders.goal.checks", { n: g.checks.length })}</summary>
          <ul className="orders-goal-checks">{earlier.map((c, i) => <CheckLine key={i} c={c} />)}</ul>
        </details>
      )}
      {err && <p className="orders-err" role="alert">{err}</p>}
    </section>
  );
}

/** A goal round's message in the conversation: the check's, with its round and why it was not met. */
export function GoalCheckNote({ round, max, reason }: { round: number; max: number; reason: string }) {
  const { t } = useLang();
  return (
    <div className="orders-goal-msg" role="note">
      <Glyph name="goal" size={13} />
      <span className="orders-goal-msg-head">{t("orders.goal.checkMsg", { n: round, max })}</span>
      {reason && <span className="orders-goal-msg-reason">{t("orders.goal.v.not-met")} · {reason}</span>}
    </div>
  );
}
