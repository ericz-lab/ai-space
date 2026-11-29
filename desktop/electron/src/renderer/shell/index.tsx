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
import { Panels } from "./Panels.tsx";
import { TopBar } from "./TopBar.tsx";
import "../../../../../src/web/styles.css";
import "./shell.css";

function Shell() {
  const [s, setS] = useState<ClientState | null>(null);
  useEffect(() => {
    void space.invoke("state.get").then(setS);
    return space.on("state", setS);
  }, []);
  useEffect(() => {
    if (!s) return;
    const root = document.documentElement;
    root.dataset.theme = s.dark ? "dark" : "light";
    root.style.colorScheme = s.dark ? "dark" : "light";
    root.dataset.platform = s.platform;
    root.lang = s.lang === "zh" ? "zh-CN" : "en";
  }, [s?.dark, s?.platform, s?.lang]);

  // A screenshot waits for this: the panel drew (or the page has no panel), then once only.
  const told = useRef(false);
  const drawn = useCallback(() => {
    if (told.current) return;
    told.current = true;
    void space.invoke("shot.ready");
  }, []);
  const route = s?.route ?? "/";
  const entry = routeOf(route);
  useEffect(() => {
    if (!s) return;
    if (route !== "/" && !(entry?.over ?? false)) {
      const id = setTimeout(drawn, 300);
      return () => clearTimeout(id);
    }
    // A panel that cannot load (a card over it) still lets the screenshot go.
    const id = setTimeout(drawn, 6000);
    return () => clearTimeout(id);
  }, [!!s, route]);

  const w = useMemo(() => (s ? words(s.lang, s.brand) : null), [s?.lang, s?.brand]);
  if (!s || !w) return null;
  const panelShown = s.connections.length > 0 && (route === "/" || !!entry?.over);
  return (
    <StateContext.Provider value={{ s, w }}>
      <div className="dk-window">
        <TopBar />
        <main className="dk-body">
          <Panels shown={panelShown} onDrawn={drawn} />
          {entry?.render(route, s)}
        </main>
      </div>
    </StateContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Shell />);
