/** The tray's menu as data (src/main/tray.ts shows it). No Electron here. */
import type { MenuItemConstructorOptions } from "electron";

export type TrayModel = {
  tooltip: string;
  spacesLabel: string;
  spaces: { id: string; label: string; selected: boolean }[];
  /** Lines about the Space on show (unread, working), not clickable. */
  lines: string[];
  open: string;
  preferences: string;
  quit: string;
};

export type TrayActions = { open: () => void; select: (id: string) => void; preferences: () => void; quit: () => void };

/** The tray's menu as Electron's template (pure, for the test). */
export function trayTemplate(m: TrayModel, a: TrayActions): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [{ label: m.open, click: a.open }, { type: "separator" }];
  if (m.spaces.length) {
    items.push({ label: m.spacesLabel, enabled: false });
    for (const s of m.spaces) items.push({ label: s.label, type: "radio", checked: s.selected, click: () => a.select(s.id) });
    items.push({ type: "separator" });
  }
  for (const l of m.lines) items.push({ label: l, enabled: false });
  if (m.lines.length) items.push({ type: "separator" });
  items.push({ label: m.preferences, click: a.preferences }, { type: "separator" }, { label: m.quit, click: a.quit });
  return items;
}
