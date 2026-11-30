/**
 * The window's pages by route (src/shared/state.ts `route`), first match wins. `/` is the Space's
 * web panel (drawn always, under everything, src/renderer/shell/Panels.tsx); a route here is drawn
 * over it (`over: true`, the panel stays visible behind) or instead of it. A feature adds its page
 * with one entry, and its main side goes there with `ctx.nav.go(route)`. `/settings/<id>` is the
 * client's settings as the window's own page, only while no Space can show its Settings page
 * (src/shared/client-settings.ts `settingsPlace`; the main process decides).
 */
import type { ReactNode } from "react";
import type { ClientState } from "../shared/state.ts";
import { isClientSection } from "../shared/client-settings.ts";
import { ClientSettingsPage } from "./shell/ClientSettings.tsx";
import { SignInHost, ViewHost } from "./shell/ViewHost.tsx";
import { Welcome } from "./shell/Welcome.tsx";

export type RouteEntry = { match: (route: string) => boolean; over?: boolean; render: (route: string, s: ClientState) => ReactNode };

export const ROUTES: RouteEntry[] = [
  { match: (r) => r === "/welcome", render: () => <Welcome /> },
  {
    match: (r) => r.startsWith("/settings"),
    render: (r) => {
      const id = r.split("/")[2];
      return <ClientSettingsPage section={isClientSection(id) ? id : "general"} />;
    },
  },
  { match: (r) => r === "/signin", render: () => <SignInHost /> },
  {
    match: (r) => r.startsWith("/app/"),
    render: (r, s) => {
      const id = decodeURIComponent(r.slice(5));
      const tab = s.tabs.find((t) => t.id === id);
      // A built-in's page is the panel's own document under it (src/web/host-pages.ts): no view to place.
      return tab?.page ? null : <ViewHost key={id} tab={tab} />;
    },
  },
];

export const routeOf = (route: string) => ROUTES.find((x) => x.match(route));
