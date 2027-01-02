import { DIRECTOR_AGENT, ENGINEER_AGENT } from "../agents/builtin.ts";
import { HOME_SCREEN, type Layout, type LayoutStore, orderBy } from "../panel/layout.ts";
import type { AppRegistry } from "../panel/registry.ts";
import type { AppView } from "../panel/view.ts";
import type { PeerHub } from "../peers/hub.ts";
import { type DashboardItem, HOME_DASHBOARD, defaultSize, firstTitle, parseRef } from "./types.ts";

/**
 * The first dashboards of a Space (docs/dashboards.md#the-first-dashboards), made from the panel's
 * screens, which stay as they are.
 */

/** What a card can show of the apps: ids in the panel's order, a widget with its size; `title` on a made one, which no app's name tells. */
export type Catalogue = { apps: string[]; widgets: { id: string; size: string; title?: string }[] };
export type Seed = { dashboards: { id: string; title: string; items: DashboardItem[] }[]; rail: string[] };

/** As many cards as Home begins with, and as many as come to it by themselves. */
export const HOME_WIDGETS = 6;
const RAIL_MAX = 10;

/** `fresh`: nobody has used this Space yet. `zh`: the person reads Chinese; a title is the person's to change after. */
export function seedDashboards(screens: Layout["screens"], catalogue: Catalogue, opts: { fresh: boolean; zh: boolean; newId: () => string }): Seed {
  const size = new Map(catalogue.widgets.map((w) => [w.id, w.size]));
  const itemsOf = (refs: string[]): DashboardItem[] =>
    refs.flatMap((ref) => {
      const r = parseRef(ref);
      return r ? [{ id: opts.newId(), ref, ...defaultSize(r.kind, size.get(r.id)) }] : [];
    });
  const of = (screen: { items: string[] }, ...kinds: string[]) => screen.items.filter((k) => kinds.includes(k.slice(0, k.indexOf(":"))));
  const home = screens?.find((s) => s.id === HOME_SCREEN) ?? { items: [] };
  const widgets = of(home, "widget");
  const apps = of(home, "app");
  const rest = (screens ?? []).filter((s) => s.id !== HOME_SCREEN);
  return {
    dashboards: [
      { id: HOME_DASHBOARD, title: firstTitle(opts.zh), items: opts.fresh ? [] : itemsOf(widgets.length ? widgets : catalogue.widgets.slice(0, HOME_WIDGETS).map((w) => `widget:${w.id}`)) },
      ...rest.map((s, i) => ({ id: opts.newId(), title: s.name || firstTitle(opts.zh, i + 2), items: itemsOf(of(s, "widget", "app")) })),
    ],
    // Space Assistant is what "New" opens, so it has no line of its own. The Director and the Engineer work
    // without one: a person who has not met them yet finds the App Store instead. Home joins with its first card.
    rail: opts.fresh ? ["builtin:store"] : [`dashboard:${HOME_DASHBOARD}`, ...[DIRECTOR_AGENT, ENGINEER_AGENT].map((a) => `agent:${a}`), ...(apps.length ? apps : catalogue.apps.map((a) => `app:${a}`))].slice(0, RAIL_MAX),
  };
}

/** The apps and widgets the panel lists, by id: this Space's, its peers', and the apps connected Spaces share. No source is fetched. */
export function panelCatalogue(from: { registry: AppRegistry; layout: LayoutStore; peers: Pick<PeerHub, "apps" | "widgets">; shared: (hidden: Set<string>) => AppView[] }): Catalogue {
  const lay = from.layout.read();
  const hidden = new Set(lay.hidden);
  const removed = new Set(lay.hiddenWidgets);
  const own = from.registry.list().map((e) => e.manifest).filter((m) => m.status !== "archived" && !hidden.has(m.app));
  const apps = [...own.filter((m) => m.url).map((m) => m.app), ...[...from.peers.apps(hidden), ...from.shared(hidden)].filter((a) => a.url && !a.hidden).map((a) => a.id)];
  const widgets = [...own.flatMap((m) => m.widgets.map((w) => ({ id: `${m.app}/${w.name}`, size: w.size as string }))), ...from.peers.widgets(hidden)].filter((w) => !removed.has(w.id));
  return {
    apps: orderBy([...new Set(apps)], lay.order.apps, (id) => id),
    widgets: orderBy(widgets, lay.order.widgets, (w) => w.id).map((w) => ({ id: w.id, size: lay.sizes[w.id] ?? w.size })),
  };
}
