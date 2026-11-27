import { useState } from "react";
import { type Filter, FILTERS, byRecent, filterCounts, groupBy, matchesFilter, matchesSearch, toCard } from "../../shared/things.ts";
import { dayGroup, dayGroupLabel, instant, rowTime } from "../../shared/time.ts";
import type { TopicItem } from "../../shared/types.ts";
import { bridge, useApp, useNow, usePolled, useRenderedSignal } from "../app-context.ts";
import { BackArrowSmall, LeafMark, Search } from "../components/icons.tsx";
import { Loading, ProblemScreen } from "../components/StateScreen.tsx";
import { useAction } from "../components/ThingCard.tsx";
import { Window } from "../components/Window.tsx";

const STATE_CLASS = { "needs-you": "as-state--confirm", working: "as-state--live", done: "as-state--done", failed: "as-state--failed" } as const;

function Row({ item, now, onOpen, onChanged }: { item: TopicItem; now: number; onOpen: () => void; onChanged: () => void }) {
  const { lang, t } = useApp();
  const card = toCard(item);
  const act = useAction(onChanged);
  const tp = item.topic;
  return (
    <li className="as-row as-hrow" onClick={onOpen} role="link" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && onOpen()}>
      <LeafMark state={tp.state} />
      <div className="as-row__body">
        <span className="as-hrow__title">{card.title}</span>
        <span className="as-hrow__said">
          {item.said ? lang === "zh" ? <q>{item.said}</q> : <span>{`“${item.said}”`}</span> : <span>{card.preview[0] ?? ""}</span>}
          {tp.state === "failed" && card.reason && (
            <>
              {" · "}
              <span className="as-hrow__why">{card.reason}</span>
            </>
          )}
          {act.err && <span className="as-hrow__why"> · {act.err}</span>}
        </span>
      </div>
      <span className={`as-hrow__state ${STATE_CLASS[tp.state] ?? ""}`}>{t(`state.${tp.state}`)}</span>
      <span className="as-hrow__time">
        {card.approval ? (
          <button
            className="as-btn as-btn--sm"
            disabled={act.busy}
            onClick={(e) => {
              e.stopPropagation();
              void act.run(() => bridge().orders.answer(card.approval!.key, "allow"));
            }}
          >
            {t("action.confirm")}
          </button>
        ) : (
          rowTime(instant(tp.lastActiveAt), now, lang)
        )}
      </span>
    </li>
  );
}

/** Every thing (all.html): grouped by day, filter chips with counts, a search over what is here. */
export function All() {
  const { lang, t, go } = useApp();
  const now = useNow();
  const list = usePolled(() => bridge().orders.list({ said: true }), []);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  useRenderedSignal(!list.loading);

  const head = (
    <div className="as-pagehead">
      <div className="as-pagehead__back">
        <a className="as-back" onClick={() => go({ name: "home" })}>
          <BackArrowSmall />
          {t("all.back")}
        </a>
        <span className="as-pagehead__rule" />
      </div>
      <h1 className="as-pagehead__title">{t("all.title")}</h1>
      <label className="as-search as-pagehead__tool">
        <Search />
        <input placeholder={t("all.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
    </div>
  );

  let body;
  if (list.loading) body = <Loading />;
  else if (list.problem) body = <ProblemScreen problem={list.problem} onRetry={list.reload} />;
  else {
    const items = list.data ?? [];
    const topics = items.map((i) => i.topic);
    const counts = filterCounts(topics);
    const byId = new Map(items.map((i) => [i.topic.id, i]));
    const shown = byRecent(topics)
      .map((tp) => byId.get(tp.id)!)
      .filter((i) => matchesFilter(i.topic, filter) && matchesSearch(i.topic, query, i.said));
    const groups = groupBy(shown, (i) => dayGroup(instant(i.topic.lastActiveAt), now).key);
    body = (
      <>
        <div className="as-filters">
          {FILTERS.map((f) => (
            <button key={f} className={`as-filter${filter === f ? " as-filter--selected" : ""}`} onClick={() => setFilter(f)}>
              {f === "all" ? t("all.filter.all") : t(`state.${f}`)}
              {f !== "all" && <span className="as-filter__n">{counts[f]}</span>}
            </button>
          ))}
        </div>
        {!items.length ? (
          <p className="as-empty">{t("all.empty")}</p>
        ) : !shown.length ? (
          <p className="as-empty">{t("all.none")}</p>
        ) : (
          <div className="as-days">
            {groups.map((g) => (
              <section key={g.key}>
                <h2 className="as-day__label">{dayGroupLabel(dayGroup(instant(g.items[0]!.topic.lastActiveAt), now), now, lang)}</h2>
                <ul className="as-list">
                  {g.items.map((it) => (
                    <Row key={it.topic.id} item={it} now={now} onOpen={() => go({ name: "thing", id: it.topic.id, from: "all" })} onChanged={list.reload} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </>
    );
  }

  return (
    <Window>
      <main className="as-main">
        <div className="as-col as-page">
          {head}
          {body}
        </div>
      </main>
    </Window>
  );
}
