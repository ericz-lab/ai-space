/**
 * The window's pages by route (src/shared/state.ts `route`), first match wins. `/` is the Space's
 * web panel (drawn always, under everything, src/renderer/shell/Panels.tsx); a route here is drawn
 * over it (`over: true`, the panel stays visible behind, as Preferences) or instead of it. A
 * feature adds its page with one entry, and its main side goes there with `ctx.nav.go(route)`.
 */
import type { ReactNode } from "react";
import type { ClientState } from "../shared/state.ts";
import { Preferences } from "./shell/Preferences.tsx";
import { SignInHost, ViewHost } from "./shell/ViewHost.tsx";
import { Welcome } from "./shell/Welcome.tsx";

export type RouteEntry = { match: (route: string) => boolean; over?: boolean; render: (route: string, s: ClientState) => ReactNode };

export const ROUTES: RouteEntry[] = [
  { match: (r) => r === "/welcome", render: () => <Welcome /> },
  { match: (r) => r.startsWith("/preferences"), over: true, render: (r) => <Preferences section={r.split("/")[2] ?? "general"} /> },
  { match: (r) => r === "/signin", render: () => <SignInHost /> },
  {
    match: (r) => r.startsWith("/app/"),
    render: (r, s) => {
      const id = decodeURIComponent(r.slice(5));
      return <ViewHost key={id} tab={s.tabs.find((t) => t.id === id)} />;
    },
  },
];

export const routeOf = (route: string) => ROUTES.find((x) => x.match(route));
