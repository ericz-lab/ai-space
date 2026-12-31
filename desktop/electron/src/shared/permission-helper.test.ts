/** The permission helper's rules: what it is for, the bundle it drags, its place beside a window, when it leaves, the restart. */
import { describe, expect, test } from "bun:test";
import { AWAY_MS, bundleName, bundleOf, GONE_MS, helps, parseLook, phaseOf, placeAlone, placeBeside, placeKept, restartArgs, type SettingsLook, settingsLeft, START_GRACE_MS } from "./permission-helper.ts";

test("only macOS's Accessibility and Screen Recording take a dropped app", () => {
  expect(helps("darwin", "accessibility")).toBe(true);
  expect(helps("darwin", "screen")).toBe(true);
  expect(helps("darwin", "files")).toBe(true);
  expect(helps("darwin", "microphone")).toBe(false);
  expect(helps("win32", "microphone")).toBe(false);
  expect(helps("linux", "screen")).toBe(false);
});

test("the bundle is the one this process runs from", () => {
  expect(bundleOf("/Applications/AI Space.app/Contents/MacOS/AI Space")).toBe("/Applications/AI Space.app");
  expect(bundleOf("/w/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")).toBe("/w/node_modules/electron/dist/Electron.app");
  expect(bundleOf("/usr/local/bin/bun")).toBeNull();
  expect(bundleOf("/Applications/AI Space.app/Contents/Resources/x")).toBeNull();
  // Run by macOS from a stand-in place: a grant to that path would not last.
  expect(bundleOf("/private/var/folders/ab/T/AppTranslocation/1F-2/d/AI Space.app/Contents/MacOS/AI Space")).toBeNull();
  expect(bundleName("/Applications/AI Space.app")).toBe("AI Space");
});

test("a line of the watch", () => {
  expect(parseLook("1 1 216 145 740 947")).toEqual({ running: true, onScreen: true, window: { x: 216, y: 145, width: 740, height: 947 } });
  expect(parseLook("1 0 -1200 -30 740 947")).toEqual({ running: true, onScreen: false, window: { x: -1200, y: -30, width: 740, height: 947 } });
  expect(parseLook("1 0")).toEqual({ running: true, onScreen: false, window: null });
  expect(parseLook("0 0")).toEqual({ running: false, onScreen: false, window: null });
  for (const bad of ["", "1", "1 1 2 3", "x 1 1 1 1 1", "1 1 1 1 -4 5"]) expect(parseLook(bad)).toBeNull();
});

describe("the place", () => {
  const work = { x: 0, y: 30, width: 1440, height: 800 };
  const size = { width: 264, height: 240 };
  test("right of the window, level with its middle; else left; else below", () => {
    expect(placeBeside({ window: { x: 300, y: 100, width: 700, height: 600 }, work, ...size })).toEqual({ x: 1012, y: 280, side: "right" });
    expect(placeBeside({ window: { x: 700, y: 100, width: 700, height: 600 }, work, ...size })).toEqual({ x: 424, y: 280, side: "left" });
    expect(placeBeside({ window: { x: 100, y: 40, width: 1240, height: 400 }, work, ...size })).toEqual({ x: 588, y: 452, side: "below" });
  });
  test("no room on any side: over the right edge, with no arrow", () => {
    expect(placeBeside({ window: { x: 100, y: 40, width: 1240, height: 780 }, work, ...size })).toEqual({ x: 1176, y: 310 });
  });
  test("inside the work area, on a second display too", () => {
    expect(placeBeside({ window: { x: 300, y: 700, width: 700, height: 600 }, work, ...size })).toMatchObject({ x: 1012, y: 590 });
    expect(placeBeside({ window: { x: 300, y: -500, width: 700, height: 600 }, work, ...size })).toMatchObject({ y: 30 });
    const second = { x: -1920, y: 0, width: 1920, height: 1080 };
    expect(placeBeside({ window: { x: -1900, y: 100, width: 700, height: 600 }, work: second, ...size })).toEqual({ x: -1188, y: 280, side: "right" });
    // Straddling two displays: never on the other one.
    expect(placeBeside({ window: { x: -500, y: 100, width: 700, height: 600 }, work: second, ...size })).toEqual({ x: -776, y: 280, side: "left" });
  });
  test("alone, and where the person moved it", () => {
    expect(placeAlone({ work, ...size })).toEqual({ x: 1152, y: 310 });
    const window = { x: 300, y: 100, width: 700, height: 600 };
    expect(placeKept({ window, offset: { x: -100, y: 40 }, work, ...size })).toEqual({ x: 200, y: 140 });
    expect(placeKept({ window, offset: { x: 1100, y: 900 }, work, ...size })).toEqual({ x: 1176, y: 590 });
  });
});

test("the panel leaves with System Settings, not before it had time to start", () => {
  const on: SettingsLook = { running: true, onScreen: true, window: { x: 0, y: 0, width: 700, height: 600 } };
  const off: SettingsLook = { ...on, onScreen: false };
  const quit: SettingsLook = { running: false, onScreen: false, window: null };
  const openedAt = 1000;
  // The watch does not work here: never by itself.
  expect(settingsLeft({ now: 1e9, openedAt })).toBe(false);
  expect(settingsLeft({ now: openedAt + START_GRACE_MS - 1, openedAt, look: quit })).toBe(false);
  expect(settingsLeft({ now: openedAt + START_GRACE_MS, openedAt, look: quit })).toBe(true);
  // Runs, but its window was never found: the fixed place stays.
  expect(settingsLeft({ now: 1e9, openedAt, ranAt: 1e9, look: off })).toBe(false);
  const seenAt = 5000;
  expect(settingsLeft({ now: 1e9, openedAt, seenAt, look: on })).toBe(false);
  expect(settingsLeft({ now: seenAt + GONE_MS - 1, openedAt, seenAt, ranAt: seenAt, look: quit })).toBe(false);
  expect(settingsLeft({ now: seenAt + GONE_MS, openedAt, seenAt, ranAt: seenAt, look: quit })).toBe(true);
  // Closed but still running, minimized, or on another Space.
  expect(settingsLeft({ now: seenAt + AWAY_MS - 1, openedAt, seenAt, ranAt: 1e9, look: off })).toBe(false);
  expect(settingsLeft({ now: seenAt + AWAY_MS, openedAt, seenAt, ranAt: 1e9, look: off })).toBe(true);
});

test("allowed, or allowed to a new process only", () => {
  expect(phaseOf("accessibility", "denied", undefined)).toBe("drag");
  expect(phaseOf("accessibility", "denied", true)).toBe("drag");
  expect(phaseOf("accessibility", "granted", undefined)).toBe("allowed");
  expect(phaseOf("screen", "denied", false)).toBe("drag");
  expect(phaseOf("screen", "denied", undefined)).toBe("drag");
  expect(phaseOf("screen", "denied", true)).toBe("restart");
  expect(phaseOf("screen", "granted", false)).toBe("allowed");
});

test("a restart keeps the run's folders and does not do again what was asked once", () => {
  expect(restartArgs(["/w/desktop/electron", "--user-data=/tmp/x", "--hidden", "--quick-order", "--livedesk", "--route=/chat/a", "--open=app:notes", "aispace://open/app/x", "--livedesk-recordable"])).toEqual(["/w/desktop/electron", "--user-data=/tmp/x", "--livedesk-recordable"]);
});
