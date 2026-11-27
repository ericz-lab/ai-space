import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { type AppViewState, appWindowTitle } from "../../shared/app-view.ts";
import type { AppTile } from "../../shared/apps.ts";
import type { Key } from "../../shared/i18n.ts";
import { bridge, useApp, useRenderedSignal } from "../app-context.ts";
import { AppsGlyph, BackArrowSmall, NavBack, NavForward, OpenOutside, Reload } from "../components/icons.tsx";
import { Window } from "../components/Window.tsx";

/**
 * An app inside the window: the title bar, one slim app bar (← 应用, the app, a loading line, back,
 * forward, reload, open in the browser) and, under it, the app's page. The page is not drawn here:
 * the main process lays its own view (src/main/app-views.ts) over the rectangle this page reports,
 * and takes it away while this page shows an error state instead.
 */
export function AppPage({ id }: { id: string }) {
  const { t, go, info } = useApp();
  const [tile, setTile] = useState<AppTile | null>(null);
  const [missing, setMissing] = useState(false);
  const [state, setState] = useState<AppViewState | null>(null);
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    setTile(null);
    setMissing(false);
    setState(null);
    const off = bridge().appView.onState((s) => {
      if (live && s.id === id) setState(s);
    });
    void bridge().appView.open(id).then((r) => {
      if (!live) return;
      if (r.ok) setTile(r.data);
      else setMissing(true);
    });
    return () => {
      live = false;
      off();
      bridge().appView.close();
    };
  }, [id]);

  // Where the view goes: this box, measured again whenever the window or the layout changes.
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const send = () => {
      const r = el.getBoundingClientRect();
      bridge().appView.bounds({ x: r.left, y: r.top, width: r.width, height: r.height });
    };
    send();
    const ro = new ResizeObserver(send);
    ro.observe(el);
    window.addEventListener("resize", send);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", send);
      bridge().appView.bounds(null);
    };
  }, [id]);

  useEffect(() => {
    if (!tile) return;
    document.title = appWindowTitle(tile.title, info.brand);
    return () => {
      document.title = info.brand;
    };
  }, [tile, info.brand]);

  useRenderedSignal(missing || (!!state && !state.loading));

  const cmd = (c: "back" | "forward" | "reload" | "browser") => () => bridge().appView.command(c);
  const problem = missing ? "missing" : state?.problem ?? null;
  const tool = (label: Key, onClick: () => void, icon: React.ReactNode, enabled = true) => (
    <button className="as-wc__btn" title={t(label)} aria-label={t(label)} disabled={!enabled} onClick={onClick}>
      {icon}
    </button>
  );

  return (
    <Window>
      <div className="as-appbar">
        <a className="as-back" onClick={() => go({ name: "apps" })}>
          <BackArrowSmall />
          {t("appview.back")}
        </a>
        <span className="as-pagehead__rule" />
        <span className="as-appbar__app">
          {tile?.icon?.kind === "image" ? (
            <img className="as-appbar__icon" src={tile.icon.src} alt="" />
          ) : tile?.icon?.kind === "emoji" ? (
            <span className="as-appbar__emoji">{tile.icon.text}</span>
          ) : tile ? (
            <span className="as-appbar__glyph">
              <AppsGlyph />
            </span>
          ) : null}
          <span className="as-appbar__name">{tile?.title ?? ""}</span>
        </span>
        <span className="as-titlebar__spacer" />
        <div className="as-appbar__tools">
          {tool("appview.nav-back", cmd("back"), <NavBack />, !!state?.canGoBack)}
          {tool("appview.nav-forward", cmd("forward"), <NavForward />, !!state?.canGoForward)}
          {tool("appview.reload", cmd("reload"), <Reload />, !missing)}
          {tool("appview.browser", cmd("browser"), <OpenOutside />, !missing && !!tile)}
        </div>
        {state?.loading && !problem && <span className="as-appbar__progress" role="progressbar" aria-label={t("appview.loading")} />}
      </div>
      <div className="as-appview" ref={host}>
        {problem && (
          <div className="as-state" role="status">
            <h1 className="as-state__title">{t(`appview.${problem}.title`)}</h1>
            <p className="as-state__body">{t(`appview.${problem}.body`)}</p>
            {problem === "missing" ? (
              <button className="as-btn as-btn--quiet" onClick={() => go({ name: "apps" })}>
                {t("appview.back")}
              </button>
            ) : (
              <div className="as-appview__actions">
                <button className="as-btn as-btn--quiet" onClick={cmd("reload")}>
                  {t("appview.retry")}
                </button>
                <button className="as-btn as-btn--quiet" onClick={cmd("browser")}>
                  {t("appview.browser")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </Window>
  );
}
