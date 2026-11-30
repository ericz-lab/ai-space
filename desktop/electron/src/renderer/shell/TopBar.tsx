/**
 * The window's bar, the one thing the client draws over the web panel: the Space switcher (the
 * saved Spaces in a system menu, with the state of the one on show), the tabs (the Library, the
 * Panel with its screens, then each open app), the shown tab's buttons, Preferences, and on Windows
 * and Linux the window's own buttons (the window has no frame there). The downloads button
 * (Downloads.tsx) comes before Preferences once something was downloaded in this run. The bar drags the window.
 *
 * The Library and the Panel are two pages of the same panel frame: the bar shows which one the panel
 * says it is on (panel-reports.ts) and moves it with a page link (`panel.page`). The pointer resting
 * on the Panel tab opens the screen switcher under it (ScreenSwitcher.tsx).
 * On macOS the bar leaves room for the traffic lights, except in full screen, where there are none.
 */
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { hostOf } from "../../core/url.ts";
import type { TabView } from "../../shared/state.ts";
import { space, spaceImage, useShell } from "./bridge.ts";
import { DownloadsButton } from "./Downloads.tsx";
import { IconBack, IconBrowser, IconChevron, IconClose, IconForward, IconGear, IconLibrary, IconMaximize, IconMinimize, IconReload, IconRestore, IconScreens, IconWinClose } from "./icons.tsx";
import { usePanelReport } from "./panel-reports.ts";
import { ScreenSwitcher, useSwitcher } from "./ScreenSwitcher.tsx";

const STATUS_CLASS: Record<string, string> = { ready: "ok", connecting: "wait", signin: "warn", unreachable: "bad", incompatible: "bad" };

