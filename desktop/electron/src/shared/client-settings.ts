/**
 * The client's own settings (docs/electron-desktop.md#settings): one place with the Space's, the
 * Settings page of the panel, where they are a second group of sections, "Desktop Client", under
 * the Space's own (src/web/settings-host.ts). Pure: which sections there are, how they are named
 * in a page's address and the window's routes, where they open, and who may call them.
 *
 * - In the Settings tab (`aispace-ui://space-<id>/?page=settings`, a page of the panel) a section's
 *   key is `client:<id>`, `?section=client:voice` or the link `#settings=client:voice`.
 * - With no Space to host them (none saved, signed out, out of reach, not an ai-space) the same
 *   sections are the window's own page, `/settings/<id>`, the Settings page with only that group.
 * - `/preferences/<id>`, the route of the Preferences these replaced, still leads there.
 */
import type { SpaceState } from "../core/check.ts";

/** The client's sections, in their order (each one's words and body are src/renderer/shell/ClientSettings.tsx). */
export const CLIENT_SECTIONS = ["general", "connections", "local-space", "quick-chat", "notifications", "downloads", "voice", "floating-ball", "desk-pet"] as const;
export type ClientSection = (typeof CLIENT_SECTIONS)[number];

/** The group's id in the Settings page's navigation: a section's key there is `client:<id>`. */
export const CLIENT_GROUP = "client";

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

/**
 * Where the client's settings open for the Space on show: its Settings tab when the Space answers
 * and is signed in; the window's own page when there is no Space, it wants a sign-in, it cannot be
 * reached or is not an ai-space (there is no Settings page to host them); `wait` while it is still
 * being looked at, so a start with a route does not settle on the window's page for nothing.
 */
export function settingsPlace(state: SpaceState["kind"] | undefined): "tab" | "window" | "wait" {
  if (state === "ready") return "tab";
  if (state === "connecting") return "wait";
  return "window";
}

/** The tab whose page gets the client's bridge: the Settings page of the panel, and no other. */
export const SETTINGS_TAB = "builtin:settings";

/**
 * What the Settings tab's page may call: what the client's sections use, and nothing that steers
 * the window (its routes, its tabs, its bar) or reads another page. Every other channel answers
 * "not allowed" there, as it does for any page but the window's own.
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
  "notifications.set",
  "downloads.set",
  "downloads.pickFolder",
  "voice.set",
  "voice.try",
  "voice.targets",
  "voice.permission",
  "voice.portal",
  "floatingBall.set",
  "deskPet.set",
]);

/**
 * Whether a call comes from the Settings tab's own page and may be answered: the main frame of
 * that tab's view (its sender is the tab, never an app's tab, the panel's frame or a frame inside
 * the page), at the panel's page on the client's origin of that tab's Space, on a channel of
 * `SETTINGS_TAB_CHANNELS`.
 */
export function settingsTabMayCall(o: { tab: { id: string; connId: string } | undefined; mainFrame: boolean; frameUrl: string; channel: string }): boolean {
  if (!o.tab || o.tab.id !== SETTINGS_TAB || !o.mainFrame || !SETTINGS_TAB_CHANNELS.has(o.channel)) return false;
  let u: URL;
  try {
    u = new URL(o.frameUrl);
  } catch {
    return false;
  }
  return u.protocol === "aispace-ui:" && u.host === `space-${o.tab.connId.toLowerCase()}` && (u.pathname === "/" || u.pathname === "/index.html");
}
