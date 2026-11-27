/**
 * The renderer: one React app over the design's stylesheets. The page is chosen by the location
 * hash (shared/routes.ts); `PAGES` maps each route to its page.
 */
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { pickLang } from "../shared/i18n.ts";
import type { Route } from "../shared/routes.ts";
import type { ClientInfo } from "../shared/types.ts";
import { AppContext, bridge, makeT, useRoute, useTheme } from "./app-context.ts";
import { All } from "./pages/All.tsx";
import { Home } from "./pages/Home.tsx";
import { Apps } from "./pages/Apps.tsx";
import { AppPage } from "./pages/AppPage.tsx";
import { Scheduled } from "./pages/Scheduled.tsx";
import { Settings } from "./pages/Settings.tsx";
import { Thing } from "./pages/Thing.tsx";

const PAGES: { [N in Route["name"]]: (r: Extract<Route, { name: N }>) => ReactNode } = {
  home: () => <Home />,
  all: () => <All />,
  thing: (r) => <Thing key={r.id} id={r.id} from={r.from} />,
  apps: () => <Apps />,
  app: (r) => <AppPage key={r.id} id={r.id} />,
  scheduled: () => <Scheduled />,
  settings: (r) => <Settings section={r.section} />,
};

function App({ info }: { info: ClientInfo }) {
  useTheme();
  const [route, go] = useRoute();
  const lang = pickLang(info.languages);
  const ctx = useMemo(() => ({ info, lang, t: makeT(lang, info.brand), go }), [info, lang, go]);
  useEffect(() => {
    document.title = info.brand;
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.documentElement.dataset.platform = info.platform;
  }, [info, lang]);
  const page = (PAGES[route.name] as (r: Route) => ReactNode)(route);
  return <AppContext.Provider value={ctx}>{page}</AppContext.Provider>;
}

function Boot() {
  const [info, setInfo] = useState<ClientInfo | null>(null);
  useEffect(() => {
    const read = () => void bridge().info().then(setInfo);
    read();
    // The language, the key or the Space changed in Settings.
    return bridge().onInfoChanged(read);
  }, []);
  return info ? <App info={info} /> : null;
}

createRoot(document.getElementById("root")!).render(<Boot />);
