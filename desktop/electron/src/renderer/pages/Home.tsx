import { useState } from "react";
import { type Filter, FILTERS, filterCounts, groupBy, type ListRow, listRows } from "../../shared/things.ts";
import { dayGroup, dayGroupLabel, rowTime } from "../../shared/time.ts";
import { bridge, useApp, useNow, usePolled, useRenderedSignal } from "../app-context.ts";
import { useAction } from "../components/actions.ts";
import { AppsGlyph, Arrow, ClockGlyph, LeafMark, Search, SlidersGlyph } from "../components/icons.tsx";
import { Loading, ProblemScreen } from "../components/StateScreen.tsx";
import { nowWords } from "../components/steps.ts";
import { Window, quote } from "../components/Window.tsx";

export function FootLinks() {
  const { t, go } = useApp();
  return (
    <nav className="as-footlinks">
      <a onClick={() => go({ name: "apps" })}>
        <AppsGlyph />
        {t("foot.apps")}
      </a>
      <span className="as-footlinks__dot">·</span>
      <a onClick={() => go({ name: "scheduled" })}>
        <ClockGlyph />
        {t("foot.scheduled")}
      </a>
      <span className="as-footlinks__dot">·</span>
      <a onClick={() => go({ name: "settings", section: "general" })}>
        <SlidersGlyph />
        {t("foot.settings")}
      </a>
    </nav>
  );
}

/**
 * No things yet (home-first-run.html): how to give one, three sentences to try, where results
 * land. "点这里打字" and the sentences open the capsule.
 */
function FirstRun() {
  const { info, lang, t } = useApp();
  const examples = [t("first.example1"), t("first.example2"), t("first.example3")];
  return (
    <div className="as-col as-home as-home--first">
      <section className="as-home__hero">
        <h1 className="as-hero">
          {info.pressMode === "hold" ? t("first.hold") : t("first.press")} <span className="as-keycap as-keycap--lg">{info.hotkey}</span> {t("first.say")}
        </h1>
        <p className="as-hero__sub">
          {t("first.sub")}{" "}
          <a className="as-link" onClick={() => bridge().capsule.open()}>
            {t("first.type")}
          </a>
        </p>
      </section>
      <section className="as-home__says">
        <div className="as-section-head">
          <h2 className="as-section-title">{t("first.try")}</h2>
        </div>
        <ul className="as-says">
          {examples.map((s) => (
            <li key={s} className="as-say" onClick={() => bridge().capsule.open({ text: s })}>
              <span className={lang === "zh" ? "as-say__text" : ""}>{quote(s, lang)}</span>
              <Arrow />
            </li>
          ))}
        </ul>
      </section>
      <p className="as-home__hint">{t("first.hint")}</p>
    </div>
  );
}

const STATE_CLASS = { "needs-you": "as-state--confirm", asking: "as-state--confirm", working: "as-state--live", done: "as-state--done", failed: "as-state--failed" } as const;

/** One row of the list (home.html): mark, title, the words said, then action · status · time. */
function Row({ row, now, onOpen, onChanged }: { row: ListRow; now: number; onOpen: () => void; onChanged: () => void }) {
  const { lang, t } = useApp();
  const act = useAction(onChanged);
  const said = row.said ? lang === "zh" ? <q>{row.said}</q> : <span>{`“${row.said}”`}</span> : null;
  const reason = row.reason === "not-started" ? t("reason.notStarted") : row.reason;
  const click = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };
  let action = null;
  if (row.action === "confirm" && row.approval)
    action = (
      <button className={`as-btn as-btn--sm${row.ink ? "" : " as-btn--text"}`} disabled={act.busy} onClick={click(() => void act.run(() => bridge().orders.answer(row.approval!.key, "allow")))}>
        {t("action.confirm")}
      </button>
    );
  else if (row.action === "answer")
    action = (
      <button className="as-btn as-btn--text as-btn--sm" onClick={click(onOpen)}>
        {row.status === "asking" ? t("action.answer") : t("action.review")}
      </button>
    );
  else if (row.action === "retry")
    action = (
      <button className="as-btn as-btn--text as-btn--sm" disabled={act.busy} onClick={click(() => void act.run(() => bridge().orders.resend(row.id)))}>
        {t("action.retry")}
      </button>
    );

  return (
    <li className="as-row as-hrow" onClick={onOpen} role="link" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && onOpen()}>
      <LeafMark state={row.state} />
      <div className="as-row__body">
        <span className="as-hrow__title">{row.title}</span>
        {act.err ? (
          <span className="as-hrow__said">
            <span className="as-hrow__why">{act.err}</span>
          </span>
        ) : row.state === "working" && row.step ? (
          <span className="as-hrow__said as-hrow__step">{nowWords(row.step, t)}</span>
        ) : row.state === "failed" && reason ? (
          <span className="as-hrow__said">
            <span className="as-hrow__why">{reason}</span>
            {said && <> · {said}</>}
          </span>
        ) : (
          <span className="as-hrow__said">{said}</span>
        )}
      </div>
      {action && <span className="as-hrow__act">{action}</span>}
      <span className={`as-hrow__state ${STATE_CLASS[row.status]}`}>{t(`state.${row.status}`)}</span>
      <span className="as-hrow__time">{rowTime(row.at, now, lang)}</span>
    </li>
  );
}

/**
 * Home (home.html): every unarchived thing as one list, newest first, grouped by day, with filter
 * chips and a search over what is here. Before the first thing, the first-run page.
 */
export function Home() {
  const { lang, t, go } = useApp();
  const now = useNow();
  const list = usePolled(() => bridge().orders.list(), []);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  useRenderedSignal(!list.loading);

  if (list.loading)
    return (
      <Window>
        <main className="as-main">
          <Loading />
        </main>
      </Window>
    );
  if (list.problem)
    return (
      <Window>
        <main className="as-main">
          <ProblemScreen problem={list.problem} onRetry={list.reload} />
        </main>
      </Window>
    );
  const items = list.data ?? [];
  if (!items.length)
    return (
      <Window>
        <main className="as-main">
          <FirstRun />
        </main>
        <FootLinks />
      </Window>
    );

  const counts = filterCounts(items.map((i) => i.topic));
  const rows = listRows(items, filter, query);
  const groups = groupBy(rows, (r) => dayGroup(r.at, now).key);
  return (
    <Window white>
      <main className="as-main">
        <div className="as-col as-lhome">
          <div className="as-lhome__head">
            <div className="as-filters">
              {FILTERS.map((f) => (
                <button key={f} className={`as-filter${filter === f ? " as-filter--selected" : ""}`} onClick={() => setFilter(f)}>
                  {f === "all" ? t("home.filter.all") : t(`state.${f}`)}
                  {f !== "all" && <span className="as-filter__n">{counts[f]}</span>}
                </button>
              ))}
            </div>
            <label className="as-search">
              <Search />
              <input placeholder={t("home.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
          </div>
          {!rows.length ? (
            <p className="as-empty">{t("home.none")}</p>
          ) : (
            <div className="as-days">
              {groups.map((g) => (
                <section key={g.key}>
                  <h2 className="as-day__label">{dayGroupLabel(dayGroup(g.items[0]!.at, now), now, lang)}</h2>
                  <ul className="as-list">
                    {g.items.map((r) => (
                      <Row key={r.id} row={r} now={now} onOpen={() => go({ name: "thing", id: r.id })} onChanged={list.reload} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>
      </main>
      <FootLinks />
    </Window>
  );
}
