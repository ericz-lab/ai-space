/**
 * Live Desk's pure rules (docs/electron-desktop.md#live-desk): the shortcut's choices, the hotkey's
 * double press, the Server's messages decoded, the display picked, what the overlay draws
 * (captions, actions, notes typing out, the confirm card) and the speaker's jitter buffer.
 */
import { describe, expect, test } from "bun:test";
import { SETTINGS_TAB_CHANNELS } from "./client-settings.ts";
import { parseFlags, windowless } from "./flags.ts";
import { applyRecordable, confirmKeys, DEFAULT_LIVEDESK_SHORTCUT, HotkeyRules, LIVEDESK_SHORTCUTS, liveDeskAccelerator, liveDeskShortcutText, overlayRecordable, parseLiveDeskSettings, parseServerMessage, parseStatus, pickDisplay } from "./livedesk.ts";
import { PcmJitter, speakerProcessor } from "./livedesk-audio.ts";
import { AX_ACTIONS, DESK_ACTIONS } from "../../../../src/space/livedesk/types.ts";
import { ACTION_VERBS, actionText, CAPTION_HOLD_MS, captionShown, closedText, commonPrefix, confirmShown, CONFIRM_MS, type DeskInput, type DeskView, emptyDesk, isClick, noteShown, reduceDesk, replaceNote } from "./livedesk-view.ts";
import { ORDER_SHORTCUTS, orderAccelerator } from "./quick-order.ts";
import { SHORTCUTS, shortcutAccelerator } from "./quick-chat.ts";
import { en, zh } from "./strings/livedesk.ts";

describe("the shortcut", () => {
  test("a choice per system, none another feature's", () => {
    expect(liveDeskAccelerator(DEFAULT_LIVEDESK_SHORTCUT, "darwin")).toBe("Control+Command+J");
    expect(liveDeskAccelerator(DEFAULT_LIVEDESK_SHORTCUT, "linux")).toBe("Control+Alt+J");
    expect(liveDeskAccelerator("off", "win32")).toBeNull();
    expect(liveDeskShortcutText("ctrl-mod-j", "darwin")).toBe("⌃⌘ J");
    for (const p of ["darwin", "win32", "linux"] as const) {
      const others = new Set([...SHORTCUTS.map((s) => shortcutAccelerator(s, p)), ...ORDER_SHORTCUTS.map((s) => orderAccelerator(s, p))].filter(Boolean));
      for (const id of LIVEDESK_SHORTCUTS) {
        const a = liveDeskAccelerator(id, p);
        if (a) expect(others.has(a)).toBe(false);
      }
      const k = confirmKeys(p);
      // A chord, never a bare letter typed into the app in front.
      expect(k.yes).toContain("+");
      expect(k.no).toContain("+");
      expect(k.yes).not.toContain("Alt");
    }
  });
  test("settings fall back to the default", () => {
    expect(parseLiveDeskSettings(undefined)).toEqual({ shortcut: "ctrl-mod-j", recordable: false });
    expect(parseLiveDeskSettings({ shortcut: "nope" })).toEqual({ shortcut: "ctrl-mod-j", recordable: false });
    expect(parseLiveDeskSettings({ shortcut: "off" })).toEqual({ shortcut: "off", recordable: false });
  });
  test("recordings show the overlay only when asked: the setting, or the flag for the run", () => {
    expect(parseLiveDeskSettings({ recordable: true })).toEqual({ shortcut: "ctrl-mod-j", recordable: true });
    // Anything but a real true keeps the overlay out of captures.
    for (const v of ["true", 1, null, {}]) expect(parseLiveDeskSettings({ recordable: v }).recordable).toBe(false);
    expect(overlayRecordable(parseLiveDeskSettings(undefined), false)).toBe(false);
    expect(overlayRecordable(parseLiveDeskSettings({ recordable: true }), false)).toBe(true);
    expect(overlayRecordable(parseLiveDeskSettings({ recordable: false }), true)).toBe(true);
    expect(parseFlags(["electron", ".", "--livedesk-recordable"])).toMatchObject({ liveDeskRecordable: true, liveDesk: false });
    expect(parseFlags([]).liveDeskRecordable).toBe(false);
    // The flag alone opens the main window as any launch does.
    expect(windowless(["electron", ".", "--livedesk-recordable"])).toBe(false);
  });
  test("the switch sets the window's content protection, live, never on a closed window", () => {
    const calls: boolean[] = [];
    let destroyed = false;
    const win = { isDestroyed: () => destroyed, setContentProtection: (on: boolean) => void calls.push(on) };
    applyRecordable(win, false);
    applyRecordable(win, true);
    applyRecordable(win, false);
    expect(calls).toEqual([true, false, true]);
    destroyed = true;
    applyRecordable(win, true);
    applyRecordable(null, true);
    expect(calls).toEqual([true, false, true]);
    // The Settings page may flip it.
    expect(SETTINGS_TAB_CHANNELS.has("liveDesk.setRecordable")).toBe(true);
  });
  test("every word in both languages", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  });
});

