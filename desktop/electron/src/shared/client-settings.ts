/**
 * The client's own settings (docs/electron-desktop.md#settings): one place with the Space's, the
 * Settings page of the panel, where they are a second group of sections, "Desktop Client", under
 * the Space's own (src/web/settings-host.ts). Pure: which sections there are, how they are named
 * in a page's address and the window's routes, where they open, and who may call them.
 *
 * - In the Settings tab (`aispace-ui://space-<id>/?page=settings`, a page of the panel) a section's
 *   key is `client:<id>`, `?section=client:voice` or the link `#settings=client:voice`.
 * - On a Space with the new shell they are a group of its Settings page's own menu, each a page of
 *   its own (`#/settings/client:voice`), drawn by a view of the client's over that page
 *   (settings-view.ts).
 * - With no Space to host them (none saved, signed out, out of reach, not an ai-space) the same
 *   sections are the window's own page, `/settings/<id>`, the Settings page with only that group.
 * - `/preferences/<id>`, the route of the Preferences these replaced, still leads there.
 */
import type { SpaceState } from "../core/check.ts";
import { isSettingsUrl, isShellUrl } from "./scheme.ts";

/**
 * The client's sections, in their order: the headed cards of its one page, "Desktop Client" (each
 * one's words and body are src/renderer/shell/ClientSettings.tsx). Next to a Space's Settings page
 * `desk-pet` is not among them: its rows are under the pet row of the Space's General
 * (`PET_SLOT`), and the client's language and appearance are the Space's own controls.
 */
export const CLIENT_SECTIONS = ["connections", "local-space", "quick-chat", "quick-order", "voice", "live-desk", "floating-ball", "downloads", "notifications", "general", "desk-pet"] as const;
export type ClientSection = (typeof CLIENT_SECTIONS)[number];

/** Those a phone has: the others are for what only a computer runs (src/main/features/index.ts). */
const PHONE_SECTIONS: ReadonlySet<ClientSection> = new Set(["connections", "local-space", "downloads", "notifications", "general"]);
export const hasSection = (id: ClientSection, phone: boolean) => !phone || PHONE_SECTIONS.has(id);

/** The group's id in the Settings page's navigation; its one item is `client:desktop`, a part of it `client:<section>`. */
export const CLIENT_GROUP = "client";
/** The one item the client adds to the Settings page's navigation, at the end of the Space's own sections. */
export const CLIENT_ITEM = "desktop";
export const CLIENT_PAGE_KEY = `${CLIENT_GROUP}:${CLIENT_ITEM}`;
/** Where the desk pet's rows go in the Space's Settings page (src/web/settings-host.ts `slots`). */
export const PET_SLOT = "general/pet";

/**
 * The Settings page's section a client section opens at, next to a Space's Settings: its part of
 * the Desktop Client page (`client:voice`, which the page falls back from to `client:desktop` and
 * scrolls to), the Space's General for the desk pet, the page's top for none.
 */
export function tabSection(id: ClientSection | null): string {
  if (!id) return CLIENT_PAGE_KEY;
  return id === "desk-pet" ? "general" : clientKey(id);
}

export const isClientSection = (s: unknown): s is ClientSection => typeof s === "string" && (CLIENT_SECTIONS as readonly string[]).includes(s);

export const clientKey = (id: ClientSection) => `${CLIENT_GROUP}:${id}`;

/** The client section a Settings page's key names (`client:voice`), null for a Space's or another host's. */
export function clientSectionOfKey(key: string): ClientSection | null {
  const m = /^client:([a-z][a-z0-9-]{0,31})$/.exec(key);
  return m && isClientSection(m[1]) ? m[1] : null;
}

/**
 * A route of the window that asks for the client's settings: `/settings`, `/settings/<id>` and the
 * older `/preferences…`. `section` is null when the route names none or one that is gone (the last
 * one shown is then used); the answer is null for any other route.
 */
export function settingsRoute(route: string): { section: ClientSection | null } | null {
  const m = /^\/(?:settings|preferences)(?:\/([^/?#]*))?\/?$/.exec(route);
  if (!m) return null;
  return { section: isClientSection(m[1]) ? m[1] : null };
}

/** The new shell's page as a place for the client's settings: it said it has one, it has none, or it has not loaded yet. */
export type ShellHosts = "hosts" | "none" | "loading";

/**
 * Where the client's settings open for the Space on show: its Settings tab when the Space answers
 * and is signed in; the window's own page when there is no Space, it wants a sign-in, it cannot be
 * reached or is not an ai-space (there is no Settings page to host them); `wait` while it is still
 * being looked at, so a start with a route does not settle on the window's page for nothing.
 * On a Space with the new shell they open in its Settings page once that page has said it has a place
 * for them (`shell`); an older Server's has none, and `wait` is while it is still loading.
 */
export function settingsPlace(state: SpaceState["kind"] | undefined, shell?: ShellHosts): "tab" | "shell" | "window" | "wait" {
  if (shell && (state === "ready" || state === "connecting")) return shell === "hosts" ? "shell" : shell === "loading" ? "wait" : "window";
  if (shell) return "window";
  if (state === "ready") return "tab";
  if (state === "connecting") return "wait";
  return "window";
}

/** The Settings tab: the panel's own Settings page, where the client's sections are drawn. */
export const SETTINGS_TAB = "builtin:settings";

/**
 * What a panel's frame may call through the window's page (src/renderer/shell/frame-bridge.ts):
 * what the client's sections in its Settings page use, and the panel host's direct check
 * (`direct.confirm`, docs/electron-desktop.md#apps-of-this-computer), and nothing that steers the
 * window (its routes, its tabs, its bar) or reads another page. Every other channel answers "not
 * allowed" there; the main process answers the window's own page only.
 */
export const SETTINGS_TAB_CHANNELS: ReadonlySet<string> = new Set([
  "state.get",
  "settings.set",
  "clientSettings.shown",
  "connections.check",
  "connections.add",
  "connections.update",
  "connections.remove",
  "connections.setDefault",
  "pairing.start",
  "pairing.again",
  "pairing.stop",
  "space.signOut",
  "localSpace.refresh",
  "localSpace.install",
  "localSpace.start",
  "localSpace.stop",
  "localSpace.restart",
  "localSpace.update",
  "localSpace.uninstall",
  "localSpace.openLogs",
  "quickChat.open",
  "quickChat.setShortcut",
  "quickOrder.open",
  "quickOrder.setShortcut",
  "notifications.set",
  "downloads.set",
  "downloads.pickFolder",
  "voice.set",
  "voice.try",
  "voice.targets",
  "voice.permission",
  "voice.portal",
  "liveDesk.setShortcut",
  "liveDesk.setRecordable",
  "liveDesk.toggle",
  "floatingBall.set",
  "deskPet.set",
  "update.check",
  "update.download",
  "update.install",
  "update.setAuto",
  "update.openDownload",
  "direct.confirm",
]);

/** What the settings view over the new shell may call: the sections' own channels, and what shows it. */
const SETTINGS_VIEW_CHANNELS: ReadonlySet<string> = new Set([...[...SETTINGS_TAB_CHANNELS].filter((c) => c !== "direct.confirm" && c !== "clientSettings.shown"), "clientSettings.open", "clientSettings.drawn", "clientSettings.leave"]);

/** Whether a page may call a channel: the window's own page all of them, the one settings view (`isView`) its own, no other page any. */
export const mayCall = (channel: string, url: string, isView: boolean) => (isShellUrl(url) && !isView) || (isView && isSettingsUrl(url) && SETTINGS_VIEW_CHANNELS.has(channel));
