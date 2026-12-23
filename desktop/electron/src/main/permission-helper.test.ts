/** The permission helper's flow against a made-up clock, System Settings, permission and panel. No Electron. */
import { beforeEach, expect, test } from "bun:test";
import type { Rect } from "../shared/overlay.ts";
import type { SettingsLook } from "../shared/permission-helper.ts";
import { type HelperShown, PermissionHelper } from "./permission-helper.ts";

const WORK = { x: 0, y: 0, width: 1440, height: 900 };
let now = 0;
let timers: { at: number; every?: number; fn: () => void }[] = [];
let look: ((l: SettingsLook) => void) | null = null;
let panel: Rect | null = null;
let shown: HelperShown | null = null;
let seen = false;
let granted = false;
let fresh: boolean | undefined;
let log: string[] = [];
let helper: PermissionHelper;

const timer = (ms: number, fn: () => void, every?: number) => {
  const t = { at: now + ms, fn, ...(every ? { every } : {}) };
  timers.push(t);
  return () => void (timers = timers.filter((x) => x !== t));
};
/** Time passes; promises settle between the timers. */
async function pass(ms: number): Promise<void> {
  const end = now + ms;
  for (;;) {
    const t = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!t) break;
    now = t.at;
    if (t.every) t.at += t.every;
    else timers = timers.filter((x) => x !== t);
    t.fn();
    await Promise.resolve();
  }
  now = end;
  await Promise.resolve();
}
const at = (x: number, y = 100): SettingsLook => ({ running: true, onScreen: true, window: { x, y, width: 700, height: 600 } });
const quit: SettingsLook = { running: false, onScreen: false, window: null };

beforeEach(() => {
  [now, timers, look, panel, shown, seen, granted, fresh, log] = [0, [], null, null, null, false, false, undefined, []];
  helper = new PermissionHelper({
    now: () => now,
    every: (ms, fn) => timer(ms, fn, ms),
    after: (ms, fn) => timer(ms, fn),
    openPane: (k) => log.push(`pane ${k}`),
    grant: () => (granted ? "granted" : "denied"),
    fresh: () => {
      log.push("fresh");
      return Promise.resolve(fresh);
    },
    watch: (fn) => {
      look = fn;
      return () => {
        if (look === fn) look = null;
      };
    },
    work: () => WORK,
    panel: {
      bounds: () => panel,
      show: (v) => {
        shown = v;
        panel ??= { x: 0, y: 0, width: 264, height: 240 };
      },
      move: (p) => (panel = { ...panel!, x: p.x, y: p.y }),
      reveal: () => (seen = true),
      close: () => {
        panel = shown = null;
        seen = false;
      },
    },
    log: () => {},
  });
});

test("the pane opens, the panel stands beside the window, follows it, and keeps a place the person gave it", () => {
  helper.open("accessibility");
  expect(log).toEqual(["pane accessibility"]);
  expect(panel).toMatchObject({ x: 1152, y: 330 });
  expect(seen).toBe(false);
  look!(at(300));
  expect(panel).toMatchObject({ x: 1012, y: 280 });
  expect(shown).toEqual({ kind: "accessibility", phase: "drag", side: "right" });
  expect(seen).toBe(true);
  look!(at(700));
  expect(panel).toMatchObject({ x: 424 });
  expect(shown?.side).toBe("left");
  // Dragged elsewhere: not pulled back while the window rests, and kept relative to it when it moves.
  panel = { ...panel!, x: 500, y: 50 };
  look!(at(700));
  helper.resized();
  expect(panel).toMatchObject({ x: 500, y: 50 });
  look!(at(600, 130));
  expect(panel).toMatchObject({ x: 400, y: 80 });
  expect(shown?.side).toBeUndefined();
});

test("no window found: shown alone after a moment, and it stays", async () => {
  helper.open("accessibility");
  await pass(2500);
  expect(seen).toBe(true);
  await pass(120_000);
  expect(panel).toMatchObject({ x: 1152, y: 330 });
});

test("allowed: said for a moment, then gone, everything stopped, who asked told once", async () => {
  const told: boolean[] = [];
  helper.open("accessibility", (g) => told.push(g));
  look!(at(300));
  granted = true;
  await pass(1000);
  expect(shown?.phase).toBe("allowed");
  expect(look).toBeNull();
  await pass(1600);
  expect(panel).toBeNull();
  expect(told).toEqual([true]);
  expect(timers).toEqual([]);
  helper.close();
  expect(told).toEqual([true]);
  // Accessibility reaches a running app: no new process was asked.
  expect(log).toEqual(["pane accessibility"]);
});

test("Screen Recording allowed to a new process only: the restart is offered, and stays without System Settings", async () => {
  helper.open("screen");
  look!(at(300));
  fresh = false;
  await pass(4000);
  expect(shown?.phase).toBe("drag");
  fresh = true;
  await pass(4000);
  expect(shown?.phase).toBe("restart");
  look!(quit);
  await pass(60_000);
  expect(helper.phase).toBe("restart");
  const asked = log.length;
  await pass(10_000);
  expect(log.length).toBe(asked);
  granted = true;
  await pass(1000);
  expect(helper.phase).toBe("allowed");
});

test("System Settings quit: the panel goes; before it started, it waits", async () => {
  const told: boolean[] = [];
  helper.open("accessibility", (g) => told.push(g));
  look!(quit);
  await pass(10_000);
  expect(panel).not.toBeNull();
  look!(at(300));
  await pass(1000);
  look!(quit);
  await pass(3000);
  expect(panel).toBeNull();
  expect(told).toEqual([false]);
  expect(timers).toEqual([]);
});

test("one panel: asked for the other permission it turns to it in its place, and the first is told", () => {
  const told: string[] = [];
  helper.open("accessibility", () => told.push("first"));
  look!(at(300));
  helper.open("screen", () => told.push("second"));
  expect(told).toEqual(["first"]);
  expect(shown).toEqual({ kind: "screen", phase: "drag", side: "right" });
  expect(panel).toMatchObject({ x: 1012, y: 280 });
  helper.close();
  expect(told).toEqual(["first", "second"]);
});

test("allowed already: no pane, no panel; the client quitting tells nobody", () => {
  const told: boolean[] = [];
  granted = true;
  helper.open("screen", (g) => told.push(g));
  expect(told).toEqual([true]);
  expect(log).toEqual([]);
  expect(panel).toBeNull();
  granted = false;
  helper.open("screen", (g) => told.push(g));
  helper.dispose();
  expect(told).toEqual([true]);
  expect(timers).toEqual([]);
});
