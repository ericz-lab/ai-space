import { FullMark } from "./ChatWork.tsx";
import { Glyph } from "./ChatToolRow.tsx";
import { dateTime, sendJson } from "./api.ts";
import { useLang } from "./i18n.ts";
import { Avatar, ConfirmButton, StatusGlyph, useDelegateName } from "./OrdersBits.tsx";
import { type HeadActions, OrdersHead } from "./OrdersConversation.tsx";
import { type BoardCard, type BoardColumn, DELEGATION_GLYPH, KEY, type Member, TOPIC_GLYPH, type TopicView, boardCards, boardCounts, elapsed, firstWords, leadOf, liveKeys, machineOf, plainWords, memberState, nameIn, resultLine, shortAgo, stepLine } from "./orders-rules.ts";
import { agentPath, stopRunAt, useLiveRun } from "./run-follow.ts";

/**
 * The board (调度台, docs/orders.md#the-command-desk-page-as-built): all the work in view at once, in
 * place of the centre and the rail. A strip of the team on top (each member idle, working on n
 * things or waiting for the person; a local one opens New order to it), the counts, and three
 * columns, Needs you, Working and Done in the last 24 h, of cards: each topic's lead turn and each
 * delegation. A running card follows its run (one line of live activity; at most 8 streams at once)
 * and has Stop, which acts on its second click. A card opens its topic or delegation in Topics.
 */

export type BoardProps = {
  topics: TopicView[] | null;
  members: Member[];
  head: HeadActions;
  onOpenTopic: (topic: number) => void;
  onOpenDelegation: (topic: number, delegation: number) => void;
  /** New order with To set. */
  onNewTo: (role: string) => void;
  onChanged: () => void;
  now?: number;
};

export default function OrdersBoard({ topics, members, head, onOpenTopic, onOpenDelegation, onNewTo, onChanged, now = Date.now() }: BoardProps) {
  const { lang, t } = useLang();
  const cards = boardCards(topics ?? [], now);
  const counts = boardCounts(cards);
  const live = liveKeys(cards);
  const team = members.filter((m) => m.enabled);
  const empty = topics !== null && !counts.needs && !counts.working && !counts.done;
  return (
    <>
      <OrdersHead {...head}>
        <span className="orders-title">{t("orders.view.board")}</span>
        <span className="orders-board-count" aria-live="polite">
          {t("orders.board.counts", { needs: counts.needs, working: counts.working, done: counts.done })}
        </span>
      </OrdersHead>
      <div className="orders-board">
        <div className="orders-team-strip" role="list" aria-label={t("orders.team")}>
          {team.map((m) => {
            const machine = machineOf(m.agent);
            const st = memberState(m.agent, cards);
            const name = nameIn(lang, m);
            const label = st.state === "needs" ? t("orders.board.memberNeeds") : st.state === "working" ? t("orders.board.memberWorking", { n: st.n }) : t("orders.idle");
            return (
              <button key={m.role} type="button" role="listitem" className={`orders-member-chip ${st.state}`} disabled={!!machine} title={machine ? t("orders.to.remote", { machine }) : t("orders.board.newTo", { name })} onClick={() => onNewTo(m.role)}>
                <Avatar name={name} />
                <span className="orders-member-chip-text">
                  <b>{name}</b>
                  <small>{machine ? `${machine} · ` : ""}{label}</small>
                </span>
                <StatusGlyph kind={st.state === "needs" ? "needs" : st.state === "working" ? "working" : "idle"} label={label} />
                {m.permission === "full" && <FullMark />}
              </button>
            );
          })}
        </div>
        {topics === null && <p className="orders-quiet">{t("common.loading")}</p>}
        {empty ? (
          <div className="orders-board-empty">
            <Glyph name="board" size={28} weight={1} />
            <p>{t("orders.board.empty")}</p>
            <button type="button" className="orders-new inline" onClick={() => onNewTo("director")}>
              <Glyph name="plus" size={14} weight={1.6} />
              <span>{t("orders.newOrder")}</span>
            </button>
          </div>
        ) : (
          topics !== null && (
            <div className="orders-columns">
              {(["needs", "working", "done"] as BoardColumn[]).map((c) => (
                <section key={c} className={`orders-column ${c}`} aria-label={t(KEY[c])}>
                  <p className="orders-column-head">
                    <StatusGlyph kind={c === "needs" ? "needs" : c === "working" ? "working" : "done"} label={t(KEY[c])} />
                    <span>{t(KEY[c])}</span>
                    <span className="orders-rail-count">{cards[c].length}</span>
                  </p>
                  {cards[c].length === 0 && <p className="orders-column-none">{t(c === "needs" ? "orders.board.noneNeeds" : c === "working" ? "orders.board.noneWorking" : "orders.board.noneDone")}</p>}
                  {cards[c].map((card) => (
                    <WorkCard key={card.key} card={card} live={live.has(card.key)} now={now} onOpen={() => (card.kind === "lead" ? onOpenTopic(card.topic.id) : onOpenDelegation(card.topic.id, card.delegation.id))} onChanged={onChanged} lang={lang} />
                  ))}
                </section>
              ))}
            </div>
          )
        )}
      </div>
    </>
  );
}

