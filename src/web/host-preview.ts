/**
 * What each screen holds, in short, for a host that draws previews of the screens (the desktop
 * client's screen switcher, docs/electron-desktop.md#the-library-and-the-panel): the screen's name,
 * its tiles' icons in order and its widget cards' frames. Written on the page's root as
 * `data-panel-preview` (JSON) in host mode only (App.tsx `HOST_NAV`).
 */
import type { AgentInfo, AppInfo, BuiltinIcons, WidgetInfo } from "./api.ts";
import { type Screen, parseKey } from "./screens.ts";
import { defaultFrame } from "./widget-layout.ts";

/** A tile: its icon (a URL of the Space, or an emoji / a letter) and its title. */
export type PreviewTile = { icon: string; title: string };
/** A widget card: the share of the row it takes (0–1) and its height in px. */
export type PreviewWidget = { w: number; h: number; title: string };
export type PreviewScreen = { name: string; tiles: PreviewTile[]; widgets: PreviewWidget[] };

/** At most this many tiles and widgets of a screen are reported: a preview cannot show more. */
export const PREVIEW_TILES = 24;
export const PREVIEW_WIDGETS = 8;
/** The width the widget frames are measured at (a typical panel). */
const W = 1100;

export function hostPreview(screens: Screen[], apps: AppInfo[], agents: AgentInfo[], builtins: BuiltinIcons, widgets: WidgetInfo[], builtinTitle: (b: keyof BuiltinIcons) => string): PreviewScreen[] {
  return screens.map((s) => {
    const tiles: PreviewTile[] = [];
    const cards: PreviewWidget[] = [];
    for (const key of s.items) {
      const e = parseKey(key);
      if (!e) continue;
      if (e.kind === "widget") {
        const w = widgets.find((x) => x.id === e.id);
        if (!w || cards.length >= PREVIEW_WIDGETS) continue;
        const f = w.frame ?? defaultFrame(w.size, W);
        cards.push({ w: Math.round(Math.min(1, Math.max(0.1, f.w)) * 1000) / 1000, h: Math.round(f.h), title: w.title });
        continue;
      }
      if (tiles.length >= PREVIEW_TILES) continue;
      if (e.kind === "app") {
        const a = apps.find((x) => x.id === e.id);
        if (a) tiles.push({ icon: a.icon, title: a.title });
      } else if (e.kind === "agent") {
        const a = agents.find((x) => x.id === e.id);
        if (a) tiles.push({ icon: a.avatar, title: a.title });
      } else if (e.id in builtins) {
        const b = e.id as keyof BuiltinIcons;
        tiles.push({ icon: builtins[b], title: builtinTitle(b) });
      }
    }
    return { name: s.name ?? "", tiles, widgets: cards };
  });
}
