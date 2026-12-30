import { useState, type ReactNode } from "react";
import type { DelegationView } from "../../space/agents/delegation-view.ts";
import { Glyph } from "../Glyph.tsx";
import { IconButton } from "../Window.tsx";
import { isEnded } from "../ChatWork.tsx";
import { sendJson } from "../api.ts";
import { type Key, useLang } from "../i18n.ts";
import { Avatar, LeadChip, StatusGlyph, useDelegateName } from "../OrdersBits.tsx";
import { IssueLink } from "./OrdersIssues.tsx";
import { ConfirmButton } from "../Controls.tsx";
import { Loading } from "../States.tsx";
import { DELEGATION_GLYPH, type OrderView, type TopicView, leadOf, orderDelegations, resultLine, stepLine } from "../orders-rules.ts";
import { dateTime, relTime } from "../format.ts";
import { imeKey } from "../ime-keys.ts";
import { chatHref } from "../panel-link.ts";
import { type LiveRun, agentPath, useLiveRun } from "../run-follow.ts";
import { EFFORT_KEY, PERM_KEY } from "../run-options.ts";
import { stored } from "../storage.ts";

/**
 * The Orders window's right rail (docs/orders.md#the-command-desk-page-as-built): a stack of titled
 * cards about the open topic, each folding away (remembered in the browser). Agents: its delegations,
 * a card each that opens it in the centre. Orders: the topic's orders with how they came and their
 * actions. Topic: its lead, model, mode, effort and permission as facts, and Open in chat, Rename,
 * Done (when it waits for the person or failed), Archive. It stays on the topic while one of its delegations is open.
 */

const VIA_KEY: Record<string, Key> = { voice: "orders.viaVoice", type: "orders.viaType", screenshot: "orders.viaScreenshot", share: "orders.viaShare", pick: "orders.viaPick", paste: "orders.viaPaste", schedule: "orders.viaSchedule", fix: "orders.viaFix", inbox: "orders.viaInbox", pr: "orders.viaPr", issue: "orders.viaIssue", review: "orders.viaReview", race: "orders.viaRace", goal: "orders.viaGoal" };
const FOLD_KEY = "orders-rail-folded";

