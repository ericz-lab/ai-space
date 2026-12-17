import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostProbe } from "../desktop/helper.ts";
import type { ScreenLock } from "../desktop/screen-lock.ts";
import { FakeDeskHost } from "./fake_host.ts";
import { axFocusedOf, type Clock, FrameGate, inputWhyOf, type LiveDeskHost, openDeskHost } from "./host.ts";
import { rejection } from "../testing.ts";
import { AxError, DESK_ACTIONS } from "./types.ts";

// The real host code against the desktop's fake helper (src/space/desktop/fake_helper.ts).
const FAKE = [process.execPath, join(import.meta.dir, "..", "desktop", "fake_helper.ts")];
const PROBE: HostProbe = { capture: true, source: "x11", missing: [] };
const lockState = (locked: boolean | null): ScreenLock => ({ state: async () => (locked === null ? null : { locked }), unlock: async () => true, lock: async () => {}, canLock: true });

let dir = "";
let host: LiveDeskHost | undefined;
afterEach(() => {
  host?.close();
  host = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

async function open(env: Record<string, string> = {}, extra: Partial<Parameters<typeof openDeskHost>[0]> = {}): Promise<{ h: LiveDeskHost; log: string }> {
  dir = mkdtempSync(join(tmpdir(), "livedesk-host-"));
  const log = join(dir, "helper.log");
  const h = await openDeskHost({ dataDir: dir, probe: PROBE, argv: FAKE, env: { ...process.env, FAKE_HELPER_LOG: log, ...env }, screenLock: lockState(false), ...extra });
  host = h;
  return { h, log };
}

/** The JSON lines the fake helper received, after its own `args` line. */
const lines = (log: string): Record<string, unknown>[] =>
  readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const sent = (log: string) => lines(log).filter((l) => l.type !== "args");
const until = async (ok: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await Bun.sleep(10);
};

/** A clock moved by hand. */
function manualClock(): Clock & { advance(ms: number): void } {
  let now = 0;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let seq = 0;
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.push({ at: now + ms, fn, id: ++seq });
      return seq;
    },
    clearTimeout: (h) => {
      timers = timers.filter((t) => t.id !== h);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((t) => t !== next);
        now = next.at;
        next.fn();
      }
      now = end;
    },
  };
}

describe("FrameGate", () => {
  const pic = (n: number) => new Uint8Array([0xff, 0xd8, n, 0xff, 0xd9]);

  test("forwards a changed picture, drops the same one", () => {
    const clock = manualClock();
    const gate = new FrameGate(clock);
    const got: number[] = [];
    gate.listen((j) => got.push(j[2]!));
    gate.push(pic(1));
    clock.advance(1000);
    gate.push(pic(1));
    clock.advance(1000);
    gate.push(pic(1));
    clock.advance(1000);
    gate.push(pic(2));
    expect(got).toEqual([1, 2]);
  });

  test("never more than one a second; a change inside the gap goes at its end, the latest winning", () => {
    const clock = manualClock();
    const gate = new FrameGate(clock);
    const got: [number, number][] = [];
    gate.listen((j) => got.push([clock.now(), j[2]!]));
    gate.push(pic(1));
    clock.advance(200);
    gate.push(pic(2));
    clock.advance(300);
    gate.push(pic(3));
    clock.advance(600);
    expect(got).toEqual([
      [0, 1],
      [1000, 3],
    ]);
    // Back to the picture already sent inside the gap: nothing new to send.
    clock.advance(100);
    gate.push(pic(4));
    clock.advance(100);
    gate.push(pic(3));
    clock.advance(2000);
    expect(got.map((g) => g[1])).toEqual([1, 3]);
  });

  test("the same picture goes again after 10 s, also with no frame coming", () => {
    const clock = manualClock();
    const gate = new FrameGate(clock);
    const got: number[] = [];
    gate.listen(() => got.push(clock.now()));
    gate.push(pic(1));
    clock.advance(9000);
    gate.push(pic(1));
    expect(got).toEqual([0]);
    clock.advance(1000);
    expect(got).toEqual([0, 10_000]);
    clock.advance(10_000);
    expect(got).toEqual([0, 10_000, 20_000]);
    gate.stop();
    clock.advance(30_000);
    expect(got.length).toBe(3);
  });
});