describe("the hotkey", () => {
  test("`--livedesk` is a press; alone it shows no window", () => {
    expect(parseFlags(["--livedesk"]).liveDesk).toBe(true);
    expect(windowless(["electron", ".", "--livedesk"])).toBe(true);
    expect(windowless(["electron", ".", "--livedesk", "--route=/settings/live-desk"])).toBe(false);
  });
  test("idle starts; running interrupts; twice within 1.5 s stops", () => {
    const r = new HotkeyRules();
    expect(r.press(0, false)).toBe("start");
    // The press that started does not count towards a double.
    expect(r.press(300, true)).toBe("interrupt");
    expect(r.press(1500, true)).toBe("stop");
    expect(r.press(1600, false)).toBe("start");
  });
  test("two presses further apart interrupt twice", () => {
    const r = new HotkeyRules();
    expect(r.press(0, true)).toBe("interrupt");
    expect(r.press(1501, true)).toBe("interrupt");
    expect(r.press(2000, true)).toBe("stop");
    // After a stop the next press interrupts again (a new pair).
    expect(r.press(2100, true)).toBe("interrupt");
  });
});

describe("the Server's messages", () => {
  test("each kind decodes; a bad or unknown one is null", () => {
    expect(parseServerMessage(JSON.stringify({ type: "ready", id: "s", model: "gemini/live", input: true, ax: false, screen: { width: 3024, height: 1964 }, audio: { sampleRate: 24000 } }))).toMatchObject({ type: "ready", audio: { sampleRate: 24000 } });
    expect(parseServerMessage(JSON.stringify({ type: "ready", id: "s", model: "m", input: true, ax: true, screen: { width: 1, height: 1 }, display: 69733378, audio: { sampleRate: 24000 } }))).toMatchObject({ display: 69733378 });
    expect(parseServerMessage(JSON.stringify({ type: "ready", id: "s", model: "m", input: true, ax: true, screen: { width: 1, height: 1 }, display: "x", audio: { sampleRate: 24000 } }))).not.toHaveProperty("display");
    expect(parseServerMessage('{"type":"confirm.done","id":"c1","allow":true,"reason":"answer"}')).toEqual({ type: "confirm.done", id: "c1", allow: true, reason: "answer" });
    expect(parseServerMessage('{"type":"action","id":"a","phase":"start","kind":"teleport","label":"x"}')).toMatchObject({ kind: "element" });
    expect(parseServerMessage('{"type":"state","state":"acting"}')).toEqual({ type: "state", state: "acting" });
    expect(parseServerMessage('{"type":"caption","role":"assistant","text":"Hi","final":false}')).toEqual({ type: "caption", role: "assistant", text: "Hi", final: false });
    expect(parseServerMessage('{"type":"action","id":"a","phase":"start","kind":"click","label":"click Save","at":{"x":0.5,"y":"no"}}')).toEqual({ type: "action", id: "a", phase: "start", kind: "click", label: "click Save" });
    expect(parseServerMessage('{"type":"note","id":"n","text":"t","x":0.2}')).toEqual({ type: "note", id: "n", text: "t", x: 0.2 });
    expect(parseServerMessage('{"type":"notes.clear"}')).toEqual({ type: "notes.clear" });
    expect(parseServerMessage('{"type":"error","code":"local_only","message":"m"}')).toEqual({ type: "error", code: "local_only", message: "m" });
    expect(parseServerMessage('{"type":"state","state":"dancing"}')).toBeNull();
    expect(parseServerMessage('{"type":"later"}')).toBeNull();
    expect(parseServerMessage("not json")).toBeNull();
  });
  test("the status route: LivedeskStatus, read leniently", () => {
    expect(parseStatus({ ok: true, on: true, viewOnly: false, active: false, idleMs: 1, maxMs: 2, missing: [] })).toEqual({ on: true, missing: [] });
    expect(parseStatus({ ok: true, on: true, missing: ["no realtime model", 3, "no capture"] })).toEqual({ on: true, missing: ["no realtime model", "no capture"], reason: "no realtime model; no capture" });
    expect(parseStatus({ on: false, missing: ["Live Desk is off"] })).toMatchObject({ on: false });
    expect(parseStatus({ enabled: true })).toEqual({ on: false, missing: [] });
    expect(parseStatus("x")).toEqual({ on: false, missing: [] });
  });
});

