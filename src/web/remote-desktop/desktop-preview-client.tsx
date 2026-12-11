import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_PREFS, type Prefs } from "./desktop-rules.ts";
import { DesktopHome, DesktopSession, type MenuName, type Overlay } from "./DesktopViews.tsx";
import { EMPTY_MACHINES, HERE_MACHINES, HERE_STATUSES, MAC_SESSION_INFO, MAC_VIEW, SESSION_INFO, SOURCES, drawFakeDesktop, recentRows, views } from "./desktop-preview-fixtures.ts";
import { LangContext, type Lang, translate } from "../i18n.ts";
import type { PreviewState } from "./desktop-preview.tsx";
import { Window } from "../Window.tsx";

// The Desktop preview's script (bundled by desktop-preview.tsx): the real home and session
// components over fixtures, in the state the address names. They respond: menus open, choices
// stick for the page, Connect goes to the session state.

type Data = { lang: Lang; state: PreviewState };
const data = JSON.parse(document.getElementById("preview-data")!.textContent!) as Data;

function Preview({ lang, state: initial }: Data) {
  const [state, setState] = useState<PreviewState>(initial);
  const [prefs, setPrefsState] = useState<Record<string, Prefs>>({ "ubuntu-studio": { ...DEFAULT_PREFS, stats: initial === "session-info" } });
  const prefsOf = (n: string) => prefs[n] ?? DEFAULT_PREFS;
  const setPrefs = (n: string, p: Prefs) => setPrefsState((cur) => ({ ...cur, [n]: p }));
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [toast, setToast] = useState<string | null>(initial === "session-toast" ? translate(lang, "desk.autoPictures") : initial === "session-window-closed" ? translate(lang, "desk.src.windowClosed") : null);
  const session = !state.startsWith("home");
  // The source states are a Mac's: it offers its displays and windows.
  const onMac = state === "session-source" || state.startsWith("session-window");
  const machine = onMac ? MAC_VIEW : views().find((v) => v.machine.name === (state.startsWith("closed") ? "david" : "ubuntu-studio"))!;
  const macInfo = state === "session-windows-empty" ? { ...MAC_SESSION_INFO, sources: { ...SOURCES, windows: [], windowsNeed: "screen" as const } } : MAC_SESSION_INFO;

  useEffect(() => {
    if (session && canvasRef.current && canvasRef.current.width !== 1920) drawFakeDesktop(canvasRef.current);
  }, [session]);

  const overlay: Overlay =
    state === "connecting" ? { kind: "connecting", waiting: false, slow: false } : state === "connecting-slow" ? { kind: "connecting", waiting: false, slow: true } : state === "closed" ? { kind: "closed", reason: "screen locked" } : state === "closed-dropped" ? { kind: "closed", reason: "dropped" } : state === "passphrase" ? { kind: "pass" } : null;
  // session-dropped: the socket dropped and the window is reopening it, the last picture kept.
  const live = state.startsWith("session") || state.startsWith("closed");
  const menu: MenuName | undefined = state === "session-display" || state === "session-source" || state === "session-windows" || state === "session-windows-empty" ? "display" : state === "session-keyboard" ? "keyboard" : undefined;
  const ms = state === "home-empty" ? views(EMPTY_MACHINES) : state === "home-loading" ? null : state === "home-here" ? views(HERE_MACHINES, HERE_STATUSES) : views();

  return (
    <LangContext.Provider value={lang}>
      <Window open onClose={() => {}} size="xl" className={`term desk${session ? " in-session" : ""}`} title={translate(lang, "desk.title")} {...(session ? { head: "none" as const } : {})}>
          {session ? (
            <DesktopSession
              key={state}
              machine={machine}
              info={onMac ? macInfo : state === "session-dropped" ? { ...SESSION_INFO, state: "connecting" } : live ? SESSION_INFO : { state: "connecting", modes: [], input: false }}
              picture={live ? { w: 1920, h: 1200 } : null}
              canvasRef={canvasRef}
              prefs={prefsOf(machine.machine.name)}
              onPrefs={(p) => setPrefs(machine.machine.name, p)}
              overlay={overlay}
              reconnecting={state === "session-reconnecting" || state === "session-dropped"}
              toast={toast}
              fullscreen={false}
              offerMeta
              onCancel={() => setState("home")}
              onBack={() => setState("home")}
              onDisconnect={() => setState("closed")}
              onReconnect={() => setState("session")}
              onPass={() => setState("session")}
              onQuality={() => {}}
              onMode={() => {}}
              onSources={() => {}}
              onSource={() => {}}
              onCombo={() => {}}
              onPaste={() => setToast(translate(lang, "desk.pasteRefused"))}
              onLock={() => setState("closed")}
              onFullscreen={() => {}}
              initialMenu={menu}
              initialSub={state === "session-windows" || state === "session-windows-empty" ? "windows" : undefined}
              initialCollapsed={state === "session-collapsed"}
            />
          ) : (
            <DesktopHome
              machines={ms}
              error={state === "home-error" ? "HTTP 502" : undefined}
              recent={state === "home-empty" ? [] : recentRows()}
              prefsOf={prefsOf}
              onPrefs={setPrefs}
              onConnect={() => setState("session")}
              onRetry={() => setState("home")}
              initialOptions={state === "home-options" ? "ubuntu-studio" : undefined}
              initialHowTo={state === "home-howto" ? "MacBook-Pro" : undefined}
            />
          )}
      </Window>
    </LangContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Preview {...data} />);
