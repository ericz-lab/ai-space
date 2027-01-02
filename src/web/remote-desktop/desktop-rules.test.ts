import { describe, expect, test } from "bun:test";
import {
  type DeskStatus,
  type Machine,
  DEFAULT_PREFS,
  PREFS_KEY,
  clipText,
  connectable,
  cursorBox,
  cursorCss,
  encoderName,
  fmtRate,
  isMacViewer,
  isVirtual,
  loadPrefs,
  machineState,
  mapKeyCode,
  mergeRecent,
  offersMetaAsCtrl,
  pictureSize,
  reasonKey,
  reconnects,
  macProgram,
  sameSource,
  savePrefs,
  sessionBody,
  sortWindows,
  sourceKinds,
  sourceReasonKey,
  whereKey,
  videoDoesNotFit,
} from "./desktop-rules.ts";

const st = (patch: Partial<DeskStatus> = {}): DeskStatus => ({ enabled: true, modes: ["video", "pictures"], missing: [], viewOnly: false, passphrase: false, machines: [], ...patch });
const m = (patch: Partial<Machine> = {}): Machine => ({ name: "box", enabled: true, health: "ok", ...patch });

describe("a machine's state", () => {
  test("down beats everything, then a system without a host, then off", () => {
    expect(machineState(m({ health: "down", enabled: true }), st())).toBe("down");
    expect(machineState(m(), st({ platform: "win32", supported: false, missing: ["no desktop host for win32 yet (Linux and macOS, docs/desktop.md#rollout)"] }))).toBe("unsupported");
    // A supported system with the desktop off is off, not unsupported, whatever its missing list says.
    expect(machineState(m({ enabled: false }), st({ enabled: false, platform: "darwin", supported: true, modes: [] }))).toBe("off");
    expect(machineState(m({ enabled: false }), st({ enabled: false, supported: true, missing: ["no desktop host for darwin yet"] }))).toBe("off");
    // An older host without `supported`: the probe's line decides.
    expect(machineState(m({ enabled: false }), st({ enabled: false, missing: ["no desktop host for darwin yet (Linux first, docs/desktop.md#rollout)"] }))).toBe("unsupported");
    expect(machineState(m({ enabled: false }))).toBe("off");
    expect(machineState(m({ enabled: false }), st({ enabled: false, probing: true }))).toBe("checking");
  });
  test("a locked screen says whether the host unlocks it, and still connects", () => {
    expect(machineState(m(), st({ locked: true, unlock: true }))).toBe("lockedAuto");
    expect(machineState(m(), st({ locked: true }))).toBe("lockedManual");
    expect(machineState(m(), st({ locked: true, lockShown: true }))).toBe("lockedShown");
    expect(machineState(m(), st({ locked: true, lockShown: true, unlock: true }))).toBe("lockedAuto");
    expect(machineState(m(), st({ locked: false }))).toBe("ready");
    expect(machineState(m(), st({ locked: null }))).toBe("ready");
    // A peer whose status did not answer: the machine list's word stands.
    expect(machineState(m({ peer: "box" }))).toBe("ready");
    expect(connectable("lockedManual")).toBe(true);
    expect(connectable("lockedShown")).toBe(true);
    expect(connectable("off")).toBe(false);
    expect(connectable("unsupported")).toBe(false);
  });
  test("where a machine is", () => {
    expect(whereKey(m())).toBe("desk.where.local");
    expect(whereKey(m({ peer: "a", link: "mesh-direct" }))).toBe("desk.where.direct");
    expect(whereKey(m({ peer: "a", link: "mesh-relay" }))).toBe("desk.where.relay");
    expect(whereKey(m({ peer: "a", link: "hub" }))).toBe("desk.where.hub");
    expect(whereKey(m({ peer: "a" }))).toBeUndefined();
  });
  test("a host that shows a virtual screen of its own", () => {
    expect(isVirtual({ source: "virtual" })).toBe(true);
    expect(isVirtual({ source: "portal" })).toBe(false);
    expect(isVirtual(undefined)).toBe(false);
  });
});