/** One unit of work: who, the topic, its state and time, one line of what it does, asks or gave, Stop while it runs. */
function WorkCard({ card, live, now, onOpen, onChanged, lang }: { card: BoardCard; live: boolean; now: number; onOpen: () => void; onChanged: () => void; lang: "en" | "zh" }) {
  const { t } = useLang();
  const delegateName = useDelegateName();
  const d = card.kind === "delegation" ? card.delegation : null;
  const tp = card.topic;
  const lead = leadOf(tp);
  const base = d ? agentPath(d.to.agent, d.to.machine) : agentPath(lead.agent);
  const runId = d ? d.to.runId : tp.runId;
  const running = card.column === "working";
  const run = useLiveRun(live ? base : null, runId, live && running, onChanged);
  const who = d ? delegateName(d) : nameIn(lang, lead) || lead.agent;
  const machine = d?.to.machine ?? "";
  const glyph = d ? DELEGATION_GLYPH[d.state] : TOPIC_GLYPH[tp.state];
  const stateWords = d ? t(`dlg.state.${d.state}`) : t(tp.state === "needs-you" ? "orders.needsYou" : tp.state === "working" ? "orders.working" : tp.state === "failed" ? "orders.failed" : "orders.done");
  const full = d ? d.permission === "full" : !!tp.full;
  const line =
    card.column === "needs" ? plainWords((d ? d.asking[0] : tp.asking?.[0] ?? firstWords(tp.summary)) ?? "") :
    card.column === "working" ? (live ? stepLine(run.steps) : "") :
    d ? resultLine(d) : firstWords(tp.summary);
  const stop = () => {
    const done = d ? sendJson("POST", `/api/delegations/${d.id}/stop`) : runId ? stopRunAt(base, runId) : Promise.resolve();
    void done.then(onChanged, onChanged);
  };
  return (
    <article className={`orders-work ${card.column}`}>
      <button type="button" className="orders-work-open" onClick={onOpen} aria-label={`${who} · ${tp.title} · ${stateWords}`}>
        <span className="orders-work-head">
          <Avatar name={who} size="sm" />
          <b className="orders-work-who">{who}</b>
          {machine && <small className="orders-card-dim">{machine}</small>}
          {full && <FullMark />}
          <span className="orders-work-time" title={dateTime(card.at, lang)}>
            {running && run.live && run.startedAt ? elapsed(run.startedAt, now) : shortAgo(card.at, lang, now)}
          </span>
        </span>
        <span className="orders-work-topic">{tp.title}</span>
        <span className="orders-work-state">
          <StatusGlyph kind={glyph} label={stateWords} />
          <span>{stateWords}</span>
        </span>
        {line && <span className={`orders-work-line ${card.column}`}>{line}</span>}
      </button>
      {running && (d || runId) && <ConfirmButton className="orders-work-stop" label={t("orders.stop")} ask={t("orders.board.stopAsk")} onConfirm={stop} icon={<Glyph name="stop" size={10} />} />}
    </article>
  );
}
