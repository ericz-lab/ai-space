import { drawsOwnTitleBar } from "../../shared/platform.ts";
import { bridge, useApp } from "../app-context.ts";
import { Logo, WcClose, WcMaximize, WcMinimize } from "./icons.tsx";

/**
 * The title bar. macOS: the system's traffic lights (drawn by the window) and the name centred.
 * Windows and Linux: logo and name on the left, the three line-glyph controls on the right. The
 * whole bar drags the window.
 */
export function TitleBar() {
  const { info, t } = useApp();
  if (!drawsOwnTitleBar(info.platform))
    return (
      <header className="as-titlebar as-titlebar--mac">
        <div className="as-titlebar__brand">
          <Logo />
          {info.brand}
        </div>
      </header>
    );
  return (
    <header className="as-titlebar">
      <div className="as-titlebar__brand">
        <Logo />
        {info.brand}
      </div>
      <div className="as-titlebar__spacer" />
      <div className="as-wc">
        <button className="as-wc__btn" title={t("wc.minimize")} aria-label={t("wc.minimize")} onClick={() => bridge().windowControl("minimize")}>
          <WcMinimize />
        </button>
        <button className="as-wc__btn" title={t("wc.maximize")} aria-label={t("wc.maximize")} onClick={() => bridge().windowControl("maximize")}>
          <WcMaximize />
        </button>
        <button className="as-wc__btn as-wc__btn--close" title={t("wc.close")} aria-label={t("wc.close")} onClick={() => bridge().windowControl("close")}>
          <WcClose />
        </button>
      </div>
    </header>
  );
}
