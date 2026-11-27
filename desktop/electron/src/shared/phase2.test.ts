/** Phase 2's pure pieces: audio framing, the key machine, keys, schedules in words, apps. */
import { describe, expect, test } from "bun:test";
import { appAddress, CLIENT_ACCENT, iconSource, listedApps, localizedApp, storeAddress } from "./apps.ts";
import { FRAME_BYTES, Framer, floatToPcm16, levelOf, parseWav, pcm16Bytes, Resampler, wavFromPcm16 } from "./audio.ts";
import { KEYS, t } from "./i18n.ts";
import { IDLE, KeyMachine, keyStep, type KeyOptions } from "./key-machine.ts";
import { DEFAULT_HOTKEY, hookCodes, hotkeyFromEvent, hotkeyLabel, parseHotkey } from "./keys.ts";
import { listedTasks, momentWords, scheduleWords, taskLine, type TaskView } from "./schedule.ts";

describe("audio", () => {
  test("resampling 48 kHz to 16 kHz keeps the length and the level, across chunks", () => {
    const r = new Resampler(48_000);
    const tone = (n: number, off: number) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * (i + off)) / 48_000));
    let out = 0;
    let peak = 0;
    for (let c = 0; c < 10; c++) {
      const o = r.push(tone(480, c * 480)); // 10 ms chunks
      out += o.length;
      for (const v of o) peak = Math.max(peak, Math.abs(v));
    }
    expect(Math.abs(out - 1600)).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThan(0.4);
    expect(peak).toBeLessThanOrEqual(0.51);
  });
  test("44.1 kHz (a rate that does not divide) and upsampling from 8 kHz", () => {
    const a = new Resampler(44_100);
    let n = 0;
    for (let c = 0; c < 100; c++) n += a.push(new Float32Array(441)).length;
    expect(Math.abs(n - 16_000)).toBeLessThanOrEqual(2);
    const b = new Resampler(8_000);
    expect(Math.abs(b.push(new Float32Array(800)).length - 1600)).toBeLessThanOrEqual(2);
  });
  test("PCM16: clipped, scaled, little-endian", () => {
    const s = floatToPcm16(Float32Array.from([0, 1, -1, 2, -2, 0.5]));
    expect([...s]).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
    const b = pcm16Bytes(Int16Array.from([1, -2]));
    expect([...b]).toEqual([1, 0, 0xfe, 0xff]);
  });
  test("frames are exactly 3200 bytes (100 ms) and the rest comes out on flush", () => {
    const f = new Framer();
    const frames = [...f.push(new Uint8Array(2000)), ...f.push(new Uint8Array(5000))];
    expect(frames.map((x) => x.length)).toEqual([FRAME_BYTES, FRAME_BYTES]);
    expect(f.flush()?.length).toBe(600);
    expect(f.flush()).toBeFalsy();
    expect(FRAME_BYTES).toBe(3200);
  });
  test("level: silence 0, a loud signal near 1", () => {
    expect(levelOf(new Float32Array(480))).toBe(0);
    expect(levelOf(Float32Array.from({ length: 480 }, (_, i) => (i % 2 ? 0.7 : -0.7)))).toBeGreaterThan(0.9);
    const quiet = levelOf(Float32Array.from({ length: 480 }, (_, i) => (i % 2 ? 0.01 : -0.01)));
    expect(quiet).toBeGreaterThan(0);
    expect(quiet).toBeLessThan(0.5);
  });
  test("a WAV round trip", () => {
    const pcm = pcm16Bytes(Int16Array.from({ length: 1600 }, (_, i) => i));
    const wav = wavFromPcm16([pcm.slice(0, 1000), pcm.slice(1000)]);
    expect(wav.length).toBe(44 + pcm.length);
    const back = parseWav(wav)!;
    expect(back).toMatchObject({ sampleRate: 16_000, channels: 1, bitsPerSample: 16 });
    expect([...back.data]).toEqual([...pcm]);
    expect(parseWav(new Uint8Array(10))).toBeNull();
  });
});

