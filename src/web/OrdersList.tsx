import { useContext, useState, type RefObject } from "react";
import { Glyph } from "./ChatToolRow.tsx";
import { dateTime } from "./api.ts";
import { type Key, useLang } from "./i18n.ts";
import { Avatar, StatusGlyph, TeamContext } from "./OrdersBits.tsx";
import { SearchField, Segmented } from "./Controls.tsx";
import { EmptyState, Loading, Notice } from "./States.tsx";
import { DELEGATION_GLYPH, delegateLabel, DIRECTOR_AGENT, EARLIER_FOLD, TOPIC_GLYPH, type OrdersView, type SeenRecord, type Selection, type TopicView, endedSplit, isUnread, leadOf, nameIn, runningDelegations, searchTopics, shortAgo, topicGroups, topicLine } from "./orders-rules.ts";

/**
 * The Orders window's left column (docs/orders.md#the-command-desk-page-as-built): the title, the
 * three views (Topics, Board, Scheduled), New order, the search; the topics under needs you,
 * working and ended (today, then earlier, folded when long), each with its glyph, title (bold when
 * unread), time and a second line, and the delegations of it that have not ended nested under it;
 * the Open / Archived switch, the sorting count and Settings at the bottom. Only the topics scroll.
 * Data in, choices out: the window owns what is open.
 */

const VIEWS: { view: OrdersView; key: Key; glyph: "topics" | "board" | "calendar" }[] = [
  { view: "topics", key: "orders.view.topics", glyph: "topics" },
  { view: "board", key: "orders.view.board", glyph: "board" },
  { view: "scheduled", key: "orders.view.scheduled", glyph: "calendar" },
];

