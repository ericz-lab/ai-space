import type { Key } from "../../shared/i18n.ts";
import { useApp, useRenderedSignal } from "../app-context.ts";
import { BackArrowSmall } from "../components/icons.tsx";
import { Window } from "../components/Window.tsx";

/** 应用 · 定时 · 设置 until phase 2 builds them (apps.html, scheduled.html, settings.html). */
export function Placeholder({ title }: { title: Key }) {
  const { t, go } = useApp();
  useRenderedSignal(true);
  return (
    <Window>
      <main className="as-main">
        <div className="as-col as-page">
          <div className="as-pagehead">
            <div className="as-pagehead__back">
              <a className="as-back" onClick={() => go({ name: "home" })}>
                <BackArrowSmall />
                {t("all.back")}
              </a>
              <span className="as-pagehead__rule" />
            </div>
            <h1 className="as-pagehead__title">{t(title)}</h1>
          </div>
          <p className="as-soon">{t("page.soon")}</p>
        </div>
      </main>
    </Window>
  );
}