describe("key machine", () => {
  const hold: KeyOptions = { mode: "hold" };
  const toggle: KeyOptions = { mode: "toggle" };
  const run = (o: KeyOptions, inputs: Parameters<typeof keyStep>[1][]) => {
    const m = new KeyMachine(o);
    return inputs.map((i) => m.feed(i) ?? null);
  };
  test("hold: down starts, up finishes; key repeats while held change nothing", () => {
    expect(run(hold, [{ type: "down", at: 0 }, { type: "down", at: 500 }, { type: "down", at: 530 }, { type: "up", at: 1200 }])).toEqual(["start", null, null, "finish"]);
  });
  test("hold: a tap under 300 ms opens typing", () => {
    expect(run(hold, [{ type: "down", at: 0 }, { type: "up", at: 120 }])).toEqual(["start", "type"]);
    expect(run(hold, [{ type: "down", at: 0 }, { type: "up", at: 300 }])).toEqual(["start", "finish"]);
  });
  test("Esc cancels in both modes; idle Esc does nothing", () => {
    expect(run(hold, [{ type: "esc" }, { type: "down", at: 0 }, { type: "esc" }, { type: "up", at: 900 }])).toEqual([null, "start", "cancel", null]);
    expect(run(toggle, [{ type: "down", at: 0 }, { type: "up", at: 100 }, { type: "esc" }])).toEqual(["start", null, "cancel"]);
  });
  test("toggle: press once to start, again to finish", () => {
    expect(run(toggle, [{ type: "down", at: 0 }, { type: "up", at: 100 }, { type: "down", at: 2000 }])).toEqual(["start", null, "finish"]);
  });
  test("toggle without key-up events: auto-repeat does not finish, a later separate press does", () => {
    // Held key repeating every 30 ms after the start, then a real second press after a gap.
    const inputs: Parameters<typeof keyStep>[1][] = [{ type: "down", at: 0 }];
    for (let at = 500; at <= 1500; at += 30) inputs.push({ type: "down", at });
    const out = run(toggle, inputs);
    expect(out[0]).toBe("start");
    expect(out.slice(1).every((x) => x === null)).toBe(true);
    const m = new KeyMachine(toggle);
    m.feed({ type: "down", at: 0 });
    m.feed({ type: "down", at: 400 }); // a repeat before the minimum
    expect(m.feed({ type: "down", at: 1500 })).toBe("finish");
  });
  test("the 90 s cap finishes; reset and setMode go back to idle", () => {
    let s = keyStep(IDLE, { type: "down", at: 0 }, hold).state;
    expect(keyStep(s, { type: "tick", at: 89_000 }, hold).effect).toBeUndefined();
    expect(keyStep(s, { type: "tick", at: 90_000 }, hold)).toEqual({ state: IDLE, effect: "finish" });
    s = keyStep(s, { type: "reset" }, hold).state;
    expect(s).toEqual(IDLE);
    const m = new KeyMachine(hold);
    m.feed({ type: "down", at: 0 });
    m.setMode("toggle");
    expect(m.state).toEqual(IDLE);
    expect(m.mode).toBe("toggle");
  });
});

