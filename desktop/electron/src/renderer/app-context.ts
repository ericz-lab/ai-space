import { createContext, useContext, useEffect, useRef, useState } from "react";
import { type Key, type Lang, t as translate } from "../shared/i18n.ts";
import type { SpaceBridge } from "../shared/ipc.ts";
import { type Route, parseRoute, routeHash } from "../shared/routes.ts";
import type { ClientInfo, Problem, Result } from "../shared/types.ts";

declare global {
  interface Window {
    space: SpaceBridge;
  }
}

export const bridge = (): SpaceBridge => window.space;

export type AppCtx = {
  info: ClientInfo;
  lang: Lang;
  t: (key: Key, vars?: Record<string, string | number>) => string;
  go: (r: Route) => void;
};

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const v = useContext(AppContext);
  if (!v) throw new Error("no app context");
  return v;
}

export const makeT = (lang: Lang, brand: string) => (key: Key, vars: Record<string, string | number> = {}) => translate(lang, key, { brand, ...vars });

/** The page the hash names; follows back/forward and links from the main process. */
export function useRoute(): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", on);
    const off = bridge().onNavigate((hash) => {
      location.hash = hash;
    });
    return () => {
      window.removeEventListener("hashchange", on);
      off();
    };
  }, []);
  const go = (r: Route) => {
    const h = routeHash(r);
    if (location.hash === h) setRoute(r);
    else location.hash = h;
  };
  return [route, go];
}

/** A clock for relative times, ticking every 30 s. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** The OS theme (the main process may force it for screenshots: then the media query already follows). */
export function useTheme(): void {
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => (document.documentElement.dataset.theme = mq.matches ? "dark" : "light");
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
}

export type Loaded<T> = { data: T | null; problem: Problem | null; loading: boolean; reload: () => void };

const POLL_MS = 5_000;

/**
 * Data read through the bridge, read again every 5 s while the window is visible and when the main
 * process says the Space changed. One failed refresh after a good one keeps the data shown (a
 * blip); a second shows the problem.
 */
export function usePolled<T>(load: () => Promise<Result<T>>, deps: unknown[]): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; problem: Problem | null; loading: boolean }>({ data: null, problem: null, loading: true });
  const serial = useRef(0);
  const misses = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  const run = () => {
    const mine = ++serial.current;
    void loadRef.current().then((r) => {
      if (mine !== serial.current) return;
      if (r.ok) {
        misses.current = 0;
        setState({ data: r.data, problem: null, loading: false });
      } else {
        misses.current++;
        setState((s) => (s.data !== null && misses.current < 2 ? { ...s, loading: false } : { data: null, problem: r.problem, loading: false }));
      }
    });
  };

  useEffect(() => {
    setState({ data: null, problem: null, loading: true });
    misses.current = 0;
    run();
    const tick = setInterval(() => {
      if (document.visibilityState === "visible") run();
    }, POLL_MS);
    const onVisible = () => document.visibilityState === "visible" && run();
    document.addEventListener("visibilitychange", onVisible);
    const off = bridge().onChanged(run);
    return () => {
      serial.current++;
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
      off();
    };
  }, deps);

  return { ...state, reload: run };
}

/** Tell the main process once that the page has drawn its data (the screenshot dev mode waits for it). */
export function useRenderedSignal(ready: boolean): void {
  const sent = useRef(false);
  useEffect(() => {
    if (!ready || sent.current) return;
    sent.current = true;
    requestAnimationFrame(() => requestAnimationFrame(() => bridge().rendered()));
  }, [ready]);
}
