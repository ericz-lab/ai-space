import { describe, expect, test } from "bun:test";
import { AxError, Cancelled } from "../types.ts";
import { computerTool, HUMAN, parseCommands, SYSTEM_CHORDS, systemChord, type Chord, type Timing } from "./computer.ts";
import { FakeCtx } from "./testing.ts";

const FAST: Timing = { steps: 4, stepMs: 0, pressMs: 0, lineMs: 0 };
/** The real pointer and keyboard, as the person allowed it (SPACE_LIVEDESK_FOREGROUND): the fake host has no targeted input. */
const fg = (deny: string[], t: Timing = FAST) => computerTool(deny, t, { foreground: true });

function parsedOk(src: string) {
  const p = parseCommands(src);
  if (!p.ok) throw new Error(`parse failed: ${p.error} (line ${p.line})`);
  return p.lines;
}

describe("parseCommands", () => {
  test("every command", () => {
    const lines = parsedOk(
      [
        "click 500 40",
        "double 0 1000",
        "right 250.5 750",
        "move 1 2",
        "drag 100 100 900 900",
        "scroll 500 500 0 -300",
        'type "hi"',
        "key cmd+shift+s",
        "wait 5000",
      ].join("\n"),
    );
    expect(lines.map((l) => l.op)).toEqual(["click", "double", "right", "move", "drag", "scroll", "type", "key", "wait"]);
    expect(lines[0]).toEqual({ op: "click", at: { x: 0.5, y: 0.04 }, line: 1 });
    expect(lines[1]).toMatchObject({ at: { x: 0, y: 1 } });
    expect(lines[2]).toMatchObject({ at: { x: 0.2505, y: 0.75 } });
    expect(lines[4]).toMatchObject({ from: { x: 0.1, y: 0.1 }, to: { x: 0.9, y: 0.9 } });
    expect(lines[5]).toMatchObject({ at: { x: 0.5, y: 0.5 }, dx: 0, dy: -300 });
    expect(lines[8]).toMatchObject({ ms: 5000 });
  });

  test("blank lines and comments are skipped but counted", () => {
    const lines = parsedOk("\n# open the menu\nclick 1 1\n\nkey enter");
    expect(lines.map((l) => l.line)).toEqual([3, 5]);
  });

  test("type takes JSON string escapes", () => {
    const [l] = parsedOk('type "a \\"quoted\\" line\\nnext\\t\\u00e9\\\\"');
    expect(l).toMatchObject({ op: "type", text: 'a "quoted" line\nnext\té\\' });
  });

  test("keys: modifiers, named keys, characters", () => {
    const keys = (s: string) => {
      const [l] = parsedOk(`key ${s}`);
      if (l?.op !== "key") throw new Error("not a key");
      return l.chords.map((c) => [...c.mods.map((m) => m.code), c.key.code, c.key.key]);
    };
    expect(keys("cmd+shift+s")).toEqual([["MetaLeft", "ShiftLeft", "KeyS", "s"]]);
    expect(keys("ctrl+alt+meta+delete")).toEqual([["ControlLeft", "AltLeft", "MetaLeft", "Delete", "Delete"]]);
    expect(keys("enter")).toEqual([["Enter", "Enter"]]);
    expect(keys("esc tab space backspace")).toEqual([
      ["Escape", "Escape"],
      ["Tab", "Tab"],
      ["Space", " "],
      ["Backspace", "Backspace"],
    ]);
    expect(keys("up down left right")).toEqual([
      ["ArrowUp", "ArrowUp"],
      ["ArrowDown", "ArrowDown"],
      ["ArrowLeft", "ArrowLeft"],
      ["ArrowRight", "ArrowRight"],
    ]);
    expect(keys("home end pageup pagedown")).toEqual([
      ["Home", "Home"],
      ["End", "End"],
      ["PageUp", "PageUp"],
      ["PageDown", "PageDown"],
    ]);
    expect(keys("f1 F12")).toEqual([
      ["F1", "F1"],
      ["F12", "F12"],
    ]);
    expect(keys("7 / A ?")).toEqual([
      ["Digit7", "7"],
      ["Slash", "/"],
      ["ShiftLeft", "KeyA", "A"],
      ["ShiftLeft", "Slash", "?"],
    ]);
    expect(keys("cmd++")).toEqual([["MetaLeft", "ShiftLeft", "Equal", "+"]]);
    expect(keys("shift")).toEqual([["ShiftLeft", "Shift"]]);
    expect(keys("é")).toEqual([["", "é"]]);
  });

  test("bad lines fail with their line number", () => {
    const bad = (src: string) => {
      const p = parseCommands(src);
      if (p.ok) throw new Error(`parsed: ${src}`);
      return p;
    };
    expect(bad("click 1 1\nclik 2 2")).toMatchObject({ ok: false, line: 2 });
    expect(bad("click 1001 5").error).toContain("0 to 1000");
    expect(bad("click 5").error).toContain("expected 2 numbers");
    expect(bad("click a b").error).toContain("not a point");
    expect(bad("drag 1 2 3").line).toBe(1);
    expect(bad("scroll 1 2 3").error).toContain("x y dx dy");
    expect(bad("scroll 1 2 0 9000").error).toContain("at most");
    expect(bad("type hello").error).toContain("JSON string");
    expect(bad('type "unclosed').error).toContain("not a valid JSON string");
    expect(bad('type ""').error).toContain("empty");
    expect(bad("key").error).toContain("which key");
    expect(bad("key hyper+s").error).toContain('unknown modifier "hyper"');
    expect(bad("key cmd+foo").error).toContain('unknown key "foo"');
    expect(bad("wait 6000").error).toContain("at most 5000");
    expect(bad("wait -1").line).toBe(1);
    expect(bad("").error).toBe("no commands");
    expect(bad(Array(51).fill("wait 1").join("\n")).line).toBe(51);
  });
});