function readFolded(): string[] {
  const v = stored.getJson(FOLD_KEY);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** Which of the rail's cards are folded, remembered in the browser, and the switch of one. */
export function useFolded(): [string[], (id: string) => void] {
  const [folded, setFolded] = useState<string[]>(readFolded);
  const fold = (id: string) => {
    const next = folded.includes(id) ? folded.filter((x) => x !== id) : [...folded, id];
    setFolded(next);
    stored.setJson(FOLD_KEY, next);
  };
  return [folded, fold];
}

/** One of the rail's cards: a heading that folds it, its count, its body. */
export function RailCard({ id, title, count, folded, onFold, children }: { id: string; title: string; count?: number; folded: boolean; onFold: () => void; children: ReactNode }) {
  return (
    <section className={`orders-rail-card${folded ? " folded" : ""}`} aria-label={title}>
      <button type="button" className="orders-rail-card-head" aria-expanded={!folded} aria-controls={`orders-rail-${id}`} onClick={onFold}>
        <Glyph name="chevron" size={12} weight={1.4} className="orders-rail-chev" />
        <span>{title}</span>
        {count !== undefined && <span className="orders-rail-count">{count}</span>}
      </button>
      {!folded && <div className="orders-rail-card-body" id={`orders-rail-${id}`}>{children}</div>}
    </section>
  );
}

export default function OrdersRail({ topic, delegations, orders, picked, pickedRun, onPick, act, onChanged, err, onHide, renameAt, modelName, canFinish, onForked }: {
  topic: TopicView;
  delegations: DelegationView[];
  orders: OrderView[] | null;
  /** The delegation open in the centre, if one is. */
  picked: number | null;
  /** That delegation's run as the centre follows it, so its card opens no second stream. */
  pickedRun?: LiveRun;
  onPick: (delegation: number) => void;
  /** Run a change and refresh the window, showing why it failed if it did. */
  act: (p: Promise<unknown>) => void;
  /** A followed delegate's run ended: read the window's data again. */
  onChanged: () => void;
  err: string;
  onHide: () => void;
  /** `/rename` from the box: start renaming, once per value. */
  renameAt?: number;
  /** The topic waits for the person or failed and nothing of it runs (`canFinish`): Done is shown. */
  canFinish?: boolean;
  /** The topic's model by name ("haiku"), as the box's pill names it. */
  modelName?: string;
  /** The topic was forked (docs/sessions.md#forking-a-topic): open the new one. */
  onForked?: (topic: number) => void;
}) {
  const { lang, t } = useLang();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [folded, fold] = useFolded();
  const [lastRename, setLastRename] = useState(renameAt);
  if (renameAt !== lastRename) {
    setLastRename(renameAt);
    if (renameAt) setRenaming(topic.title);
  }
  const rename = () => {
    if (renaming?.trim() && renaming.trim() !== topic.title) act(sendJson("PATCH", `/api/orders/topics/${topic.id}`, { title: renaming.trim() }));
    setRenaming(null);
  };
  const lead = leadOf(topic);
  return (
    <>
      <div className="orders-rail-head">
        <IconButton icon="back" label={t("common.back")} className="orders-rail-back" onClick={onHide} />
        <b>{t("orders.info")}</b>
      </div>
      <div className="orders-rail-body">
        {err && <p className="orders-err" role="alert">{err}</p>}
        {delegations.length > 0 && (
          <RailCard id="agents" title={t("orders.rail.agents")} count={delegations.length} folded={folded.includes("agents")} onFold={() => fold("agents")}>
            {orderDelegations(delegations).map((d) => <DelegationCard key={d.id} d={d} on={d.id === picked} run={d.id === picked ? pickedRun : undefined} onPick={() => onPick(d.id)} onChanged={onChanged} />)}
          </RailCard>
        )}
        <RailCard id="orders" title={t("orders.records")} count={orders?.length} folded={folded.includes("orders")} onFold={() => fold("orders")}>
          {orders === null && <Loading small />}
          {(orders ?? []).map((o) => (
            <div key={o.id} className={`orders-order${o.waiting ? " waiting" : ""}`}>
              <div className="orders-order-meta">
                <span className="orders-order-label">{o.label}</span>
                <span title={dateTime(o.createdAt, lang)}>{relTime(o.createdAt, lang)}</span>
                {o.via && VIA_KEY[o.via] && <span>{t(VIA_KEY[o.via]!)}</span>}
                {o.queued ? <span className="orders-order-flag">{t("orders.queue.flag")}</span> : o.waiting && <span className="orders-order-flag">{t("orders.waitingShort")}</span>}
                {o.notRead && <span className="orders-order-flag">{t("orders.notRead")}</span>}
                {o.routedBy === "import" && <span>{t("orders.importedOrder")}</span>}
              </div>
              <div className="orders-order-text">{o.text}</div>
              {o.image && (
                <a href={o.image.url} target="_blank" rel="noopener noreferrer">
                  <img className="orders-shot" src={o.image.url} alt={t("orders.screenshot")} loading="lazy" />
                </a>
              )}
              <div className="orders-order-actions">
                {o.waiting && topic.state === "failed" && (
                  <button type="button" className="btn2 sm" onClick={() => act(sendJson("POST", `/api/orders/${o.id}/resend`))}>
                    {t("orders.resend")}
                  </button>
                )}
                {o.notRead && (
                  <button type="button" className="btn2 sm" onClick={() => act(sendJson("POST", `/api/orders/${o.id}/now`))}>
                    {t("orders.resend")}
                  </button>
                )}
                <button type="button" className="btn2 sm" onClick={() => act(sendJson("POST", `/api/orders/${o.id}/move`, { title: firstLine(o.text).slice(0, 40) || t("orders.title") }))}>
                  {t("orders.moveNew")}
                </button>
                <ConfirmButton label={t("orders.delete")} ask={t("orders.deleteAsk")} onConfirm={() => act(sendJson("DELETE", `/api/orders/${o.id}`))} />
              </div>
            </div>
          ))}
        </RailCard>
        <RailCard id="topic" title={t("orders.topic")} folded={folded.includes("topic")} onFold={() => fold("topic")}>
          <dl className="orders-facts">
            <dt>{t("orders.fact.lead")}</dt>
            <dd><LeadChip lead={lead} /></dd>
            {topic.issue && (
              <>
                <dt>{t("orders.fact.issue")}</dt>
                <dd><IssueLink issue={topic.issue} /></dd>
              </>
            )}
            <dt>{t("orders.team.model")}</dt>
            <dd>{topic.model ? modelName ?? topic.model : t("orders.model.default")}{topic.runtime ? <small> · {topic.runtime}</small> : null}</dd>
            <dt>{t("orders.mode")}</dt>
            <dd>{topic.mode === "plan" ? t("orders.mode.plan") : t("orders.mode.default")}</dd>
            <dt>{t("orders.effort")}</dt>
            <dd>{topic.effort ? t(EFFORT_KEY[topic.effort] ?? "orders.effort.default") : t("orders.effort.default")}</dd>
            <dt>{t("orders.permission")}</dt>
            <dd>{t(PERM_KEY[lead.permission])}</dd>
            {topic.forkedFrom !== undefined && (
              <>
                <dt>{t("orders.fact.forkedFrom")}</dt>
                <dd>#{topic.forkedFrom}{topic.forkPending ? <small className="orders-fork-note">{t("orders.forkPending")}</small> : null}</dd>
              </>
            )}
          </dl>
          <div className="orders-order-actions">
            {topic.sessionId && (
              <a className="btn2 sm" href={chatHref(lead.agent, topic.sessionId)} target="_blank" rel="noopener noreferrer">
                {t("orders.openChat")} <Glyph name="popout" size={11} />
              </a>
            )}
            {renaming === null ? (
              <button type="button" className="btn2 sm" onClick={() => setRenaming(topic.title)}>
                {t("orders.rename")}
              </button>
            ) : (
              <input className="field sm orders-rename" autoFocus value={renaming} aria-label={t("orders.rename")} onChange={(e) => setRenaming(e.target.value)} onBlur={rename} onKeyDown={(e) => { if (imeKey(e)) return; if (e.key === "Enter") rename(); if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setRenaming(null); } }} />
            )}
            {topic.sessionId && (
              <button type="button" className="btn2 sm" title={t("orders.forkHint")} onClick={() => act(sendJson<{ topic: { id: number } }>("POST", `/api/orders/topics/${topic.id}/fork`).then((r) => onForked?.(r.topic.id)))}>
                <Glyph name="fork" size={12} /> {t("orders.fork")}
              </button>
            )}
            {canFinish && (
              <button type="button" className="btn2 sm" title={t("orders.markDoneHint")} onClick={() => act(sendJson("POST", `/api/orders/topics/${topic.id}/done`))}>
                {t("orders.markDone")}
              </button>
            )}
            <button type="button" className="btn2 sm" onClick={() => act(sendJson("PATCH", `/api/orders/topics/${topic.id}`, { archived: !topic.archived }))}>
              {t(topic.archived ? "orders.unarchive" : "orders.archive")}
            </button>
          </div>
        </RailCard>
      </div>
    </>
  );
}

