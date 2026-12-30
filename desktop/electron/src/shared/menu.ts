/**
 * The application menu as data (src/main/index.ts turns it into Electron's): the Space menu with
 * its shortcuts written with `Mod` (Cmd on macOS, Ctrl elsewhere; `accelerator` in platform.ts). A
 * command is named by id; the commands registered in src/main/index.ts run it. A feature adds its own
 * items with `ctx.menu.add(menu, item)`, which land in `extra`. Pure.
 */
import { type Key, type Lang, t } from "./i18n.ts";
import { accelerator, type Platform } from "./platform.ts";

export type MenuItemSpec =
  | { type: "command"; id: string; label: string; accelerator?: string; enabled: boolean; checked?: boolean; /** A second key for a command, not shown. */ hidden?: true }
  | { type: "role"; role: string; label?: string; accelerator?: string }
  | { type: "separator" };

export type MenuSpec = { id: string; label: string; role?: string; items: MenuItemSpec[] };

export type MenuState = {
  brand: string;
  platform: Platform;
  lang: Lang;
  connections: { id: string; name: string }[];
  selected?: string;
  /** A page or tab is shown that Reload and Open in Browser act on. */
  hasSpace: boolean;
  /** The Space on show has the new shell (docs/electron-desktop.md#a-space-with-the-new-shell): no screens, one history. */
  shell?: boolean;
  devtools: boolean;
  /** Items features added, by menu id ("space", "file", "view", "window", "help"). */
  extra?: Record<string, { id: string; label: string; shortcut?: string; enabled?: boolean }[]>;
};

/** The Space menu's commands, in order and with their shortcuts. `shell`: the word for it over the new shell, or false where it means nothing there. */
export const SPACE_COMMANDS: { id: string; label: Key; shortcut?: string; needsSpace?: boolean; separatorBefore?: boolean; shell?: Key | false }[] = [
  { id: "back-to-space", label: "backToSpace", shortcut: "Mod+Shift+H" },
  { id: "home", label: "library", shortcut: "Mod+Shift+L", needsSpace: true, shell: "allApps" },
  { id: "screens", label: "screens", shortcut: "Mod+Shift+M", needsSpace: true, shell: false },
  { id: "new-screen", label: "newScreen", needsSpace: true, shell: false },
  { id: "space-settings", label: "settings", shortcut: "Mod+Shift+Comma", needsSpace: true },
  { id: "previous-page", label: "previousPage", shortcut: "Mod+Alt+Left", needsSpace: true, shell: "back" },
  { id: "next-page", label: "nextPage", shortcut: "Mod+Alt+Right", needsSpace: true, shell: "forward" },
  { id: "inbox", label: "inbox", shortcut: "Mod+Shift+I", needsSpace: true, separatorBefore: true },
  { id: "chat", label: "chat", shortcut: "Mod+Shift+C", needsSpace: true, shell: "newConversation" },
  { id: "terminal", label: "terminal", shortcut: "Mod+Shift+T", needsSpace: true },
  { id: "web-panel", label: "webPanel", shortcut: "Mod+Shift+P", needsSpace: true, shell: false },
  { id: "reload", label: "reloadSpace", shortcut: "Mod+R", needsSpace: true, separatorBefore: true },
  { id: "open-in-browser", label: "openInBrowser", shortcut: "Mod+Shift+O", needsSpace: true },
];