describe("the display", () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, scaleFactor: 2 },
    { id: 2, bounds: { x: 1512, y: 0, width: 2560, height: 1440 }, scaleFactor: 1 },
  ];
  test("the one the helper captures, by its pixels or points; else the pointer's", () => {
    expect(pickDisplay(displays, 2, { width: 3024, height: 1964 })).toBe(1);
    expect(pickDisplay(displays, 1, { width: 2560, height: 1440 })).toBe(2);
    expect(pickDisplay(displays, 2, { width: 1024, height: 665 })).toBe(1);
    expect(pickDisplay(displays, 2, { width: 800, height: 800 })).toBe(2);
    expect(pickDisplay(displays, 1)).toBe(1);
  });
  test("the helper's display id first, when it is one of them", () => {
    expect(pickDisplay(displays, 1, { width: 3024, height: 1964 }, 2)).toBe(2);
    expect(pickDisplay(displays, 2, { width: 3024, height: 1964 }, 99)).toBe(1);
  });
});

const run = (inputs: [number, DeskInput][], v: DeskView = emptyDesk()) => inputs.reduce((acc, [t, m]) => reduceDesk(acc, m, t), v);

describe("the overlay's view", () => {
  test("captions stream (each the whole line so far), the person's line ends the model's, both fade after final", () => {
    let v = run([
      [0, { type: "caption", role: "assistant", text: "Let me", final: false }],
      [100, { type: "caption", role: "assistant", text: "Let me open it", final: false }],
    ]);
    expect(v.assistant).toEqual({ text: "Let me open it", final: false, endedAt: 0 });
    // A line that does not start with the last one still replaces it (no guessing at pieces).
    expect(reduceDesk(v, { type: "caption", role: "assistant", text: "Let us", final: false }, 150).assistant?.text).toBe("Let us");
    v = reduceDesk(v, { type: "caption", role: "user", text: "No wait", final: false }, 200);
    expect(v.assistant?.final).toBe(true);
    v = reduceDesk(v, { type: "caption", role: "user", text: "", final: true }, 900);
    expect(v.user).toEqual({ text: "No wait", final: true, endedAt: 900 });
    expect(captionShown(v.user, 900 + CAPTION_HOLD_MS - 1)).toBe(true);
    expect(captionShown(v.user, 900 + CAPTION_HOLD_MS)).toBe(false);
    // The next line starts afresh.
    v = reduceDesk(v, { type: "caption", role: "user", text: "Open Mail", final: false }, 1000);
    expect(v.user?.text).toBe("Open Mail");
  });
  test("actions: pointer, ring on a click, box; gone at the end", () => {
    expect(isClick({ kind: "click", label: "double-click" })).toBe(true);
    expect(isClick({ kind: "type", label: "click" })).toBe(false);
    expect(isClick({ kind: "element", label: "press 保存" })).toBe(true);
    expect(isClick({ kind: "element", label: "focus Title" })).toBe(false);
    let v = run([
      [0, { type: "action", id: "a", phase: "start", kind: "click", label: "click Save", at: { x: 0.5, y: 0.25 }, box: { x: 0.4, y: 0.2, w: 0.2, h: 0.1 } }],
      [10, { type: "action", id: "b", phase: "start", kind: "type", label: "type 4 characters" }],
    ]);
    expect(v.pointer).toEqual({ x: 0.5, y: 0.25 });
    expect(v.ring).toEqual({ x: 0.5, y: 0.25, at: 0 });
    expect(v.actions.map((a) => a.id)).toEqual(["a", "b"]);
    v = run(
      [
        [20, { type: "action", id: "a", phase: "done", kind: "click", label: "click Save" }],
        [30, { type: "action", id: "b", phase: "failed", kind: "type", label: "type" }],
      ],
      v,
    );
    expect(v.actions).toEqual([]);
    // The pointer stays where it was, for the next action to glide from.
    expect(v.pointer).toEqual({ x: 0.5, y: 0.25 });
  });
  test("notes type out at 30 a second; a replaced note types only what was added", () => {
    let v = run([[0, { type: "note", id: "n", text: "Total: 42 €" }]]);
    const n = v.notes[0]!;
    expect(noteShown(n, 0)).toBe("");
    expect(noteShown(n, 100)).toBe("Tot");
    expect(noteShown(n, 10_000)).toBe("Total: 42 €");
    expect(noteShown(n, 0, true)).toBe("Total: 42 €");
    v = reduceDesk(v, { type: "note", id: "n", text: "Total: 42 € (with tax)" }, 1000);
    expect(noteShown(v.notes[0]!, 1000)).toBe("Total: 42 €");
    expect(noteShown(v.notes[0]!, 1100)).toBe("Total: 42 € (w");
    // Replaced while still typing: what was shown and is still the same stays.
    const half = replaceNote({ id: "x", text: "abcdef", base: 0, since: 0 }, "abXYZ", 100);
    expect(half.base).toBe(2);
    expect(commonPrefix("日本語です", "日本人")).toBe(2);
    v = reduceDesk(v, { type: "notes.clear" }, 2000);
    expect(v.notes).toEqual([]);
  });
  test("a confirm stays until answered, an action starts, or 30 s pass", () => {
    let v = run([[0, { type: "confirm", id: "c", question: "Send it?" }]]);
    expect(confirmShown(v, CONFIRM_MS - 1)).toBe(true);
    expect(confirmShown(v, CONFIRM_MS)).toBe(false);
    expect(reduceDesk(v, { type: "confirm.answered" }, 10).confirm).toBeNull();
    expect(reduceDesk(v, { type: "confirm.done", id: "c", allow: true, reason: "answer" }, 10).confirm).toBeNull();
    // Another question's end leaves this one.
    expect(reduceDesk(v, { type: "confirm.done", id: "old", allow: false, reason: "timeout" }, 10).confirm?.id).toBe("c");
    expect(reduceDesk(v, { type: "action", id: "a", phase: "start", kind: "click", label: "click Send" }, 10).confirm).toBeNull();
    // The confirm runs in the serial lane: `acting` (also after a pause) is no answer.
    v = reduceDesk(v, { type: "state", state: "acting" }, 10);
    expect(v.confirm?.id).toBe("c");
  });
  test("closed ends everything with its reason; idle shows a notice with no pill", () => {
    const v = run([
      [0, { type: "action", id: "a", phase: "start", kind: "wait", label: "x" }],
      [5, { type: "closed", reason: "idle" }],
    ]);
    expect(v).toMatchObject({ state: "ended", actions: [], ended: { reason: "idle", at: 5 } });
    const idle = run([
      [0, { type: "idle" }],
      [0, { type: "notice", text: "another machine", tone: "warn" }],
    ]);
    expect(idle).toMatchObject({ state: "ended", ended: null, notice: { text: "another machine" } });
    // No pointer is left standing once it ended.
    const after = run([
      [0, { type: "action", id: "a", phase: "start", kind: "click", label: "click", at: { x: 0.5, y: 0.5 } }],
      [5, { type: "closed", reason: "stop" }],
    ]);
    expect(after).toMatchObject({ pointer: null, ring: null });
  });
  test("ready ends the starting word; an error keeps its code for the page's words", () => {
    let v = run([
      [0, { type: "notice", text: "Starting…", tone: "info" }],
      [5, { type: "ready", id: "s", model: "m", input: true, ax: true, screen: { width: 10, height: 10 }, audio: { sampleRate: 24000 } }],
    ]);
    expect(v.notice).toBeNull();
    v = run([[0, { type: "notice", text: "the microphone", tone: "warn" }], [5, { type: "ready", id: "s", model: "m", input: true, ax: true, screen: { width: 10, height: 10 }, audio: { sampleRate: 24000 } }]]);
    expect(v.notice?.text).toBe("the microphone");
    v = reduceDesk(v, { type: "error", code: "busy", message: "a session is open" }, 10);
    expect(v.notice).toMatchObject({ text: "a session is open", code: "busy", tone: "warn" });
    // The Server's claim check: a notice the page says in its own words.
    const check = parseServerMessage('{"type":"check","text":"It ended its turn with nothing changed"}');
    expect(check).toEqual({ type: "check", text: "It ended its turn with nothing changed" });
    v = reduceDesk(v, check!, 20);
    expect(v.notice).toMatchObject({ code: "check", tone: "warn", at: 20 });
    // The Operator's progress: its phase, step and outcome kept for the page's words.
    const step = parseServerMessage('{"type":"operator","phase":"step","text":"computer click 1 2 \\"A\\"","step":3}');
    expect(step).toMatchObject({ type: "operator", phase: "step", step: 3 });
    v = reduceDesk(v, step!, 30);
    expect(v.notice).toMatchObject({ code: "operator.step", tone: "info", step: 3 });
    v = reduceDesk(v, parseServerMessage('{"type":"operator","phase":"done","text":"The page did not load.","outcome":"failed"}')!, 40);
    expect(v.notice).toMatchObject({ code: "operator.failed", tone: "warn", text: "The page did not load." });
    // A brief front (docs/livedesk.md#brief-front): the app and how long, for "借用前台 {seconds} 秒".
    const front = parseServerMessage('{"type":"operator","phase":"front","text":"Google Chrome","ms":656}');
    expect(front).toMatchObject({ type: "operator", phase: "front", ms: 656 });
    v = reduceDesk(v, front!, 50);
    expect(v.notice).toMatchObject({ code: "operator.front", tone: "info", text: "Google Chrome", ms: 656 });
    // An outcome a newer Server adds: a plain end.
    expect(parseServerMessage('{"type":"operator","phase":"done","text":"x","outcome":"later"}')).toMatchObject({ type: "operator", phase: "done" });
  });
  test("the Server's action labels and end reasons in the client's words", () => {
    const words = (k: keyof typeof zh) => zh[k];
    const verbs = { click: words("liveDeskDoClick"), "scroll down": words("liveDeskDoScrollDown"), scroll: words("liveDeskDoScroll"), type: words("liveDeskDoType"), "type one": words("liveDeskDoTypeOne"), wait: words("liveDeskDoWait"), press: words("liveDeskDoPress"), key: words("liveDeskDoKey") };
    expect(actionText("click", verbs)).toBe("点击");
    expect(actionText("scroll down", verbs)).toBe("向下滚动");
    expect(actionText("type 12 characters", verbs)).toBe("输入 12 个字符");
    expect(actionText("type 1 character", verbs)).toBe("输入 1 个字符");
    expect(actionText("wait 500 ms", verbs)).toBe("等待 500 毫秒");
    expect(actionText("press 保存", verbs)).toBe("点按“保存”");
    expect(actionText("press", verbs)).toBe("点按");
    expect(actionText("key ⌘ S", verbs)).toBe("按键 ⌘ S");
    // Another shape, or a verb with no words: as the Server wrote it.
    expect(actionText("typewriter", verbs)).toBe("typewriter");
    expect(actionText("drag", verbs)).toBe("drag");
    expect(actionText("type the address", verbs)).toBe("type the address");
    expect(actionText("type 3 characters", { type: en.liveDeskDoType })).toBe("type 3 characters");
    // The background tools' labels (ui_act's newer actions, open_app's `open <app>`).
    const background = { select: words("liveDeskDoSelect"), confirm: words("liveDeskDoConfirm"), raise: words("liveDeskDoRaise"), open: words("liveDeskDoOpen") };
    expect(actionText("select 日期", background)).toBe("选中“日期”");
    expect(actionText("raise TextEdit", background)).toBe("把“TextEdit”移到最前");
    expect(actionText("open TextEdit", background)).toBe("打开 TextEdit");
    // The desk tool's labels: `<action> <app>`, show_desktop alone.
    const desk = { show_desktop: words("liveDeskDoShowDesktop"), activate: words("liveDeskDoActivate"), minimize: words("liveDeskDoMinimize"), unminimize: words("liveDeskDoUnminimize"), quit: words("liveDeskDoQuit") };
    expect(actionText("show_desktop", desk)).toBe("显示桌面");
    expect(actionText("activate Safari", desk)).toBe("切换到 Safari");
    expect(actionText("unminimize TextEdit", desk)).toBe("还原 TextEdit 的窗口");
    expect(actionText("minimize TextEdit", desk)).toBe("最小化 TextEdit");
    expect(actionText("show_desktop", { show_desktop: en.liveDeskDoShowDesktop })).toBe("show the desktop");
    expect(actionText("quit Safari", { quit: en.liveDeskDoQuit })).toBe("quit Safari");
    // Every element action and every desk action the Server can send has a verb here, with words in both languages.
    for (const a of [...AX_ACTIONS, ...DESK_ACTIONS]) expect((ACTION_VERBS as readonly string[]).includes(a)).toBe(true);
    const key = (a: string) => `liveDeskDo${a.replace(/(^|_)([a-z])/g, (_m, _u, c: string) => c.toUpperCase())}` as keyof typeof en;
    for (const a of DESK_ACTIONS) {
      expect(en[key(a)]).toBeTruthy();
      expect(zh[key(a)]).toBeTruthy();
    }
    const reasons = { stop: "", idle: zh.liveDeskReasonIdle, "screen locked": zh.liveDeskReasonLocked };
    expect(closedText("stop", reasons)).toBe("");
    expect(closedText("idle", reasons)).toBe("一段时间没有动静");
    expect(closedText("screen closed: screen locked", reasons)).toBe("屏幕已锁定");
    expect(closedText("helper exited (1)", reasons)).toBe("helper exited (1)");
  });
});

