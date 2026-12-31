import { describe, expect, test } from "bun:test";
import { type AppWindow, AxError, Cancelled } from "../types.ts";
import { computerTool, HUMAN, MAX_PATH_POINTS, PATH, parseCommands, pathTrack, SYSTEM_CHORDS, systemChord, typedMatch, typedPeek, type Chord, type Timing } from "./computer.ts";
import { deskTool } from "./desk.ts";
import { FRONT_MAX } from "./front.ts";
import { type DeskTarget, openAppTool } from "./open.ts";
import { FakeCtx } from "./testing.ts";
import { uiTools } from "./ui.ts";

const FAST: Timing = { steps: 4, stepMs: 0, pressMs: 0, lineMs: 0, pathMs: 0 };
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
    // The error lists the names there are (a model sent page_down twice in the voice session of 2026-12-16).
    expect(bad("key cmd+foo").error).toContain("pagedown (page_down, pgdn)");
    expect(bad("wait 6000").error).toContain("at most 5000");
    // The 2026-12-16 session sent scroll 0 -9999 to reach the top: the error names the keys that do it.
    expect(bad("scroll 500 500 0 -9999").error).toContain("key home");
    expect(bad("wait -1").line).toBe(1);
    expect(bad("").error).toBe("no commands");
    expect(bad(Array(51).fill("wait 1").join("\n")).line).toBe(51);
  });
});