describe("end reasons in words", () => {
  test("known reasons have their own sentence", () => {
    for (const [r, k] of [
      ["idle", "desk.why.idle"],
      ["killed", "desk.why.killed"],
      ["shutdown", "desk.why.shutdown"],
      ["closed", "desk.why.closed"],
      ["screen locked", "desk.why.locked"],
      ["screen locked: unlock failed", "desk.why.unlockFailed"],
      ["locked by the viewer", "desk.why.lockedByViewer"],
      ["the sharing dialog was declined", "desk.why.declined"],
      ["nobody answered the sharing dialog", "desk.why.noAnswer"],
    ] as const)
      expect(reasonKey(r)).toEqual({ key: k });
  });
  test("the helper's and the portal's words ride along; unknown ones are shown as they are", () => {
    expect(reasonKey("helper exited with 1")).toEqual({ key: "desk.why.helper", detail: "helper exited with 1" });
    expect(reasonKey("helper: no pipewire")).toEqual({ key: "desk.why.helper", detail: "helper: no pipewire" });
    expect(reasonKey("the portal refused: 2")).toEqual({ key: "desk.why.portal", detail: "the portal refused: 2" });
    expect(reasonKey("HTTP 502")).toEqual({ key: "desk.why.unknown", detail: "HTTP 502" });
    expect(reasonKey(undefined)).toEqual({ key: "desk.why.unknown" });
  });
});

test("a dropped session is tried again; the host's answers are not", () => {
  // A socket that just closed, a bridge that failed on the way, an audit row's "dropped".
  expect(reconnects(undefined, false)).toBe(true);
  expect(reconnects("", false)).toBe(true);
  expect(reconnects("peer david unreachable: connection reset", false)).toBe(true);
  expect(reconnects("dropped", false)).toBe(true);
  expect(reasonKey("dropped")).toEqual({ key: "desk.why.dropped" });
  // The host said why, or the reason is an answer: the same request would get the same answer.
  expect(reconnects(undefined, true)).toBe(false);
  for (const r of ["screen locked", "screen locked: unlock failed", "locked by the viewer", "idle", "killed", "shutdown", "closed", "passphrase wrong", "helper: no pipewire", "the sharing dialog was declined", "desktop is not enabled (SPACE_DESKTOP_ENABLED)"])
    expect(reconnects(r, false)).toBe(false);
});

test("recent rows of every machine, newest first, six at most, a repeat once", () => {
  const row = (id: string, startedAt: number) => ({ id, startedAt, path: "local", mode: "video", agent: "", frames: 0, bytes: 0 });
  const rows = mergeRecent([
    { machine: "mac", recent: [row("a", 5), row("b", 1)] },
    { machine: "ubuntu", recent: [row("c", 9), row("d", 3), row("e", 2), row("f", 8), row("c", 9)] },
    { machine: "off" },
  ]);
  expect(rows.map((r) => `${r.machine}/${r.id}`)).toEqual(["ubuntu/c", "ubuntu/f", "mac/a", "ubuntu/d", "ubuntu/e", "mac/b"]);
  expect(mergeRecent([{ machine: "x", recent: [row("a", 1), row("b", 2)] }], 1)).toHaveLength(1);
});

