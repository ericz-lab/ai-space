import { FullMark, delegateName } from "./ChatWork.tsx";
import { type Key, useLang } from "./i18n.ts";
import { DELEGATION_DOT, TOPIC_DOT, runningDelegations, topicGroups, type Selection, type TopicGroup, type TopicView } from "./orders-rules.ts";

/**
 * The Orders window's left column (docs/orders.md#the-page): New order on top; the topics under
 * needs you, working and ended, each with the delegations of it that have not ended nested under
 * it; the Open / Archived switch, the sorting count and Settings at the bottom. Only the topics
 * scroll. Data in, choices out: the window owns what is open.
 */

const GROUP_KEY: Record<TopicGroup, Key> = { needs: "orders.group.needsYou", working: "orders.working", ended: "orders.ended" };

export default function OrdersList({ topics, err, selection, onSelect, archived, onArchived, sorting, settingsOn, onSettings, onClose }: {
  topics: TopicView[] | null;
  err: string;
  selection: Selection;
  onSelect: (s: Selection) => void;
  archived: boolean;
  onArchived: (archived: boolean) => void;
  sorting: number;
  settingsOn: boolean;
  onSettings: () => void;
  onClose: () => void;
}) {
  const { t } = useLang();
  const current = (on: boolean) => (on ? ("true" as const) : undefined);
  return (
    <>
      <div className="orders-side-head">
        <b>{t("orders.title")}</b>
        <button type="button" className="chat-hbtn" title={t("common.close")} aria-label={t("common.close")} onClick={onClose}>
          ✕
        </button>
      </div>
      <button type="button" className={`orders-nav orders-new${selection?.kind === "new" && !settingsOn ? " on" : ""}`} aria-current={current(selection?.kind === "new" && !settingsOn)} onClick={() => onSelect({ kind: "new" })}>
        <span aria-hidden="true">＋</span> {t("orders.newOrder")}
      </button>
      <div className="orders-side-list">
        {err && <p className="task-note">{t("common.unavailable", { error: err })}</p>}
        {topics === null && !err && <p className="task-note">{t("common.loading")}</p>}
        {topics !== null && !topics.length && <p className="task-note">{t(archived ? "orders.emptyArchived" : "orders.empty")}</p>}
        {topicGroups(topics ?? []).map(({ group, topics: inGroup }) => (
          <section key={group} className="orders-group" aria-label={t(GROUP_KEY[group])}>
            <p className="orders-group-head">{t(GROUP_KEY[group])}</p>
            {inGroup.map((tp) => {
              const on = !settingsOn && selection?.kind === "topic" && selection.topic === tp.id;
              return (
                <div key={tp.id} className="orders-group-item">
                  <button type="button" className={`orders-nav orders-topic ${tp.state}${on ? " on" : ""}`} aria-current={current(on)} title={tp.title} onClick={() => onSelect({ kind: "topic", topic: tp.id })}>
                    <span className={`status ${TOPIC_DOT[tp.state]}`}>
                      <i />
                    </span>
                    <span className="orders-nav-name">{tp.title}</span>
                    {(tp.orders ?? 0) > 1 && <span className="task-badge">×{tp.orders}</span>}
                    {tp.full && <FullMark />}
                    {tp.state === "failed" && <span className="orders-failed">{t("orders.failed")}</span>}
                  </button>
                  {runningDelegations(tp).map((d) => {
                    const dOn = !settingsOn && selection?.kind === "delegation" && selection.delegation === d.id;
                    return (
                      <button key={d.id} type="button" className={`orders-nav orders-sub ${d.state}${dOn ? " on" : ""}`} aria-current={current(dOn)} title={t(`dlg.state.${d.state}`)} onClick={() => onSelect({ kind: "delegation", topic: tp.id, delegation: d.id })}>
                        <span className={`status ${DELEGATION_DOT[d.state]}`}>
                          <i />
                        </span>
                        <span className="orders-nav-name">{delegateName(d)}</span>
                        {d.to.machine && <small className="orders-sub-machine">{d.to.machine}</small>}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </section>
        ))}
      </div>
      <div className="orders-side-foot">
        <div className="orders-side-filters" role="group">
          <button type="button" className={`inbox-pill${!archived ? " on" : ""}`} aria-pressed={!archived} onClick={() => onArchived(false)}>
            {t("orders.open")}
          </button>
          <button type="button" className={`inbox-pill${archived ? " on" : ""}`} aria-pressed={archived} onClick={() => onArchived(true)}>
            {t("orders.archived")}
          </button>
        </div>
        {sorting > 0 && <span className="chat-sub">{t("orders.sorting", { n: sorting })}</span>}
        <button type="button" className={`orders-nav orders-settings-btn${settingsOn ? " on" : ""}`} aria-pressed={settingsOn} onClick={onSettings}>
          <span aria-hidden="true">⚙</span> {t("orders.settings")}
        </button>
      </div>
    </>
  );
}
