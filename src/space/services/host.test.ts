import { expect, test } from "bun:test";
import { join } from "node:path";
import { hostManager, hostUnitDir } from "./host.ts";
import { Launchctl } from "./launchd.ts";
import { defaultUnitDir } from "./manager.ts";
import { Systemctl } from "./systemd.ts";

const home = join("/", "home", "me");

test("defaultUnitDir: each manager's user directory, XDG_CONFIG_HOME and LOCALAPPDATA honoured", () => {
  expect(defaultUnitDir({}, home, "linux")).toBe(join(home, ".config", "systemd", "user"));
  expect(defaultUnitDir({ XDG_CONFIG_HOME: " /x/conf " }, home, "linux")).toBe(join("/x/conf", "systemd", "user"));
  expect(defaultUnitDir({ XDG_CONFIG_HOME: "/x/conf" }, home, "darwin")).toBe(join(home, "Library", "LaunchAgents"));
  expect(defaultUnitDir({}, home, "win32")).toBe(join(home, "AppData", "Local", "ai-space", "service"));
  expect(defaultUnitDir({ LOCALAPPDATA: "/l" }, home, "win32")).toBe(join("/l", "ai-space", "service"));
  // SPACE_SERVICE_UNITS is hostUnitDir's, not the default's.
  expect(defaultUnitDir({ SPACE_SERVICE_UNITS: "/u" }, home, "linux")).toBe(join(home, ".config", "systemd", "user"));
});

test("hostUnitDir: SPACE_SERVICE_UNITS first on every platform, a blank one ignored", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    expect(hostUnitDir({ SPACE_SERVICE_UNITS: " /u " }, home, platform)).toBe("/u");
    expect(hostUnitDir({ SPACE_SERVICE_UNITS: " " }, home, platform)).toBe(defaultUnitDir({}, home, platform));
  }
});

test("hostManager: launchd on macOS with the workspace's logs, systemd elsewhere, both in hostUnitDir", () => {
  const ws = { logs: join(home, "ws", "logs") };
  const mac = hostManager({}, ws, { platform: "darwin", home });
  expect(mac).toBeInstanceOf(Launchctl);
  expect(mac.unitDir).toBe(join(home, "Library", "LaunchAgents"));
  expect((mac as Launchctl).logsTemplate()).toContain(ws.logs);
  const linux = hostManager({ XDG_CONFIG_HOME: "/x/conf" }, ws, { platform: "linux", home });
  expect(linux).toBeInstanceOf(Systemctl);
  expect(linux.unitDir).toBe(join("/x/conf", "systemd", "user"));
  expect(hostManager({ SPACE_SERVICE_UNITS: "/u" }, ws, { platform: "darwin", home }).unitDir).toBe("/u");
  expect(hostManager({ SPACE_SERVICE_UNITS: "/u" }, ws, { platform: "linux", home }).unitDir).toBe("/u");
});