describe("key names", () => {
  test("aliases: page_down, PageDown, pgdn, page-up, return, esc, del, ArrowUp, Arrow_Down", () => {
    const keyOf = (line: string) => {
      const p = parseCommands(line);
      if (!p.ok) throw new Error(p.error);
      const l = p.lines[0] as { op: string; chords: Chord[] };
      return l.chords.map((c) => [...c.mods.map((m) => m.code), c.key.code].join("+")).join(" ");
    };
    expect(["key page_down", "key PageDown", "key pgdn", "key Page-Down", "key PAGE_DOWN"].map(keyOf)).toEqual(Array(5).fill("PageDown"));
    expect(["key page_up", "key pgup"].map(keyOf)).toEqual(["PageUp", "PageUp"]);
    expect(["key return", "key Enter", "key esc", "key Escape", "key del", "key ArrowUp", "key arrow_down", "key cmd+page_down"].map(keyOf)).toEqual(["Enter", "Enter", "Escape", "Escape", "Delete", "ArrowUp", "ArrowDown", "MetaLeft+PageDown"]);
    // One character is still that character's key.
    expect(["key -", "key a", "key A"].map(keyOf)).toEqual(["Minus", "KeyA", "ShiftLeft+KeyA"]);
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

  test("a path: two to 200 points on the grid, one stroke a line", () => {
    const [l] = parsedOk("path 100 100 200 150 300 100");
    expect(l).toMatchObject({ op: "path", points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.15 }, { x: 0.3, y: 0.1 }] });
    expect(parseCommands("path 100 100")).toMatchObject({ ok: false, error: expect.stringContaining("at least two points") });
    expect(parseCommands("path 100 100 200")).toMatchObject({ ok: false, error: expect.stringContaining("pairs") });
    expect(parseCommands("path 100 100 2000 100")).toMatchObject({ ok: false, error: expect.stringContaining("off the 0 to 1000 grid") });
    const many = Array.from({ length: MAX_PATH_POINTS + 1 }, (_, i) => `${i % 1000} 500`).join(" ");
    expect(parseCommands(`path ${many}`)).toMatchObject({ ok: false, error: expect.stringContaining(`at most ${MAX_PATH_POINTS} points`) });
    // A drawing of 20 strokes of 40 points is one call.
    const circle = (cx: number) => Array.from({ length: 40 }, (_, i) => `${Math.round(cx + 30 * Math.cos(i / 6))} ${Math.round(500 + 30 * Math.sin(i / 6))}`).join(" ");
    const drawing = Array.from({ length: 20 }, (_, i) => `path ${circle(100 + i * 40)}`).join("\n");
    expect(parseCommands(drawing)).toMatchObject({ ok: true, lines: expect.any(Array) });
  });

  test("a path's track: every point given, steps at most a few pixels apart, coarser past the time cap", () => {
    const pts = [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.1 }, { x: 0.2, y: 0.2 }];
    const t = pathTrack(pts, { w: 1000, h: 1000 }, 8);
    for (const p of pts) expect(t).toContainEqual(p);
    for (let i = 1; i < t.length; i++) expect(Math.hypot((t[i]!.x - t[i - 1]!.x) * 1000, (t[i]!.y - t[i - 1]!.y) * 1000)).toBeLessThanOrEqual(PATH.stepPx + 1e-6);
    expect(t.length).toBe(1 + Math.ceil(100 / PATH.stepPx) * 2);
    // A long stroke stays within the time cap: at most maxMs / stepMs moves.
    const long = pathTrack([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 1, y: 0 }], { w: 3456, h: 2234 }, 8);
    expect(long.length).toBeLessThanOrEqual(PATH.maxMs / 8);
    expect(long.at(-1)).toEqual({ x: 1, y: 0 });
    // Short steps still take a frame from one point given to the next: 17 ms at 4 ms a move is 5 moves.
    expect(pathTrack([{ x: 0.1, y: 0.1 }, { x: 0.101, y: 0.1 }], { w: 1000, h: 1000 }, 4)).toHaveLength(6);
  });

  test("a path holds the button from its first point to its last, through each point", async () => {
    const ctx = new FakeCtx();
    const r = await fg([]).run({ commands: "path 100 100 200 100 200 200\npath 500 500 600 600" }, ctx);
    expect(r).toMatchObject({ ok: true, ran: 2 });
    const s = ctx.host.sent.filter((i) => i.type === "pointer");
    const downs = s.filter((i, k) => i.buttons === 1 && (k === 0 || s[k - 1]!.buttons === 0));
    expect(downs.map((i) => [i.x, i.y])).toEqual([
      [0.1, 0.1],
      [0.5, 0.5],
    ]);
    const first = s.slice(s.indexOf(downs[0]!), s.findIndex((i, k) => k > s.indexOf(downs[0]!) && i.buttons === 0) + 1);
    expect(first.at(-1)).toEqual({ type: "pointer", x: 0.2, y: 0.2, buttons: 0 });
    expect(first.slice(0, -1).every((i) => i.buttons === 1)).toBe(true);
    expect(first).toContainEqual({ type: "pointer", x: 0.2, y: 0.1, buttons: 1 });
    expect(first.length).toBeGreaterThan(15);
    expect(ctx.shown.filter((a) => a.phase === "done").map((a) => [a.kind, a.label, a.at])).toEqual([
      ["drag", "drag", { x: 0.2, y: 0.2 }],
      ["drag", "drag", { x: 0.6, y: 0.6 }],
    ]);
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
    // The first point said which app (Rule A); each pointer line asked which window is there; the type line asked TextEdit's own focus, not the system's.
    expect(ctx.host.windowAtCalls).toEqual([
      { x: 0.5, y: 0.5 },
      { x: 0.5, y: 0.5 },
      { x: 0.5, y: 0.5 },
    ]);
    expect(ctx.host.focusedInCalls).toEqual([300]);
    expect(ctx.host.focusedCalls).toBe(0);
    // The overlay still draws the assistant's pointer where it clicks.
    expect(ctx.shown[0]).toMatchObject({ phase: "start", kind: "click", at: { x: 0.5, y: 0.5 } });
  });

  describe("the typing ladder (docs/livedesk.md#typing-text)", () => {
    type Call = { pid: number; text: string; how: string; road: string; clear?: boolean };
    /** A field that holds `field`; each how either lands (`lands`) or leaves it as it was. */
    const ladder = (ctx: FakeCtx, o: { field?: string; lands?: string[]; garble?: (t: string) => string; clearLeaves?: string } = {}) => {
      const calls: Call[] = [];
      let field = o.field ?? "";
      ctx.host.typeText = async (pid, a) => {
        calls.push({ pid, text: a.text, how: a.how, road: a.road, ...(a.clear ? { clear: true } : {}) });
        const before = field;
        if (a.clear) {
          if (o.clearLeaves !== undefined) return { how: a.how, road: a.road, role: "AXTextArea", ms: 3, before, after: o.clearLeaves, cleared: false };
          field = "";
        }
        if ((o.lands ?? ["paste"]).includes(a.how)) field += o.garble ? o.garble(a.text) : a.text;
        return { how: a.how, road: a.road, role: "AXTextArea", ms: 3, before, after: field, ...(a.clear ? { cleared: true } : {}), ...(a.how === "paste" ? { restored: true } : {}) };
      };
      return calls;
    };

    test("type goes by paste first and reads back; Chromium by the private road; nothing as events", async () => {
      const ctx = bg();
      ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
      const calls = ladder(ctx);
      const r = await computerTool([], FAST, { target: {} }).run({ commands: 'type "正在全面评估 Skydive"', app: "Chrome" }, ctx);
      expect(calls).toEqual([{ pid: 400, text: "正在全面评估 Skydive", how: "paste", road: "private" }]);
      expect(r).toMatchObject({ ok: true, typed: { wanted: "正在全面评估 Skydive", got: "正在全面评估 Skydive", match: true, how: "paste" } });
      expect(ctx.host.sent.filter((i) => i.type === "text")).toEqual([]);
    });

    test("a paste that did not land is followed by the next rung; one that landed wrong is never typed over", async () => {
      const ctx = bg();
      const calls = ladder(ctx, { lands: ["chunks"] });
      const r = await computerTool([], FAST).run({ commands: 'type "hello"' }, ctx);
      expect(calls.map((c) => `${c.how} ${c.road}`)).toEqual(["paste event", "chunks event"]);
      expect(r).toMatchObject({ typed: { match: true, how: "chunks" } });
      // The X session: the first character pushed to the end. The read-back says so, and how to fix it.
      const ctx2 = bg();
      const calls2 = ladder(ctx2, { garble: (t) => t.slice(1) + t[0] });
      const r2 = (await computerTool([], FAST).run({ commands: 'type "正在全面评估"' }, ctx2)) as { typed: Record<string, unknown> };
      expect(calls2.length).toBe(1);
      expect(r2.typed).toMatchObject({ wanted: "正在全面评估", got: "在全面评估正", match: false, fix: expect.stringContaining("never send or post") });
    });

    test("replace empties the field first, clear empties it alone; a clear that left text says so", async () => {
      const ctx = bg();
      const calls = ladder(ctx, { field: "今天正式发布" });
      const r = await computerTool([], FAST).run({ commands: 'replace "欢迎交流"' }, ctx);
      expect(calls).toEqual([{ pid: 300, text: "欢迎交流", how: "paste", road: "event", clear: true }]);
      expect(r).toMatchObject({ typed: { wanted: "欢迎交流", got: "欢迎交流", match: true } });
      const ctx2 = bg();
      ladder(ctx2, { field: "old", clearLeaves: "old" });
      const r2 = await computerTool([], FAST).run({ commands: "clear" }, ctx2);
      expect(r2).toMatchObject({ typed: { wanted: "", got: "old", match: false, cleared: false } });
      expect(parseCommands("clear x")).toMatchObject({ ok: false, error: expect.stringContaining("takes nothing") });
      expect(parseCommands('replace ""')).toMatchObject({ ok: false, error: expect.stringContaining("use clear") });
    });

    test("an empty editor that reads as a line end (Draft.js) matches the text alone; a mismatch is read again and traced short", async () => {
      expect(typedMatch("\n", "正在全面评估", "正在全面评估")).toBe(true);
      expect(typedMatch("\u00a0", "hi", "hi\n")).toBe(true);
      expect(typedMatch("abc\n", "def", "abcdef")).toBe(true);
      expect(typedMatch("hello ", "world", "hello world")).toBe(true);
      expect(typedMatch("", "ab", "ba")).toBe(false);
      // The Operator's rig run of 2026-12-16: before "\n", the page exact, the read-back said WRONG.
      const ctx = bg();
      ladder(ctx, { field: "\n" });
      ctx.host.typeText = (async (_pid: number, a: { text: string; how: "paste" | "chunks" | "ax"; road: "private" | "event" }) => ({ how: a.how, road: a.road, role: "AXTextArea", ms: 3, before: "\n", after: a.text })) as typeof ctx.host.typeText;
      const traced: unknown[] = [];
      (ctx as unknown as { typed: (t: unknown) => void }).typed = (t) => traced.push(t);
      const r = await computerTool([], FAST).run({ commands: 'type "正在全面评估"' }, ctx);
      expect(r).toMatchObject({ typed: { wanted: "正在全面评估", match: true } });
      expect(traced).toEqual([{ how: "paste", match: true, wanted: 6, got: 6, ms: 3 }]);
      // A field that shows the text only a moment later: read again, then right.
      const ctx2 = bg();
      ctx2.host.typeText = (async (_pid: number, a: { text: string; how: "paste" | "chunks" | "ax"; road: "private" | "event" }) => ({ how: a.how, road: a.road, role: "AXTextArea", ms: 3, before: "", after: a.text.slice(0, 2) })) as typeof ctx2.host.typeText;
      let reads = 0;
      (ctx2.host as unknown as { readFocused: () => Promise<unknown> }).readFocused = async () => ({ role: "AXTextArea", text: ++reads >= 2 ? "hello" : "he" });
      const r2 = await computerTool([], FAST).run({ commands: 'type "hello"' }, ctx2);
      expect(r2).toMatchObject({ typed: { got: "hello", match: true } });
      expect(reads).toBe(2);
      // Wrong for good: the trace gets its length, head and tail, never more than 80 characters.
      const long = "x".repeat(300);
      expect(typedPeek(long)).toEqual({ head: "x".repeat(40), tail: "x".repeat(40) });
      expect(typedPeek("short")).toEqual({ head: "short", tail: "" });
    });

    test("cmd+a, cmd+v, cmd+c, cmd+x to a Chromium app are refused before anything is sent, naming clear and replace", async () => {
      for (const k of ["cmd+a", "cmd+v", "cmd+c", "cmd+x"]) {
        const ctx = bg();
        ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
        const calls = ladder(ctx);
        const r = (await computerTool([], FAST, { target: {} }).run({ commands: `click 300 300 "Draft.js"\nkey ${k}\nreplace "new"`, app: "Chrome" }, ctx)) as Record<string, unknown>;
        expect(r).toMatchObject({ ok: false, line: 2, error: expect.stringContaining("replace") });
        expect(calls).toEqual([]);
        expect(ctx.host.clickCalls).toEqual([]);
      }
      // A native app takes them by pid: not refused.
      const ctx = bg();
      const r = await computerTool([], FAST).run({ commands: "key cmd+a" }, ctx);
      expect(r).toMatchObject({ ok: true });
    });

    test("a click on a label before a type goes to the text field nearest to it", async () => {
      const ctx = bg();
      ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
      ladder(ctx);
      ctx.host.found = { role: "statictext", name: "Draft.js", box: [0.25, 0.25, 0.125, 0.125], distance: 0 };
      const near: { x: number; y: number }[] = [];
      (ctx.host as unknown as { axEditableNear: (pid: number, x: number, y: number) => Promise<unknown> }).axEditableNear = async (_pid, x, y) => {
        near.push({ x, y });
        return { role: "textarea", box: [0.2, 0.375, 0.4, 0.125], distance: 12 };
      };
      const r = (await computerTool([], FAST, { target: {} }).run({ commands: 'click 300 300 "Draft.js"\nreplace "new"', app: "Chrome" }, ctx)) as Record<string, unknown>;
      // Looked for near the element the name found (its centre), not the model's point.
      expect(near).toEqual([{ x: 0.3125, y: 0.3125 }]);
      const ctx3 = bg();
      ctx3.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
      ladder(ctx3);
      ctx3.host.found = { role: "statictext", name: "What's happening?", box: [0.5, 0.5, 0.125, 0.125], distance: 30 };
      const near3: { x: number; y: number }[] = [];
      (ctx3.host as unknown as { axEditableNear: (pid: number, x: number, y: number) => Promise<unknown> }).axEditableNear = async (_pid, x, y) => {
        near3.push({ x, y });
        return { role: "textarea", box: [0.5, 0.5, 0.25, 0.25], distance: 0 };
      };
      await computerTool([], FAST, { target: {} }).run({ commands: 'click 300 250 "What\'s happening?"\ntype "x"', app: "Chrome" }, ctx3);
      expect(near3).toEqual([{ x: 0.5625, y: 0.5625 }]);
      // No element of that name near the point: the point as given, said with where one is (rule B), no field guessed near the point.
      const ctx4 = bg();
      ctx4.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
      const calls4 = ladder(ctx4);
      ctx4.host.found = new AxError("NOT_FOUND", "no element named \"What's happening?\" near there; the point is on group; one named so is elsewhere, at 593 400");
      let asked4 = 0;
      (ctx4.host as unknown as { axEditableNear: () => Promise<unknown> }).axEditableNear = async () => {
        asked4++;
        return { role: "textfield", name: "TR-INPUT", box: [0.25, 0.25, 0.125, 0.125], distance: 10 };
      };
      const r4 = await computerTool([], FAST, { target: {} }).run({ commands: 'click 300 200 "What\'s happening?"\ntype "x"', app: "Chrome" }, ctx4);
      expect(r4).toMatchObject({ ok: true, notes: [expect.stringContaining("one named so is at 593 400")] });
      expect(asked4).toBe(0);
      expect(ctx4.host.clickCalls[0]).toMatchObject({ x: 0.3, y: 0.2 });
      expect(calls4.length).toBeGreaterThan(0);
      // A field far from what was named (a match in the tab's title): clicked where the name is, no field guessed.
      const ctx5 = bg();
      ctx5.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
      ladder(ctx5);
      ctx5.host.found = { role: "statictext", name: "TR|draft35", box: [0.25, 0.25, 0.125, 0.125], distance: 0 };
      (ctx5.host as unknown as { axEditableNear: () => Promise<unknown> }).axEditableNear = async () => ({ role: "textarea", name: "TR-CE", box: [0.5, 0.5, 0.125, 0.125], distance: 150 });
      const r5 = await computerTool([], FAST, { target: {} }).run({ commands: 'click 300 300 "Draft"\ntype "x"', app: "Chrome" }, ctx5);
      expect(ctx5.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.3125, y: 0.3125 }]);
      expect(JSON.stringify(r5)).not.toContain("is not a text field");
      expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.4, y: 0.4375 }]);
      expect(r).toMatchObject({ ok: true, typed: { match: true } });
      expect(JSON.stringify(r)).toContain("is not a text field");
      // On the field already: clicked where it was.
      const ctx2 = bg();
      ctx2.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
      ladder(ctx2);
      ctx2.host.found = { role: "textarea", name: "", box: [0.25, 0.25, 0.125, 0.125], distance: 0 };
      let asked = 0;
      (ctx2.host as unknown as { axEditableNear: () => Promise<unknown> }).axEditableNear = async () => {
        asked++;
        return { role: "textarea", box: [0.5, 0.5, 0.1, 0.1], distance: 0 };
      };
      await computerTool([], FAST, { target: {} }).run({ commands: 'click 300 300 "editor"\ntype "x"', app: "Chrome" }, ctx2);
      expect(asked).toBe(0);
      expect(ctx2.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.3125, y: 0.3125 }]);
    });

    test("Enter stays a key between the typed parts; no field by accessibility falls back to events", async () => {
      const ctx = bg();
      const calls = ladder(ctx);
      await computerTool([], FAST).run({ commands: 'type "a\\nb"' }, ctx);
      expect(calls.map((c) => c.text)).toEqual(["a", "b"]);
      expect(ctx.host.sent.filter((i) => i.type === "key" && i.down).map((i) => (i as { code: string }).code)).toEqual(["Enter"]);
      const ctx2 = bg();
      ctx2.host.typeText = async () => {
        throw new AxError("NOT_FOUND", "no field of that app has the focus");
      };
      await computerTool([], FAST).run({ commands: 'type "hi"' }, ctx2);
      expect(ctx2.host.sent.filter((i) => i.type === "text")).toMatchObject([{ text: "hi" }]);
      // A Tab that leaves the readable fields: the rest still goes, and nothing claims to have been read back whole.
      const ctx3 = bg();
      ladder(ctx3);
      const reads = ctx3.host.typeText!;
      ctx3.host.typeText = async (pid, a) => {
        if (a.text !== "a") throw new AxError("NOT_FOUND", "no field of that app has the focus");
        return reads(pid, a);
      };
      const r3 = await computerTool([], FAST).run({ commands: 'type "a\\tb"' }, ctx3);
      expect(ctx3.host.sent.filter((i) => i.type === "text")).toMatchObject([{ text: "b" }]);
      expect(r3).not.toHaveProperty("typed");
      // A leading newline is one Enter, not two.
      const ctx4 = bg();
      ctx4.host.typeText = ctx2.host.typeText;
      await computerTool([], FAST).run({ commands: 'type "\\nfoo"' }, ctx4);
      expect(ctx4.host.sent.filter((i) => i.type === "key" && i.down).map((i) => (i as { code: string }).code)).toEqual(["Enter"]);
      expect(ctx4.host.sent.filter((i) => i.type === "text")).toMatchObject([{ text: "foo" }]);
    });
  });

  test("app: named, found without bringing it forward, and kept as the target for the next call", async () => {
    const ctx = bg();
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    const tool = computerTool([], FAST, { target: {} });
    const r = await tool.run({ commands: "click 100 100", app: "Chrome" }, ctx);
    // Chromium drops clicks posted to its web content: a click to it starts at the private rung.
    expect(r).toMatchObject({ ok: true, app: "Chrome", mode: "background", rung: "private" });
    expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.1, y: 0.1 }]);
    // Its window is at the point: nothing to open.
    expect(ctx.host.opened).toEqual([]);
    ctx.host.sent = [];
    await tool.run({ commands: "key enter" }, ctx);
    expect(target(ctx)).toEqual([400]);
    // Keys alone: the name finds it.
    await tool.run({ commands: "key enter", app: "Chrome" }, ctx);
    expect(ctx.host.opened).toEqual([]);
  });

  // Rule A (docs/livedesk.md#the-target): 2026-12-17, app "Whiteboard" (a page in the client) was "could not be found" twice.
  test("the window under the point says the app: an unknown or other name is a hint, said in the result; the Dock and the deny list are not targets", async () => {
    const ctx = bg();
    ctx.host.apps.push({ app: "Electron", bundle: "com.github.Electron", pid: 600, launched: false, windows: 1 });
    ctx.host.windowAtFn = () => ({ window: 6000, pid: 600, app: "Electron", bundle: "com.github.Electron", layer: 0, title: "AI Space" });
    const tool = computerTool([], FAST, { target: {} });
    const r = (await tool.run({ commands: "click 350 777\npath 400 400 450 450 500 400", app: "Whiteboard" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, app: "Electron", ran: 2 });
    expect(String(r.sentTo)).toContain('is on Electron\'s window "AI Space", so this went to Electron, not to "Whiteboard"');
    expect(String(r.sentTo)).toContain("a page inside a browser or inside AI Space is not an app");
    expect(ctx.host.opened).toEqual([]);
    expect(ctx.host.clickCalls.every((c) => c.pid === 600)).toBe(true);
    // Keys after it go to the app the point said.
    ctx.host.sent = [];
    await tool.run({ commands: "key d" }, ctx);
    expect(target(ctx)).toEqual([600]);
    // No ordinary window at the point (the Dock's bar): the name is used as before.
    const dock = bg();
    dock.host.windowAtFn = () => ({ window: 9, pid: 77, app: "Dock", layer: 20 });
    const d = (await computerTool([], FAST).run({ commands: "click 500 990", app: "Whiteboard" }, dock)) as Record<string, unknown>;
    expect(d).toMatchObject({ ok: false });
    expect(String(d.error)).toContain("Whiteboard could not be found");
    expect(String(d.error)).toContain("app is the program that owns the window");
    // A denied app's window under the point: refused, nothing sent.
    const deny = bg();
    deny.host.windowAtFn = () => ({ window: 5000, pid: 500, app: "1Password", layer: 0 });
    const n = (await computerTool(["1Password"], FAST).run({ commands: "click 500 500", app: "TextEdit" }, deny)) as Record<string, unknown>;
    expect(n).toMatchObject({ ok: false });
    expect(deny.host.clickCalls).toEqual([]);
    expect(deny.host.sent).toEqual([]);
  });

  // docs/livedesk.md#two-pointers: on 2026-12-16 a scroll with no app went to the person's own app in front.
  test("the request's target: the app activated for the request gets input without app, never the app in front; a new request starts over", async () => {
    const ctx = bg();
    ctx.request = 1;
    const target: DeskTarget = {};
    const computer = computerTool([], FAST, { target });
    const desk = deskTool([], target);
    // The person works in TextEdit (in front); the request named Chrome, and desk activate brought it up.
    expect(await desk.run({ action: "activate", app: "Chrome" }, ctx)).toMatchObject({ ok: true, app: "Chrome" });
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    const r = (await computer.run({ commands: "scroll 500 500 0 500" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, app: "Chrome" });
    expect(r.sentTo).toBeUndefined();
    expect(ctx.host.clickCalls.every((c) => c.pid === 400)).toBe(true);
    expect(ctx.host.sent.every((i) => i.target?.pid === 400)).toBe(true);
    // Keys go to the target by pid, also while it is behind.
    ctx.host.sent = [];
    expect(await computer.run({ commands: "key enter" }, ctx)).toMatchObject({ ok: true, app: "Chrome" });
    expect([...new Set(ctx.host.sent.map((i) => i.target?.pid))]).toEqual([400]);
    // Rule A: a point on TextEdit's window is TextEdit's, whatever the request named; the result says so, and it is the target from then on.
    ctx.host.windowAtFn = () => ({ window: 3000, pid: 300, app: "TextEdit" });
    const moved = (await computer.run({ commands: "click 500 500" }, ctx)) as Record<string, unknown>;
    expect(moved).toMatchObject({ ok: true, app: "TextEdit" });
    expect(String(moved.sentTo)).toContain("is on TextEdit's window, so this went to TextEdit, not to Chrome");
    ctx.host.sent = [];
    expect(await computer.run({ commands: "key enter" }, ctx)).toMatchObject({ ok: true, app: "TextEdit" });
    // A new request that names no app: the app in front, named in the result.
    ctx.request = 2;
    ctx.host.sent = [];
    const front = (await computer.run({ commands: "key enter" }, ctx)) as Record<string, unknown>;
    expect(front).toMatchObject({ ok: true, app: "TextEdit" });
    expect(String(front.sentTo)).toContain("to TextEdit, the app in front: no app was named in this request");
    expect([...new Set(ctx.host.sent.map((i) => i.target?.pid))]).toEqual([300]);
  });

  test("the request's target is set by open_app, ui_snapshot with app and computer with app; ui_snapshot without app reads it", async () => {
    const ctx = bg();
    ctx.request = 7;
    const target: DeskTarget = {};
    const computer = computerTool([], FAST, { target });
    const ui = uiTools([], { target });
    await openAppTool([], target).run({ name: "Chrome" }, ctx);
    expect(target.current).toMatchObject({ app: "Chrome", pid: 400 });
    // A snapshot without app reads the target, not the app in front.
    ctx.host.snap = { id: "s1", app: "Chrome", pid: 400, complete: true, refCount: 0, tree: { role: "AXWindow" } };
    const s = (await ui.snapshot.run({}, ctx)) as Record<string, unknown>;
    expect(ctx.host.snapCalls.at(-1)).toMatchObject({ app: "com.google.Chrome" });
    expect(String(s.app)).toContain("Chrome, the app this request is about");
    // A snapshot that names an app makes it the target.
    ctx.host.snap = { id: "s2", app: "TextEdit", pid: 300, complete: true, refCount: 0, tree: { role: "AXWindow" } };
    await ui.snapshot.run({ app: "TextEdit" }, ctx);
    expect(target.current).toMatchObject({ app: "TextEdit", pid: 300 });
    // computer with app does too, and a denied app never becomes it.
    await computer.run({ commands: "key enter", app: "Chrome" }, ctx);
    expect(target.current).toMatchObject({ app: "Chrome", pid: 400 });
    const denied = await computerTool(["1Password"], FAST, { target }).run({ commands: "key enter", app: "com.1password.1password" }, ctx);
    expect(denied).toMatchObject({ ok: false });
    expect(target.current).toMatchObject({ app: "Chrome", pid: 400 });
  });

  test("the accessibility rung: a native control pressed, no event sent, the rung and the element in the result", async () => {
    const ctx = bg();
    ctx.host.press = { role: "button", name: "Save", action: "press", hit: 'statictext "Save"' };
    const r = (await computerTool([], FAST).run({ commands: "click 500 200" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, ran: 1, mode: "background", app: "TextEdit", rung: "accessibility", clicks: [{ line: 1, rung: "accessibility", pressed: 'button "Save"', action: "press" }] });
    expect(String(r.check)).toContain('pressed button "Save" by accessibility (no event, no pointer moved)');
    // The tool climbs the roads itself (rule C): no road is handed back to the model.
    expect(String(r.check)).not.toContain("from:");
    expect(r.warning).toBeUndefined();
    expect(ctx.host.pressCalls).toEqual([{ pid: 300, x: 0.5, y: 0.2 }]);
    expect(ctx.host.clickCalls).toEqual([]);
    expect(ctx.host.sent).toEqual([]);
    expect(ctx.modes).toEqual(["background"]);
    expect(ctx.effects).toEqual([]);
    expect(ctx.shown.map((e) => [e.phase, e.kind, e.label])).toEqual([
      ["start", "click", "click"],
      ["done", "click", 'press button "Save"'],
    ]);
    expect(ctx.shown[1]).toMatchObject({ at: { x: 0.5, y: 0.2 } });
    expect(ctx.screenshots).toBe(1);
  });

  test("the event rung: nothing pressable at a native app's point, the click goes by pid; no accessibility, not even asked", async () => {
    const native = bg();
    const n = (await computerTool([], FAST).run({ commands: "click 500 200" }, native)) as Record<string, unknown>;
    expect(n).toMatchObject({ ok: true, rung: "event", clicks: [{ line: 1, rung: "event", why: expect.stringContaining("nothing there can be pressed") }] });
    expect(native.host.sent.filter((i) => i.type === "pointer" && i.buttons === 1)).toHaveLength(1);
    expect(native.host.sent.every((i) => i.target?.pid === 300)).toBe(true);
    expect(native.host.clickCalls).toEqual([]);
    expect(n.warning).toBeUndefined();
    expect(String(n.check)).toContain("sent to TextEdit alone as events");
    expect(String(n.check)).not.toContain("from:");
    const blind = bg();
    blind.host.ax = false;
    expect(await computerTool([], FAST).run({ commands: "click 500 200" }, blind)).toMatchObject({ ok: true, clicks: [{ rung: "event" }] });
    expect(blind.host.pressCalls).toEqual([]);
  });

  test("the private rung: a Chromium app starts there, not pressed, no event; with both later rungs off it falls back to events and warns", async () => {
    const ctx = bg();
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    const r = (await computerTool([], FAST).run({ commands: "click 500 200", app: "Chrome" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, rung: "private", clicks: [{ line: 1, rung: "private" }] });
    expect(String(r.check)).toContain("through the private route to Chrome alone (no pointer moved)");
    expect(String(r.check)).not.toContain("from:");
    expect(ctx.host.pressCalls).toEqual([]);
    expect(ctx.host.sent).toEqual([]);
    expect(r.warning).toBeUndefined();
    expect(ctx.shown.map((e) => [e.phase, e.label])).toEqual([
      ["start", "click"],
      ["done", "click"],
    ]);
    // Not on this macOS: the borrowed pointer clicks instead.
    const old = bg();
    old.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    old.host.clicked.private = new AxError("UNSUPPORTED", "the private input route is not on this macOS (missing SLEventPostToPid)");
    const o = (await computerTool([], FAST).run({ commands: "click 500 200", app: "Chrome" }, old)) as Record<string, unknown>;
    expect(o).toMatchObject({ rung: "borrow", clicks: [{ rung: "borrow", why: expect.stringContaining("missing SLEventPostToPid") }] });
    expect(old.host.clickCalls.map((c) => c.road)).toEqual(["private", "borrow"]);
    // Both off: refused with the reason, nothing sent (events by pid do not reach a Chromium page).
    const off = bg();
    off.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    const f = (await computerTool([], FAST, { ladder: { private: false, borrow: false } }).run({ commands: "click 500 200", app: "Chrome" }, off)) as Record<string, unknown>;
    expect(f).toMatchObject({ ok: false, line: 1, ran: 0 });
    expect(String(f.error)).toContain("SPACE_LIVEDESK_PRIVATE_INPUT=0");
    expect(String(f.error)).toContain("SPACE_LIVEDESK_BORROW_POINTER=0");
    expect(String(f.error)).toContain("nothing was sent");
    expect(off.host.clickCalls).toEqual([]);
    expect(off.host.sent).toEqual([]);
  });

  test("a Chromium app: double, right, drag and scroll go by the private rung; a hover is not sent; keys and text go by pid", async () => {
    const ctx = bg();
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    ctx.host.clicked.private = { rung: "private", focus: true, ms: 110 };
    const r = (await computerTool([], FAST).run({ commands: 'double 300 300\nright 300 300\ndrag 100 400 300 400\nscroll 100 500 0 600\nmove 400 400\ntype "hi"\nkey enter', app: "Chrome" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, ran: 7, clicks: [{ line: 1, op: "double", rung: "private", ms: 110 }, { line: 2, op: "right", rung: "private" }, { line: 3, op: "drag", rung: "private" }, { line: 4, op: "scroll", rung: "private" }] });
    expect(ctx.host.clickCalls.map((c) => c.input)).toEqual([
      { kind: "click", x: 0.3, y: 0.3, count: 2 },
      { kind: "click", x: 0.3, y: 0.3, button: "right" },
      { kind: "drag", x: 0.1, y: 0.4, x2: 0.3, y2: 0.4 },
      { kind: "scroll", x: 0.1, y: 0.5, dx: 0, dy: 600 },
    ]);
    // Nothing of the pointer by pid: only the text and the keys.
    expect(ctx.host.sent.map((i) => i.type)).toEqual(["text", "key", "key"]);
    expect(String((r.notes as string[])[0])).toContain("a hover does not reach Chrome's page in the background");
    expect(String(r.check)).toContain("double-clicked through the private route");
    expect(String(r.check)).toContain("scrolled through the private route");
    // A covered window stops the batch, nothing sent after.
    const cov = bg();
    cov.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    cov.host.clicked.private = new AxError("COVERED", "the app has no window at that point");
    const c = (await computerTool([], FAST).run({ commands: "scroll 100 500 0 600\nclick 1 1", app: "Chrome" }, cov)) as Record<string, unknown>;
    expect(c).toMatchObject({ ok: false, line: 1, ran: 0 });
    expect(String(c.error)).toContain("nothing was sent at 100 500");
    expect(cov.host.clickCalls).toHaveLength(1);
  });

  test("from private: a native app's scroll and text go by the private rung; from borrow, keys still go by pid", async () => {
    const ctx = bg();
    const r = (await computerTool([], FAST).run({ commands: 'scroll 100 100 0 -300\ntype "a\\nb"\nkey cmd+a', from: "private" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, ran: 3, rung: "private", clicks: [{ op: "scroll" }, { op: "type" }, { op: "key" }] });
    expect(ctx.host.clickCalls.map((c) => c.input)).toEqual([
      { kind: "scroll", x: 0.1, y: 0.1, dx: 0, dy: -300 },
      { kind: "keys", keys: [{ code: "", key: "a", mods: [] }, { code: "Enter", key: "Enter", mods: [] }, { code: "", key: "b", mods: [] }] },
      { kind: "keys", keys: [{ code: "KeyA", key: "a", mods: ["MetaLeft"] }] },
    ]);
    expect(ctx.host.sent).toEqual([]);
    expect(String(r.check)).not.toContain('from: "borrow"');
    const b = bg();
    const k = (await computerTool([], FAST).run({ commands: "key enter", from: "borrow" }, b)) as Record<string, unknown>;
    expect(k).toMatchObject({ ok: true, ran: 1 });
    expect(b.host.clickCalls).toEqual([]);
    expect(b.host.sent.map((i) => i.type)).toEqual(["key", "key"]);
  });

  test("web content in another app is located, not pressed: the click goes to the element's centre by the private rung", async () => {
    const ctx = bg();
    ctx.host.press = { role: "link", name: "Show 70 posts", action: "locate", web: true, box: [0.4, 0.2, 0.2, 0.04], hit: 'statictext "Show 70 posts"' };
    const r = (await computerTool([], FAST).run({ commands: "click 450 205" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, rung: "private", clicks: [{ line: 1, rung: "private", element: 'link "Show 70 posts"', why: expect.stringContaining("web content") }] });
    expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 300, x: 0.5, y: expect.closeTo(0.22, 5) }]);
    expect(String(r.check)).toContain('clicked on link "Show 70 posts" through the private route');
    expect(ctx.host.sent).toEqual([]);
    // A page's canvas or picture (the Whiteboard's one canvas, 2026-12-17): clicked where pointed, not in its middle.
    const canvas = bg();
    canvas.host.press = { role: "image", action: "locate", web: true, box: [0.13, 0.11, 0.74, 0.7] };
    await computerTool([], FAST).run({ commands: "click 376 777" }, canvas);
    expect(canvas.host.clickCalls).toEqual([{ road: "private", pid: 300, x: 0.376, y: 0.777 }]);
  });

  test("the borrow rung: from borrow skips the rest; a busy person or a covered window stops the batch with nothing clicked", async () => {
    const ctx = bg();
    const r = (await computerTool([], FAST).run({ commands: "click 500 200\nkey enter", from: "borrow" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, ran: 2, rung: "borrow", clicks: [{ line: 1, rung: "borrow" }] });
    expect(String(r.check)).toContain("with the person's pointer, borrowed while they were not using it and put back");
    // After borrowing there is no further rung to name.
    expect(String(r.check)).not.toContain("from:");
    expect(ctx.host.pressCalls).toEqual([]);
    expect(ctx.host.clickCalls.map((c) => c.road)).toEqual(["borrow"]);
    const moved = bg();
    moved.host.clicked.borrow = { rung: "borrow", restored: false };
    const m = (await computerTool([], FAST).run({ commands: "click 500 200", from: "borrow" }, moved)) as Record<string, unknown>;
    expect(String(m.check)).toContain("they moved it meanwhile, so it was left there");
    const busy = bg();
    busy.host.clicked.borrow = new AxError("BUSY", "the person is using the pointer or the keyboard right now, so it was not borrowed");
    const b = (await computerTool([], FAST).run({ commands: "click 500 200\nkey enter", from: "borrow" }, busy)) as Record<string, unknown>;
    expect(b).toMatchObject({ ok: false, line: 1, ran: 0 });
    expect(String(b.error)).toContain("the person is using the pointer");
    expect(String(b.error)).toContain("Only the person can free it");
    expect(busy.host.sent).toEqual([]);
    const covered = bg();
    covered.host.clicked.borrow = new AxError("COVERED", "the pointer was not borrowed: the app is not in front, and a click would bring it forward; desk activate it first");
    const c = (await computerTool([], FAST).run({ commands: "click 500 200", from: "borrow" }, covered)) as Record<string, unknown>;
    expect(String(c.error)).toContain("desk activate");
    expect(covered.host.sent).toEqual([]);
    // from private: the accessibility rung is skipped.
    const priv = bg();
    expect(await computerTool([], FAST).run({ commands: "click 500 200", from: "private" }, priv)).toMatchObject({ rung: "private" });
    expect(priv.host.pressCalls).toEqual([]);
    expect(await computerTool([], FAST).run({ commands: "click 500 200", from: "sideways" }, priv)).toMatchObject({ ok: false, error: '"from" is "private" or "borrow", not "sideways"' });
  });

  test("a click by name goes to the centre of the element of that name near the point; none near: the point as given, never refused (rule B)", async () => {
    const ctx = bg();
    ctx.host.press = { role: "link", name: "Show 70 posts", action: "press" };
    ctx.host.found = { role: "link", name: "Show 70 posts", box: [0.4, 0.2, 0.2, 0.04], distance: 12 };
    const r = (await computerTool([], FAST).run({ commands: 'click 470 175 "Show 70 posts"' }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, clicks: [{ line: 1, rung: "accessibility", element: 'link "Show 70 posts"' }] });
    expect(ctx.host.findCalls).toEqual([{ pid: 300, x: 0.47, y: 0.175, name: "Show 70 posts" }]);
    expect(ctx.host.pressCalls).toEqual([{ pid: 300, x: 0.5, y: expect.closeTo(0.22, 5) }]);
    expect(ctx.shown[0]).toMatchObject({ label: "click Show 70 posts" });
    // Nothing of that name near (2026-12-17: the Whiteboard's canvas toolbar, "画笔"): the point as given, the lines after it too, said in a note.
    const miss = bg();
    miss.host.found = new AxError("NOT_FOUND", 'no element named "画笔" near there; the point is on image; one named so is elsewhere, at 500 100');
    const m = (await computerTool([], FAST).run({ commands: 'click 300 300 "画笔"\npath 400 400 450 450 500 400' }, miss)) as Record<string, unknown>;
    expect(m).toMatchObject({ ok: true, ran: 2 });
    expect(String((m.notes as string[])[0])).toContain('no element named "画笔" at or near the point (it is on image, which has no names to check there), so the point was clicked as given; one named so is at 500 100');
    expect(miss.host.pressCalls).toEqual([{ pid: 300, x: 0.3, y: 0.3 }]);
    // One of that name farther than NAME_SNAP_PT: no retarget.
    const far = bg();
    far.host.found = { role: "button", name: "画笔", box: [0.48, 0.08, 0.04, 0.04], distance: 200 };
    const f = (await computerTool([], FAST).run({ commands: 'click 300 300 "画笔"' }, far)) as Record<string, unknown>;
    expect(f).toMatchObject({ ok: true, notes: [expect.stringContaining("one named so is at 500 100")] });
    expect(far.host.pressCalls).toEqual([{ pid: 300, x: 0.3, y: 0.3 }]);
    // One near whose centre is on no window of the app (Live Desk's own caption over the screen's edge): no retarget either.
    const off = bg();
    off.host.found = { role: "statictext", name: "画笔", box: [0.48, 0.87, 0.04, 0.04], distance: 60 };
    off.host.windowAtFn = (_x, y) => (y > 0.8 ? null : { window: 3000, pid: 300, app: "TextEdit" });
    const o = (await computerTool([], FAST).run({ commands: 'click 350 775 "画笔"' }, off)) as Record<string, unknown>;
    expect(o).toMatchObject({ ok: true, notes: [expect.stringContaining("is not on TextEdit's window where the screen shows it")] });
    expect(off.host.pressCalls).toEqual([{ pid: 300, x: 0.35, y: 0.775 }]);
    // The lookup failing otherwise is no refusal: the point as given, with a note.
    const slow = bg();
    slow.host.found = new AxError("TIMEOUT", "the accessibility call timed out");
    expect(await computerTool([], FAST).run({ commands: 'double 300 300 "Post"' }, slow)).toMatchObject({ ok: true, notes: [expect.stringContaining("could not be looked up")] });
  });

  test("the Operator's gate (__gate): a control named like the act is held, a text field or a label of that name is clicked", async () => {
    const gate = "Not run: a click on Post needs the person's yes";
    const button = bg();
    button.host.found = { role: "button", name: "Post", box: [0.6, 0.4, 0.05, 0.03], distance: 3 };
    expect(await computerTool([], FAST).run({ commands: 'click 643 433 "Post"', __gate: gate }, button)).toMatchObject({ ok: false, code: "NEEDS_YES", error: gate, ran: 0 });
    expect(button.host.pressCalls).toEqual([]);
    expect(button.host.sent).toEqual([]);
    const label = bg();
    label.host.found = { role: "statictext", name: "Post", box: [0.3, 0.3, 0.1, 0.03], distance: 3 };
    expect(await computerTool([], FAST).run({ commands: 'click 400 290 "Post"', __gate: gate }, label)).toMatchObject({ ok: true, notes: [expect.stringContaining("not held for a yes")] });
    // Nothing found to tell what it is: held.
    const unknown = bg();
    unknown.host.found = new AxError("TIMEOUT", "the accessibility call timed out");
    expect(await computerTool([], FAST).run({ commands: 'click 400 290 "Post"', __gate: gate }, unknown)).toMatchObject({ ok: false, code: "NEEDS_YES" });
    // A name that is not the act is never held.
    const show = bg();
    show.host.found = { role: "button", name: "Show 175 posts", box: [0.4, 0.2, 0.2, 0.04], distance: 3 };
    expect(await computerTool([], FAST).run({ commands: 'click 463 287 "Show 175 posts"', __gate: gate }, show)).toMatchObject({ ok: true });
  });

  test("click lines with a name parse; a bad name is a parse error", () => {
    expect(parseCommands('click 470 175 "Show 70 posts"\nright 1 2 "a \\"b\\""\ndouble 3 4')).toMatchObject({
      ok: true,
      lines: [
        { op: "click", at: { x: 0.47, y: 0.175 }, name: "Show 70 posts" },
        { op: "right", name: 'a "b"' },
        { op: "double", at: { x: 0.003, y: 0.004 } },
      ],
    });
    expect((parseCommands("double 3 4") as { lines: object[] }).lines[0]).not.toHaveProperty("name");
    expect(parseCommands('click 1 2 "unclosed')).toMatchObject({ ok: false, error: expect.stringContaining("the name must be a JSON string") });
    expect(parseCommands('click 1 2 ""')).toMatchObject({ ok: false, error: "click: the name is empty" });
    expect(parseCommands('click 1 "x"')).toMatchObject({ ok: false, error: "click: expected 2 numbers, got 1" });
    expect(parseCommands('move 1 2 "x"')).toMatchObject({ ok: false });
  });

  test("a native app's drag and path start on the private rung, then borrow; with both off they go as events; its other lines as before", async () => {
    const ctx = bg();
    const r = (await computerTool([], FAST).run({ commands: "drag 100 100 200 200\npath 100 100 200 100 200 200\nscroll 100 100 0 300" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, ran: 3, clicks: [{ line: 1, op: "drag", rung: "private" }, { line: 2, op: "path", rung: "private" }] });
    expect(ctx.host.clickCalls.map((c) => c.road)).toEqual(["private", "private"]);
    // The scroll went as events by pid, as before.
    expect(ctx.host.sent.some((i) => i.type === "wheel")).toBe(true);
    // The whole stroke, not cut to Chrome's time.
    const p = ctx.host.clickCalls[1]?.input as { points: unknown[] };
    expect(p.points.length).toBeGreaterThan(15);
    const off = bg();
    const o = (await computerTool([], FAST, { ladder: { private: false, borrow: false } }).run({ commands: "path 100 100 200 100 200 200" }, off)) as Record<string, unknown>;
    expect(o).toMatchObject({ ok: true, ran: 1, rung: "event" });
    expect(off.host.clickCalls).toEqual([]);
    expect(off.host.sent.filter((i) => i.type === "pointer" && i.buttons === 1).length).toBeGreaterThan(15);
    // Private refused (not on this system): the borrowed pointer.
    const b = bg();
    b.host.clicked.private = new AxError("UNSUPPORTED", "not on this macOS");
    expect(await computerTool([], FAST).run({ commands: "drag 100 100 200 200" }, b)).toMatchObject({ ok: true, clicks: [{ line: 1, op: "drag", rung: "borrow" }] });
  });

  test("a Chromium page's stroke by the private rung fits the time Chrome holds a drag; from borrow it does not need to", async () => {
    const ctx = bg();
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    const long = "path " + Array.from({ length: 40 }, (_, i) => `${100 + i * 20} ${i % 2 ? 300 : 700}`).join(" ");
    await computerTool([], HUMAN).run({ commands: long, app: "Chrome" }, ctx);
    const p = ctx.host.clickCalls[0]?.input as { points: unknown[]; stepMs: number };
    expect(p.points.length * p.stepMs).toBeLessThanOrEqual(PATH.chromiumMs + 5);
    // Wider-spaced moves for a stroke of few points (the client of 2026-12-17: 75 moves at 4 ms took 450 ms to post).
    const c = bg();
    c.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    await computerTool([], HUMAN).run({ commands: "path 100 100 500 100 500 500 100 500 100 100", app: "Chrome" }, c);
    const r = c.host.clickCalls[0]?.input as { points: unknown[]; stepMs: number };
    expect(r.stepMs).toBe(PATH.chromiumStepMs);
    expect(r.points.length * r.stepMs).toBeLessThanOrEqual(PATH.chromiumMs + PATH.chromiumStepMs);
    const b = bg();
    b.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    await computerTool([], HUMAN).run({ commands: long, app: "Chrome", from: "borrow" }, b);
    const q = b.host.clickCalls[0]?.input as { points: unknown[]; stepMs: number };
    expect(q.points.length * q.stepMs).toBeGreaterThan(PATH.chromiumMs);
  });

  test("a path to a Chromium app goes by the private rung as one stroke; every point must land on its window", async () => {
    const ctx = bg();
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome" });
    const r = (await computerTool([], FAST).run({ commands: "path 100 400 200 400 200 500\npath 600 600 700 700", app: "Chrome" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, ran: 2, clicks: [{ line: 1, op: "path", rung: "private" }, { line: 2, op: "path", rung: "private" }] });
    expect(String(r.check)).toContain("drew through the private route");
    const c = ctx.host.clickCalls[0]?.input as { kind: string; x: number; y: number; points: { x: number; y: number }[] };
    expect(c).toMatchObject({ kind: "path", x: 0.1, y: 0.4 });
    expect(c.points[0]).toEqual({ x: 0.1, y: 0.4 });
    expect(c.points).toContainEqual({ x: 0.2, y: 0.4 });
    expect(c.points.at(-1)).toEqual({ x: 0.2, y: 0.5 });
    expect(ctx.host.sent).toEqual([]);
    // Every point asked once (the first twice: it said which app).
    expect(ctx.host.windowAtCalls).toEqual([
      { x: 0.1, y: 0.4 },
      { x: 0.1, y: 0.4 },
      { x: 0.2, y: 0.4 },
      { x: 0.2, y: 0.5 },
      { x: 0.6, y: 0.6 },
      { x: 0.7, y: 0.7 },
    ]);
    // A middle point on another app's window: nothing sent.
    const cov = bg();
    cov.host.windowAtFn = (x, y) => (x === 0.2 && y === 0.4 ? { window: 2, pid: 999, app: "Finder" } : { window: 4000, pid: 400, app: "Chrome" });
    const n = (await computerTool([], FAST).run({ commands: "path 100 400 200 400 200 500", app: "Chrome" }, cov)) as Record<string, unknown>;
    expect(n).toMatchObject({ ok: false, line: 1, ran: 0 });
    expect(String(n.error)).toContain("a path");
    expect(String(n.error)).toContain("Finder's window is on top there");
    expect(cov.host.clickCalls).toEqual([]);
  });

  test("pressed and posted in one batch; double, right, drag never go by accessibility; a text field is focused; a drag starts private", async () => {
    const ctx = bg();
    ctx.host.press = (_pid, x) => {
      if (x < 0.5) return { role: "textfield", name: "Search", action: "focus" };
      throw new AxError("NOT_FOUND", "nothing there can be pressed by accessibility: the point is on group \"Canvas\"");
    };
    const r = (await computerTool([], FAST).run({ commands: 'click 100 100\ntype "cats\\n"\nclick 900 900\ndouble 100 100\nright 100 100\ndrag 100 100 200 200' }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, ran: 6, rung: "private", clicks: [{ line: 1, rung: "accessibility", action: "focus", pressed: 'textfield "Search"' }, { line: 3, rung: "event" }, { line: 6, op: "drag", rung: "private" }] });
    expect(String(r.check)).toContain('focused textfield "Search" by accessibility');
    expect(String(r.check)).toContain("the rest was sent to TextEdit alone as events");
    expect(ctx.host.pressCalls.map((c) => c.x)).toEqual([0.1, 0.9]);
    // The first press of a button is the posted click at 900 900: the first click went by accessibility,
    // and the glide to it starts from there (the assistant's pointer was left where it pressed).
    expect(ctx.host.sent.find((i) => i.type === "pointer" && i.buttons === 1)).toMatchObject({ x: 0.9, y: 0.9 });
    expect(ctx.host.sent.find((i) => i.type === "pointer")).toMatchObject({ x: 0.2, y: 0.2 });
  });

  test("a disabled control, or an app that does not answer the press, ends the batch with no click sent", async () => {
    const ctx = bg();
    ctx.host.press = new AxError("FAILED", 'the button "Send" there is disabled: nothing was pressed');
    const r = (await computerTool([], FAST).run({ commands: "click 500 500\nkey enter" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: false, line: 1, ran: 0 });
    expect(String(r.error)).toContain("disabled");
    expect(String(r.error)).toContain("permission problem unless a result says NO_PERMISSION");
    expect(ctx.host.sent).toEqual([]);
    const slow = bg();
    slow.host.press = new AxError("TIMEOUT", "the app did not answer in time");
    const t = (await computerTool([], FAST).run({ commands: "click 500 500" }, slow)) as Record<string, unknown>;
    expect(String(t.error)).toContain("it may still have happened, so no click was sent");
    expect(slow.host.sent).toEqual([]);
    // Cut off while pressing: Cancelled, as anywhere else.
    const cut = bg();
    cut.host.press = () => {
      cut.controller.abort();
      throw new Cancelled();
    };
    await expect(computerTool([], FAST).run({ commands: "click 500 500" }, cut)).rejects.toBeInstanceOf(Cancelled);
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
    await expect(computerTool([], FAST, { ladder: { private: false, borrow: false } }).run({ commands: "drag 100 100 900 900" }, ctx)).rejects.toBeInstanceOf(Cancelled);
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

// docs/livedesk.md#windows-as-targets: a window not in front is acted on by accessibility, never raised.
describe("computer in a window not in front", () => {
  const OFF: AppWindow = { id: 4001, title: "LD|b0", frame: [0.2, 0.1, 0.5, 0.5], onScreen: false, shown: 0, ax: true };
  const covered = () => {
    const ctx = new FakeCtx();
    ctx.host.targetedInput = true;
    ctx.host.windows[400] = [{ id: 4000, title: "Inbox", frame: [0, 0, 1, 1], onScreen: true, shown: 1, ax: true, main: true }, OFF];
    ctx.windowGrid = 4001;
    ctx.request = 1;
    return ctx;
  };

  test("a named double click is pressed twice by accessibility in that window, on its own grid; the tree changed proves it", async () => {
    const ctx = covered();
    ctx.host.pressIn = { role: "button", name: "LD-BRAVO", action: "press", web: true, count: 2, tree: true };
    const r = (await computerTool([], FAST).run({ commands: 'double 500 500 "LD-BRAVO"', app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, ran: 1, rung: "accessibility (covered)", changed: true, clicks: [{ line: 1, op: "double", rung: "accessibility (covered)", tree: true }] });
    expect(ctx.host.pressInCalls).toEqual([{ pid: 400, window: 4001, x: 0.5, y: 0.5, name: "LD-BRAVO", count: 2 }]);
    expect(String(r.check)).toContain("tree changed");
    // Nothing went by events or the private route, and nothing was raised.
    expect(ctx.host.sent).toEqual([]);
    expect(ctx.host.clickCalls).toEqual([]);
    expect(ctx.host.deskCalls).toEqual([]);
  });

  test("a tree that did not change says so and is no proof", async () => {
    const ctx = covered();
    ctx.host.pressIn = { role: "button", name: "LD-BRAVO", action: "press", tree: false };
    const r = (await computerTool([], FAST).run({ commands: 'click 500 500 "LD-BRAVO"', app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(r.changed).toBeUndefined();
    expect(String(r.check)).toContain("did not change");
  });

  test("with the brief front off, a scroll accessibility cannot do is queued once to that window by the private route; a second in the same request sends nothing", async () => {
    const ctx = covered();
    ctx.host.scrollIn = new AxError("UNSUPPORTED", "that region cannot be scrolled by accessibility while its window is not in front: nothing beyond. Scrolling it needs the window in front (ask the person to show it).");
    // One tool for the session, as Live Desk makes it: it remembers what it queued.
    const tool = computerTool([], FAST, { briefFront: false });
    const r = (await tool.run({ commands: "scroll 500 500 0 300", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, queued: true });
    expect(String(r.check)).toContain("QUEUED");
    expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.45, y: 0.35, input: { kind: "scroll", x: 0.45, y: 0.35, dx: 0, dy: 300 } }]);
    expect(ctx.host.inputWindows).toEqual([4001]);
    const again = (await tool.run({ commands: "scroll 500 700 0 300", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(again).toMatchObject({ ok: true, queued: true });
    expect(String(again.check)).toContain("already queued");
    expect(ctx.host.clickCalls).toHaveLength(1);
    // A new request may queue again.
    ctx.request = 2;
    await tool.run({ commands: "scroll 500 700 0 300", app: "Chrome", window: "LD|" }, ctx);
    expect(ctx.host.clickCalls).toHaveLength(2);
  });

  test("with the brief front off, a native app's region that cannot scroll stops with the true reason; nothing else is tried", async () => {
    const ctx = covered();
    ctx.host.windows[300] = [{ id: 3001, title: "Notes 2", frame: [0, 0, 0.5, 0.5], onScreen: false, shown: 0, ax: true }];
    ctx.windowGrid = 3001;
    ctx.host.scrollIn = new AxError("UNSUPPORTED", "that region cannot be scrolled by accessibility while its window is not in front: nothing beyond. Scrolling it needs the window in front (ask the person to show it).");
    const r = (await computerTool([], FAST, { briefFront: false }).run({ commands: "scroll 500 500 0 300", app: "TextEdit", window: "Notes 2" }, ctx)) as Record<string, unknown>;
    expect(JSON.stringify(r)).toContain("cannot be scrolled by accessibility");
    expect(JSON.stringify(r)).toContain("needs the window in front");
    expect(ctx.host.clickCalls).toEqual([]);
  });

  test("with the brief front off, text is set into the focused field by accessibility; Enter, keys and drags are refused with the reason", async () => {
    const ctx = covered();
    const r = (await computerTool([], FAST, { briefFront: false }).run({ commands: 'type "hello"', app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, rung: "accessibility (covered)", changed: true });
    expect(ctx.host.typeInCalls).toEqual([{ pid: 400, window: 4001, text: "hello" }]);
    for (const [commands, why] of [
      ['type "hi\\n"', "Enter and Tab are keys"],
      ["key pagedown", "keys reach only the app's window in front"],
      ["key cmd+a", "send clear"],
      ["drag 100 100 600 600", "reach only what is on top"],
      ["path 100 100 600 600 300 300", "reach only what is on top"],
    ] as const) {
      const n = (await computerTool([], FAST, { briefFront: false }).run({ commands, app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
      expect(JSON.stringify(n)).toContain(why);
    }
    expect(ctx.host.sent).toEqual([]);
    expect(ctx.host.deskCalls).toEqual([]);
    expect(ctx.host.frontCalls).toEqual([]);
  });

  test("what the covered road can do never brings the window forward; text for a page behind does", async () => {
    const ctx = covered();
    await computerTool([], FAST).run({ commands: 'click 500 500 "LD-BRAVO"', app: "Chrome", window: "LD|" }, ctx);
    expect(ctx.host.pressInCalls).toHaveLength(1);
    expect(ctx.host.frontCalls).toEqual([]);
    // Measured 2026-12-16: a page behind other windows has no focused field to take text, by any way of typing.
    await computerTool([], FAST).run({ commands: 'type "hello"', app: "Chrome", window: "LD|" }, ctx);
    expect(ctx.host.typeInCalls).toHaveLength(0);
    expect(ctx.host.frontCalls).toHaveLength(1);
  });

  test("a window name that matches none lists the app's windows", async () => {
    const ctx = covered();
    const r = (await computerTool([], FAST).run({ commands: 'click 500 500 "A"', app: "Chrome", window: "nope" }, ctx)) as Record<string, unknown>;
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("Inbox");
    expect(ctx.host.pressInCalls).toEqual([]);
  });
});

// docs/livedesk.md#brief-front: what the covered road cannot do brings the window forward for a moment.
describe("the brief front", () => {
  const OFF: AppWindow = { id: 4001, title: "LD|b0", frame: [0.2, 0.1, 0.5, 0.5], onScreen: false, shown: 0, ax: true };
  const covered = () => {
    const ctx = new FakeCtx();
    ctx.host.targetedInput = true;
    ctx.host.windows[400] = [{ id: 4000, title: "Inbox", frame: [0, 0, 1, 1], onScreen: true, shown: 1, ax: true, main: true }, OFF];
    ctx.windowGrid = 4001;
    ctx.request = 1;
    return ctx;
  };
  const keyEvents = (ctx: FakeCtx) => ctx.host.sent.filter((i) => i.type === "key");

  test("type then key enter in a page: the window forward once for both, then the person's app back", async () => {
    const ctx = covered();
    const r = (await computerTool([], FAST).run({ commands: 'type "hello"\nkey enter', app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(ctx.host.typeInCalls).toEqual([]);
    expect(ctx.host.frontCalls).toHaveLength(1);
    expect(ctx.host.frontCalls[0]).toMatchObject({ pid: 400, window: 4001, points: [] });
    expect(ctx.host.sent.filter((i) => i.type === "text")).toMatchObject([{ text: "hello", target: { pid: 400 } }]);
    // Enter went by pid while the window was in front, down and up.
    expect(keyEvents(ctx).map((i) => (i.type === "key" ? [i.code, i.down, i.target?.pid] : []))).toEqual([["Enter", true, 400], ["Enter", false, 400]]);
    expect(ctx.host.frontEnds).toEqual(["f1"]);
    expect(r).toMatchObject({ ok: true, ran: 2, rung: "brief front", front: { frontMs: 400, raiseMs: 120, restored: true } });
    expect(String(r.check)).toContain("brought it in front for 0.4 s, then put TextEdit back in front");
    expect(ctx.fronts).toEqual([expect.objectContaining({ app: "Chrome", window: 4001, frontMs: 400, restored: true, desktop: false })]);
    expect(ctx.host.deskCalls).toEqual([]);
  });

  test("a page's scroll accessibility cannot do goes by the private rung at the screen's point while it is in front, not queued", async () => {
    const ctx = covered();
    ctx.host.scrollIn = new AxError("UNSUPPORTED", "that region cannot be scrolled by accessibility while its window is not in front: nothing beyond.");
    const r = (await computerTool([], FAST).run({ commands: "scroll 500 500 0 300\nscroll 500 500 0 300", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(r.queued).toBeUndefined();
    // The window's grid point 500 500 is the screen's 0.45 0.35; both lines in one bring-forward.
    expect(ctx.host.frontCalls).toEqual([{ pid: 400, window: 4001, points: [{ x: 0.45, y: 0.35 }, { x: 0.45, y: 0.35 }], waitMs: 5000 }]);
    expect(ctx.host.clickCalls).toEqual([
      { road: "private", pid: 400, x: 0.45, y: 0.35, input: { kind: "scroll", x: 0.45, y: 0.35, dx: 0, dy: 300 } },
      { road: "private", pid: 400, x: 0.45, y: 0.35, input: { kind: "scroll", x: 0.45, y: 0.35, dx: 0, dy: 300 } },
    ]);
    // Only the first tried accessibility: the second went straight by the ladder.
    expect(ctx.host.scrollInCalls).toHaveLength(1);
    expect(r).toMatchObject({ rung: "brief front", clicks: [{ line: 1, op: "scroll", rung: "private", front: true }, { line: 2, op: "scroll", rung: "private", front: true }] });
    expect(ctx.host.frontEnds).toEqual(["f1"]);
  });

  test("a click with nothing of that name in the window's tree is a pointer click with the window in front", async () => {
    const ctx = covered();
    ctx.host.pressIn = new AxError("NOT_FOUND", "nothing named Canvas in that window");
    await computerTool([], FAST).run({ commands: "click 500 500", app: "Chrome", window: "LD|" }, ctx);
    expect(ctx.host.frontCalls).toHaveLength(1);
    expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.45, y: 0.35 }]);
  });

  test("a click a later line types after goes in front with the typing, not as a covered press (the rig of 2026-12-16)", async () => {
    const ctx = covered();
    ctx.host.found = { role: "textarea", name: "Editor", box: [0.4, 0.3, 0.1, 0.1] } as never;
    const r = (await computerTool([], FAST).run({ commands: 'click 500 500 "Editor"\ntype "hello"', app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(ctx.host.pressInCalls).toEqual([]);
    expect(ctx.host.frontCalls).toHaveLength(1);
    expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.45, y: 0.35 }]);
    expect(ctx.host.sent.filter((i) => i.type === "text")).toMatchObject([{ text: "hello", target: { pid: 400 } }]);
    expect(r).toMatchObject({ ok: true, ran: 2, rung: "brief front" });
    // A click alone still goes by accessibility, covered.
    const c2 = covered();
    await computerTool([], FAST).run({ commands: 'click 500 500 "Editor"', app: "Chrome", window: "LD|" }, c2);
    expect(c2.host.pressInCalls).toHaveLength(1);
    expect(c2.host.frontCalls).toEqual([]);
  });

  test("right after the window was raised, a name lookup that finds no window yet is tried again", async () => {
    const ctx = covered();
    let n = 0;
    ctx.host.found = () => {
      if (++n < 3) throw new AxError("NOT_FOUND", "the app has no window open to look in");
      return { role: "textarea", name: "Editor", box: [0.4, 0.3, 0.1, 0.1] } as never;
    };
    const r = (await computerTool([], FAST).run({ commands: 'click 500 500 "Editor"\ntype "hello"', app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(n).toBe(3);
    expect(r).toMatchObject({ ok: true, ran: 2 });
    expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.45, y: 0.35 }]);
  });

  test("right after the window was raised, a point the old front window still shows on top is looked at again", async () => {
    const ctx = covered();
    ctx.host.frontBegun = { token: "f2", raiseMs: 300, how: "LaunchServices", waitedMs: 0, prev: "AI Space", prevPid: 77, desktop: true };
    const real = ctx.host.windowAt.bind(ctx.host);
    let n = 0;
    ctx.host.windowAt = async (x: number, y: number) => (ctx.host.held && ++n < 3 ? { window: 9, pid: 77, app: "AI Space" } : real(x, y));
    const r = (await computerTool([], FAST).run({ commands: 'click 500 500\ntype "hello"', app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(n).toBeGreaterThanOrEqual(3);
    expect(r).toMatchObject({ ok: true, ran: 2 });
    expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.45, y: 0.35 }]);
  });

  test("a busy person: nothing is raised or sent, and the model is told to try later", async () => {
    const ctx = covered();
    ctx.host.frontBegun = new AxError("BUSY", "the person is using the pointer or the keyboard right now and did not stop for 5.0 s, so nothing was brought forward");
    const r = (await computerTool([], FAST).run({ commands: "key enter", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("never brought forward while they type");
    expect(ctx.host.sent).toEqual([]);
    expect(ctx.host.frontEnds).toEqual([]);
  });

  test("when it was not put back, the result says so, for the model to tell the person", async () => {
    const ctx = covered();
    ctx.host.frontBack = { restored: false, frontMs: 700, raiseMs: 100, backMs: 0, heldMs: 700, why: "the person used the keyboard or the mouse while the window was in front, so it was left as they have it" };
    const r = (await computerTool([], FAST).run({ commands: "key enter", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(String(r.check)).toContain("NOT put back");
    expect(r).toMatchObject({ front: { restored: false } });
  });

  test("a window on another desktop: the result says the desktops were switched, and for how long", async () => {
    const ctx = covered();
    ctx.host.frontBegun = { token: "f2", raiseMs: 900, how: "LaunchServices", waitedMs: 0, prev: "Claude", prevPid: 77, desktop: true };
    ctx.host.frontBack = { restored: true, frontMs: 1500, raiseMs: 900, backMs: 800, heldMs: 700 };
    const r = (await computerTool([], FAST).run({ commands: "key enter", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(String(r.check)).toContain("switched to its desktop and back (2.4 s in all, 1.5 s with it in front), then put Claude back in front");
    expect(r).toMatchObject({ front: { desktop: "switched to its desktop and back" } });
  });

  test("cancelled while in front: what was in front is put back all the same", async () => {
    const ctx = covered();
    ctx.host.onSend = () => ctx.controller.abort();
    await expect(computerTool([], FAST).run({ commands: "key enter\nkey tab", app: "Chrome", window: "LD|" }, ctx)).rejects.toThrow();
    expect(ctx.host.frontEnds).toEqual(["f1"]);
  });

  test("at most FRONT_MAX brief fronts in one request; a new request may again", async () => {
    const ctx = covered();
    const tool = computerTool([], FAST);
    for (let i = 0; i < FRONT_MAX; i++) expect(((await tool.run({ commands: "key enter", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>).ok).toBe(true);
    const r = (await tool.run({ commands: "key enter", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain(`brought forward ${FRONT_MAX} times for this task already`);
    expect(ctx.host.frontCalls).toHaveLength(FRONT_MAX);
    ctx.request = 2;
    expect(((await tool.run({ commands: "key enter", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>).ok).toBe(true);
  });

  test("off (SPACE_LIVEDESK_BRIEF_FRONT=0): keys are refused with the reason, nothing raised", async () => {
    const ctx = covered();
    const r = (await computerTool([], FAST, { briefFront: false }).run({ commands: "key enter", app: "Chrome", window: "LD|" }, ctx)) as Record<string, unknown>;
    expect(r.ok).toBe(false);
    expect(ctx.host.frontCalls).toEqual([]);
  });
});

test("no input here: NO_PERMISSION, naming the missing grant and where to give it, nothing sent", async () => {
  const ctx = new FakeCtx();
  ctx.host.targetedInput = true;
  ctx.host.input = false;
  ctx.host.inputWhy = "the desktop helper has no Accessibility permission, so it may not send the mouse or keys: allow it (AI Space Screen) in System Settings → Privacy & Security → Accessibility, then restart ai-space";
  const r = (await computerTool([], FAST).run({ commands: "click 500 500" }, ctx)) as Record<string, unknown>;
  expect(r).toMatchObject({ ok: false, code: "NO_PERMISSION" });
  expect(String(r.error)).toContain("no Accessibility permission");
  expect(String(r.error)).toContain("Privacy & Security → Accessibility");
  expect(ctx.host.sent).toEqual([]);
  expect(ctx.host.clickCalls).toEqual([]);
});

// Rule C and D (docs/livedesk.md#the-click-ladder): the tool climbs the roads itself, on the window's own picture.
describe("computer climbs the roads", () => {
  const FASTC = { pollMs: 1, limitMs: 6, frontLimitMs: 4 };
  const plain = (v: number) => ({ w: 32, h: 32, px: new Uint8Array(32 * 32).fill(v) });
  /** Chrome's window at every point; the picture changes once `took` says the input arrived. */
  const rig = (took: (ctx: FakeCtx) => boolean) => {
    const ctx = new FakeCtx();
    ctx.host.targetedInput = true;
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Chrome", layer: 0 });
    const looks: number[] = [];
    const look = async (_h: unknown, w: number) => {
      looks.push(w);
      return plain(took(ctx) ? 200 : 0);
    };
    return { ctx, looks, look };
  };
  const borrowed = (ctx: FakeCtx) => ctx.host.clickCalls.some((c) => c.road === "borrow");

  test("a stroke the private route did not draw goes again by the real pointer, the window brought forward and put back", async () => {
    const { ctx, looks, look } = rig(borrowed);
    const r = (await computerTool([], FAST, { look, climb: FASTC }).run({ commands: "path 100 400 200 400 200 500", app: "Chrome" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, clicks: [{ line: 1, op: "path", rung: "borrow", front: true, tried: "private: no visible change; borrow: took" }] });
    expect(ctx.host.clickCalls.map((c) => c.road)).toEqual(["private", "borrow"]);
    expect(ctx.host.frontCalls).toMatchObject([{ pid: 400, window: 4000 }]);
    expect(ctx.host.frontEnds).toEqual(["f1"]);
    expect(looks.every((w) => w === 4000)).toBe(true);
    // One that drew: nothing more.
    const ok = rig((c) => c.host.clickCalls.length > 0);
    const d = (await computerTool([], FAST, { look: ok.look, climb: FASTC }).run({ commands: "path 100 400 200 400 200 500", app: "Chrome" }, ok.ctx)) as Record<string, unknown>;
    expect(d).toMatchObject({ ok: true, clicks: [{ rung: "private" }] });
    expect((d.clicks as { tried?: string }[])[0]?.tried).toBeUndefined();
    expect(ok.ctx.host.frontCalls).toEqual([]);
  });

  test("a stroke that took unseen behind shows once the window is in front: it is not drawn twice", async () => {
    const { ctx, look } = rig((c) => c.host.held !== null);
    const r = (await computerTool([], FAST, { look, climb: FASTC }).run({ commands: "path 100 400 200 400", app: "Chrome" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, clicks: [{ rung: "private", tried: "private: no visible change; private: took (seen once the window was in front)" }] });
    expect(ctx.host.clickCalls.map((c) => c.road)).toEqual(["private"]);
  });

  test("a click climbs once, to the real pointer; a toggle, an acknowledged press or a busy person do not click twice", async () => {
    const one = rig(borrowed);
    const r = (await computerTool([], FAST, { look: one.look, climb: FASTC }).run({ commands: "click 300 300", app: "Chrome" }, one.ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, clicks: [{ rung: "borrow", tried: "private: no visible change; borrow: took" }] });
    expect(one.ctx.host.clickCalls.map((c) => c.road)).toEqual(["private", "borrow"]);
    // Nothing changed after the real pointer either: still one retry, never a third click.
    const none = rig(() => false);
    const n = (await computerTool([], FAST, { look: none.look, climb: FASTC }).run({ commands: "click 300 300", app: "Chrome" }, none.ctx)) as Record<string, unknown>;
    expect(none.ctx.host.clickCalls.map((c) => c.road)).toEqual(["private", "borrow"]);
    expect((n.clicks as { tried: string }[])[0]?.tried).toBe("private: no visible change; borrow: no visible change either");
    // A checkbox by its name: a second click would undo the first, if it took unseen.
    const box = rig(() => false);
    box.ctx.host.found = { role: "checkbox", name: "Remember me", box: [0.29, 0.29, 0.02, 0.02], distance: 0 };
    const b = (await computerTool([], FAST, { look: box.look, climb: FASTC }).run({ commands: 'click 300 300 "Remember me"', app: "Chrome" }, box.ctx)) as Record<string, unknown>;
    expect(box.ctx.host.clickCalls.map((c) => c.road)).toEqual(["private"]);
    expect((b.clicks as { tried: string }[])[0]?.tried).toContain("not tried again: a second click could undo or repeat it");
    // A button its name found (the rig of 2026-12-17: "Silent button", whose click shows nothing, was clicked twice): once.
    const btn = rig(() => false);
    btn.ctx.host.found = { role: "button", name: "Silent button", box: [0.29, 0.29, 0.02, 0.02], distance: 0 };
    await computerTool([], FAST, { look: btn.look, climb: FASTC }).run({ commands: 'click 300 300 "Silent button"', app: "Chrome" }, btn.ctx);
    expect(btn.ctx.host.clickCalls.map((c) => c.road)).toEqual(["private"]);
    // A canvas its name found (no names there to check): it may climb.
    const cv = rig(borrowed);
    cv.ctx.host.found = { role: "image", name: "画笔", box: [0.1, 0.1, 0.7, 0.7], distance: 0 };
    await computerTool([], FAST, { look: cv.look, climb: FASTC }).run({ commands: 'click 300 300 "画笔"', app: "Chrome" }, cv.ctx);
    expect(cv.ctx.host.clickCalls.map((c) => c.road)).toEqual(["private", "borrow"]);
    // A native button pressed by accessibility is acknowledged: no picture decides, no second click.
    const ax = rig(() => false);
    ax.ctx.host.windowAtFn = () => ({ window: 3000, pid: 300, app: "TextEdit", layer: 0 });
    ax.ctx.host.press = { role: "button", name: "Save", action: "press" };
    const a = (await computerTool([], FAST, { look: ax.look, climb: FASTC }).run({ commands: 'click 300 300 "Save"' }, ax.ctx)) as Record<string, unknown>;
    expect(a).toMatchObject({ ok: true, clicks: [{ rung: "accessibility" }] });
    expect(ax.ctx.host.clickCalls).toEqual([]);
    // The person is using the pointer: the precise reason, nothing more sent.
    const busy = rig(() => false);
    busy.ctx.host.clicked.borrow = new AxError("BUSY", "the person is using the pointer or the keyboard right now, so it was not borrowed");
    const u = (await computerTool([], FAST, { look: busy.look, climb: FASTC }).run({ commands: "click 300 300\nkey enter", app: "Chrome" }, busy.ctx)) as Record<string, unknown>;
    expect(u).toMatchObject({ ok: false, line: 1 });
    expect(String(u.error)).toContain("Only the person can free it");
    expect(busy.ctx.host.sent).toEqual([]);
    // No picture of the window: nothing can be judged, nothing is sent again.
    const blind = rig(() => false);
    await computerTool([], FAST, { look: async () => undefined, climb: FASTC }).run({ commands: "click 300 300", app: "Chrome" }, blind.ctx);
    expect(blind.ctx.host.clickCalls.map((c) => c.road)).toEqual(["private"]);
  });
});

// 2026-12-17, the dev client (Electron, com.github.Electron): taken for a native app, its strokes went at a native
// app's pace and Chromium cut each a quarter short; the helper tells an Electron app by its framework.
test("an Electron app the helper marks web is a Chromium page: its stroke goes private at the page's pace", async () => {
  const ctx = new FakeCtx();
  ctx.host.targetedInput = true;
  ctx.host.apps.push({ app: "Electron", bundle: "com.github.Electron", pid: 600, launched: false, windows: 1 });
  ctx.host.windowAtFn = () => ({ window: 6000, pid: 600, app: "Electron", bundle: "com.github.Electron", layer: 0, web: true });
  const r = (await computerTool([], HUMAN).run({ commands: "path 330 400 380 450 330 500 280 450 330 400" }, ctx)) as Record<string, unknown>;
  expect(r).toMatchObject({ ok: true, app: "Electron", clicks: [{ op: "path", rung: "private" }] });
  const p = ctx.host.clickCalls[0]?.input as { points: unknown[]; stepMs: number };
  expect(p.stepMs).toBe(PATH.chromiumStepMs);
  expect(p.points.length * p.stepMs).toBeLessThanOrEqual(PATH.chromiumMs + PATH.chromiumStepMs);
  // Not marked: a native app's pace.
  const n = new FakeCtx();
  n.host.targetedInput = true;
  n.host.apps.push({ app: "Electron", bundle: "com.github.Electron", pid: 600, launched: false, windows: 1 });
  n.host.windowAtFn = () => ({ window: 6000, pid: 600, app: "Electron", bundle: "com.github.Electron", layer: 0 });
  await computerTool([], HUMAN).run({ commands: "path 330 400 380 450 330 500 280 450 330 400" }, n);
  expect((n.host.clickCalls[0]?.input as { stepMs: number } | undefined)?.stepMs).toBe(HUMAN.pathMs);
});