describe("keys", () => {
  test("a Mac viewer, by userAgentData, platform or the user agent", () => {
    expect(isMacViewer({ userAgentData: { platform: "macOS" } })).toBe(true);
    expect(isMacViewer({ platform: "MacIntel" })).toBe(true);
    expect(isMacViewer({ platform: "Linux x86_64" })).toBe(false);
    expect(isMacViewer({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" })).toBe(true);
    expect(isMacViewer(undefined)).toBe(false);
  });
  test("⌘ as Ctrl is offered to a Mac viewer of a host that is not a Mac", () => {
    expect(offersMetaAsCtrl(true, "linux")).toBe(true);
    expect(offersMetaAsCtrl(true, undefined)).toBe(true);
    expect(offersMetaAsCtrl(true, "darwin")).toBe(false);
    expect(offersMetaAsCtrl(false, "linux")).toBe(false);
  });
  test("the Command keys become the Control keys only when asked", () => {
    expect(mapKeyCode("MetaLeft", true)).toBe("ControlLeft");
    expect(mapKeyCode("MetaRight", true)).toBe("ControlRight");
    expect(mapKeyCode("KeyC", true)).toBe("KeyC");
    expect(mapKeyCode("MetaLeft", false)).toBe("MetaLeft");
  });
  test("pasted text is cut at 2000 characters, by character not by UTF-16 unit", () => {
    expect(clipText("hello")).toEqual({ text: "hello", cut: false });
    const long = "字".repeat(2500);
    const c = clipText(long);
    expect(c.cut).toBe(true);
    expect([...c.text]).toHaveLength(2000);
    expect(clipText("😀".repeat(2000)).cut).toBe(false);
  });
});

test("the picture's size on the stage in each scale", () => {
  const stage = { w: 1000, h: 800 };
  expect(pictureSize(stage, { w: 1920, h: 1200 }, "fit")).toEqual({ w: 1000, h: 625 });
  // Fit never enlarges; fill does.
  expect(pictureSize(stage, { w: 640, h: 400 }, "fit")).toEqual({ w: 640, h: 400 });
  expect(pictureSize(stage, { w: 640, h: 400 }, "fill")).toEqual({ w: 1000, h: 625 });
  expect(pictureSize(stage, { w: 1920, h: 1200 }, "native")).toEqual({ w: 1920, h: 1200 });
  expect(pictureSize(stage, { w: 0, h: 0 }, "fit")).toEqual({ w: 0, h: 0 });
});

test("numbers and names", () => {
  expect(fmtRate(1234)).toBe("1.2 Mbit/s");
  expect(fmtRate(640)).toBe("640 kbit/s");
  expect(encoderName("x264enc")).toBe("x264");
  expect(encoderName(null)).toBe("");
});

describe("remembered choices", () => {
  test("the full preset is remembered like the others", () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    savePrefs(store, "mac", { ...DEFAULT_PREFS, quality: "full" });
    expect(loadPrefs(store, "mac").quality).toBe("full");
  });

  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
  };
  test("per machine, defaults for anything missing or wrong", () => {
    const s = mem();
    expect(loadPrefs(s, "a")).toEqual(DEFAULT_PREFS);
    savePrefs(s, "a", { ...DEFAULT_PREFS, quality: "smooth", scale: "native" });
    savePrefs(s, "b", { ...DEFAULT_PREFS, viewOnly: true });
    expect(loadPrefs(s, "a")).toMatchObject({ quality: "smooth", scale: "native", viewOnly: false });
    expect(loadPrefs(s, "b").viewOnly).toBe(true);
    s.m.set(PREFS_KEY, JSON.stringify({ a: { quality: "ultra", scale: 3, stats: "yes" } }));
    expect(loadPrefs(s, "a")).toEqual(DEFAULT_PREFS);
    s.m.set(PREFS_KEY, "{not json");
    expect(loadPrefs(s, "a")).toEqual(DEFAULT_PREFS);
    savePrefs(s, "a", DEFAULT_PREFS);
    expect(loadPrefs(s, "a")).toEqual(DEFAULT_PREFS);
    expect(loadPrefs(undefined, "a")).toEqual(DEFAULT_PREFS);
  });
});

describe("sources", () => {
  test("what a host offers and which program a Mac's grants go to", () => {
    expect(sourceKinds(st({ sources: ["windows", "displays"] }))).toEqual(["displays", "windows"]);
    expect(sourceKinds(st({ sources: ["screens" as "displays"] }))).toEqual([]);
    expect(sourceKinds(st())).toEqual([]);
    expect(macProgram(st({ program: "AI Space Screen" }))).toBe("AI Space Screen");
    // An older host, whose helper ran as bun.
    expect(macProgram(st())).toBe("bun");
  });

  test("the current source", () => {
    expect(sameSource({ display: 2 }, { display: 2 })).toBe(true);
    expect(sameSource({ display: 2 }, { display: 1 })).toBe(false);
    expect(sameSource({ window: 2 }, { display: 2 })).toBe(false);
    expect(sameSource({ window: 9 }, { window: 9 })).toBe(true);
    expect(sameSource(undefined, { display: 1 })).toBe(false);
  });

  test("windows on screen first, then by app", () => {
    const w = (id: number, app: string, onScreen: boolean) => ({ id, app, title: "", width: 1, height: 1, onScreen });
    expect(sortWindows([w(1, "Zed", false), w(2, "Mail", true), w(3, "Arc", false), w(4, "Mail", true)]).map((x) => x.id)).toEqual([2, 4, 3, 1]);
  });

  test("a switch's reason in words; a switch as asked says nothing", () => {
    expect(sourceReasonKey(undefined)).toBeNull();
    expect(sourceReasonKey("resized")).toBeNull();
    expect(sourceReasonKey("window closed")?.key).toBe("desk.src.windowClosed");
    expect(sourceReasonKey("no window 12")?.key).toBe("desk.src.windowGone");
    expect(sourceReasonKey("no display 3")?.key).toBe("desk.src.displayGone");
    expect(sourceReasonKey("the capture of display 2 did not start: x")).toEqual({ key: "desk.src.fellBack", detail: "the capture of display 2 did not start: x" });
  });

  test("a session asks for the remembered display; a reopened one keeps its source; only what the host offers", () => {
    const both = st({ sources: ["displays", "windows"] });
    expect(sessionBody("auto", both, { display: 2 })).toEqual({ quality: "auto", display: 2 });
    expect(sessionBody("sharp", both, { display: 2 }, { window: 9 })).toEqual({ quality: "sharp", window: 9 });
    expect(sessionBody("sharp", both, { display: 2 }, { display: 3 })).toEqual({ quality: "sharp", display: 3 });
    expect(sessionBody("auto", st({ sources: ["displays"] }), {}, { window: 9 })).toEqual({ quality: "auto" });
    expect(sessionBody("auto", st(), { display: 2 })).toEqual({ quality: "auto" });
    expect(sessionBody("auto", undefined, { display: 2 })).toEqual({ quality: "auto" });
  });

  test("the display is remembered per machine, a bad one dropped", () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    savePrefs(store, "mac", { ...DEFAULT_PREFS, display: 69733632 });
    expect(loadPrefs(store, "mac").display).toBe(69733632);
    expect(loadPrefs(store, "other")).not.toHaveProperty("display");
    mem.set(PREFS_KEY, JSON.stringify({ mac: { display: "2" } }));
    expect(loadPrefs(store, "mac")).not.toHaveProperty("display");
  });

  test("frames too large for the path are said in words and not tried again", () => {
    expect(reasonKey("frames too large for the path").key).toBe("desk.why.tooLarge");
    expect(reconnects("frames too large for the path", false)).toBe(false);
  });
});