describe("computer", () => {
  test("a bad line runs nothing", async () => {
    const ctx = new FakeCtx();
    const r = await fg([]).run({ commands: "click 1 1\nbogus" }, ctx);
    expect(r).toMatchObject({ ok: false, line: 2 });
    expect(ctx.host.sent).toEqual([]);
  });

  test("only moves and waits change nothing; a click, a key or text are changes", async () => {
    const tool = fg([]);
    expect(tool.effect).toBe("screen");
    const moves = new FakeCtx();
    await tool.run({ commands: "move 10 10\nwait 0\nmove 20 20" }, moves);
    expect(moves.effects).toEqual(["none"]);
    for (const commands of ["click 5 5", "key cmd+s", 'type "x"', "scroll 5 5 0 100", "move 1 1\ndrag 1 1 2 2"]) {
      const ctx = new FakeCtx();
      await tool.run({ commands }, ctx);
      expect(ctx.effects).toEqual([]);
    }
  });

  test("a click: move, press, release", async () => {
    const ctx = new FakeCtx();
    const r = await fg([]).run({ commands: "click 500 250" }, ctx);
    expect(r).toEqual({ ok: true, ran: 1, mode: "foreground" });
    expect(ctx.host.sent).toEqual([
      { type: "pointer", x: 0.5, y: 0.25, buttons: 0 },
      { type: "pointer", x: 0.5, y: 0.25, buttons: 1 },
      { type: "pointer", x: 0.5, y: 0.25, buttons: 0 },
    ]);
    expect(ctx.shown).toEqual([
      { phase: "start", kind: "click", label: "click", at: { x: 0.5, y: 0.25 } },
      { phase: "done", kind: "click", label: "click", at: { x: 0.5, y: 0.25 } },
    ]);
    expect(ctx.screenshots).toBe(1);
  });

  test("the pointer glides from where it was in a few steps", async () => {
    const ctx = new FakeCtx();
    const tool = fg([]);
    await tool.run({ commands: "move 0 0" }, ctx);
    ctx.host.sent = [];
    await tool.run({ commands: "move 1000 1000" }, ctx);
    expect(ctx.host.sent).toHaveLength(4);
    expect(ctx.host.sent.at(-1)).toEqual({ type: "pointer", x: 1, y: 1, buttons: 0 });
    const xs = ctx.host.sent.map((i) => (i.type === "pointer" ? i.x : -1));
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
  });

  test("a drag holds the button through the glide", async () => {
    const ctx = new FakeCtx();
    await fg([]).run({ commands: "drag 100 100 900 500" }, ctx);
    const s = ctx.host.sent;
    expect(s[0]).toEqual({ type: "pointer", x: 0.1, y: 0.1, buttons: 0 });
    expect(s[1]).toEqual({ type: "pointer", x: 0.1, y: 0.1, buttons: 1 });
    expect(s.slice(2, 6).every((i) => i.type === "pointer" && i.buttons === 1)).toBe(true);
    expect(s[5]).toEqual({ type: "pointer", x: 0.9, y: 0.5, buttons: 1 });
    expect(s[6]).toEqual({ type: "pointer", x: 0.9, y: 0.5, buttons: 0 });
    expect(s).toHaveLength(7);
  });

  test("double and right clicks", async () => {
    const ctx = new FakeCtx();
    await fg([]).run({ commands: "double 10 10\nright 10 10" }, ctx);
    expect(ctx.host.sent.map((i) => (i.type === "pointer" ? i.buttons : -1))).toEqual([0, 1, 0, 1, 0, 0, 2, 0]);
  });

  test("a key chord: modifiers down, key, then up in reverse", async () => {
    const ctx = new FakeCtx();
    await fg([]).run({ commands: "key cmd+shift+s" }, ctx);
    expect(ctx.host.sent).toEqual([
      { type: "key", code: "MetaLeft", key: "Meta", down: true },
      { type: "key", code: "ShiftLeft", key: "Shift", down: true },
      { type: "key", code: "KeyS", key: "s", down: true },
      { type: "key", code: "KeyS", key: "s", down: false },
      { type: "key", code: "ShiftLeft", key: "Shift", down: false },
      { type: "key", code: "MetaLeft", key: "Meta", down: false },
    ]);
  });

  test("type sends the text; the overlay label never shows it", async () => {
    const ctx = new FakeCtx();
    await fg([]).run({ commands: 'type "secret plan"' }, ctx);
    expect(ctx.host.sent).toEqual([{ type: "text", text: "secret plan" }]);
    expect(ctx.shown.map((s) => s.label)).toEqual(["type 11 characters", "type 11 characters"]);
    expect(JSON.stringify(ctx.shown)).not.toContain("secret");
  });

  test("scroll moves there, then wheels in chunks", async () => {
    const ctx = new FakeCtx();
    await fg([]).run({ commands: "scroll 500 500 0 900" }, ctx);
    expect(ctx.host.sent).toEqual([
      { type: "pointer", x: 0.5, y: 0.5, buttons: 0 },
      { type: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 300 },
      { type: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 300 },
      { type: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 300 },
    ]);
  });

  test("cancelled mid-drag: throws Cancelled and releases the button", async () => {
    const ctx = new FakeCtx();
    ctx.host.onSend = (_i, n) => {
      if (n === 2) ctx.controller.abort();
    };
    await expect(fg([]).run({ commands: "drag 100 100 900 500\nclick 1 1" }, ctx)).rejects.toBeInstanceOf(Cancelled);
    expect(ctx.host.sent).toEqual([
      { type: "pointer", x: 0.1, y: 0.1, buttons: 0 },
      { type: "pointer", x: 0.1, y: 0.1, buttons: 1 },
      { type: "pointer", x: 0.1, y: 0.1, buttons: 0 },
    ]);
    expect(ctx.shown.at(-1)).toEqual({ phase: "cancelled", kind: "drag", label: "drag" });
    expect(ctx.screenshots).toBe(0);
  });

  test("cancelled mid-chord: held modifiers are released", async () => {
    const ctx = new FakeCtx();
    ctx.host.onSend = (_i, n) => {
      if (n === 2) ctx.controller.abort();
    };
    await expect(fg([]).run({ commands: "key cmd+shift+s" }, ctx)).rejects.toBeInstanceOf(Cancelled);
    expect(ctx.host.sent).toEqual([
      { type: "key", code: "MetaLeft", key: "Meta", down: true },
      { type: "key", code: "ShiftLeft", key: "Shift", down: true },
      { type: "key", code: "ShiftLeft", key: "Shift", down: false },
      { type: "key", code: "MetaLeft", key: "Meta", down: false },
    ]);
  });

  test("a long wait is cut short by the signal", async () => {
    const ctx = new FakeCtx();
    setTimeout(() => ctx.controller.abort(), 20);
    const t = Date.now();
    await expect(fg([]).run({ commands: "wait 5000" }, ctx)).rejects.toBeInstanceOf(Cancelled);
    expect(Date.now() - t).toBeLessThan(1000);
  });

  test("a denied app in front gets no input", async () => {
    const ctx = new FakeCtx();
    ctx.host.front = { app: "1Password 7", bundle: "com.agilebits.onepassword7" };
    const r = await fg(["COM.AGILEBITS.ONEPASSWORD7"]).run({ commands: "click 1 1" }, ctx);
    expect(r).toMatchObject({ ok: false, line: 1, error: "1Password 7 is off limits; ask the person to do this step" });
    expect(ctx.host.sent).toEqual([]);
  });

  test("an app that comes forward mid-batch stops the batch there", async () => {
    const ctx = new FakeCtx();
    ctx.host.onSend = (_i, n) => {
      if (n === 3) ctx.host.front = { app: "Keychain Access" };
    };
    const r = await fg(["keychain access"]).run({ commands: "click 1 1\nkey enter" }, ctx);
    expect(r).toMatchObject({ ok: false, line: 2, ran: 1 });
    expect(ctx.host.sent).toHaveLength(3);
    expect(ctx.screenshots).toBe(1);
  });

  test("not knowing the front app sends nothing, and the model is told not to retry", async () => {
    const ctx = new FakeCtx();
    ctx.host.frontFails = true;
    const r = await fg([]).run({ commands: "key enter" }, ctx);
    expect(r).toMatchObject({ ok: false, line: 1 });
    expect((r as { error: string }).error).toBe(
      "the system could not tell which app is in front (helper gone), so nothing was sent. This is not something to retry: stop and tell the person",
    );
    expect(ctx.host.sent).toEqual([]);
  });

  test("type into a password field is refused", async () => {
    const ctx = new FakeCtx();
    ctx.host.focused = { role: "securetextfield", secure: true };
    const r = await fg([]).run({ commands: 'click 1 1\ntype "hunter2"' }, ctx);
    expect(r).toMatchObject({ ok: false, line: 2, ran: 1 });
    expect(String((r as { error: string }).error)).toContain("password field");
    expect(ctx.host.sent.some((i) => i.type === "text")).toBe(false);
    // The cheap query, once for the type line; no snapshot that would push the model's out.
    expect(ctx.host.focusedCalls).toBe(1);
    expect(ctx.host.snapCalls).toEqual([]);
  });

  test("type into a plain field goes through", async () => {
    const ctx = new FakeCtx();
    ctx.host.focused = { role: "textfield", secure: false };
    expect(await fg([]).run({ commands: 'type "x"' }, ctx)).toEqual({ ok: true, ran: 1, mode: "foreground" });
  });

  test("no input permission", async () => {
    const ctx = new FakeCtx();
    ctx.host.input = false;
    const r = await fg([]).run({ commands: "click 1 1" }, ctx);
    expect(r).toMatchObject({ ok: false });
    expect(ctx.host.sent).toEqual([]);
  });

  test("human timing takes a little time", async () => {
    const ctx = new FakeCtx();
    const tool = fg([], HUMAN);
    await tool.run({ commands: "move 0 0" }, ctx);
    const t = Date.now();
    await tool.run({ commands: "click 500 500" }, ctx);
    const ms = Date.now() - t;
    expect(ms).toBeGreaterThanOrEqual(120);
    expect(ms).toBeLessThan(600);
  });
});