const pcm = (...samples: number[]) => {
  const b = new Uint8Array(samples.length * 2);
  const d = new DataView(b.buffer);
  samples.forEach((s, i) => d.setInt16(i * 2, s, true));
  return b;
};

describe("the speaker's jitter buffer", () => {
  test("waits for the start amount, then plays without gaps across pieces", () => {
    // 1 kHz, 4 ms to start: 4 samples.
    const jb = new PcmJitter(1000, 4);
    jb.pushBytes(pcm(32767, 0, -32768));
    const out = new Float32Array(2);
    expect(jb.pull(out)).toBe(0);
    jb.pushBytes(pcm(16384, 1, 2));
    expect(jb.pull(out)).toBe(2);
    expect([...out]).toEqual([1, 0]);
    expect(jb.pull(out)).toBe(2);
    expect(out[0]).toBe(-1);
    expect(out[1]).toBeCloseTo(0.5, 3);
    expect(jb.heldMs()).toBe(2);
  });
  test("a short last line plays once nothing more came for the start amount", () => {
    const jb = new PcmJitter(1000, 4);
    jb.pushBytes(pcm(100));
    const out = new Float32Array(2);
    expect(jb.pull(out)).toBe(0);
    expect(jb.pull(out)).toBe(0);
    expect(jb.pull(out)).toBe(1);
    // Ran dry: silence, and it waits again.
    expect(out[1]).toBe(0);
    expect(jb.playing).toBe(false);
  });
  test("an odd byte is kept for the next piece; flush drops everything", () => {
    const jb = new PcmJitter(1000, 0);
    const b = pcm(1000, 2000);
    jb.pushBytes(b.subarray(0, 3));
    jb.pushBytes(b.subarray(3));
    const out = new Float32Array(2);
    jb.pull(out);
    expect(Math.round(out[1]! * 32767)).toBe(2000);
    jb.pushBytes(pcm(5, 5, 5));
    jb.flush();
    expect(jb.pull(out)).toBe(0);
    expect(jb.heldMs()).toBe(0);
  });
  test("more than the most it holds drops the oldest", () => {
    const jb = new PcmJitter(1000, 0, 5);
    for (let i = 0; i < 4; i++) jb.pushBytes(pcm(i, i));
    expect(jb.heldMs()).toBeLessThanOrEqual(5);
    expect(jb.dropped).toBeGreaterThan(0);
  });
  test("the worklet's source runs as it is", () => {
    const registered: Record<string, new () => { port: { onmessage: (e: { data: unknown }) => void }; process(i: unknown[], o: Float32Array[][]): boolean }> = {};
    class AudioWorkletProcessor {
      port = { onmessage: (_e: { data: unknown }) => {} };
    }
    new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", speakerProcessor())(AudioWorkletProcessor, (n: string, c: never) => (registered[n] = c), 1000);
    const Speaker = registered["space-speaker"]!;
    const node = new Speaker();
    // 81 samples at 1 kHz: more than the 80 ms it waits for.
    node.port.onmessage({ data: pcm(...Array<number>(81).fill(32767)).buffer });
    const out = [[new Float32Array(4), new Float32Array(4)]];
    expect(node.process([], out)).toBe(true);
    expect([...out[0]![0]!]).toEqual([1, 1, 1, 1]);
    expect([...out[0]![1]!]).toEqual([1, 1, 1, 1]);
    node.port.onmessage({ data: "flush" });
    node.process([], out);
    expect([...out[0]![0]!]).toEqual([0, 0, 0, 0]);
  });
});