describe("openDeskHost over the fake helper", () => {
  test("starts one helper in pictures mode, ~1 fps, 1024 px; size, input and ax from its ready", async () => {
    const { h, log } = await open({ FAKE_HELPER_SOURCE: "2880x1800" });
    expect(h.width).toBe(2880);
    expect(h.height).toBe(1800);
    expect(h.input).toBe(true);
    expect(h.ax).toBe(true);
    expect(h.pid).toBeGreaterThan(0);
    const args = lines(log).find((l) => l.type === "args")!.args as string[];
    expect(args.join(" ")).toContain("--mode pictures");
    expect(args.join(" ")).toContain("--max-width 1024");
    expect(args.join(" ")).toContain("--fps 1");
    expect(args).not.toContain("--view-only");
  });

  test("frames: the fake's identical pictures come through once", async () => {
    const { h } = await open();
    let n = 0;
    h.onFrame(() => n++);
    await Bun.sleep(500);
    expect(n).toBe(1);
  });

  test("frames: a changing picture comes at most once a second", async () => {
    const { h } = await open({ FAKE_HELPER_CHANGE_MS: "50" });
    const at: number[] = [];
    h.onFrame(() => at.push(Date.now()));
    await Bun.sleep(1500);
    expect(at.length).toBe(2);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(990);
  });

  test("screenshot: snap by id, at the asked width", async () => {
    const { h, log } = await open();
    const s = await h.screenshot(640);
    expect(s.width).toBe(640);
    expect(s.height).toBe(360);
    expect([...s.jpeg.slice(0, 2)]).toEqual([0xff, 0xd8]);
    const d = await h.screenshot();
    expect(d.width).toBe(1280);
    const snaps = sent(log).filter((l) => l.type === "snap");
    expect(snaps.map((l) => l.maxWidth)).toEqual([640, 1920]);
    expect(new Set(snaps.map((l) => l.id)).size).toBe(2);
  });

  test("screenshot: the helper's error and a timeout reject", async () => {
    const a = await open({ FAKE_HELPER_SNAP_ERROR: "capture stopped" });
    // `rejection`, not `expect().rejects`: the answer comes over the helper's pipe, which Windows does not read while `rejects` waits.
    expect((await rejection(a.h.screenshot()))?.message).toContain("capture stopped");
    a.h.close();
    const b = await open({ FAKE_HELPER_SILENT: "snap" }, { snapTimeoutMs: 150 });
    await expect(b.h.screenshot()).rejects.toThrow("timed out");
  });

  test("send: each input to the helper's own message, on its 0 to 1 grid", async () => {
    const { h, log } = await open();
    h.send({ type: "pointer", x: 0.5, y: 0.25, buttons: 1 });
    h.send({ type: "wheel", x: 0.75, y: 0.5, dx: 0, dy: 120 });
    h.send({ type: "pointer", x: 2, y: -1, buttons: 0 });
    h.send({ type: "wheel", x: 0.1, y: 0.1, dx: 99_999, dy: Number.NaN });
    h.send({ type: "key", code: "KeyS", key: "s", down: true });
    h.send({ type: "key", code: "KeyS", key: "s", down: false });
    h.send({ type: "text", text: "a\r\nb\u0007c" });
    h.send({ type: "text", text: "\u0001" });
    await until(() => sent(log).length >= 9);
    expect(sent(log)).toEqual([
      { type: "pointer", x: 0.5, y: 0.25, buttons: 1 },
      // The wheel moves the pointer there first, the button still held (a drag that scrolls).
      { type: "pointer", x: 0.75, y: 0.5, buttons: 1 },
      { type: "wheel", dx: 0, dy: 120 },
      { type: "pointer", x: 1, y: 0, buttons: 0 },
      { type: "pointer", x: 0.1, y: 0.1, buttons: 0 },
      { type: "wheel", dx: 5000, dy: 0 },
      { type: "key", code: "KeyS", key: "s", down: true },
      { type: "key", code: "KeyS", key: "s", down: false },
      { type: "text", text: "a\nbc" },
    ]);
  });

  // docs/livedesk.md#two-pointers: input for one app goes as `post`, never as the real pointer's messages.
  test("send with a target: wrapped in post with the pid, a wheel with its point, nothing as the real pointer", async () => {
    const { h, log } = await open();
    expect(h.targetedInput).toBe(true);
    const target = { pid: 502 };
    h.send({ type: "pointer", x: 0.6, y: 0.5, buttons: 1, target });
    h.send({ type: "wheel", x: 0.7, y: 0.5, dx: 0, dy: 120, target });
    h.send({ type: "pointer", x: 0.6, y: 0.5, buttons: 0, target });
    h.send({ type: "key", code: "Enter", key: "Enter", down: true, target });
    h.send({ type: "text", text: "a\r\nb", target });
    h.send({ type: "text", text: "\u0001", target });
    await until(() => sent(log).length >= 5);
    expect(sent(log)).toEqual([
      { type: "post", pid: 502, input: { type: "pointer", x: 0.6, y: 0.5, buttons: 1 } },
      { type: "post", pid: 502, input: { type: "wheel", x: 0.7, y: 0.5, dx: 0, dy: 120, buttons: 1 } },
      { type: "post", pid: 502, input: { type: "pointer", x: 0.6, y: 0.5, buttons: 0 } },
      { type: "post", pid: 502, input: { type: "key", code: "Enter", key: "Enter", down: true } },
      { type: "post", pid: 502, input: { type: "text", text: "a\nb" } },
    ]);
    expect(() => h.send({ type: "key", code: "Enter", key: "Enter", down: true, target: { pid: 0 } })).toThrow("not a process id");
  });

  test("a helper without targeted input: a target is refused, never sent as the real pointer", async () => {
    const { h, log } = await open({ FAKE_HELPER_NO_TARGETED: "1" });
    expect(h.targetedInput).toBe(false);
    expect(() => h.send({ type: "pointer", x: 0.5, y: 0.5, buttons: 1, target: { pid: 501 } })).toThrow("no targeted input");
    await Bun.sleep(50);
    expect(sent(log)).toEqual([]);
    h.close();
    const v = await open({}, { viewOnly: true });
    expect(v.h.targetedInput).toBe(false);
  });

  test("openApp, windowAt and axFocusedIn: the helper's open, at and focused by pid", async () => {
    const { h, log } = await open();
    expect(await h.openApp("TextEdit")).toEqual({ app: "TextEdit", bundle: "com.apple.TextEdit", pid: 502, window: "Untitled", launched: true, windows: 1 });
    expect(await h.openApp("textedit")).toMatchObject({ launched: false });
    expect(await h.openApp("Notes")).toMatchObject({ app: "Notes", pid: 501, launched: false });
    const e = await h.openApp("Nope").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AxError);
    expect((e as AxError).code).toBe("NOT_FOUND");
    expect(await h.windowAt(0.75, 0.5)).toEqual({ window: 8, pid: 502, app: "TextEdit", title: "Untitled" });
    expect(await h.windowAt(0.25, 0.5)).toMatchObject({ pid: 501 });
    expect(await h.windowAt(0.5, 0.01)).toBeNull();
    expect(await h.axFocusedIn(501)).toEqual({ role: "textField", secure: false, name: "Title" });
    expect(await h.axFocusedIn(502)).toBeNull();
    const ax = sent(log).filter((l) => l.type === "ax").map(({ id: _id, ...rest }) => rest);
    expect(ax.slice(0, 4)).toEqual([
      { type: "ax", op: "open", app: "TextEdit" },
      { type: "ax", op: "open", app: "textedit" },
      { type: "ax", op: "open", app: "Notes" },
      { type: "ax", op: "open", app: "Nope" },
    ]);
    expect(ax.slice(4)).toEqual([
      { type: "ax", op: "at", x: 0.75, y: 0.5 },
      { type: "ax", op: "at", x: 0.25, y: 0.5 },
      { type: "ax", op: "at", x: 0.5, y: 0.01 },
      { type: "ax", op: "focused", pid: 501 },
      { type: "ax", op: "focused", pid: 502 },
    ]);
  });

  test("axPressAt: the helper's press_at, its answer checked; NOT_FOUND passed on; needs Accessibility; none in view only", async () => {
    const { h, log } = await open();
    expect(await h.axPressAt(501, 0.12, 0.11)).toEqual({ role: "button", name: "Save", action: "press", box: [0.1, 0.1, 0.05, 0.02] });
    expect(await h.axPressAt(501, 0.3, 0.21)).toEqual({ role: "textfield", name: "Title", action: "focus", hit: "statictext" });
    const miss = await h.axPressAt(501, 0.3, 0.9).catch((x: unknown) => x);
    expect(miss).toBeInstanceOf(AxError);
    expect((miss as AxError).code).toBe("NOT_FOUND");
    expect((miss as AxError).message).toContain("group");
    expect(((await h.axPressAt(0, 0.1, 0.1).catch((x: unknown) => x)) as AxError).code).toBe("NOT_FOUND");
    // Fractions are clamped before they go.
    await h.axPressAt(501, 2, -1).catch(() => {});
    const ax = sent(log).filter((l) => l.op === "press_at").map(({ id: _id, ...rest }) => rest);
    expect(ax).toEqual([
      { type: "ax", op: "press_at", pid: 501, x: 0.12, y: 0.11 },
      { type: "ax", op: "press_at", pid: 501, x: 0.3, y: 0.21 },
      { type: "ax", op: "press_at", pid: 501, x: 0.3, y: 0.9 },
      { type: "ax", op: "press_at", pid: 501, x: 1, y: 0 },
    ]);
    h.close();
    const n = await open({ FAKE_HELPER_NO_AX: "1" });
    expect(((await n.h.axPressAt(501, 0.12, 0.11).catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
    n.h.close();
    const v = await open({}, { viewOnly: true });
    expect(((await v.h.axPressAt(501, 0.12, 0.11).catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
  });

  test("windows as targets: appWindows, windowShot, axPressIn, axScrollIn, axTypeIn, inputBy with a window; answers checked; none acts in view only (docs/livedesk.md#windows-as-targets)", async () => {
    const { h, log } = await open();
    const ws = await h.appWindows(501, { tabs: true });
    // A malformed entry is left out; the window on another desktop has its tabs.
    expect(ws).toEqual([
      { id: 7, title: "Shopping list", frame: [0, 0.05, 0.5, 0.95], onScreen: true, shown: 1, ax: true, main: true },
      { id: 9, title: "Recipes", frame: [0.2, 0.1, 0.6, 0.8], onScreen: false, shown: 0, ax: true, tabs: [{ name: "Soup", selected: true }, { name: "Bread", selected: false }] },
    ]);
    expect(await h.appWindows(777)).toEqual([]);
    expect(await h.windowShot(9, 640)).toMatchObject({ width: 384 });
    expect((await rejection(h.windowShot(5, 640)))?.message).toContain("no window 5");
    await expect(h.windowShot(0)).rejects.toThrow("not a window id");
    expect(await h.axPressIn(501, 9, 0.5, 0.3, { name: "Save", count: 2 })).toEqual({ role: "button", name: "Save", action: "press", web: true, tree: true, count: 2 });
    expect(((await h.axPressIn(501, 7, 0.5, 0.3).catch((x: unknown) => x)) as AxError).code).toBe("NOT_FOUND");
    expect(((await h.axTypeIn(501, 9, "soup").catch((x: unknown) => x)) as AxError).code).toBe("NOT_FOUND");
    expect(await h.axPressIn(501, 9, 2, -1)).toMatchObject({ role: "textfield", action: "focus", tree: false });
    expect(await h.axTypeIn(501, 9, "soup")).toEqual({ how: "value", role: "textfield", readBack: { length: 4, equals: true } });
    const sc = (await h.axScrollIn(501, 9, 0.5, 0.5, 0, 300).catch((x: unknown) => x)) as AxError;
    expect(sc.code).toBe("UNSUPPORTED");
    expect(sc.message).toContain("nothing beyond");
    expect(await h.inputBy("private", 501, { kind: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 300 }, 9)).toMatchObject({ rung: "private" });
    expect(await h.desk("activate", { app: "Notes", window: 9 })).toMatchObject({ app: "Notes" });
    const ax = sent(log).filter((l) => ["windows", "press_in", "scroll_in", "type_in"].includes(String(l.op)) || (l.op === "click" && l.window) || (l.op === "desk" && l.window) || (l.type === "snap" && l.window)).map(({ id: _id, ...rest }) => rest);
    expect(ax).toEqual([
      { type: "ax", op: "windows", pid: 501, tabs: true },
      { type: "ax", op: "windows", pid: 777 },
      { type: "snap", maxWidth: 640, window: 9 },
      { type: "snap", maxWidth: 640, window: 5 },
      { type: "ax", op: "press_in", pid: 501, window: 9, x: 0.5, y: 0.3, name: "Save", count: 2 },
      { type: "ax", op: "press_in", pid: 501, window: 7, x: 0.5, y: 0.3 },
      { type: "ax", op: "type_in", pid: 501, window: 9, text: "soup" },
      // The point is clamped to the window.
      { type: "ax", op: "press_in", pid: 501, window: 9, x: 1, y: 0 },
      { type: "ax", op: "type_in", pid: 501, window: 9, text: "soup" },
      { type: "ax", op: "scroll_in", pid: 501, window: 9, x: 0.5, y: 0.5, dx: 0, dy: 300 },
      { type: "ax", op: "click", road: "private", pid: 501, x: 0.5, y: 0.5, input: { kind: "scroll", dx: 0, dy: 300 }, window: 9 },
      { type: "ax", op: "desk", action: "activate", app: "Notes", window: 9 },
    ]);
    h.close();
    const v = await open({}, { viewOnly: true });
    for (const p of [v.h.axPressIn(501, 9, 0.5, 0.5), v.h.axScrollIn(501, 9, 0.5, 0.5, 0, 1), v.h.axTypeIn(501, 9, "x")]) expect(((await p.catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
    // Reading needs no leave to act.
    expect(await v.h.appWindows(501)).toHaveLength(2);
  });

  test("axFindNamed and inputBy: the helper's find_named and click, answers checked; click needs no Accessibility; none in view only", async () => {
    const { h, log } = await open();
    expect(await h.axFindNamed(501, 0.11, 0.1, "Save")).toEqual({ role: "button", name: "Save", box: [0.1, 0.1, 0.05, 0.02], distance: 4 });
    const miss = (await h.axFindNamed(501, 0.5, 0.5, "Nope").catch((x: unknown) => x)) as AxError;
    expect(miss.code).toBe("NOT_FOUND");
    expect(miss.message).toContain("the point is on group");
    expect(await h.inputBy("private", 501, { kind: "click", x: 0.12, y: 0.11 })).toEqual({ rung: "private", window: 1, focus: true });
    expect(await h.inputBy("borrow", 501, { kind: "click", x: 2, y: -1 })).toEqual({ rung: "borrow", restored: true, ms: 30 });
    expect(((await h.inputBy("private", 777, { kind: "click", x: 0.1, y: 0.1 }).catch((x: unknown) => x)) as AxError).code).toBe("COVERED");
    const ax = sent(log).filter((l) => l.op === "find_named" || l.op === "click").map(({ id: _id, ...rest }) => rest);
    expect(ax).toEqual([
      { type: "ax", op: "find_named", pid: 501, x: 0.11, y: 0.1, name: "Save" },
      { type: "ax", op: "find_named", pid: 501, x: 0.5, y: 0.5, name: "Nope" },
      { type: "ax", op: "click", road: "private", pid: 501, x: 0.12, y: 0.11 },
      { type: "ax", op: "click", road: "borrow", pid: 501, x: 1, y: 0 },
      { type: "ax", op: "click", road: "private", pid: 777, x: 0.1, y: 0.1 },
    ]);
    h.close();
    const n = await open({ FAKE_HELPER_NO_AX: "1" });
    expect(((await n.h.axFindNamed(501, 0.1, 0.1, "Save").catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
    expect(await n.h.inputBy("borrow", 501, { kind: "click", x: 0.1, y: 0.1 })).toMatchObject({ rung: "borrow" });
    n.h.close();
    const v = await open({}, { viewOnly: true });
    expect(((await v.h.inputBy("private", 501, { kind: "click", x: 0.1, y: 0.1 }).catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
  });

  test("inputBy: anything but a plain left click names itself in input, clamped; the borrowed pointer refuses keys", async () => {
    const { h, log } = await open();
    await h.inputBy("private", 501, { kind: "click", x: 0.2, y: 0.3, button: "right" });
    await h.inputBy("private", 501, { kind: "click", x: 0.2, y: 0.3, count: 2 });
    await h.inputBy("private", 501, { kind: "scroll", x: 0.2, y: 0.3, dx: 0, dy: 9000 });
    await h.inputBy("borrow", 501, { kind: "drag", x: 0.2, y: 0.3, x2: 1.5, y2: 0.4 });
    await h.inputBy("private", 501, { kind: "keys", keys: [{ code: "KeyA", key: "a", mods: ["MetaLeft"] }] });
    await h.inputBy("private", 501, { kind: "path", x: 0.2, y: 0.3, points: [{ x: 0.2, y: 0.3 }, { x: 1.5, y: 0.4 }], stepMs: 99 });
    const keys = (await h.inputBy("borrow", 501, { kind: "keys", keys: [{ code: "KeyA", key: "a", mods: [] }] }).catch((x: unknown) => x)) as AxError;
    expect(keys.code).toBe("UNSUPPORTED");
    const ax = sent(log).filter((l) => l.op === "click").map(({ id: _id, type: _t, op: _o, ...rest }) => rest);
    expect(ax).toEqual([
      { road: "private", pid: 501, x: 0.2, y: 0.3, input: { kind: "click", button: "right", count: 1 } },
      { road: "private", pid: 501, x: 0.2, y: 0.3, input: { kind: "click", button: "left", count: 2 } },
      { road: "private", pid: 501, x: 0.2, y: 0.3, input: { kind: "scroll", dx: 0, dy: 5000 } },
      { road: "borrow", pid: 501, x: 0.2, y: 0.3, input: { kind: "drag", x2: 1, y2: 0.4 } },
      { road: "private", pid: 501, input: { kind: "keys", keys: [{ code: "KeyA", key: "a", mods: ["MetaLeft"] }] } },
      { road: "private", pid: 501, x: 0.2, y: 0.3, input: { kind: "path", points: [[0.2, 0.3], [1, 0.4]], stepMs: 50 } },
      { road: "borrow", pid: 501, input: { kind: "keys", keys: [{ code: "KeyA", key: "a", mods: [] }] } },
    ]);
    h.close();
  });

  test("front, open and at need no Accessibility; focused by pid does", async () => {
    const { h } = await open({ FAKE_HELPER_NO_AX: "1" });
    expect(h.ax).toBe(false);
    expect(await h.frontmostApp()).toMatchObject({ app: "Notes", pid: 501 });
    expect(await h.openApp("Notes")).toMatchObject({ pid: 501 });
    expect(await h.windowAt(0.25, 0.5)).toMatchObject({ pid: 501 });
    const e = await h.axFocusedIn(501).catch((x: unknown) => x);
    expect((e as AxError).code).toBe("UNSUPPORTED");
    h.close();
    const v = await open({}, { viewOnly: true });
    expect(((await v.h.openApp("Notes").catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
  });

  test("desk: the helper's ready.desk, its desk answers read back, no Accessibility needed by the host; none in view only", async () => {
    const { h, log } = await open({ FAKE_HELPER_NO_AX: "1" });
    expect(h.deskActions).toEqual(DESK_ACTIONS);
    expect(await h.desk("show_desktop")).toEqual({ changed: true, hidden: ["Notes"] });
    expect(await h.desk("show_desktop")).toEqual({ changed: false, hidden: [] });
    expect(await h.desk("activate", { app: "TextEdit" })).toEqual({ app: "TextEdit", bundle: "com.apple.TextEdit", pid: 502, changed: true });
    expect(await h.desk("activate", { app: " TextEdit " })).toMatchObject({ changed: false });
    expect(await h.desk("hide")).toMatchObject({ app: "TextEdit", changed: true });
    expect(await h.desk("place", { app: "Notes", place: "left" })).toMatchObject({ app: "Notes", pid: 501 });
    const e = await h.desk("quit", { app: "Nope" }).catch((x: unknown) => x);
    expect((e as AxError).code).toBe("NOT_FOUND");
    const ax = sent(log).filter((l) => l.type === "ax").map(({ id: _id, ...rest }) => rest);
    expect(ax).toEqual([
      { type: "ax", op: "desk", action: "show_desktop" },
      { type: "ax", op: "desk", action: "show_desktop" },
      { type: "ax", op: "desk", action: "activate", app: "TextEdit" },
      { type: "ax", op: "desk", action: "activate", app: "TextEdit" },
      { type: "ax", op: "desk", action: "hide" },
      { type: "ax", op: "desk", action: "place", app: "Notes", place: "left" },
      { type: "ax", op: "desk", action: "quit", app: "Nope" },
    ]);
    h.close();
    const v = await open({}, { viewOnly: true });
    expect(v.h.deskActions).toEqual([]);
    expect(((await v.h.desk("show_desktop").catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
    expect(sent(v.log).filter((l) => l.type === "ax")).toEqual([]);
  });

  test("ax: front, snapshot, act", async () => {
    const { h, log } = await open();
    expect(await h.frontmostApp()).toEqual({ app: "Notes", bundle: "com.apple.Notes", window: "Shopping list", pid: 501 });
    const snap = await h.axSnapshot();
    expect(snap.id).toBe("s1");
    expect(snap.refCount).toBe(2);
    expect(snap.tree.children?.[0]).toEqual({ role: "button", name: "Save", ref: "@s1:e1", actions: ["press"], box: [0.1, 0.1, 0.05, 0.02], enabled: true });
    // The read-back, when the helper gives one (its length and whether it took, never the text); none for a press.
    expect(await h.axAct("@s1:e2", "setValue", "eggs")).toEqual({ readBack: { length: 4, equals: true } });
    const s2 = await h.axSnapshot({ app: "Safari", root: "@s1:e1", interactive: false, maxNodes: 50 });
    expect(s2.app).toBe("Safari");
    const ax = sent(log).filter((l) => l.type === "ax");
    expect(ax.map(({ id: _id, ...rest }) => rest)).toEqual([
      { type: "ax", op: "front" },
      { type: "ax", op: "snapshot", interactive: true, maxNodes: 400 },
      { type: "ax", op: "act", ref: "@s1:e2", action: "setValue", value: "eggs" },
      { type: "ax", op: "snapshot", app: "Safari", interactive: false, root: "@s1:e1", maxNodes: 50 },
    ]);
  });

  test("ax: focused without a snapshot; a cut snapshot's container carries a ref for root; ready's display", async () => {
    const { h, log } = await open();
    expect(h.display).toBe(1);
    expect(await h.axFocused()).toEqual({ role: "textField", secure: false, name: "Title" });
    const cut = await h.axSnapshot({ maxNodes: 2 });
    expect(cut.complete).toBe(false);
    expect(cut.tree).toMatchObject({ role: "window", ref: `@${cut.id}:e3` });
    expect(cut.tree.actions).toBeUndefined();
    const rest = await h.axSnapshot({ root: cut.tree.ref! });
    expect(rest.complete).toBe(true);
    expect(sent(log).filter((l) => l.type === "ax").map((l) => l.op)).toEqual(["focused", "snapshot", "snapshot"]);
  });

  test("axFocusedOf: null, a field, a malformed answer", () => {
    expect(axFocusedOf(null)).toBeNull();
    expect(axFocusedOf({ role: "securetextfield", secure: true, name: "" })).toEqual({ role: "securetextfield", secure: true });
    expect(() => axFocusedOf({ secure: true })).toThrow(AxError);
  });

  test("ax: a dead ref is STALE_REF", async () => {
    const { h } = await open();
    await h.axSnapshot();
    const e = await h.axAct("@s9:e1", "press").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AxError);
    expect((e as AxError).code).toBe("STALE_REF");
  });

  for (const code of ["STALE_REF", "NO_PERMISSION", "UNSUPPORTED", "NOT_FOUND", "FAILED", "TIMEOUT"] as const) {
    test(`ax: the helper's ${code} becomes AxError ${code}`, async () => {
      const { h } = await open({ FAKE_HELPER_AX_ERROR: code });
      for (const call of [() => h.axSnapshot(), () => h.axAct("@s1:e1", "press"), () => h.frontmostApp(), () => h.axFocused()]) {
        const e = await call().catch((x: unknown) => x);
        expect(e).toBeInstanceOf(AxError);
        expect((e as AxError).code).toBe(code);
      }
    });
  }

  test("ax: an unknown code is FAILED; no answer is TIMEOUT; no ax is UNSUPPORTED", async () => {
    const a = await open({ FAKE_HELPER_AX_ERROR: "WEIRD" });
    expect(((await a.h.frontmostApp().catch((x: unknown) => x)) as AxError).code).toBe("FAILED");
    a.h.close();
    const b = await open({ FAKE_HELPER_SILENT: "ax" }, { axTimeoutMs: 150 });
    expect(((await b.h.axSnapshot().catch((x: unknown) => x)) as AxError).code).toBe("TIMEOUT");
    b.h.close();
    const c = await open({ FAKE_HELPER_NO_AX: "1" });
    expect(c.h.ax).toBe(false);
    expect(((await c.h.axSnapshot().catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
  });

  test("onUserInput turns watchInput on and forwards userInput", async () => {
    const { h, log } = await open();
    const got: string[] = [];
    h.onUserInput((k) => got.push(k));
    h.onUserInput(() => {});
    await until(() => got.length >= 2);
    expect(got).toEqual(["pointer", "key"]);
    expect(sent(log).filter((l) => l.type === "watchInput")).toEqual([{ type: "watchInput", on: true }]);
  });

  test("view only: the helper is told, send and axAct throw, reading still works", async () => {
    const { h, log } = await open({}, { viewOnly: true });
    expect(h.input).toBe(false);
    expect(() => h.send({ type: "text", text: "x" })).toThrow("view only");
    await expect(h.axAct("@s1:e1", "press")).rejects.toThrow("view only");
    expect((await h.axSnapshot()).id).toBe("s1");
    expect(lines(log).find((l) => l.type === "args")!.args as string[]).toContain("--view-only");
  });

  test("the helper's exit ends the host with its reason", async () => {
    const { h } = await open({ FAKE_HELPER_EXIT_MS: "100" });
    const reason = await new Promise<string>((r) => h.onClosed(r));
    expect(reason).toBe("helper: the display went away");
    expect(h.closed).toBe(true);
    expect(() => h.send({ type: "text", text: "x" })).toThrow("ended");
    // A late listener still hears it.
    expect(await new Promise<string>((r) => h.onClosed(r))).toBe("helper: the display went away");
  });

  test("a helper that fails before ready rejects the open", async () => {
    await expect(open({ FAKE_HELPER_FAIL: "no screen" })).rejects.toThrow();
  });

  test("a locked screen refuses the open, and a lock while open ends it", async () => {
    await expect(open({}, { screenLock: lockState(true) })).rejects.toThrow("screen locked");
    let locked = false;
    const screen: ScreenLock = { state: async () => ({ locked }), unlock: async () => true, lock: async () => {}, canLock: true };
    const { h } = await open({}, { screenLock: screen, lockPollMs: 30 });
    const reason = new Promise<string>((r) => h.onClosed(r));
    locked = true;
    expect(await reason).toBe("screen locked");
  });

  test("close kills the helper it started, rejects what is pending, says closed", async () => {
    const { h } = await open({ FAKE_HELPER_SILENT: "ax,snap" });
    const pid = h.pid!;
    const pending = h.axSnapshot().catch((x: unknown) => x);
    const shot = h.screenshot().catch((x: unknown) => x);
    const reasons: string[] = [];
    h.onClosed((r) => reasons.push(r));
    h.close();
    h.close();
    expect(reasons).toEqual(["closed"]);
    expect(((await pending) as AxError).code).toBe("FAILED");
    expect(await shot).toBeInstanceOf(Error);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await until(() => !alive(), 3000);
    expect(alive()).toBe(false);
  });
});

describe("FakeDeskHost", () => {
  test("records inputs and actions, refs of the last four snapshots", async () => {
    const f = new FakeDeskHost();
    f.send({ type: "pointer", x: 0.5, y: 0.5, buttons: 0 });
    const s1 = await f.axSnapshot();
    expect(s1.tree.children?.[0]?.ref).toBe("@s1:e1");
    await f.axAct("@s1:e1", "press");
    for (let i = 0; i < 4; i++) await f.axSnapshot();
    expect(((await f.axAct("@s1:e1", "press").catch((x: unknown) => x)) as AxError).code).toBe("STALE_REF");
    expect(f.inputs).toEqual([{ type: "pointer", x: 0.5, y: 0.5, buttons: 0 }]);
    expect(f.actions).toEqual([{ ref: "@s1:e1", action: "press" }]);
    const frames: number[] = [];
    f.onFrame((j) => frames.push(j.length));
    f.pushFrame(new Uint8Array(3));
    expect(frames).toEqual([3]);
    // Cut at maxNodes: the window (children cut) gets a ref with no actions; focused from the tree.
    const t = new FakeDeskHost({ tree: { role: "window", children: [{ role: "button", name: "A", actions: ["press"] }, { role: "textField", name: "B", actions: ["focus"], focused: true }] } });
    const cut = await t.axSnapshot({ maxNodes: 2 });
    expect(cut).toMatchObject({ complete: false, refCount: 2, tree: { role: "window", ref: "@s1:e2", children: [{ name: "A", ref: "@s1:e1" }] } });
    expect(cut.tree.actions).toBeUndefined();
    expect((await t.axSnapshot()).complete).toBe(true);
    expect(await t.axFocused()).toEqual({ role: "textField", secure: false, name: "B" });
    const v = new FakeDeskHost({ viewOnly: true, axError: (c) => (c.op === "front" ? "NO_PERMISSION" : undefined) });
    expect(() => v.send({ type: "text", text: "x" })).toThrow("view only");
    expect(((await v.frontmostApp().catch((x: unknown) => x)) as AxError).code).toBe("NO_PERMISSION");
  });
  test("apps behind the person's: openApp marks one open, windowAt answers the topmost open window, a target is recorded", async () => {
    const f = new FakeDeskHost();
    expect(f.targetedInput).toBe(true);
    expect(await f.frontmostApp()).toMatchObject({ app: "Notes", pid: 100 });
    expect(await f.windowAt(0.75, 0.5)).toMatchObject({ pid: 100 });
    expect(await f.openApp("textedit")).toEqual({ app: "TextEdit", bundle: "com.apple.TextEdit", pid: 200, window: "Untitled", launched: true, windows: 1 });
    expect(await f.openApp("com.apple.TextEdit")).toMatchObject({ launched: false });
    expect(((await f.openApp("Nope").catch((x: unknown) => x)) as AxError).code).toBe("NOT_FOUND");
    // Notes is listed first, so it stays on top where both are.
    expect(await f.windowAt(0.75, 0.5)).toMatchObject({ pid: 100 });
    const two = new FakeDeskHost({ apps: [{ app: "TextEdit", pid: 200, box: [0.5, 0, 0.5, 1], open: true }] });
    expect(await two.windowAt(0.25, 0.5)).toBeNull();
    f.send({ type: "key", code: "Enter", key: "Enter", down: true, target: { pid: 200 } });
    expect(f.inputs.at(-1)).toMatchObject({ target: { pid: 200 } });
    expect(await f.axFocusedIn(200)).toBeNull();
    const none = new FakeDeskHost({ targetedInput: false });
    expect(() => none.send({ type: "key", code: "Enter", key: "Enter", down: true, target: { pid: 200 } })).toThrow("no targeted input");
    expect(new FakeDeskHost({ viewOnly: true }).targetedInput).toBe(false);
  });
  test("axPressAt on the fake: the node whose box holds the point is pressed or focused, recorded; nothing else NOT_FOUND", async () => {
    const f = new FakeDeskHost();
    expect(await f.axPressAt(100, 0.12, 0.11)).toEqual({ role: "button", name: "Save", action: "press", box: [0.1, 0.1, 0.05, 0.02] });
    expect(await f.axPressAt(100, 0.3, 0.21)).toMatchObject({ role: "textField", name: "Title", action: "focus" });
    expect(((await f.axPressAt(100, 0.9, 0.9).catch((x: unknown) => x)) as AxError).code).toBe("NOT_FOUND");
    expect(f.log.filter((r) => r.kind === "press")).toHaveLength(3);
    expect(f.inputs).toEqual([]);
    expect(((await new FakeDeskHost({ ax: false }).axPressAt(100, 0.12, 0.11).catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
  });
  test("axFindNamed and inputBy on the fake: the node of that name near the point; a click only recorded", async () => {
    const f = new FakeDeskHost();
    expect(await f.axFindNamed(100, 0.12, 0.2, "save")).toEqual({ role: "button", name: "Save", box: [0.1, 0.1, 0.05, 0.02], distance: 80 });
    expect(((await f.axFindNamed(100, 0.9, 0.9, "Save").catch((x: unknown) => x)) as AxError).code).toBe("NOT_FOUND");
    expect(await f.inputBy("private", 100, { kind: "click", x: 0.12, y: 0.11 })).toEqual({ rung: "private", focus: true });
    expect(await f.inputBy("borrow", 100, { kind: "click", x: 0.12, y: 0.11 })).toMatchObject({ rung: "borrow", restored: true });
    expect(f.log.filter((r) => r.kind === "click")).toEqual([
      { kind: "click", road: "private", pid: 100, x: 0.12, y: 0.11 },
      { kind: "click", road: "borrow", pid: 100, x: 0.12, y: 0.11 },
    ]);
    expect(f.inputs).toEqual([]);
    expect(((await new FakeDeskHost({ viewOnly: true }).inputBy("borrow", 100, { kind: "click", x: 0.1, y: 0.1 }).catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
  });
  test("windows on the fake: one per app (pid * 10), how much shows, its picture; the covered rung by name or at a point of the window, recorded, nothing injected", async () => {
    const f = new FakeDeskHost({
      apps: [
        { app: "Notes", pid: 100, window: "List", box: [0, 0, 1, 1], open: true },
        { app: "Chrome", pid: 300, window: "LD page", box: [0, 0, 0.5, 0.5], open: true, offSpace: true },
      ],
    });
    expect(await f.appWindows(300)).toEqual([{ id: 3000, title: "LD page", frame: [0, 0, 0.5, 0.5], onScreen: false, shown: 0, ax: true }]);
    expect(await f.appWindows(100)).toMatchObject([{ id: 1000, onScreen: true, shown: 1 }]);
    expect(await f.windowShot(3000, 800)).toMatchObject({ width: 800 });
    await expect(f.windowShot(5, 800)).rejects.toThrow("no window 5");
    expect(await f.axPressIn(300, 3000, 0.5, 0.5, { name: "save", count: 2 })).toMatchObject({ name: "Save", action: "press" });
    // The point is of the window: (0.5, 0.45) of a window over the top-left quarter is the screen's (0.25, 0.225), the Title field.
    expect(await f.axPressIn(300, 3000, 0.5, 0.45)).toMatchObject({ name: "Title", action: "focus" });
    expect(await f.axTypeIn(300, 3000, "hello")).toMatchObject({ readBack: { length: 5, equals: true } });
    expect(await f.axScrollIn(300, 3000, 0.5, 0.5, 0, 300)).toMatchObject({ moved: true });
    await expect(f.axPressIn(300, 1000, 0.5, 0.5)).rejects.toThrow();
    expect(f.log.filter((r) => ["pressIn", "typeIn", "scrollIn"].includes(r.kind)).map((r) => r.kind)).toEqual(["pressIn", "pressIn", "typeIn", "scrollIn"]);
    expect(f.inputs).toEqual([]);
  });

  test("desk: only the fake apps' state changes, recorded; a hidden app has no window at a point", async () => {
    const f = new FakeDeskHost();
    expect(f.deskActions).toEqual(DESK_ACTIONS);
    await f.openApp("TextEdit");
    expect(await f.desk("hide", { app: "TextEdit" })).toMatchObject({ app: "TextEdit", pid: 200, changed: true });
    expect(await f.desk("hide", { app: "TextEdit" })).toMatchObject({ changed: false });
    expect(await f.windowAt(0.75, 0.5)).toMatchObject({ pid: 100 });
    expect(await f.desk("show_desktop")).toEqual({ changed: true, hidden: ["Notes"] });
    expect(await f.windowAt(0.75, 0.5)).toBeNull();
    expect(await f.desk("activate", { app: "TextEdit" })).toMatchObject({ changed: true });
    expect(await f.frontmostApp()).toMatchObject({ app: "TextEdit", pid: 200 });
    expect(await f.desk("minimize")).toMatchObject({ app: "TextEdit", changed: true });
    expect(((await f.desk("quit", { app: "Nope" }).catch((x: unknown) => x)) as AxError).code).toBe("NOT_FOUND");
    expect(f.log.filter((l) => l.kind === "desk").map((l) => (l.kind === "desk" ? l.action : ""))).toEqual(["hide", "hide", "show_desktop", "activate", "minimize", "quit"]);
    expect(f.inputs).toEqual([]);
    const v = new FakeDeskHost({ viewOnly: true });
    expect(v.deskActions).toEqual([]);
    expect(((await v.desk("show_desktop").catch((x: unknown) => x)) as AxError).code).toBe("UNSUPPORTED");
    expect(new FakeDeskHost({ desk: ["hide"] }).deskActions).toEqual(["hide"]);
  });
});

test("inputWhyOf: the probe's words for the missing Accessibility grant, else the same in general", () => {
  expect(inputWhyOf(["Accessibility permission for AI Space Screen, for the viewer's mouse and keys (view only until then): System Settings → Privacy & Security → Accessibility, then restart ai-space"])).toContain("Accessibility permission for AI Space Screen");
  expect(inputWhyOf([])).toContain("System Settings → Privacy & Security → Accessibility");
});