describe("the cursor the viewer draws", () => {
  // A Retina arrow: 46×44 image pixels, 19.2×18.3 picture pixels with its tip at 9.6, 9.2 (a 1440-wide picture of a 3456-wide screen).
  const arrow = { url: "data:image/png;base64,AAAA", imageWidth: 46, imageHeight: 44, width: 19.2, height: 18.3, hotX: 9.6, hotY: 9.2 };

  test("the size the picture shows it at, in every scale", () => {
    // 1:1 and fit at half size.
    expect(cursorBox(arrow, 1)).toEqual({ w: 19.2, h: 18.3, hotX: 10, hotY: 9 });
    const half = cursorBox(arrow, 0.75);
    expect(half.w).toBeCloseTo(14.4);
    expect(half.hotX).toBe(7);
    // Fill on a big window: larger, as the picture is.
    expect(cursorBox(arrow, 2).w).toBeCloseTo(38.4);
  });

  test("never too small to see nor larger than a browser draws", () => {
    expect(Math.max(cursorBox(arrow, 0.1).w, cursorBox(arrow, 0.1).h)).toBeCloseTo(12);
    expect(Math.max(cursorBox(arrow, 20).w, cursorBox(arrow, 20).h)).toBeCloseTo(96);
    expect(cursorBox(arrow, Number.NaN).w).toBeCloseTo(19.2);
    // The hot spot stays on the image.
    const b = cursorBox({ width: 4, height: 4, hotX: 4, hotY: 4 }, 3);
    expect(b.hotX).toBeLessThan(b.w);
    expect(b.hotY).toBeLessThan(b.h);
  });

  test("a CSS cursor at the image's own resolution, with its hot spot and a fallback", () => {
    // 46 image pixels over 19.2 CSS pixels: sharp on a 2x screen.
    expect(cursorCss(arrow, 1)).toBe('-webkit-image-set(url("data:image/png;base64,AAAA") 2.396x) 10 9, crosshair');
    // At half size it would be under 12 CSS pixels: held at 12, the hot spot with it.
    expect(cursorCss(arrow, 0.5, "default")).toEndWith(" 6 6, default");
  });
});

test("only video that does not fit at the lowest bitrate is given up for pictures, not a far path", () => {
  expect(videoDoesNotFit({ held: 0.9, targetKbps: 300 })).toBe(true);
  expect(videoDoesNotFit({ held: 0.9, targetKbps: 1500 })).toBe(false);
  expect(videoDoesNotFit({ held: 0, targetKbps: 300 })).toBe(false);
  expect(videoDoesNotFit({ held: 1 })).toBe(false);
});