// docs/livedesk.md#two-pointers: by default input goes to one app by pid, never through the real pointer.
describe("computer in the background", () => {
  const bg = () => {
    const ctx = new FakeCtx();
    ctx.host.targetedInput = true;
    return ctx;
  };
  const target = (ctx: FakeCtx) => [...new Set(ctx.host.sent.map((i) => i.target?.pid))];

  test("the default: every input of the batch goes to the app in front by its pid, and the run says background", async () => {
    const ctx = bg();
    const r = await computerTool([], FAST).run({ commands: 'click 500 500\ntype "hi"\nkey cmd+s\nscroll 500 500 0 300' }, ctx);
    expect(r).toMatchObject({ ok: true, ran: 4, mode: "background", app: "TextEdit" });
    expect(String((r as { check: string }).check)).toContain("sent to TextEdit alone");
    expect(target(ctx)).toEqual([300]);
    expect(ctx.modes).toEqual(["background"]);
    // Each pointer line asked which window is there; the type line asked TextEdit's own focus, not the system's.
    expect(ctx.host.windowAtCalls).toEqual([
      { x: 0.5, y: 0.5 },
      { x: 0.5, y: 0.5 },
    ]);
    expect(ctx.host.focusedInCalls).toEqual([300]);
    expect(ctx.host.focusedCalls).toBe(0);
    // The overlay still draws the assistant's pointer where it clicks.
    expect(ctx.shown[0]).toMatchObject({ phase: "start", kind: "click", at: { x: 0.5, y: 0.5 } });
  });

  test("app: named, found without bringing it forward, and kept as the target for the next call", async () => {
    const ctx = bg();
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    const tool = computerTool([], FAST, { target: {} });
    const r = await tool.run({ commands: "click 100 100", app: "Chrome" }, ctx);
    expect(r).toMatchObject({ ok: true, app: "Chrome", mode: "background" });
    // Chromium drops clicks posted to its web content: the model is told so.
    expect(String((r as { warning: string }).warning)).toContain("Chromium or Electron");
    expect(ctx.host.opened).toEqual(["Chrome"]);
    ctx.host.sent = [];
    await tool.run({ commands: "key enter" }, ctx);
    expect(target(ctx)).toEqual([400]);
    expect(ctx.host.opened).toEqual(["Chrome"]);
  });

  test("a click where another app's window is on top sends nothing", async () => {
    const ctx = bg();
    ctx.host.windowAtFn = (x) => (x < 0.5 ? { window: 1, pid: 300, app: "TextEdit" } : { window: 2, pid: 999, app: "Finder" });
    const r = await computerTool([], FAST).run({ commands: "click 100 100\nclick 900 100" }, ctx);
    expect(r).toMatchObject({ ok: false, line: 2, ran: 1, mode: "background" });
    expect(String((r as { error: string }).error)).toContain("TextEdit has no visible window at 900 100 (Finder's window is on top there)");
    expect(ctx.host.sent.every((i) => i.target?.pid === 300)).toBe(true);
    const drag = bg();
    drag.host.windowAtFn = (x) => (x < 0.5 ? { window: 1, pid: 300, app: "TextEdit" } : null);
    const d = await computerTool([], FAST).run({ commands: "drag 100 100 900 900" }, drag);
    expect(String((d as { error: string }).error)).toContain("no window is there");
    expect(drag.host.sent).toEqual([]);
  });

  test("a denied target gets nothing, named or opened", async () => {
    const ctx = bg();
    expect(await computerTool(["1password"], FAST).run({ commands: "key enter", app: "1Password" }, ctx)).toMatchObject({ ok: false, error: "1Password is off limits; ask the person to do this step" });
    // By bundle id: the name the model used is not on the list.
    expect(await computerTool(["com.1password.1password"], FAST).run({ commands: "key enter", app: "1Password" }, ctx)).toMatchObject({ ok: false, error: "1Password is off limits; ask the person to do this step" });
    ctx.host.front = { app: "Keychain Access", pid: 77 };
    expect(await computerTool(["keychain access"], FAST).run({ commands: "key enter" }, ctx)).toMatchObject({ ok: false });
    expect(ctx.host.sent).toEqual([]);
  });

  test("typing in the background into the target's password field is refused; a host that cannot ask fails closed", async () => {
    const ctx = bg();
    ctx.host.focused = { role: "securetextfield", secure: true };
    const r = await computerTool([], FAST).run({ commands: 'type "hunter2"' }, ctx);
    expect(String((r as { error: string }).error)).toContain("password field");
    expect(ctx.host.sent).toEqual([]);
    const blind = bg();
    blind.host.axFocusedIn = async () => {
      throw new AxError("UNSUPPORTED", "not on this system");
    };
    const b = await computerTool([], FAST).run({ commands: 'type "x"' }, blind);
    expect(String((b as { error: string }).error)).toContain("cannot be told here whether the focused field");
    expect(blind.host.sent).toEqual([]);
  });

  test("the real pointer: refused unless the person allowed it, then only on the model's ask", async () => {
    const ctx = bg();
    const r = await computerTool([], FAST).run({ commands: "click 1 1", foreground: true }, ctx);
    expect(String((r as { error: string }).error)).toContain("SPACE_LIVEDESK_FOREGROUND is off");
    expect(ctx.host.sent).toEqual([]);
    const allowed = computerTool([], FAST, { foreground: true });
    expect(await allowed.run({ commands: "click 1 1" }, ctx)).toMatchObject({ ok: true, mode: "background" });
    ctx.host.sent = [];
    expect(await allowed.run({ commands: "click 1 1", foreground: true }, ctx)).toMatchObject({ ok: true, mode: "foreground" });
    expect(ctx.host.sent.length).toBeGreaterThan(0);
    expect(ctx.host.sent.some((i) => i.target)).toBe(false);
    expect(ctx.modes).toEqual(["background", "foreground"]);
  });

  test("no background input here and no leave for the foreground: nothing is sent, the model is told why", async () => {
    const ctx = new FakeCtx();
    const r = await computerTool([], FAST).run({ commands: "click 1 1" }, ctx);
    expect(String((r as { error: string }).error)).toContain("cannot send input to one app in the background");
    expect(ctx.host.sent).toEqual([]);
    expect(ctx.modes).toEqual([]);
  });

  test("the app in front without a pid: the model is asked to name the app", async () => {
    const ctx = bg();
    ctx.host.front = { app: "TextEdit" };
    const r = await computerTool([], FAST).run({ commands: "key enter" }, ctx);
    expect(String((r as { error: string }).error)).toContain("name the app");
    expect(ctx.host.sent).toEqual([]);
  });

  test("cancelled mid-drag in the background: the release goes to the same app", async () => {
    const ctx = bg();
    ctx.host.onSend = (i) => {
      if (i.type === "pointer" && i.buttons === 1) ctx.controller.abort();
    };
    await expect(computerTool([], FAST).run({ commands: "drag 100 100 900 900" }, ctx)).rejects.toBeInstanceOf(Cancelled);
    const last = ctx.host.sent.at(-1);
    expect(last).toMatchObject({ type: "pointer", buttons: 0, target: { pid: 300 } });
  });

  // The first real voice session (2026-12-16): "go to the desktop" became key f11 posted to the Claude app's
  // pid, which did nothing and answered ok, and the model blamed "system permission limits".
  test("a system shortcut is refused before anything is sent, with the desk action that does it; never a permission", async () => {
    const run = async (commands: string) => {
      const ctx = bg();
      const r = (await computerTool([], FAST).run({ commands }, ctx)) as { ok: boolean; error: string; line: number; system?: string; desk?: string };
      expect(ctx.host.sent).toEqual([]);
      expect(ctx.host.windowAtCalls).toEqual([]);
      expect(ctx.modes).toEqual([]);
      return r;
    };
    const f11 = await run("key f11");
    expect(f11).toMatchObject({ ok: false, line: 1, system: "f11", desk: "show_desktop" });
    expect(f11.error).toContain("f11 is a system shortcut (Show Desktop): it cannot be sent to one app, so nothing was sent");
    expect(f11.error).toContain('Use desk with action "show_desktop"');
    expect(f11.error).toContain("unless a result says NO_PERMISSION");
    // The whole batch is checked first: the click on line 1 is not sent either.
    expect(await run("click 500 500\nkey cmd+tab")).toMatchObject({ ok: false, line: 2, system: "cmd+tab", desk: "activate" });
    const spotlight = await run("key cmd+space");
    expect(spotlight.desk).toBeUndefined();
    expect(spotlight.error).toContain("tell the person plainly that you cannot do this");
    expect(await run("key cmd+q")).toMatchObject({ desk: "quit" });
    for (const c of ["ctrl+up", "ctrl+left", "f3", "cmd+f3", "cmd+shift+4", "cmd+alt+esc", "ctrl+cmd+q"]) expect((await run(`key ${c}`)).system).toBe(c);
  });

  test("app shortcuts still go to the app; media and volume keys are not keys here", async () => {
    const ctx = bg();
    expect(await computerTool([], FAST).run({ commands: "key cmd+h\nkey cmd+m\nkey cmd+w\nkey ctrl+cmd+f\nkey cmd+shift+s\nkey f5" }, ctx)).toMatchObject({ ok: true, ran: 6 });
    for (const k of ["volumeup", "mute", "brightnessdown", "playpause", "missioncontrol"]) {
      const p = parseCommands(`key ${k}`);
      expect(p).toMatchObject({ ok: false, line: 1 });
      expect(p.ok ? "" : p.error).toContain("system key");
    }
  });

  test("the table matches exact modifiers only, in any order", () => {
    const chord = (src: string) => (parsedOk(`key ${src}`)[0] as { chords: Chord[] }).chords[0]!;
    expect(systemChord(chord("shift+cmd+3"))?.what).toBe("a system screenshot");
    expect(systemChord(chord("cmd+3"))).toBeUndefined();
    expect(systemChord(chord("ctrl+shift+up"))).toBeUndefined();
    expect(systemChord(chord("space"))).toBeUndefined();
    // Every entry can be written in the language, and is found by its own spelling.
    const name: Record<string, string> = { Meta: "cmd", Control: "ctrl", Alt: "alt", Shift: "shift" };
    const key = (code: string) => code.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Arrow/, "").replace("Escape", "esc").toLowerCase();
    for (const s of SYSTEM_CHORDS) expect(systemChord(chord([...s.mods.map((m) => name[m]), key(s.code)].join("+")))).toBe(s);
  });
});