export function buildMenu(s: MenuState): MenuSpec[] {
  const w = (key: Key, vars: Record<string, string | number> = {}) => t(s.lang, key, { brand: s.brand, ...vars });
  const acc = (shortcut?: string) => (shortcut ? accelerator(shortcut.replace("Comma", ","), s.platform) : undefined);
  const mac = s.platform === "darwin";
  const cmd = (id: string, label: string, shortcut?: string, enabled = true, checked?: boolean): MenuItemSpec => ({
    type: "command",
    id,
    label,
    ...(shortcut ? { accelerator: acc(shortcut)! } : {}),
    enabled,
    ...(checked !== undefined ? { checked } : {}),
  });
  const extra = (menu: string): MenuItemSpec[] => {
    const items = s.extra?.[menu] ?? [];
    return items.length ? [{ type: "separator" }, ...items.map((i) => cmd(i.id, i.label, i.shortcut, i.enabled ?? true))] : [];
  };
  const menus: MenuSpec[] = [];

  if (mac)
    menus.push({
      id: "app",
      label: s.brand,
      items: [
        cmd("about", w("aboutBrand")),
        { type: "separator" },
        cmd("preferences", w("preferences"), "Mod+Comma"),
        { type: "separator" },
        { type: "role", role: "hide", label: w("hide") },
        { type: "role", role: "hideOthers", label: w("hideOthers") },
        { type: "role", role: "unhide", label: w("showAll") },
        { type: "separator" },
        cmd("quit", w("quitBrand"), "Mod+Q"),
      ],
    });
  else
    menus.push({
      id: "file",
      label: w("fileMenu"),
      items: [cmd("preferences", w("preferences"), "Mod+Comma"), ...extra("file"), { type: "separator" }, cmd("close-window", w("closeTab"), "Mod+W"), cmd("quit", w("quitBrand"), "Mod+Q")],
    });

  menus.push({
    id: "edit",
    label: w("editMenu"),
    items: [
      { type: "role", role: "undo", label: w("undoEdit") },
      { type: "role", role: "redo", label: w("redo") },
      { type: "separator" },
      { type: "role", role: "cut", label: w("cut") },
      { type: "role", role: "copy", label: w("copyEdit") },
      { type: "role", role: "paste", label: w("paste") },
      { type: "role", role: "selectAll", label: w("selectAll") },
      { type: "separator" },
      cmd("search", w("searchAll"), "Mod+F", !!s.selected),
    ],
  });

  const space: MenuItemSpec[] = [];
  for (const c of SPACE_COMMANDS) {
    if (s.shell && c.shell === false) continue;
    if (c.separatorBefore) space.push({ type: "separator" });
    space.push(cmd(c.id, w((s.shell && c.shell) || c.label), c.shortcut, !c.needsSpace || (!!s.selected && s.hasSpace)));
  }
  space.push(...extra("space"));
  if (s.connections.length) {
    space.push({ type: "separator" });
    s.connections.forEach((c, i) => space.push(cmd(`select-space:${c.id}`, c.name, i < 9 ? `Mod+${i + 1}` : undefined, true, c.id === s.selected)));
  }
  space.push({ type: "separator" }, cmd("edit-connections", w("editConnections")));
  menus.push({ id: "space", label: w("spaceMenu"), items: space });

  menus.push({
    id: "view",
    label: w("viewMenu"),
    items: [
      cmd("actual-size", w("actualSize"), "Mod+0"),
      cmd("zoom-in", w("zoomIn"), "Mod+Plus"),
      cmd("zoom-out", w("zoomOut"), "Mod+-"),
      // `Plus` is the key with Shift where + needs it (US, Japanese); the same key without it, and the number pad, do it too.
      ...([["zoom-in", "Mod+="], ["zoom-in", "Mod+numadd"], ["zoom-out", "Mod+numsub"], ["actual-size", "Mod+num0"]] as const).map(([id, key]): MenuItemSpec => ({ type: "command", id, label: id, accelerator: acc(key)!, enabled: true, hidden: true })),
      { type: "separator" },
      { type: "role", role: "togglefullscreen", label: w("toggleFullScreen") }, ...(s.devtools ? [cmd("devtools", w("developerTools"), mac ? "Mod+Alt+I" : "Ctrl+Shift+I")] : []), ...extra("view"),
    ],
  });

  menus.push({
    id: "window",
    label: w("windowMenu"),
    ...(mac ? { role: "windowMenu" } : {}),
    // macOS has no File menu: Close (Cmd+W, which hides the window) lives here.
    items: [cmd("main-window", w("mainWindow")), ...(mac ? [cmd("close-window", w("closeTab"), "Mod+W")] : []), { type: "separator" }, { type: "role", role: "minimize", label: w("minimize") }, { type: "role", role: "zoom", label: w("zoom") }, ...extra("window")],
  });

  menus.push({ id: "help", label: w("helpMenu"), ...(mac ? { role: "help" } : {}), items: [cmd("documentation", w("documentation")), ...extra("help")] });
  return menus;
}

/** Every accelerator of the menu, to check no two commands share one. */
export function accelerators(menus: MenuSpec[]): string[] {
  return menus.flatMap((m) => m.items.flatMap((i) => (i.type !== "separator" && i.accelerator ? [i.accelerator] : [])));
}
