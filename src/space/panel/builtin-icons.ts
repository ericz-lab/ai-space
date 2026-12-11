/**
 * The panel's own tiles' default icons, by built-in name (`BUILTINS` in src/web/screens.ts, whose
 * types demand an icon for each): files the panel serves. An icon pack replaces one with its
 * `app/space~<name>` file (docs/panel.md#icon-packs); `/api/apps` returns the result as `builtins`.
 * Pure and import-free, so the Server (icons.ts) and the browser panel share the one table.
 */
export const BUILTIN_ICONS = { store: "/store.svg", orders: "/orders.svg", develop: "/develop.svg", pages: "/pages.svg", inbox: "/inbox.svg", shortcuts: "/shortcuts.svg", terminal: "/terminal.svg", desktop: "/desktop.svg", settings: "/settings.svg" } as const;
export type BuiltinIcons = Record<keyof typeof BUILTIN_ICONS, string>;

/** The pack id that covers a built-in's tile: `space/<name>`, an app id of the space itself. */
export const builtinIconId = (name: keyof typeof BUILTIN_ICONS) => `space/${name}`;