describe("keys", () => {
  test("parse: a modifier is needed, except for F-keys", () => {
    expect(parseHotkey(DEFAULT_HOTKEY)).toEqual({ modifiers: ["Alt"], key: "Space" });
    expect(parseHotkey("F5")).toEqual({ modifiers: [], key: "F5" });
    expect(parseHotkey("Space")).toBeNull();
    expect(parseHotkey("K")).toBeNull();
    expect(parseHotkey("Alt+Alt")).toBeNull();
    expect(parseHotkey(42)).toBeNull();
  });
  test("labels per system", () => {
    expect(hotkeyLabel("darwin")).toBe("⌥ Space");
    expect(hotkeyLabel("win32")).toBe("Alt Space");
    expect(hotkeyLabel("linux")).toBe("Alt Space");
    expect(hotkeyLabel("win32", "Control+Shift+K")).toBe("Ctrl Shift K");
  });
  test("recording from a key event", () => {
    const ev = (code: string, m: Partial<{ altKey: boolean; ctrlKey: boolean; shiftKey: boolean; metaKey: boolean }> = {}) => ({ code, altKey: false, ctrlKey: false, shiftKey: false, metaKey: false, ...m });
    expect(hotkeyFromEvent(ev("KeyK", { ctrlKey: true, shiftKey: true }), "darwin")).toEqual({ ok: true, accelerator: "Control+Shift+K" });
    expect(hotkeyFromEvent(ev("Space", { metaKey: true }), "darwin")).toEqual({ ok: true, accelerator: "Command+Space" });
    expect(hotkeyFromEvent(ev("Space", { metaKey: true }), "linux")).toEqual({ ok: true, accelerator: "Super+Space" });
    expect(hotkeyFromEvent(ev("KeyK"), "darwin")).toEqual({ ok: false, reason: "needs-modifier" });
    expect(hotkeyFromEvent(ev("AltLeft", { altKey: true }), "darwin")).toEqual({ ok: false, reason: "modifier-only" });
    expect(hotkeyFromEvent(ev("F9"), "win32")).toEqual({ ok: true, accelerator: "F9" });
  });
  test("the hook's codes for the default key", () => {
    expect(hookCodes("Alt+Space")).toEqual({ key: 0x39, modifiers: [0x38, 0xe38] });
    expect(hookCodes("nonsense")).toBeNull();
  });
});

describe("schedules in words", () => {
  test("every kind, in both languages", () => {
    expect(scheduleWords({ kind: "manual" }, "zh")).toBe("手动");
    // A "run by hand" job parked on a yearly cron and switched off is not told apart by the Space:
    // it keeps its real schedule words (and the row reads quieter), never a guessed 手动.
    expect(scheduleWords({ kind: "cron", expr: "0 9 1 1 *" }, "zh")).not.toBe("手动");
    expect(scheduleWords({ kind: "cron", expr: "0 9 1 1 *" }, "en")).not.toBe("By hand");
    expect(scheduleWords({ kind: "every", everyMs: 86_400_000 }, "zh")).toBe("每天");
    expect(scheduleWords({ kind: "every", everyMs: 3 * 3_600_000 }, "en")).toBe("Every 3 h");
    expect(scheduleWords({ kind: "every", everyMs: 15 * 60_000 }, "zh")).toBe("每 15 分钟");
    expect(scheduleWords({ kind: "cron", expr: "0 9 * * *" }, "zh")).toBe("每天 9:00");
    expect(scheduleWords({ kind: "cron", expr: "30 17 * * 5" }, "zh")).toBe("每周五 17:30");
    expect(scheduleWords({ kind: "cron", expr: "0 10 * * 1-5" }, "en")).toBe("Weekdays 10:00");
    expect(scheduleWords({ kind: "cron", expr: "0 10 * * 0,6" }, "zh")).toBe("周末 10:00");
    expect(scheduleWords({ kind: "cron", expr: "*/5 * * * *" }, "en")).toBe("Every 5 min");
  });
  test("a cron in another zone is said in this computer's time when the next run is known", () => {
    const next = new Date(2026, 10, 28, 1, 0).toISOString(); // 1:00 here
    expect(scheduleWords({ kind: "cron", expr: "0 9 * * *", tz: "Pacific/Kiritimati" }, "zh", { nextRunAt: next, localZone: "Europe/Paris" })).toBe("每天 1:00");
    expect(scheduleWords({ kind: "cron", expr: "0 9 * * *", tz: "UTC" }, "en", { localZone: "Asia/Shanghai" })).toBe("Daily 9:00 (UTC)");
  });
  test("moments near now", () => {
    const now = new Date(2026, 10, 27, 10, 0).getTime();
    expect(momentWords(new Date(2026, 10, 27, 15, 5).getTime(), now, "zh")).toBe("今天 15:05");
    expect(momentWords(new Date(2026, 10, 28, 9, 0).getTime(), now, "zh")).toBe("明天 9:00");
    expect(momentWords(new Date(2026, 10, 26, 9, 0).getTime(), now, "en")).toBe("Yesterday 9:00");
  });
  test("lines: orphaned tasks left out, enabled first, by next run", () => {
    const base = { app: "space", description: "", source: "core", orphaned: false, triggers: [], schedule: { kind: "manual" as const } };
    const tasks: TaskView[] = [
      { ...base, id: "c", name: "c", enabled: false, state: {} },
      { ...base, id: "b", name: "b", enabled: true, state: { nextRunAt: "2026-12-02T00:00:00Z" } },
      { ...base, id: "a", name: "a", enabled: true, state: { nextRunAt: "2026-12-01T00:00:00Z" } },
      { ...base, id: "x", name: "x", enabled: true, orphaned: true, state: {} },
    ];
    expect(listedTasks(tasks).map((x) => x.id)).toEqual(["a", "b", "c"]);
    const now = Date.parse("2026-11-27T00:00:00Z");
    const failed = taskLine({ ...base, id: "f", name: "bills", description: "导出账单", enabled: true, state: { lastRunAt: "2026-11-26T00:00:00Z", lastStatus: "error", lastError: "网银要先登录" } }, now, "zh");
    expect(failed).toMatchObject({ what: "导出账单", enabled: true, last: { status: "error", error: "网银要先登录" } });
    expect(taskLine({ ...base, id: "n", name: "nightly", enabled: true, state: {} }, now, "en").what).toBe("nightly");
    expect(taskLine({ ...base, app: "doc-shelf", id: "d", name: "backup", enabled: true, state: {} }, now, "en").what).toBe("doc-shelf · backup");
  });
});