/** One delegation as a card: who, where, its state, what it asks, and one line of its work (followed while it runs, here unless `run` is given) or its result. */
export function DelegationCard({ d, on, run: given, onPick, onChanged }: { d: DelegationView; on: boolean; run?: LiveRun; onPick: () => void; onChanged: () => void }) {
  const { lang, t } = useLang();
  const delegateName = useDelegateName();
  const ended = isEnded(d);
  const own = useLiveRun(agentPath(d.to.agent, d.to.machine), d.to.runId, !ended && !given, onChanged);
  const run = given ?? own;
  const line = ended ? resultLine(d) : stepLine(run.steps);
  return (
    <button type="button" className={`orders-card ${d.state}${on ? " on" : ""}`} aria-pressed={on} onClick={onPick}>
      <span className="orders-card-head">
        <Avatar name={delegateName(d)} size="sm" />
        <strong>{delegateName(d)}</strong>
        {d.to.machine && <small className="orders-card-dim">{t("dlg.onMachine", { machine: d.to.machine })}</small>}
        <small className="orders-card-dim chat-dlg-id" title={dateTime(d.createdAt, lang)}>#{d.id}</small>
        <span className="orders-card-state">
          <StatusGlyph kind={DELEGATION_GLYPH[d.state]} label={t(`dlg.state.${d.state}`)} />
          {t(`dlg.state.${d.state}`)}
        </span>
      </span>
      {d.state === "waiting" && d.asking.length > 0 && <span className="orders-card-asking">{d.asking.map((a, i) => <span key={i}>{a}</span>)}</span>}
      {!ended && d.unreachableSince && <span className="chat-dlg-note" title={dateTime(d.unreachableSince, lang)}>{t("dlg.unreachable", { machine: d.to.machine, time: relTime(d.unreachableSince, lang) })}</span>}
      {line && <span className="orders-card-line">{line}</span>}
    </button>
  );
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}
