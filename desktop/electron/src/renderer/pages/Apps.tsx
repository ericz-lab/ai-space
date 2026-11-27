import { useState } from "react";
import { STORE_APP } from "../../shared/app-view.ts";
import type { AppTile } from "../../shared/apps.ts";
import { bridge, useApp, usePolled, useRenderedSignal } from "../app-context.ts";
import { AddGlyph, AppGlyph, hasGlyph } from "../components/app-glyphs.tsx";
import { AppsGlyph, Search } from "../components/icons.tsx";
import { PageHead } from "../components/PageHead.tsx";
import { Loading, ProblemScreen } from "../components/StateScreen.tsx";
import { Window } from "../components/Window.tsx";

/**
 * 应用 (apps-glyph.html): the Space's apps (`GET /api/apps`) as bare ink glyphs with their titles
 * in the UI's language, no plate; an app the design has no glyph for shows its own icon, also
 * without a plate. A click shows the app inside the window (AppPage). "加一个" shows the Space's
 * store page there.
 * The mock's "能对它说什么" is left out: the Space has no data for it yet.
 */
export function Apps() {
  const { t, go } = useApp();
  const list = usePolled(() => bridge().apps.list(), []);
  const [query, setQuery] = useState("");
  useRenderedSignal(!list.loading);

  const head = (
    <PageHead
      title={t("page.apps")}
      tool={
        <label className="as-search as-pagehead__tool">
          <Search />
          <input placeholder={t("apps.search")} value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
        </label>
      }
      lede={t("apps.lede")}
    />
  );
  const shell = (inner: React.ReactNode) => (
    <Window>
      <main className="as-main">
        <div className="as-col as-page">
          {head}
          {inner}
        </div>
      </main>
    </Window>
  );
  if (list.loading) return shell(<Loading />);
  if (list.problem || !list.data) return shell(<ProblemScreen problem={list.problem ?? { kind: "error" }} onRetry={list.reload} />);

  const q = query.trim().toLowerCase();
  const shown = q ? list.data.filter((a) => a.title.toLowerCase().includes(q) || a.id.includes(q) || (a.description ?? "").toLowerCase().includes(q)) : list.data;
  return shell(
    <section className="as-block as-apps-scroll">
      <div className="as-section-head">
        <h2 className="as-section-title">{t("apps.mine")}</h2>
      </div>
      {list.data.length === 0 && <p className="as-empty">{t("apps.empty")}</p>}
      {list.data.length > 0 && shown.length === 0 && <p className="as-empty">{t("apps.none")}</p>}
      <div className="ag-grid">
        {shown.map((a) => (
          <Tile key={a.id} app={a} />
        ))}
        {!q && (
          <a className="ag-cell ag-cell--add" onClick={() => go({ name: "app", id: STORE_APP })}>
            <span className="ag-glyph">
              <AddGlyph />
            </span>
            <span className="ag-name">{t("apps.add")}</span>
          </a>
        )}
      </div>
    </section>,
  );
}

/** An app's mark without a plate: the design's glyph, else its own icon at 28 px, else the generic one. */
export function AppMark({ app }: { app: Pick<AppTile, "id" | "icon"> }) {
  if (hasGlyph(app.id)) return <AppGlyph id={app.id} />;
  if (app.icon?.kind === "image") return <img className="ag-img" src={app.icon.src} alt="" />;
  if (app.icon?.kind === "emoji") return <span className="ag-emoji">{app.icon.text}</span>;
  return <AppsGlyph />;
}

function Tile({ app }: { app: AppTile }) {
  const { go } = useApp();
  return (
    <a className={`ag-cell${app.openable ? "" : " ag-cell--static"}`} title={app.description ?? app.title} onClick={app.openable ? () => go({ name: "app", id: app.id }) : undefined}>
      <span className="ag-glyph">
        <AppMark app={app} />
      </span>
      <span className="ag-name">{app.title}</span>
    </a>
  );
}