describe("apps", () => {
  test("titles in the UI's language", () => {
    const a = { title: "Todo", description: "Lists", i18n: { zh: { title: "待办", description: "清单" } } };
    expect(localizedApp(a, "zh")).toEqual({ title: "待办", description: "清单" });
    expect(localizedApp(a, "en")).toEqual({ title: "Todo", description: "Lists" });
  });
  test("addresses: placeholders filled, relative resolved, only http(s)", () => {
    expect(appAddress("/apps/todo/?lang={lang}&accent={accent}", "http://127.0.0.1:8700", "zh")).toBe(`http://127.0.0.1:8700/apps/todo/?lang=zh&accent=${CLIENT_ACCENT}`);
    expect(appAddress("https://a.example/x", "http://127.0.0.1:8700", "en")).toBe("https://a.example/x");
    expect(appAddress("javascript:alert(1)", "http://127.0.0.1:8700", "en")).toBeNull();
    expect(appAddress("file:///etc/passwd", "http://127.0.0.1:8700", "en")).toBeNull();
    expect(appAddress(undefined, "http://127.0.0.1:8700", "en")).toBeNull();
    expect(storeAddress("https://s.example")).toBe("https://s.example/?page=store");
  });
  test("icons: the Space's own paths or an emoji; nothing from elsewhere", () => {
    expect(iconSource("/api/apps/todo/icon")).toEqual({ kind: "path", path: "/api/apps/todo/icon" });
    expect(iconSource("📅")).toEqual({ kind: "emoji", text: "📅" });
    expect(iconSource("https://evil.example/x.png")).toBeNull();
    expect(iconSource("")).toBeNull();
  });
  test("hidden apps are left out", () => {
    const list = listedApps([{ id: "b", name: "b", title: "B", icon: "" }, { id: "h", name: "h", title: "H", icon: "", hidden: true }, { id: "a", name: "a", title: "A", icon: "" }], "en");
    expect(list.map((x) => x.id)).not.toContain("h");
    expect(list).toHaveLength(2);
  });
});

describe("strings", () => {
  test("phase 2's keys exist in both languages and fill their variables", () => {
    for (const k of KEYS.filter((x) => /^(capsule|settings|sched|apps|tray)\./.test(x))) {
      expect(t("zh", k).length).toBeGreaterThan(0);
      expect(t("en", k).length).toBeGreaterThan(0);
    }
    expect(t("zh", "capsule.followUp", { title: "杭州高铁" })).toBe("接着说「杭州高铁」");
    expect(t("en", "tray.open", { brand: "AI Space" })).toBe("Open AI Space");
  });
});
