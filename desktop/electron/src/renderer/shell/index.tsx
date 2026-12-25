/**
 * The window's own page (aispace-ui://shell/): the bar, the Space's web panel under it, and the
 * page the route names (src/renderer/routes.tsx). It draws the state the main process sends
 * (src/shared/state.ts) and asks for every change over the bridge.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ClientState } from "../../shared/state.ts";
import { routeOf } from "../routes.tsx";
import { space, StateContext, words } from "./bridge.ts";
import { keepLook, lookOf, usePanelReport } from "./panel-reports.ts";
import { Panels } from "./Panels.tsx";
import "./frame-bridge.ts";
import { TopBar } from "./TopBar.tsx";
import "../../../../../src/web/styles.css";
import "./shell.css";

function Shell() {
  const [s, setS] = useState<ClientState | null>(null);
  useEffect(() => {
    void space.invoke("state.get").then(setS);
    return space.on("state", setS);
  }, []);
  // The window wears the shown Space's panel theme (its tokens and scheme, panel-reports.ts), so the
  // bar, Settings and the client's cards change with it; with no Space shown, the client's own.
  const report = usePanelReport(s?.selected);
  const own = s?.selected && s.fronts[s.selected] === "shell" ? s.looks[s.selected] : undefined;
  const look = s?.connections.length ? (own ?? report?.look ?? lookOf(s.selected)) : null;
  useEffect(() => {
    if (own && s?.selected) keepLook(s.selected, own);
  }, [s?.selected, own]);
  const painted = useRef<string[]>([]);
  useEffect(() => {
    if (!s) return;
    const root = document.documentElement;
    const scheme = look?.scheme ?? (s.dark ? "dark" : "light");
    for (const k of painted.current) if (!look || !(k in look.vars)) root.style.removeProperty(k);
    for (const [k, v] of Object.entries(look?.vars ?? {})) root.style.setProperty(k, v);
    painted.current = Object.keys(look?.vars ?? {});
    root.dataset.theme = scheme;
    root.style.colorScheme = scheme;
    root.dataset.platform = s.platform;
    root.lang = s.lang === "zh" ? "zh-CN" : "en";
  }, [s?.dark, s?.platform, s?.lang, JSON.stringify(look)]);
  // The bar keeps its size in screen points at any zoom of the page (level with the traffic lights).
  useEffect(() => {
    if (s) document.documentElement.style.setProperty("--dk-zoom", String(s.window?.zoom || 1));
  }, [s?.window?.zoom]);

  // A screenshot waits for this: the panel drew (or the page has no panel), then once only.
  const told = useRef(false);
  const drawn = useCallback(() => {
    if (told.current) return;
    told.current = true;
    void space.invoke("shot.ready");
  }, []);
  const route = s?.route ?? "/";
  const entry = routeOf(route);
  const shellDrawn = !!s?.shell && !s.shell.loading;
  useEffect(() => {
    if (!s) return;
    if (route === "/" && shellDrawn) {
      const id = setTimeout(drawn, 600);
      return () => clearTimeout(id);
    }
    if (route !== "/" && !(entry?.over ?? false)) {
      const id = setTimeout(drawn, 300);
      return () => clearTimeout(id);
    }
    // A panel that cannot load (a card over it) still lets the screenshot go.
    const id = setTimeout(drawn, 6000);
    return () => clearTimeout(id);
  }, [!!s, route, shellDrawn]);

  const w = useMemo(() => (s ? words(s.lang, s.brand) : null), [s?.lang, s?.brand]);
  if (!s || !w) return null;
  // Under a tab the panel shows until the tab's view covers it (a new tab is drawn off the window
  // first; a leaving one waits for the panel to be drawn: src/main/views.ts).
  const panelShown = s.connections.length > 0 && (route === "/" || !!entry?.over || (route.startsWith("/app/") && !s.covered));
  return (
    <StateContext.Provider value={{ s, w }}>
      <div className="dk-window">
        {!s.shellHead && <TopBar />}
        <main className="dk-body">
          <Panels shown={panelShown} onDrawn={drawn} />
          {entry?.render(route, s)}
        </main>
      </div>
    </StateContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Shell />);
