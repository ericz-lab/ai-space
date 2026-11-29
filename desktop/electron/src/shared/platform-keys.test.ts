/**
 * The per-desktop rules of the two features that must work everywhere (docs/electron-desktop.md#per-system-support):
 * how the note's key reaches the client (key-modes.ts), Windows' AltGr and elevated windows
 * (hold-key.ts, win-foreground.ts), macOS' modifier reading (hold-key.ts), the Wayland portal's
 * press and release (hold-key.ts), and the Linux display choice (linux-session.ts).
 */
import { describe, expect, test } from "bun:test";
import { captureTarget, ORDERS_TARGET } from "./dictation.ts";
import { parseFlags, windowless } from "./flags.ts";
import { ALTGR_WINDOW_MS, AltGrFilter, FlagsProbe, HOLD_DELAY_MS, HOOK_CODE, HOOK_CTRL_L, HoldRules, MAC_DEVICE_BIT, PortalHold } from "./hold-key.ts";
import { keyMechanism, keySession, PORTAL_ID } from "./key-modes.ts";
import { isWaylandSession, ozoneChoice, withSwitches } from "./linux-session.ts";
import { ElevationWatch, parseForegroundLine } from "./win-foreground.ts";

const RALT = HOOK_CODE.rightAlt;

describe("which way the keys come on each desktop", () => {
  test("the session: macOS, Windows, X11, Wayland (also when the client draws through XWayland)", () => {
    expect(keySession("darwin", { WAYLAND_DISPLAY: "x" })).toBe("macos");
    expect(keySession("win32", {})).toBe("windows");
    expect(keySession("linux", { DISPLAY: ":0" })).toBe("x11");
    expect(keySession("linux", { XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "w" })).toBe("x11");
    expect(keySession("linux", { XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" })).toBe("wayland");
    expect(keySession("linux", { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" })).toBe("wayland");
  });

  test("the hook outside Wayland; the portal under it; the command when the portal cannot", () => {
    expect(keyMechanism("macos", { state: "off" })).toEqual({ kind: "hook" });
    expect(keyMechanism("x11", { state: "unavailable", reason: "no-portal" })).toEqual({ kind: "hook" });
    expect(keyMechanism("wayland", { state: "bound", version: 2, triggers: { [PORTAL_ID.notes]: "Ctrl+Alt+Space" } })).toEqual({ kind: "portal", state: "bound", triggers: { [PORTAL_ID.notes]: "Ctrl+Alt+Space" }, canConfigure: true });
    expect(keyMechanism("wayland", { state: "bound", version: 1, triggers: {} })).toMatchObject({ kind: "portal", canConfigure: false });
    expect(keyMechanism("wayland", { state: "connecting" })).toMatchObject({ kind: "portal", state: "connecting" });
    expect(keyMechanism("wayland", { state: "unavailable", reason: "no-portal", detail: "x" })).toEqual({ kind: "toggle", reason: "no-portal", detail: "x" });
  });

  test("`--note` alone opens no window, as `--dictate` does", () => {
    expect(parseFlags(["--note"]).note).toBe(true);
    expect(windowless(["--note"])).toBe(true);
    expect(windowless(["--note", "--route=/"])).toBe(false);
  });
});

describe("a spoken note goes to Orders unless the person chose another app", () => {
  const t = [
    { id: "notes/keep", title: "Notes" },
    { id: ORDERS_TARGET, title: "Orders" },
  ];
  test("chosen, else Orders, else the first", () => {
    expect(captureTarget(t, undefined)?.id).toBe("space/order");
    expect(captureTarget(t, "notes/keep")?.id).toBe("notes/keep");
    expect(captureTarget(t, "gone/app")?.id).toBe("space/order");
    expect(captureTarget([t[0]!], undefined)?.id).toBe("notes/keep");
    expect(captureTarget([], undefined)).toBeUndefined();
  });
});

describe("Windows: Right Alt on a layout with AltGr", () => {
  /** Events through the filter, then the hold rules of Right Alt; what the rules decide. */
  function run(events: [number, boolean, number][]) {
    const f = new AltGrFilter();
    const r = new HoldRules(RALT);
    const out: string[] = [];
    for (const [code, down, at] of events) {
      for (const e of [...f.flush(at), ...f.feed(code, down, at)]) {
        const a = r.feed(e.code, e.down, at);
        if (a.kind === "arm") {
          const b = r.elapsed(a.token);
          if (b.kind !== "none") out.push(b.kind);
        } else if (a.kind !== "none") out.push(a.kind);
      }
    }
    return { out, seen: f.seen };
  }

  test("AltGr's made-up Left Ctrl (with its repeats and its up, either order) does not spoil the hold", () => {
    // Down: Left Ctrl then Right Alt at once; repeats of both; up: Left Ctrl then Right Alt.
    expect(run([[HOOK_CTRL_L, true, 0], [RALT, true, 0], [HOOK_CTRL_L, true, 500], [RALT, true, 500], [HOOK_CTRL_L, false, 900], [RALT, false, 900]])).toEqual({ out: ["start", "stop"], seen: true });
    // Up the other way round.
    expect(run([[HOOK_CTRL_L, true, 0], [RALT, true, 2], [RALT, false, 900], [HOOK_CTRL_L, false, 901]])).toEqual({ out: ["start", "stop"], seen: true });
  });

  test("a real Left Ctrl still makes a combination: held before Right Alt, or pressed while recording", () => {
    // Left Ctrl held a while before Right Alt: a shortcut, nothing records.
    expect(run([[HOOK_CTRL_L, true, 0], [RALT, true, ALTGR_WINDOW_MS + 100], [RALT, false, 900], [HOOK_CTRL_L, false, 950]])).toEqual({ out: [], seen: false });
    // Recording with Right Alt (no AltGr), then Left Ctrl: cancelled.
    expect(run([[RALT, true, 0], [HOOK_CTRL_L, true, 500], [RALT, false, 600], [HOOK_CTRL_L, false, 700]]).out).toEqual(["start", "cancel"]);
    // A quick Left Ctrl tap alone passes through as a down and an up.
    const f = new AltGrFilter();
    expect(f.feed(HOOK_CTRL_L, true, 0)).toEqual([]);
    expect(f.feed(HOOK_CTRL_L, false, 10)).toEqual([
      { code: HOOK_CTRL_L, down: true },
      { code: HOOK_CTRL_L, down: false },
    ]);
  });

  test("held back no longer than the window", () => {
    const f = new AltGrFilter();
    f.feed(HOOK_CTRL_L, true, 0);
    expect(f.flush(ALTGR_WINDOW_MS)).toEqual([]);
    expect(f.flush(ALTGR_WINDOW_MS + 1)).toEqual([{ code: HOOK_CTRL_L, down: true }]);
    // Its repeats then pass at once.
    expect(f.feed(HOOK_CTRL_L, true, 100)).toEqual([{ code: HOOK_CTRL_L, down: true }]);
  });
});

describe("Windows: an elevated window in front", () => {
  test("the watch's lines", () => {
    expect(parseForegroundLine("self 0")).toEqual({ kind: "self", elevated: false });
    expect(parseForegroundLine("fg 4242 1 regedit.exe\r")).toEqual({ kind: "fg", pid: 4242, elevated: true, exe: "regedit.exe" });
    expect(parseForegroundLine("fg 12 ? -")).toEqual({ kind: "fg", pid: 12, elevated: null, exe: "" });
    expect(parseForegroundLine("garbage")).toBeNull();
  });

  test("blocked while another process's elevated window is in front; told once per process; never when this client is elevated", () => {
    const w = new ElevationWatch();
    expect(w.feed({ kind: "self", elevated: false }, 1)).toEqual({ changed: false, notify: false });
    expect(w.feed({ kind: "fg", pid: 7, elevated: true, exe: "taskmgr.exe" }, 1)).toEqual({ changed: true, notify: true });
    expect(w.blocked).toEqual({ pid: 7, exe: "taskmgr.exe" });
    expect(w.feed({ kind: "fg", pid: 8, elevated: false, exe: "notepad.exe" }, 1)).toEqual({ changed: true, notify: false });
    expect(w.feed({ kind: "fg", pid: 7, elevated: true, exe: "taskmgr.exe" }, 1)).toEqual({ changed: true, notify: false });
    expect(w.feed({ kind: "fg", pid: 7, elevated: null, exe: "" }, 1).changed).toBe(true);
    expect(w.blocked).toBeNull();
    const admin = new ElevationWatch();
    admin.feed({ kind: "self", elevated: true }, 1);
    expect(admin.feed({ kind: "fg", pid: 7, elevated: true, exe: "x" }, 1)).toEqual({ changed: false, notify: false });
  });
});

describe("macOS: the modifier state read while a key is held", () => {
  test("up after two clear readings once the key's own bit was seen; never before it was seen", () => {
    const p = new FlagsProbe(MAC_DEVICE_BIT.rightOption!);
    expect(p.read(0x100)).toBe("unknown");
    expect(p.read(0x80140)).toBe("down"); // ⌥ and its right-hand bit
    expect(p.read(0x80120)).toBe("down"); // the left ⌥ only: one clear reading
    expect(p.read(0x100)).toBe("up");
    const never = new FlagsProbe(MAC_DEVICE_BIT.rightCommand!);
    for (let i = 0; i < 10; i++) expect(never.read(0)).toBe("unknown");
  });
});

describe("Wayland: the portal's Activated and Deactivated as a held key", () => {
  test("press and release; without releases a second press ends it and quick repeats do not", () => {
    const h = new PortalHold();
    expect([h.feed(true, 0), h.feed(false, 500)]).toEqual(["down", "up"]);
    expect(h.holds).toBe(true);
    expect([h.feed(true, 1000), h.feed(true, 1100)]).toEqual(["down", "none"]); // a repeat while releases are known
    const t = new PortalHold();
    expect([t.feed(true, 0), t.feed(true, 40), t.feed(true, 80), t.feed(true, 1500)]).toEqual(["down", "none", "none", "up"]);
    expect(HOLD_DELAY_MS).toBe(250);
  });
});

describe("Linux: drawn through XWayland in a Wayland session", () => {
  test("starts again with --ozone-platform=x11 where XWayland is there, unless told otherwise", () => {
    const wl = { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" };
    expect(ozoneChoice("linux", wl, ["ai-space"])).toMatchObject({ relaunch: true, args: ["--ozone-platform=x11"] });
    expect(ozoneChoice("linux", wl, ["ai-space", "--ozone-platform=x11"]).relaunch).toBe(false);
    expect(ozoneChoice("linux", wl, ["ai-space", "--ozone-platform=wayland"]).relaunch).toBe(false);
    expect(ozoneChoice("linux", { ...wl, AI_SPACE_OZONE: "wayland" }, ["ai-space"]).relaunch).toBe(false);
    expect(ozoneChoice("linux", { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "w" }, ["ai-space"]).relaunch).toBe(false);
    expect(ozoneChoice("linux", { DISPLAY: ":0" }, ["ai-space"]).relaunch).toBe(false);
    expect(ozoneChoice("darwin", wl, ["x"]).relaunch).toBe(false);
    expect(isWaylandSession({ WAYLAND_DISPLAY: "w" })).toBe(true);
  });

  test("the switch goes before a `--` that ends the switches", () => {
    expect(withSwitches(["e", "app", "aispace://x"], ["--ozone-platform=x11"])).toEqual(["e", "app", "aispace://x", "--ozone-platform=x11"]);
    expect(withSwitches(["e", "--", "file"], ["--o"])).toEqual(["e", "--o", "--", "file"]);
  });
});
