import { expect, test } from "bun:test";
import { SETTINGS_URL, SHELL_URL } from "./scheme.ts";
import { CLIENT_SECTIONS, clientKey, clientSectionOfKey, mayCall, SETTINGS_TAB_CHANNELS, settingsPlace, settingsRoute, tabSection } from "./client-settings.ts";

test("the client's sections keep the order Preferences had", () => {
  expect([...CLIENT_SECTIONS]).toEqual(["connections", "local-space", "quick-chat", "quick-order", "voice", "live-desk", "floating-ball", "downloads", "notifications", "general", "desk-pet"]);
  expect(tabSection(null)).toBe("client:desktop");
  expect(tabSection("voice")).toBe("client:voice");
  expect(tabSection("desk-pet")).toBe("general");
  expect(clientSectionOfKey("client:desktop")).toBeNull();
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

test("on the new shell they open in its Settings once it says it has a place for them, else as the window's own page", () => {
  for (const s of ["ready", "connecting"] as const) {
    expect(settingsPlace(s, "hosts")).toBe("shell");
    expect(settingsPlace(s, "loading")).toBe("wait");
    // An older Server's shell.
    expect(settingsPlace(s, "none")).toBe("window");
  }
  // Where the connection is put right, no page of the Space is needed.
  for (const s of ["signin", "unreachable", "incompatible", undefined] as const) expect(settingsPlace(s, "hosts")).toBe("window");
});

test("the settings view may call its sections' channels, the window's page all, any other page none", () => {
  const view = (channel: string, url = SETTINGS_URL) => mayCall(channel, url, true);
  for (const c of ["state.get", "settings.set", "connections.remove", "space.signOut", "voice.permission", "clientSettings.open", "clientSettings.drawn", "clientSettings.leave"]) expect(view(c)).toBe(true);
  for (const c of ["nav.go", "tabs.select", "space.menu", "view.bounds", "window.control", "shell.openExternal", "clientSettings.items", "clientSettings.shown", "direct.confirm"]) expect(view(c)).toBe(false);
  // The view with another page in it, and the view's page anywhere but in the view.
  for (const url of [SHELL_URL, "https://space.example.com/", "aispace-ui://space-1/index.html", "about:blank"]) expect(view("state.get", url)).toBe(false);
  expect(mayCall("state.get", SETTINGS_URL, false)).toBe(false);
  for (const c of ["nav.go", "state.get", "clientSettings.items"]) {
    expect(mayCall(c, SHELL_URL, false)).toBe(true);
    expect(mayCall(c, "https://space.example.com/", false)).toBe(false);
  }
});

test("a panel's frame may call only the client's sections' channels, never the window's own", () => {
  for (const c of ["state.get", "settings.set", "clientSettings.shown", "voice.set"]) expect(SETTINGS_TAB_CHANNELS.has(c)).toBe(true);
  // The window's own calls: its routes, tabs, bar, menus, screenshots, the pages' reports.
  for (const c of ["nav.go", "tabs.select", "tabs.command", "space.menu", "view.bounds", "window.control", "shell.openExternal", "shot.ready", "panel.page", "pages.report", "downloads.show", "downloads.clear"]) expect(SETTINGS_TAB_CHANNELS.has(c)).toBe(false);
});
