import { hotkeyLabel } from "../../shared/platform.ts";
import { sortTopics } from "../../shared/things.ts";
import { bridge, useApp, useNow, usePolled, useRenderedSignal } from "../app-context.ts";
import { AppsGlyph, Arrow, Chevron, ClockGlyph, SlidersGlyph } from "../components/icons.tsx";
import { Loading, ProblemScreen } from "../components/StateScreen.tsx";
import { ThingCard } from "../components/ThingCard.tsx";
import { Window, quote } from "../components/Window.tsx";

/** At most two rows of three, as home.html. */
const HOME_CARDS = 6;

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
      <a onClick={() => go({ name: "settings" })}>
        <SlidersGlyph />
        {t("foot.settings")}
      </a>
    </nav>
  );
}

/**
 * No things yet (home-first-run.html): how to give one, three sentences to try, where results
 * land. "点这里打字" and the sentences open the capsule, which phase 2 builds.
 */
function FirstRun() {
  const { info, lang, t } = useApp();
  const examples = [t("first.example1"), t("first.example2"), t("first.example3")];
  return (
    <div className="as-col as-home as-home--first">
      <section className="as-home__hero">
        <h1 className="as-hero">
          {t("first.hold")} <span className="as-keycap as-keycap--lg">{hotkeyLabel(info.platform)}</span> {t("first.say")}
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

export function Home() {
  const { t, go } = useApp();
  const now = useNow();
  const list = usePolled(() => bridge().orders.list(), []);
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
  if (!list.data?.length)
    return (
      <Window>
        <main className="as-main">
          <FirstRun />
        </main>
        <FootLinks />
      </Window>
    );

  const items = sortTopics(list.data).slice(0, HOME_CARDS);
  return (
    <Window white>
      <main className="as-main">
        <div className="as-col as-home">
          <section className="as-home__recent">
            <div className="as-section-head">
              <h2 className="as-section-title">{t("home.recent")}</h2>
              <a className="as-section-head__link" onClick={() => go({ name: "all" })}>
                {t("home.all")}
                <Chevron />
              </a>
            </div>
            <div className="as-grid">
              {items.map((it) => (
                <ThingCard key={it.topic.id} item={it} now={now} onOpen={() => go({ name: "thing", id: it.topic.id, from: "home" })} onChanged={list.reload} />
              ))}
            </div>
          </section>
        </div>
      </main>
      <FootLinks />
    </Window>
  );
}