export default function OrdersList({ topics, err, selection, onSelect, archived, onArchived, sorting, settingsOn, onSettings, view = "topics", onView = () => {}, seen = null, query = "", onQuery = () => {}, searchRef, onRetry }: {
  topics: TopicView[] | null;
  err: string;
  selection: Selection;
  onSelect: (s: Selection) => void;
  archived: boolean;
  onArchived: (archived: boolean) => void;
  sorting: number;
  settingsOn: boolean;
  onSettings: () => void;
  view?: OrdersView;
  onView?: (v: OrdersView) => void;
  /** What the person has seen (unread rows are bold); null: nothing is marked. */
  seen?: SeenRecord | null;
  query?: string;
  onQuery?: (q: string) => void;
  searchRef?: RefObject<HTMLInputElement | null>;
  /** Reads the topics again after a failure. */
  onRetry?: () => void;
}) {
  const { lang, t } = useLang();
  const members = useContext(TeamContext);
  const [showEarlier, setShowEarlier] = useState(false);
  const current = (on: boolean) => (on ? ("page" as const) : undefined);
  const topicsOn = view === "topics" && !settingsOn;
  const shown = searchTopics(topics ?? [], query);
  const row = (tp: TopicView) => {
    const on = topicsOn && selection?.kind === "topic" && selection.topic === tp.id;
    const unread = !!seen && isUnread(seen, tp) && !on;
    const line = topicLine(tp, lang, members);
    const lead = leadOf(tp);
    return (
      <div key={tp.id} className="orders-group-item">
        <button type="button" className={`orders-nav orders-topic ${tp.state}${on ? " on" : ""}${unread ? " unread" : ""}`} aria-current={current(on)} title={tp.title} onClick={() => onSelect({ kind: "topic", topic: tp.id })}>
          <StatusGlyph kind={TOPIC_GLYPH[tp.state]} still />
          <span className="orders-row">
            <span className="orders-row-top">
              <span className="orders-nav-name">{tp.title}</span>
              {unread && <span className="orders-unread-dot" aria-label={t("orders.unread")} />}
              <time className="orders-row-time" dateTime={tp.lastActiveAt} title={dateTime(tp.lastActiveAt, lang)}>{shortAgo(tp.lastActiveAt, lang)}</time>
            </span>
            <span className={`orders-row-sub ${line.kind}`}>
              {lead.agent !== DIRECTOR_AGENT && (
                <span className="orders-row-lead">
                  <Avatar name={nameIn(lang, lead) || lead.agent} size="sm" />
                  {nameIn(lang, lead) || lead.agent}
                </span>
              )}
              <span className="orders-row-line">{line.text || t(tp.state === "failed" ? "orders.failed" : "orders.done")}</span>
              {(tp.orders ?? 0) > 1 && <span className="orders-row-count">×{tp.orders}</span>}
            </span>
          </span>
        </button>
        {runningDelegations(tp).map((d) => {
          const dOn = topicsOn && selection?.kind === "delegation" && selection.delegation === d.id;
          return (
            <button key={d.id} type="button" className={`orders-nav orders-sub ${d.state}${dOn ? " on" : ""}`} aria-current={current(dOn)} title={t(`dlg.state.${d.state}`)} onClick={() => onSelect({ kind: "delegation", topic: tp.id, delegation: d.id })}>
              <StatusGlyph kind={DELEGATION_GLYPH[d.state]} label={t(`dlg.state.${d.state}`)} still />
              <span className="orders-nav-name">{delegateLabel(lang, members, d)}</span>
              {d.to.machine && <small className="orders-sub-machine">{d.to.machine}</small>}
            </button>
          );
        })}
      </div>
    );
  };
  const groups = topicGroups(shown);
  return (
    <>
      <div className="orders-side-head">
        <b>{t("orders.title")}</b>
      </div>
      <Segmented
        className="orders-seg"
        stretch
        label={t("orders.view.label")}
        value={settingsOn ? ("" as OrdersView) : view}
        onChange={onView}
        items={VIEWS.map((v) => ({ id: v.view, label: t(v.key), icon: <Glyph name={v.glyph} size={13} /> }))}
      />
      <button type="button" className={`btn2 primary orders-new${topicsOn && selection?.kind === "new" ? " on" : ""}`} aria-current={current(topicsOn && selection?.kind === "new")} onClick={() => onSelect({ kind: "new" })}>
        <Glyph name="plus" size={14} weight={1.6} />
        <span>{t("orders.newOrder")}</span>
      </button>
      <SearchField className="orders-search" inputRef={searchRef} value={query} label={t("orders.search")} onChange={onQuery} onKeyDown={(e) => e.key === "Escape" && query && e.stopPropagation()} />
      <div className="orders-side-list">
        {err && <Notice tone="danger" action={onRetry && { label: t("common.retry"), onClick: onRetry }}>{t("common.loadFailed", { error: err })}</Notice>}
        {topics === null && !err && <Loading small />}
        {topics !== null && !topics.length && <EmptyState small title={t(archived ? "orders.emptyArchived" : "orders.empty")} />}
        {topics !== null && topics.length > 0 && !shown.length && <EmptyState small title={t("orders.searchNone")} />}
        {groups.map(({ group, topics: inGroup }) => {
          if (group !== "ended")
            return (
              <section key={group} className={`orders-group ${group}`} aria-label={t(group === "needs" ? "orders.group.needsYou" : "orders.working")}>
                <p className="orders-group-head">{t(group === "needs" ? "orders.group.needsYou" : "orders.working")}<span>{inGroup.length}</span></p>
                {inGroup.map(row)}
              </section>
            );
          const { today, earlier } = endedSplit(inGroup);
          const fold = earlier.length > EARLIER_FOLD && !showEarlier && !query;
          return (
            <section key={group} className="orders-group ended" aria-label={t("orders.ended")}>
              {today.length > 0 && (
                <>
                  <p className="orders-group-head">{t("orders.group.today")}<span>{today.length}</span></p>
                  {today.map(row)}
                </>
              )}
              {earlier.length > 0 && (
                <>
                  <p className="orders-group-head">{t("orders.group.earlier")}<span>{earlier.length}</span></p>
                  {(fold ? earlier.slice(0, EARLIER_FOLD) : earlier).map(row)}
                  {earlier.length > EARLIER_FOLD && !query && (
                    <button type="button" className="linkbtn orders-more" aria-expanded={!fold} onClick={() => setShowEarlier((s) => !s)}>
                      {fold ? t("orders.group.showEarlier", { n: earlier.length - EARLIER_FOLD }) : t("orders.group.hideEarlier")}
                    </button>
                  )}
                </>
              )}
            </section>
          );
        })}
      </div>
      <div className="orders-side-foot">
        <div className="orders-side-filters" role="group">
          <button type="button" className={`chip${!archived ? " on" : ""}`} aria-pressed={!archived} onClick={() => onArchived(false)}>
            {t("orders.open")}
          </button>
          <button type="button" className={`chip${archived ? " on" : ""}`} aria-pressed={archived} onClick={() => onArchived(true)}>
            {t("orders.archived")}
          </button>
          {sorting > 0 && <span className="orders-sorting">{t("orders.sorting", { n: sorting })}</span>}
        </div>
        <button type="button" className={`orders-nav orders-settings-btn${settingsOn ? " on" : ""}`} aria-pressed={settingsOn} onClick={onSettings}>
          <Glyph name="gear" size={14} />
          <span>{t("orders.settings")}</span>
        </button>
      </div>
    </>
  );
}
