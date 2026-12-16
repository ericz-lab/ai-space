import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostProbe } from "../desktop/helper.ts";
import type { ScreenLock } from "../desktop/screen-lock.ts";
import { FakeDeskHost } from "./fake_host.ts";
import { axFocusedOf, type Clock, FrameGate, type LiveDeskHost, openDeskHost } from "./host.ts";
import { AxError } from "./types.ts";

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
    await expect(a.h.screenshot()).rejects.toThrow("capture stopped");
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

  test("ax: front, snapshot, act", async () => {
    const { h, log } = await open();
    expect(await h.frontmostApp()).toEqual({ app: "Notes", bundle: "com.apple.Notes", window: "Shopping list" });
    const snap = await h.axSnapshot();
    expect(snap.id).toBe("s1");
    expect(snap.refCount).toBe(2);
    expect(snap.tree.children?.[0]).toEqual({ role: "button", name: "Save", ref: "@s1:e1", actions: ["press"], box: [0.1, 0.1, 0.05, 0.02], enabled: true });
    await h.axAct("@s1:e2", "setValue", "eggs");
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
});
