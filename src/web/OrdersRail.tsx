import { useState } from "react";
import type { DelegationView } from "../space/agents/delegation-view.ts";
import { FullMark, delegateName, isEnded } from "./ChatWork.tsx";
import { dateTime, relTime, sendJson } from "./api.ts";
import { useLang } from "./i18n.ts";
import { DELEGATION_DOT, orderDelegations, resultLine, stepLine, type OrderView, type TopicView } from "./orders-rules.ts";
import { chatHref } from "./panel-link.ts";
import { agentPath, useLiveRun } from "./run-follow.ts";

/**
 * The Orders window's right rail (docs/orders.md#the-page): facts about the open topic in labelled
 * sections. Delegations, each a card that opens it in the centre; the orders of the topic with
 * their actions; the topic's own actions. It stays on the topic while one of its delegations is open.
 */

const VIA_KEY = { voice: "orders.viaVoice", type: "orders.viaType", screenshot: "orders.viaScreenshot", share: "orders.viaShare", pick: "orders.viaPick", paste: "orders.viaPaste" } as const;
const DIRECTOR = "space/director";

export default function OrdersRail({ topic, delegations, orders, picked, onPick, act, onChanged, err, onHide }: {
  topic: TopicView;
  delegations: DelegationView[];
  orders: OrderView[] | null;
  /** The delegation open in the centre, if one is. */
  picked: number | null;
  onPick: (delegation: number) => void;
  /** Run a change and refresh the window, showing why it failed if it did. */
  act: (p: Promise<unknown>) => void;
  /** A followed delegate's run ended: read the window's data again. */
  onChanged: () => void;
  err: string;
  onHide: () => void;
}) {
  const { lang, t } = useLang();
  const [renaming, setRenaming] = useState<string | null>(null);
  const rename = () => {
    if (renaming?.trim() && renaming.trim() !== topic.title) act(sendJson("PATCH", `/api/orders/topics/${topic.id}`, { title: renaming.trim() }));
    setRenaming(null);
  };
  return (
    <>
      <div className="orders-rail-head">
        <button type="button" className="chat-hbtn back orders-rail-back" title={t("common.back")} aria-label={t("common.back")} onClick={onHide}>
          ‹
        </button>
        <b>{t("orders.info")}</b>
      </div>
      <div className="orders-rail-body">
        {err && <p className="orders-err" role="alert">{err}</p>}
        {delegations.length > 0 && (
          <section className="orders-rail-section" aria-label={t("orders.delegations")}>
            <p className="orders-head">{t("orders.delegations")}</p>
            {orderDelegations(delegations).map((d) => <DelegationCard key={d.id} d={d} on={d.id === picked} onPick={() => onPick(d.id)} onChanged={onChanged} />)}
          </section>
        )}
        <section className="orders-rail-section" aria-label={t("orders.records")}>
          <p className="orders-head">{t("orders.records")}</p>
          {orders === null && <p className="task-desc">{t("common.loading")}</p>}
          {(orders ?? []).map((o) => (
            <div key={o.id} className={`orders-order${o.waiting ? " waiting" : ""}`}>
              <div className="task-meta">
                <span className="task-badge">{o.label}</span>
                <span title={dateTime(o.createdAt, lang)}>{relTime(o.createdAt, lang)}</span>
                {o.via && o.via in VIA_KEY && <span>{t(VIA_KEY[o.via as keyof typeof VIA_KEY])}</span>}
                {o.waiting && <span className="task-on">{t("orders.waiting")}</span>}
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
                  <button type="button" className="inbox-pill" onClick={() => act(sendJson("POST", `/api/orders/${o.id}/resend`))}>
                    {t("orders.resend")}
                  </button>
                )}
                <button type="button" className="inbox-pill" onClick={() => act(sendJson("POST", `/api/orders/${o.id}/move`, { title: firstLine(o.text).slice(0, 40) || t("orders.title") }))}>
                  {t("orders.moveNew")}
                </button>
                <button type="button" className="inbox-pill" onClick={() => confirm(t("orders.deleteConfirm")) && act(sendJson("DELETE", `/api/orders/${o.id}`))}>
                  {t("orders.delete")}
                </button>
              </div>
            </div>
          ))}
        </section>
        <section className="orders-rail-section" aria-label={t("orders.topic")}>
          <p className="orders-head">{t("orders.topic")}</p>
          <div className="inbox-actions">
            {topic.sessionId && (
              <a className="inbox-pill" href={chatHref(DIRECTOR, topic.sessionId)} target="_blank" rel="noopener noreferrer">
                {t("orders.openChat")} ↗
              </a>
            )}
            {renaming === null ? (
              <button type="button" className="inbox-pill" onClick={() => setRenaming(topic.title)}>
                {t("orders.rename")}
              </button>
            ) : (
              <input className="setselect orders-rename" autoFocus value={renaming} aria-label={t("orders.rename")} onChange={(e) => setRenaming(e.target.value)} onBlur={rename} onKeyDown={(e) => e.key === "Enter" && rename()} />
            )}
            <button type="button" className="inbox-pill" onClick={() => act(sendJson("PATCH", `/api/orders/topics/${topic.id}`, { archived: !topic.archived }))}>
              {t(topic.archived ? "orders.unarchive" : "orders.archive")}
            </button>
          </div>
        </section>
      </div>
    </>
  );
}

/** One delegation as a card: who, where, its state, what it asks, and one line of its work (followed while it runs) or its result. */
export function DelegationCard({ d, on, onPick, onChanged }: { d: DelegationView; on: boolean; onPick: () => void; onChanged: () => void }) {
  const { lang, t } = useLang();
  const ended = isEnded(d);
  const run = useLiveRun(agentPath(d.to.agent, d.to.machine), d.to.runId, !ended, onChanged);
  const line = ended ? resultLine(d) : stepLine(run.steps);
  return (
    <button type="button" className={`chat-work orders-card ${d.state}${on ? " on" : ""}`} aria-pressed={on} onClick={onPick}>
      <span className="chat-work-head">
        <span className={`status ${DELEGATION_DOT[d.state]}`}>
          <i />
        </span>
        <strong>{delegateName(d)}</strong>
        {d.to.machine && <small className="chat-dlg-id">{t("dlg.onMachine", { machine: d.to.machine })}</small>}
        <small className="chat-dlg-id" title={dateTime(d.createdAt, lang)}>#{d.id}</small>
        {d.permission === "full" && <FullMark />}
        <span className="chat-work-state">{t(`dlg.state.${d.state}`)}</span>
      </span>
      {d.state === "waiting" && d.asking.length > 0 && <span className="orders-asking orders-card-asking">{d.asking.map((a, i) => <span key={i}>{a}</span>)}</span>}
      {!ended && d.unreachableSince && <span className="chat-dlg-note" title={dateTime(d.unreachableSince, lang)}>{t("dlg.unreachable", { machine: d.to.machine, time: relTime(d.unreachableSince, lang) })}</span>}
      {line && <span className="orders-card-line">{line}</span>}
    </button>
  );
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}
