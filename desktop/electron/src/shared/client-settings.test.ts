import { expect, test } from "bun:test";
import { CLIENT_SECTIONS, clientKey, clientSectionOfKey, SETTINGS_TAB, SETTINGS_TAB_CHANNELS, settingsPlace, settingsRoute, settingsTabMayCall } from "./client-settings.ts";

test("the client's sections keep the order Preferences had", () => {
  expect([...CLIENT_SECTIONS]).toEqual(["general", "connections", "local-space", "quick-chat", "notifications", "downloads", "voice", "floating-ball", "desk-pet"]);
  expect(clientKey("voice")).toBe("client:voice");
  expect(clientSectionOfKey("client:local-space")).toBe("local-space");
  expect(clientSectionOfKey("client:gone")).toBeNull();
  expect(clientSectionOfKey("models")).toBeNull();
  expect(clientSectionOfKey("other:voice")).toBeNull();
});

test("the window's routes for the client's settings, the older /preferences ones too", () => {
  expect(settingsRoute("/settings/voice")).toEqual({ section: "voice" });
  expect(settingsRoute("/preferences/connections")).toEqual({ section: "connections" });
  expect(settingsRoute("/settings")).toEqual({ section: null });
  expect(settingsRoute("/preferences")).toEqual({ section: null });
  expect(settingsRoute("/settings/gone")).toEqual({ section: null });
  expect(settingsRoute("/")).toBeNull();
  expect(settingsRoute("/app/builtin%3Asettings")).toBeNull();
  expect(settingsRoute("/settings/voice/more")).toBeNull();
});

test("they open in the Space's Settings tab when it answers, else as the window's own page", () => {
  expect(settingsPlace("ready")).toBe("tab");
  expect(settingsPlace("connecting")).toBe("wait");
  for (const s of ["signin", "unreachable", "incompatible", undefined] as const) expect(settingsPlace(s)).toBe("window");
});

test("only the Settings tab's own page may call, and only the client's sections' channels", () => {
  const tab = { id: SETTINGS_TAB, connId: "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10" };
  const page = "aispace-ui://space-5f0e8c2a-1b7d-4e2a-9c61-0d6a3b9e7f10/?page=settings";
  const ok = { tab, mainFrame: true, frameUrl: page, channel: "settings.set" };
  expect(settingsTabMayCall(ok)).toBe(true);
  // Another tab (an app's, another built-in's), no tab at all, a frame inside the page.
  expect(settingsTabMayCall({ ...ok, tab: { ...tab, id: "app:notes" } })).toBe(false);
  expect(settingsTabMayCall({ ...ok, tab: { ...tab, id: "builtin:inbox" } })).toBe(false);
  expect(settingsTabMayCall({ ...ok, tab: undefined })).toBe(false);
  expect(settingsTabMayCall({ ...ok, mainFrame: false })).toBe(false);
  // Another Space's origin, the Space's own path on the client's origin, another scheme.
  expect(settingsTabMayCall({ ...ok, frameUrl: "aispace-ui://space-a1b2c3d4-0000-4000-8000-000000000002/?page=settings" })).toBe(false);
  expect(settingsTabMayCall({ ...ok, frameUrl: "aispace-ui://space-5f0e8c2a-1b7d-4e2a-9c61-0d6a3b9e7f10/backdrops/prism.html" })).toBe(false);
  expect(settingsTabMayCall({ ...ok, frameUrl: "https://studio.example/?page=settings" })).toBe(false);
  expect(settingsTabMayCall({ ...ok, frameUrl: "not a url" })).toBe(false);
  // The window's own calls: its routes, tabs, bar, menus, screenshots.
  for (const c of ["nav.go", "tabs.select", "tabs.command", "space.select", "space.menu", "view.bounds", "window.control", "shell.openExternal", "shot.ready", "panel.page", "downloads.show", "downloads.clear"]) {
    expect(SETTINGS_TAB_CHANNELS.has(c)).toBe(false);
    expect(settingsTabMayCall({ ...ok, channel: c })).toBe(false);
  }
});
