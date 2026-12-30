/**
 * The window's bar, the one thing the client draws over the web panel: the Space switcher (the
 * saved Spaces in a system menu, with the state of the one on show), the tabs (the Panel, then each
 * open app or built-in page), the shown tab's buttons, and on Windows and Linux
 * the window's own buttons (the window has no frame there). The downloads button (Downloads.tsx)
 * comes after the tab's buttons once something was downloaded in this run. The bar drags the window.
 *
 * A Space with the new shell (docs/electron-desktop.md#a-space-with-the-new-shell) finds its own way inside its page, so
 * its bar says only what the page cannot: Back and Forward beside the switcher, and tabs once there
 * is something beside the shell (an app or a page opened in a tab of its own, the client's settings),
 * with Home, the shell, first.
 *
 * On an older Space the Panel is the panel's frame, its library and its screens alike (the library is the page left of
 * home): the tab is on whenever the frame is in front, and a click brings the screens back with a
 * page link (`panel.page`), from the library or from another tab.
 * On macOS the bar leaves room for the traffic lights, except in full screen, where there are none.
 *
 * With an app's tab in front, the bar takes that app's colour (its page's `theme-color`, else its
 * background: src/shared/tint.ts `barTint`) and a light or dark foreground (`data-tint`), at once, or
 * with the page's own fade when it fades its background.
 */
import type { CSSProperties, MouseEvent } from "react";
import { hostOf } from "../../core/url.ts";
import type { TabView } from "../../shared/state.ts";
import { barTint } from "../../shared/tint.ts";
import { space, spaceImage, useShell } from "./bridge.ts";
import { DownloadsButton } from "./Downloads.tsx";
import { IconBack, IconBrowser, IconChevron, IconClose, IconForward, IconHome, IconMaximize, IconMinimize, IconReload, IconRestore, IconScreens, IconSettings, IconWinClose } from "./icons.tsx";

const STATUS_CLASS: Record<string, string> = { ready: "ok", connecting: "wait", signin: "warn", unpaired: "bad", unreachable: "bad", incompatible: "bad" };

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
  const onPanel = s.route === "/";
  const inShell = !!conn && s.fronts[conn.id] === "shell";
  const settings = s.route.startsWith("/settings");
  const front = inShell && onPanel ? s.shell : tab;
  // The colour of the tab whose view is on screen: one leaving keeps it until the panel under it has drawn.
  const tint = welcome ? null : barTint(s.onScreen ? `/app/${encodeURIComponent(s.onScreen)}` : s.route, s.tabs);

  const openSwitcher = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    void space.invoke("space.menu", Math.round(r.left), Math.round(r.bottom + 4));
  };
  const statusWord = status ? w.t(({ ready: "statusConnected", connecting: "statusConnecting", signin: "statusSignedOut", unpaired: "unpairedState", unreachable: "statusUnreachable", incompatible: "statusIncompatible" } as const)[status.kind]) : "";

  return (
    <header className={`dk-bar${mac ? " mac" : ""}${fullScreen ? " full" : ""}${inShell ? " rail-ground" : ""}`} data-tint={tint?.tone} style={tint ? ({ "--dk-tint": tint.color, ...(tint.fade ? { "--dk-tint-fade": `${tint.fade.ms}ms`, "--dk-tint-ease": tint.fade.ease } : {}) } as CSSProperties) : undefined}>
      {!welcome && conn && (
        <button className="dk-switch" onClick={openSwitcher} title={`${conn.name} · ${statusWord}`} aria-haspopup="menu">
          <i className={`dk-dot ${STATUS_CLASS[status?.kind ?? "connecting"]}`} aria-label={statusWord} />
          <span className="dk-switch-name">{conn.name}</span>
          <IconChevron />
        </button>
      )}
      {!welcome && inShell && front && !front.page && (
        <div className="dk-tools dk-history">
          <History tab={front} />
        </div>
      )}
      {!welcome && conn && (!inShell || settings || s.tabs.length > 0) && (
        <nav className="dk-tabs" aria-label={w.t("openTabs")}>
          <div className={`dk-tab dk-tab-home${onPanel ? " on" : ""}`}>
            <button className="dk-tab-main" onClick={() => (inShell ? void space.invoke("nav.go", "/") : void space.invoke("panel.page", "screens"))} title={w.t("backToSpace")} aria-current={onPanel ? "page" : undefined}>
              {inShell ? <IconHome /> : <IconScreens />}
              <span>{w.t(inShell ? "start" : "panel")}</span>
              {!!live?.unread && !(inShell && onPanel) && <b className="dk-count">{live.unread > 99 ? "99+" : live.unread}</b>}
            </button>
          </div>
          {s.tabs.map((x) => (
            <Tab key={x.id} tab={x} on={x.id === shownTab} connId={conn.id} spaceUrl={conn.url} />
          ))}
          {inShell && settings && (
            <div className="dk-tab on" data-tab="settings">
              <span className="dk-tab-main" aria-current="page">
                <IconSettings />
                <span>{w.t("clientSettingsGroup")}</span>
              </span>
              <button className="dk-tab-close" onClick={() => void space.invoke("nav.go", "/")} title={w.t("closeTab")} aria-label={w.t("closeTab")}>
                <IconClose size={10} />
              </button>
            </div>
          )}
        </nav>
      )}
      <div className="dk-grow" />
      {tab && (
        <div className="dk-tools">
          {!inShell && <History tab={tab} />}
          <button onClick={() => void space.invoke("tabs.command", tab.id, "reload")} title={w.t("reload")} aria-label={w.t("reload")}>
            <IconReload />
          </button>
          <button onClick={() => void space.invoke("tabs.command", tab.id, "browser")} title={w.t("openInBrowser")} aria-label={w.t("openInBrowser")}>
            <IconBrowser />
          </button>
        </div>
      )}
      {!welcome && <DownloadsButton />}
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

function History({ tab }: { tab: TabView }) {
  const { w } = useShell();
  return (
    <>
      <button disabled={!tab.canGoBack} onClick={() => void space.invoke("tabs.command", tab.id, "back")} title={w.t("back")} aria-label={w.t("back")}>
        <IconBack />
      </button>
      <button disabled={!tab.canGoForward} onClick={() => void space.invoke("tabs.command", tab.id, "forward")} title={w.t("forward")} aria-label={w.t("forward")}>
        <IconForward />
      </button>
    </>
  );
}

function Tab({ tab, on, connId, spaceUrl }: { tab: TabView; on: boolean; connId: string; spaceUrl: string }) {
  const { w } = useShell();
  const icon = spaceImage(connId, spaceUrl, tab.icon);
  return (
    <div className={`dk-tab${on ? " on" : ""}${tab.loading ? " dk-tab-loading" : ""}`} title={`${tab.title}\n${hostOf(tab.url)}`}>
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