export function TopBar() {
  const { s, w } = useShell();
  const conn = s.connections.find((c) => c.id === s.selected);
  const status = conn ? s.status[conn.id] : undefined;
  const live = conn ? s.live[conn.id] : undefined;
  const shownTab = s.route.startsWith("/app/") ? decodeURIComponent(s.route.slice(5)) : undefined;
  const tab = s.tabs.find((x) => x.id === shownTab);
  const welcome = s.route === "/welcome";
  const mac = s.platform === "darwin";
  const fullScreen = !!s.window?.fullScreen;
  const report = usePanelReport(conn?.id);
  const onPanel = s.route === "/";
  const libraryOn = onPanel && report?.page === "library";
  const screensOn = onPanel && !libraryOn;
  const screenAt = typeof report?.page === "number" ? report.page : 0;
  const page = (to: "library" | "screens" | "new-screen" | number) => void space.invoke("panel.page", to);
  const homeTab = useRef<HTMLDivElement>(null);
  const sw = useSwitcher(!!tab);
  const [focusCard, setFocusCard] = useState(false);
  useEffect(() => {
    if (!sw.open) setFocusCard(false);
  }, [sw.open]);

  const openSwitcher = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    void space.invoke("space.menu", Math.round(r.left), Math.round(r.bottom + 4));
  };
  const statusWord = status ? w.t(({ ready: "statusConnected", connecting: "statusConnecting", signin: "statusSignedOut", unreachable: "statusUnreachable", incompatible: "statusIncompatible" } as const)[status.kind]) : "";

  return (
    <header className={`dk-bar${mac ? " mac" : ""}${fullScreen ? " full" : ""}`}>
      {!welcome && conn && (
        <button className="dk-switch" onClick={openSwitcher} title={`${conn.name} · ${statusWord}`} aria-haspopup="menu">
          <i className={`dk-dot ${STATUS_CLASS[status?.kind ?? "connecting"]}`} aria-label={statusWord} />
          <span className="dk-switch-name">{conn.name}</span>
          <IconChevron />
        </button>
      )}
      {!welcome && conn && (
        <nav className="dk-tabs" aria-label={w.t("openTabs")}>
          <button className={`dk-tab dk-tab-lib${libraryOn ? " on" : ""}`} onClick={() => page("library")} aria-current={libraryOn ? "page" : undefined}>
            <IconLibrary />
            <span>{w.t("library")}</span>
          </button>
          <div
            ref={homeTab}
            className={`dk-tab dk-tab-home${screensOn ? " on" : ""}${sw.open ? " open" : ""}`}
            onPointerEnter={sw.enter}
            onPointerLeave={sw.leave}
          >
            <button
              className="dk-tab-main"
              onClick={() => {
                // The Panel already in front: the click opens (or closes) the screens instead.
                if (screensOn) {
                  setFocusCard(true);
                  sw.toggle();
                } else {
                  sw.close();
                  page("screens");
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setFocusCard(true);
                  sw.show();
                }
              }}
              title={w.t("backToSpace")}
              aria-current={screensOn ? "page" : undefined}
              aria-haspopup="true"
              aria-expanded={sw.open}
            >
              <IconScreens />
              <span>{w.t("panel")}</span>
              {!!live?.unread && <b className="dk-count">{live.unread > 99 ? "99+" : live.unread}</b>}
            </button>
          </div>
          {sw.open && conn && report?.preview && (
            <ScreenSwitcher
              anchor={homeTab}
              connId={conn.id}
              spaceUrl={conn.url}
              screens={report.preview}
              current={screensOn ? screenAt : null}
              focusOnOpen={focusCard}
              onPick={(i) => {
                sw.close();
                page(i + 1);
              }}
              onNew={() => {
                sw.close();
                page("new-screen");
              }}
              onClose={(refocus) => {
                sw.close();
                setFocusCard(false);
                if (refocus) homeTab.current?.querySelector("button")?.focus();
              }}
              onEnter={sw.enter}
              onLeave={sw.leave}
            />
          )}
          {s.tabs.map((x) => (
            <Tab key={x.id} tab={x} on={x.id === shownTab} connId={conn.id} spaceUrl={conn.url} />
          ))}
        </nav>
      )}
      <div className="dk-grow" />
      {tab && (
        <div className="dk-tools">
          <button disabled={!tab.canGoBack} onClick={() => void space.invoke("tabs.command", tab.id, "back")} title={w.t("back")} aria-label={w.t("back")}>
            <IconBack />
          </button>
          <button disabled={!tab.canGoForward} onClick={() => void space.invoke("tabs.command", tab.id, "forward")} title={w.t("forward")} aria-label={w.t("forward")}>
            <IconForward />
          </button>
          <button onClick={() => void space.invoke("tabs.command", tab.id, "reload")} title={w.t("reload")} aria-label={w.t("reload")}>
            <IconReload />
          </button>
          <button onClick={() => void space.invoke("tabs.command", tab.id, "browser")} title={w.t("openInBrowser")} aria-label={w.t("openInBrowser")}>
            <IconBrowser />
          </button>
        </div>
      )}
      {!welcome && <DownloadsButton />}
      {/* Settings at the client's own sections (the Settings tab, or the window's own page with no Space to host them). */}
      <div className="dk-tools">
        <button className={`dk-settings-btn${s.route.startsWith("/settings") ? " on" : ""}`} onClick={() => void space.invoke("nav.go", "/settings")} title={w.t("preferencesTitle")} aria-label={w.t("preferencesTitle")}>
          <IconGear />
        </button>
      </div>
      {!mac && (
        <div className="dk-wincontrols">
          <button onClick={() => void space.invoke("window.control", "minimize")} title={w.t("windowMinimize")} aria-label={w.t("windowMinimize")}>
            <IconMinimize />
          </button>
          <button onClick={() => void space.invoke("window.control", "maximize")} title={w.t(s.window?.maximized ? "windowRestore" : "windowMaximize")} aria-label={w.t(s.window?.maximized ? "windowRestore" : "windowMaximize")}>
            {s.window?.maximized ? <IconRestore /> : <IconMaximize />}
          </button>
          <button className="close" onClick={() => void space.invoke("window.control", "close")} title={w.t("windowClose")} aria-label={w.t("windowClose")}>
            <IconWinClose />
          </button>
        </div>
      )}
    </header>
  );
}

function Tab({ tab, on, connId, spaceUrl }: { tab: TabView; on: boolean; connId: string; spaceUrl: string }) {
  const { w } = useShell();
  const icon = spaceImage(connId, spaceUrl, tab.icon);
  return (
    <div className={`dk-tab${on ? " on" : ""}${tab.loading ? " loading" : ""}`} title={`${tab.title}\n${hostOf(tab.url)}`}>
      <button className="dk-tab-main" onClick={() => void space.invoke("tabs.select", tab.id)}>
        {icon ? <img src={icon} alt="" /> : <i className={`dk-tab-glyph${tab.icon && !/^(\/|\.|https?:)/i.test(tab.icon) ? " emoji" : ""}`}>{tab.icon && !/^(\/|\.|https?:)/i.test(tab.icon) ? tab.icon : tab.title.slice(0, 1).toUpperCase()}</i>}
        <span>{tab.title}</span>
      </button>
      <button className="dk-tab-close" onClick={() => void space.invoke("tabs.command", tab.id, "close")} title={w.t("closeTab")} aria-label={w.t("closeTab")}>
        <IconClose size={10} />
      </button>
    </div>
  );
}
