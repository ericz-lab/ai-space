/**
 * Voice in any app without Electron (docs/electron-desktop.md#voice-in-any-app): the hold key's rules, the
 * settings, the overlay's words, the note's routes and the screenshot's size (src/shared), and the
 * whole flow (src/main/voice-flow.ts) against the fake Space's live socket, clip route and capture
 * routes (dev/fake-voice.ts), with a scripted microphone. Never a real microphone, never a paste.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { correct, pieces, toggle } from "../../../../src/web/spoken-edits.ts";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { Resampler, parseWav, pcm16FromFloat, rmsOfPcm16, wavTo16k } from "../shared/audio.ts";
import {
  applyVoicePatch,
  captureTarget,
  delivery,
  elapsedLabel,
  firstFitting,
  keysClash,
  meterLevel,
  nextRoute,
  type OverlayState,
  overlayView,
  type OverlayWords,
  parseVoiceSettings,
  pushLevel,
  restores,
  REVIEW_MS,
  reviewAct,
  SEEN_MS,
  route,
  saidOf,
  SHOT_BUDGET,
  shotSize,
  shows,
  tailUnits,
  takesShot,
  textTargets,
  timerWarns,
  VoiceProbes,
} from "../shared/dictation.ts";
import { HOOK_CODE, HoldRules, holdKeyOf, holdKeys, toggleAction } from "../shared/hold-key.ts";
import { en } from "../shared/strings/voice.ts";
import { type FlowDeps, type MicEvents, VoiceFlow } from "./voice-flow.ts";
import { cookieHeader, spaceSocketHeaders, spaceSocketUrl } from "./space-socket.ts";
import { deferredSocket, headerSocket, multipart, postForm } from "./voice-space.ts";
import { wav } from "../core/voice.ts";

describe("hold key", () => {
  const K = HOOK_CODE.rightCtrl;
  const C = 0x002e;
  test("a hold of 0.25 s alone starts, letting go stops", () => {
    const r = new HoldRules(K);
    const a = r.feed(K, true, 0);
    expect(a).toEqual({ kind: "arm", token: 1 });
    expect(r.feed(K, true, 30)).toEqual({ kind: "none" }); // a repeat
    expect(r.elapsed(1)).toEqual({ kind: "start" });
    expect(r.recording).toBe(true);
    expect(r.feed(K, false, 900)).toEqual({ kind: "stop" });
    expect(r.holding).toBe(false);
  });
  test("a tap never starts; a stale timer does nothing", () => {
    const r = new HoldRules(K);
    r.feed(K, true, 0);
    expect(r.feed(K, false, 100)).toEqual({ kind: "none" });
    expect(r.elapsed(1)).toEqual({ kind: "none" });
  });
  test("another key before the timer is a combination; one held before the press too", () => {
    const r = new HoldRules(K);
    r.feed(K, true, 0);
    r.feed(C, true, 100);
    expect(r.elapsed(1)).toEqual({ kind: "none" });
    expect(r.feed(K, false, 300)).toEqual({ kind: "none" });
    r.feed(C, false, 310);
    const s = new HoldRules(K);
    s.feed(C, true, 0);
    expect(s.feed(K, true, 10)).toEqual({ kind: "none" });
    expect(s.holding).toBe(true);
  });
  test("another key while recording cancels; its repeat does not cancel twice", () => {
    const r = new HoldRules(K);
    r.feed(K, true, 0);
    r.elapsed(1);
    expect(r.feed(C, true, 500)).toEqual({ kind: "cancel" });
    expect(r.feed(C, true, 530)).toEqual({ kind: "none" });
    expect(r.feed(K, false, 600)).toEqual({ kind: "none" });
  });
  test("a missed release is caught by the poll", () => {
    const r = new HoldRules(K);
    r.feed(K, true, 0);
    r.elapsed(1);
    expect(r.poll(true)).toEqual({ kind: "none" });
    expect(r.poll(false)).toEqual({ kind: "stop" });
    expect(r.poll(false)).toEqual({ kind: "none" });
  });
  test("a key whose release was missed long ago does not spoil a press", () => {
    const r = new HoldRules(K);
    r.feed(C, true, 0);
    expect(r.feed(K, true, 31_000)).toEqual({ kind: "arm", token: 1 });
  });
  test("the keys per system", () => {
    expect(holdKeys("darwin", "dictation")).toEqual(["rightCommand", "rightOption"]);
    expect(holdKeys("darwin", "notes")[0]).toBe("rightOption");
    expect(holdKeys("win32", "dictation")[0]).toBe("rightCtrl");
    expect(holdKeys("win32", "dictation")).not.toContain("rightCommand");
    expect(holdKeys("linux", "dictation")).toContain("pause");
    expect(holdKeyOf("rightCommand", "win32", "dictation")).toBe("rightCtrl");
    expect(holdKeyOf("rightAlt", "win32", "dictation")).toBe("rightAlt");
  });
  test("--dictate toggles", () => {
    expect(toggleAction("idle")).toBe("start");
    expect(toggleAction("recording")).toBe("stop");
    expect(toggleAction("asking")).toBe("cancel");
    expect(toggleAction("finishing")).toBe("none");
  });
});

describe("settings", () => {
  test("defaults, and every field read on its own", () => {
    const s = parseVoiceSettings({ dictation: true, dictationKey: "nope", language: "ja", notesTargets: { A: "space/order", B: 3 } }, "darwin");
    expect(s).toEqual({ dictation: true, dictationKey: "rightCommand", notes: false, notesKey: "rightOption", notesTargets: { A: "space/order" }, screenshot: true, language: "ja" });
    expect(parseVoiceSettings("garbage", "win32").dictationKey).toBe("rightCtrl");
  });
  test("a patch names known fields with values they take", () => {
    const s = parseVoiceSettings({}, "win32");
    expect(applyVoicePatch(s, { dictation: true }, "win32")?.dictation).toBe(true);
    expect(applyVoicePatch(s, { dictationKey: "rightCommand" }, "win32")).toBeNull();
    expect(applyVoicePatch(s, { language: "fr" }, "win32")).toBeNull();
    expect(applyVoicePatch(s, { other: 1 }, "win32")).toBeNull();
    expect(applyVoicePatch(s, { notesTarget: { conn: "A", target: "notes/keep" } }, "win32")?.notesTargets).toEqual({ A: "notes/keep" });
    const both = applyVoicePatch(s, { dictation: true, notes: true, notesKey: "rightCtrl" }, "win32")!;
    expect(keysClash(both)).toBe(true);
  });
});

const words: OverlayWords = {
  badgeField: "Voice input",
  badgeFieldDetail: "into the current field",
  badgeNote: (a) => `Note to ${a}`,
  badgeNoteUnknown: "Spoken note",
  badgeTry: "Try",
  badgeTryDetail: "nothing is pasted",
  shotMark: "Screenshot",
  speakNow: "Speak now",
  letGoInsert: "let go to insert",
  letGoSend: (a) => `let go to send to ${a}`,
  letGoSendUnknown: "let go to send",
  tryFooter: "click Stop",
  toggleFooter: "run it again",
  transcribing: "Transcribing…",
  checking: "Looking…",
  reviewHint: "Click struck words",
  reviewUndo: "Have them back",
  reviewRedo: (o, n) => `${o} → ${n}`,
  reviewAsSaid: "As I said it",
  insertNow: "Insert now",
  sendNow: "Send now",
  sending: (a) => `Sending to ${a}…`,
  sendingUnknown: "Sending…",
  kept: (a, l, s) => `Kept in ${a}${l ? ` · ${l}` : ""}${s ? " · with a screenshot" : ""}`,
};

describe("overlay", () => {
  const base: OverlayState = { dest: "field", phase: "listening", space: "Studio", text: "", levels: [], keyCap: "right ⌘", startedAt: 1 };
  test("listening: the badge, the placeholder, the key cap and what letting go does", () => {
    const v = overlayView(base, words);
    expect(v).toMatchObject({ tone: "field", badge: "Voice input", detail: "into the current field", words: "Speak now", placeholder: true, keyCap: "right ⌘", footer: "let go to insert", progress: false, space: "Studio" });
  });
  test("a note with its screenshot, then sending, then kept", () => {
    const n: OverlayState = { ...base, dest: "note", app: "Orders", shot: true, text: "hello" };
    expect(overlayView(n, words)).toMatchObject({ tone: "note", badge: "Note to Orders", mark: "Screenshot", words: "hello", footer: "let go to send to Orders" });
    expect(overlayView({ ...n, phase: "sending" }, words)).toMatchObject({ footer: "Sending to Orders…", progress: true, dim: true, mark: "Screenshot" });
    const k = overlayView({ ...n, phase: "kept", label: "Order #12" }, words);
    expect(k).toMatchObject({ tone: "ok", badge: "Kept in Orders · Order #12 · with a screenshot" });
    expect(k.mark).toBeUndefined();
  });
  test("a note, and how long results stay", () => {
    expect(overlayView({ ...base, phase: "note", message: "No app" }, words)).toMatchObject({ tone: "warn", words: "No app" });
    expect(shows({ phase: "kept" })).toBe(2500);
    expect(shows({ phase: "note" })).toBe(4000);
    expect(shows({ phase: "note", clipboard: true })).toBe(6000);
    expect(shows({ phase: "listening" })).toBeNull();
  });
  test("corrections: the struck words in place, what was had back beside them", () => {
    const doc = correct({ text: "Let's meet at 3 pm, no, 4 pm.", marks: [] });
    const review = { doc, checking: false, held: false, round: 1, ms: REVIEW_MS };
    const v = overlayView({ ...base, phase: "review", review }, words);
    expect(v.review).toMatchObject({ off: [], go: "Insert now", asSaid: "As I said it", ms: REVIEW_MS });
    expect(v.review!.pieces.map((p) => (p.struck ? `[${p.text}]` : p.text)).join("")).toBe("Let's meet at [3 pm]4 pm.");
    expect(v.startedAt).toBeUndefined();
    const o = overlayView({ ...base, dest: "note", phase: "review", review: { ...review, doc: toggle(doc, 0) } }, words);
    expect(o.words).toBe("Let's meet at 3 pm, no, 4 pm.");
    expect(o.review).toMatchObject({ off: [{ mark: 0, old: "3 pm", now: "4 pm" }], go: "Send now" });
    expect(o.review!.asSaid).toBeUndefined();
  });
  test("what the page and the Space may say of corrections", () => {
    expect([reviewAct({ kind: "toggle", mark: 1 }), reviewAct({ kind: "toggle" }), reviewAct({ kind: "hold" }), reviewAct({ kind: "x" }), reviewAct(null)]).toEqual([{ kind: "toggle", mark: 1 }, null, { kind: "hold", on: false }, null, null]);
    expect(saidOf({ edits: [{ kind: "fix", old: "a", now: "b", said: "c" }, { kind: "other", old: "a", now: "b", said: "c" }, 3] })).toEqual([{ kind: "fix", old: "a", now: "b", said: "c" }]);
    expect([saidOf(null), saidOf({ edits: 1 })]).toEqual([[], []]);
  });
  test("--dictate shows no key cap", () => {
    expect(overlayView({ ...base, toggle: true }, words)).toMatchObject({ footer: "run it again" });
    expect(overlayView({ ...base, toggle: true }, words).keyCap).toBeUndefined();
  });
  test("the tail: four lines, a CJK character counting twice", () => {
    expect(tailUnits("short")).toBe("short");
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const t = tailUnits(long, 40);
    expect(t.startsWith("…word")).toBe(true);
    expect(t.endsWith("word59")).toBe(true);
    expect([...tailUnits("中".repeat(100), 20)].length).toBe(11);
  });
  test("the timer and the meter", () => {
    expect(elapsedLabel(7)).toBe("0:07");
    expect(elapsedLabel(85)).toBe("1:25");
    expect(timerWarns(79)).toBe(false);
    expect(timerWarns(80)).toBe(true);
    expect([timerWarns(80, 2400), timerWarns(2390, 2400)]).toEqual([false, true]);
    expect(meterLevel(0)).toBe(0);
    expect(meterLevel(1)).toBe(1);
    expect(meterLevel(0.01)).toBeCloseTo(0.25, 2);
    const l = pushLevel([], 0.5, 4);
    expect(l).toEqual([0, 0, 0, 0.5]);
    expect(pushLevel([0.1, 0.2, 0.3, 0.4], 2, 4)).toEqual([0.2, 0.3, 0.4, 1]);
  });
});

describe("delivery and notes", () => {
  test("own field, a paste, or the clipboard; the clipboard comes back only after a paste", () => {
    expect(delivery({ ownFocused: true, canPost: false })).toBe("own");
    expect(delivery({ ownFocused: false, canPost: true })).toBe("paste");
    expect(delivery({ ownFocused: false, canPost: false })).toBe("clipboard");
    expect(restores("paste", true)).toBe(true);
    expect(restores("paste", false)).toBe(false);
    expect(restores("clipboard", true)).toBe(false);
  });
  test("targets, the chosen one, the routes", () => {
    const t = textTargets({ textTargets: [{ id: "space/order", title: "Orders", i18n: { zh: { title: "口谕" } }, kinds: ["text", "image"] }, { id: "notes/keep", title: "Notes", kinds: ["text"] }, { nope: 1 }] });
    expect(t.map((x) => x.id)).toEqual(["space/order", "notes/keep"]);
    expect(textTargets({ targets: [] })).toEqual([]);
    expect(captureTarget(t, "notes/keep")?.id).toBe("notes/keep");
    expect(captureTarget(t, "gone")?.id).toBe("space/order");
    expect(route(t[0]!, true)).toBe("image");
    expect(route(t[1]!, true)).toBe("text");
    expect(route(t[0]!, false)).toBe("text");
    expect(nextRoute({ network: false, status: 413 }, "image", false)).toBe("text");
    expect(nextRoute({ network: true, status: 0 }, "text", false)).toBe("text");
    expect(nextRoute({ network: true, status: 0 }, "text", true)).toBeNull();
    expect(nextRoute({ network: false, status: 500 }, "text", false)).toBeNull();
  });
  test("the screenshot: only for a note, its size, the first encoding that fits", () => {
    expect(takesShot("note", true, true)).toBe(true);
    expect(takesShot("field", true, true)).toBe(false);
    expect(takesShot("note", true, false)).toBe(false);
    expect(shotSize(5120, 2880, 2560)).toEqual({ width: 2560, height: 1440 });
    expect(shotSize(800, 600, 2560)).toEqual({ width: 800, height: 600 });
    const tried: number[] = [];
    const got = firstFitting((s) => {
      tried.push(s.quality);
      return new Uint8Array(s.longSide === 1600 ? 1000 : SHOT_BUDGET + 1);
    });
    expect(got?.length).toBe(1000);
    expect(tried).toEqual([80, 65, 60, 55]);
    expect(firstFitting(() => null)).toBeNull();
  });
  test("probes are kept a minute", () => {
    const p = new VoiceProbes();
    p.set("a", true, 0);
    expect(p.get("a", 59_000)).toBe(true);
    expect(p.get("a", 61_000)).toBeUndefined();
    p.forget("a");
    expect(p.get("a", 0)).toBeUndefined();
  });
});

describe("audio", () => {
  test("a WAV of another rate and two channels comes out 16 kHz mono", () => {
    const n = 4800;
    const pcm = new Uint8Array(n * 4);
    const v = new DataView(pcm.buffer);
    for (let i = 0; i < n; i++) {
      v.setInt16(i * 4, 1000, true);
      v.setInt16(i * 4 + 2, 3000, true);
    }
    const file = wav(pcm, 48_000);
    // core's wav writes mono headers: make it stereo for the test.
    new DataView(file.buffer).setUint16(22, 2, true);
    const out = wavTo16k(file)!;
    expect(out.length).toBe((n / 3) * 2);
    expect(new DataView(out.buffer).getInt16(100, true)).toBeCloseTo(2000, -1);
    expect(parseWav(new Uint8Array([1, 2, 3]))).toBeNull();
  });
  test("resampling keeps time; levels from PCM16", () => {
    const r = new Resampler(8000);
    expect(r.push(new Float32Array(800)).length).toBeGreaterThanOrEqual(1599);
    expect(rmsOfPcm16(pcm16FromFloat(new Float32Array(160).fill(0.5)))).toBeCloseTo(0.5, 2);
    expect(rmsOfPcm16(new Uint8Array(0))).toBe(0);
  });
});

// ---------------------------------------------------------------- the flow against the fake Space

let fake: FakeSpace;
beforeAll(() => {
  fake = startFakeSpace();
});
afterAll(() => fake.stop());
beforeEach(() => {
  fake.setMode("ready");
  Object.assign(fake.voice, { speech: "live", live: [], clips: [], notes: [], captureFail: [], noTargets: false, heard: null, results: null, framesPerPartial: 4, corrections: false, edits: null, editsMs: 0 });
});

const say = (key: keyof typeof en, vars: Record<string, string> = {}) => en[key].replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);

/** 1.5 s of a tone, as the microphone would hand it over in 100 ms pieces. */
function speech(ms = 1500): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let t = 0; t < ms; t += 100) {
    const f = new Float32Array(1600);
    for (let i = 0; i < f.length; i++) f[i] = 0.2 * Math.sin((2 * Math.PI * 220 * (t * 16 + i)) / 16000);
    out.push(pcm16FromFloat(f));
  }
  return out;
}

type Harness = { flow: VoiceFlow; overlays: (OverlayState | null)[]; reports: string[]; fields: string[]; clipboard: string[]; tried: unknown[]; mic: { started: number; stopped: number } };

function harness(o: { status?: string; shot?: Uint8Array | null; target?: string; micFail?: "denied"; silent?: boolean } = {}): Harness {
  const overlays: (OverlayState | null)[] = [];
  const reports: string[] = [];
  const fields: string[] = [];
  const clipboard: string[] = [];
  const tried: unknown[] = [];
  const mic = { started: 0, stopped: 0 };
  let feeding: ReturnType<typeof setInterval> | null = null;
  const jsonCall = async (method: string, path: string, body?: unknown) => {
    const { SpaceClient } = await import("./space-client.ts");
    const c = new SpaceClient(fake.url, (u, init) => fetch(u, { ...init, redirect: "manual" }));
    return method === "GET" ? c.get(path) : c.send(method, path, body);
  };
  const deps: FlowDeps = {
    now: () => Date.now(),
    after: (ms, fn) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    say,
    lang: () => "en",
    space: () => ({ id: "A", name: "Studio", status: o.status ?? "ready" }),
    getJson: (_c, p) => jsonCall("GET", p),
    postJson: (_c, p, b) => jsonCall("POST", p, b),
    postForm: (_c, p, f, file) => postForm((u, init) => fetch(u, { ...init, redirect: "manual" }), fake.url, p, f, file),
    openSocket: (_c, p) => deferredSocket(async () => headerSocket(spaceSocketUrl(fake.url, p)!, spaceSocketHeaders(fake.url, "fake_access=ok", "test AISpaceDesktop/0"))),
    mic: {
      start(e: MicEvents) {
        mic.started++;
        if (o.micFail) return setTimeout(() => e.fail("denied", "not allowed"), 5) as unknown as void;
        const chunks = o.silent ? [] : speech();
        setTimeout(() => {
          e.open();
          feeding = setInterval(() => {
            const c = chunks.shift();
            if (c) e.audio(c);
          }, 5);
        }, 5);
      },
      stop() {
        mic.stopped++;
        if (feeding) clearInterval(feeding);
      },
    },
    overlay: (s) => overlays.push(s),
    deliverField: async (t) => {
      fields.push(t);
      return "paste";
    },
    toClipboard: (t) => clipboard.push(t),
    clipboardNote: () => say("voiceOnClipboard", { keys: "⌘V" }),
    shot: async () => (o.shot === undefined ? null : o.shot),
    language: () => "en",
    chosenTarget: () => o.target,
    wantsShot: (d) => d === "note" && o.shot !== undefined,
    newId: () => crypto.randomUUID(),
    tried: (r) => tried.push(r),
    report: (l) => reports.push(l),
    log: () => {},
  };
  return { flow: new VoiceFlow(deps), overlays, reports, fields, clipboard, tried, mic };
}

const until = async (fn: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

describe("flow", () => {
  test("hold, talk, let go: the live words go into the field once", async () => {
    const h = harness();
    h.flow.press("field", { keyCap: "right ⌘" });
    await until(() => fake.voice.live[0]?.audioBytes! >= 3200 * 12);
    h.flow.release("field");
    await until(() => h.fields.length === 1);
    expect(h.fields[0]).toBe("Book the train to Hangzhou on Friday and send me the plan");
    const rec = fake.voice.live[0]!;
    expect(rec.start).toMatchObject({ type: "start", format: "pcm_s16le", sample_rate: 16000, channels: 1, language: "en" });
    expect(rec.origin).toBe(fake.url);
    expect(rec.cookie).toBe(true);
    expect(rec.stopped).toBe(true);
    expect(h.overlays.some((s) => s?.phase === "listening" && s.text.includes("Book"))).toBe(true);
    expect(h.overlays.some((s) => s?.phase === "transcribing")).toBe(true);
    expect(h.overlays.at(-1)).toBeNull();
    expect(h.mic.stopped).toBeGreaterThan(0);
  });

  test("a press while one is on its way is ignored; the other key's release changes nothing", async () => {
    const h = harness();
    h.flow.press("field");
    h.flow.press("note");
    expect(h.flow.destination).toBe("field");
    await until(() => h.flow.busy === "recording" && fake.voice.live.length === 1);
    h.flow.release("note");
    expect(h.flow.busy).toBe("recording");
    h.flow.cancel();
    expect(h.flow.busy).toBe("idle");
    expect(h.fields).toEqual([]);
  });

  /** Says it and lets go. */
  const spoken = async (h: Harness, heard: string, dest: "field" | "note" | "try" = "field") => {
    Object.assign(fake.voice, { heard: [heard], corrections: true });
    h.flow.press(dest);
    await until(() => fake.voice.live[0]?.audioBytes! >= 3200 * 12);
    h.flow.release(dest);
  };
  const MEET = "Let's meet at 3 pm, no, 4 pm.";

  test("a correction said on the way is shown, then goes by itself", async () => {
    const h = harness();
    await spoken(h, MEET);
    await until(() => h.flow.busy === "review");
    expect(h.fields).toEqual([]);
    expect(h.overlays.at(-1)).toMatchObject({ phase: "review", review: { checking: false, held: false } });
    await until(() => h.fields.length === 1);
    expect(h.fields).toEqual(["Let's meet at 4 pm."]);
    expect(h.overlays.at(-1)).toBeNull();
  }, 8000);

  /** Says it in the recognizer's own steps, and lets go when all of it was heard. */
  const inSteps = async (h: Harness, results: string[][]) => {
    Object.assign(fake.voice, { results, framesPerPartial: 2, corrections: true });
    h.flow.press("field");
    await until(() => !!h.overlays.at(-1)?.text.endsWith(results.flat().at(-1)!));
  };
  const live = (h: Harness) => h.overlays.flatMap((s) => (s?.live ? [pieces(s.live).map((p) => (p.struck ? `[${p.text}]` : p.text)).join("")] : []));

  test("corrections and hesitations while the person speaks; seen by then, they wait less", async () => {
    const h = harness();
    await inSteps(h, [["Um, let's", "Um, let's meet at 3 pm", "Um, let's meet at 3 pm."], ["No,", "No, 4 pm", "No, 4 pm. Bring"]]);
    expect([...new Set(live(h))]).toEqual(["Let's", "Let's meet at 3 pm", "Let's meet at 3 pm.", "Let's meet at 3 pm. No,", "Let's meet at [3 pm]4 pm.", "Let's meet at [3 pm]4 pm. Bring"]);
    h.flow.release("field");
    await until(() => h.flow.busy === "review");
    expect(h.overlays.at(-1)?.review).toMatchObject({ ms: SEEN_MS });
    await until(() => h.fields.length === 1);
    expect(h.fields).toEqual(["Let's meet at 4 pm. Bring"]);
  }, 8000);

  test("hesitations alone are no correction: the words go at once", async () => {
    const h = harness();
    await spoken(h, "Um, let's meet at 3 pm.");
    await until(() => h.fields.length === 1);
    expect(h.fields).toEqual(["Let's meet at 3 pm."]);
    expect(h.overlays.some((s) => s?.phase === "review")).toBe(false);
  });

  test("the model is asked when the person pauses, and not again about the same words", async () => {
    const h = harness();
    Object.assign(fake.voice, { edits: [{ kind: "fix", old: "Tom", now: "Anna", said: "sorry, I mean Anna" }] });
    await inSteps(h, [["Ask Tom to review it, sorry, I mean Anna", "Ask Tom to review it, sorry, I mean Anna."]]);
    await until(() => live(h).at(-1) === "Ask [Tom]Anna to review it.");
    expect(h.flow.busy).toBe("recording");
    h.flow.release("field");
    await until(() => h.flow.busy === "review");
    expect(h.overlays.at(-1)?.review).toMatchObject({ checking: false });
    h.flow.review({ kind: "go" });
    expect(h.fields).toEqual(["Ask Anna to review it."]);
  }, 8000);

  test("struck words had back; the pointer on the card holds it", async () => {
    const h = harness();
    await spoken(h, MEET);
    await until(() => h.flow.busy === "review");
    h.flow.review({ kind: "hold", on: true });
    h.flow.review({ kind: "toggle", mark: 7 });
    h.flow.review({ kind: "toggle", mark: 0 });
    expect(h.overlays.at(-1)?.review).toMatchObject({ held: true, doc: { text: MEET } });
    await Bun.sleep(REVIEW_MS + 200);
    expect(h.fields).toEqual([]);
    h.flow.review({ kind: "go" });
    h.flow.review({ kind: "go" });
    await until(() => h.fields.length === 1);
    expect(h.fields).toEqual([MEET]);
  }, 9000);

  test("the key again: nothing while it is down, at once when let go, and no new recording", async () => {
    const h = harness();
    await spoken(h, MEET);
    await until(() => h.flow.busy === "review");
    h.flow.press("field");
    h.flow.release("note");
    expect([h.fields, h.overlays.at(-1)?.review?.held]).toEqual([[], true]);
    h.flow.release("field");
    expect(h.fields).toEqual(["Let's meet at 4 pm."]);
    expect([h.flow.busy, h.mic.started]).toEqual(["idle", 1]);
  });

  test("what the rules cannot tell the Space's model does; nothing found goes at once", async () => {
    const h = harness();
    Object.assign(fake.voice, { edits: [{ kind: "fix", old: "Tom", now: "Anna", said: "sorry, I mean Anna" }], editsMs: 150 });
    await spoken(h, "Ask Tom to review it, sorry, I mean Anna.");
    await until(() => h.flow.busy === "review");
    expect(h.overlays.at(-1)?.review).toMatchObject({ checking: true });
    await until(() => h.overlays.at(-1)?.review?.checking === false);
    h.flow.review({ kind: "go" });
    expect(h.fields).toEqual(["Ask Anna to review it."]);
    fake.voice.live = [];
    fake.voice.edits = null;
    await spoken(h, "Ask Tom to review it, sorry, I mean Anna.");
    await until(() => h.fields.length === 2);
    expect(h.fields[1]).toBe("Ask Tom to review it, sorry, I mean Anna.");
  });

  test("not waiting for the model: the words as they are, and its late answer changes nothing", async () => {
    const h = harness();
    Object.assign(fake.voice, { edits: [{ kind: "fix", old: "Tom", now: "Anna", said: "sorry, I mean Anna" }], editsMs: 300 });
    await spoken(h, "Ask Tom to review it, sorry, I mean Anna.");
    await until(() => h.flow.busy === "review");
    h.flow.review({ kind: "go" });
    await Bun.sleep(400);
    expect(h.fields).toEqual(["Ask Tom to review it, sorry, I mean Anna."]);
  });

  test("a note is sent corrected, and as said when asked; an earlier Space's words stay", async () => {
    const h = harness({ target: "notes/keep" });
    await spoken(h, MEET, "note");
    await until(() => h.flow.busy === "review");
    h.flow.review({ kind: "asSaid" });
    await until(() => fake.voice.notes.length === 1);
    expect(fake.voice.notes[0]!.text).toBe(MEET);
    await until(() => h.flow.busy === "idle");
    Object.assign(fake.voice, { live: [], heard: [MEET], corrections: false });
    h.flow.press("field");
    await until(() => fake.voice.live[0]?.audioBytes! >= 3200 * 12);
    h.flow.release("field");
    await until(() => h.fields.length === 1);
    expect(h.fields).toEqual([MEET]);
  });

  test("a Space without a live socket: the recording goes up as a clip", async () => {
    fake.voice.speech = "clip";
    const h = harness();
    h.flow.press("field");
    await until(() => h.mic.started === 1);
    await Bun.sleep(150);
    h.flow.release("field");
    await until(() => h.fields.length === 1);
    expect(fake.voice.clips.length).toBe(1);
    expect(fake.voice.clips[0]!.language).toBe("en");
    expect(h.fields[0]).toContain("Hangzhou");
  });

  test("a Space that cannot transcribe is said so and nothing is recorded", async () => {
    fake.voice.speech = "none";
    const h = harness();
    h.flow.press("field");
    await until(() => h.reports.length > 0);
    expect(h.reports[0]).toContain("cannot turn speech into text");
    expect(h.mic.started).toBe(0);
    expect(h.overlays.at(-1)).toMatchObject({ phase: "note" });
  });

  test("a Space not connected, or wanting a sign-in", async () => {
    const h = harness({ status: "signin" });
    h.flow.press("field");
    expect(h.reports[0]).toContain("Sign in to Studio");
    const u = harness({ status: "unreachable" });
    u.flow.press("field");
    expect(u.reports[0]).toContain("not connected");
  });

  test("a spoken note goes to the chosen app by the text route", async () => {
    const h = harness({ target: "notes/keep" });
    h.flow.press("note", { keyCap: "right ⌥" });
    await until(() => fake.voice.live[0]?.audioBytes! >= 3200 * 12);
    h.flow.release("note");
    await until(() => fake.voice.notes.length === 1);
    expect(fake.voice.notes[0]).toMatchObject({ route: "text", to: "notes/keep", via: "voice" });
    await until(() => h.overlays.some((s) => s?.phase === "kept"));
    expect(h.overlays.find((s) => s?.phase === "kept")).toMatchObject({ app: "Notes", label: "Note #12" });
    expect(h.overlays.some((s) => s?.phase === "sending")).toBe(true);
    expect(h.fields).toEqual([]);
  });

  test("with a screenshot: one image call to a target that takes pictures", async () => {
    const h = harness({ shot: new Uint8Array(5000).fill(7) });
    h.flow.press("note");
    await until(() => fake.voice.live[0]?.audioBytes! >= 3200 * 12);
    h.flow.release("note");
    await until(() => fake.voice.notes.length === 1);
    expect(fake.voice.notes[0]).toMatchObject({ route: "image", to: "space/order", via: "voice", file: 5000, fileType: "image/jpeg" });
    await until(() => h.overlays.some((s) => s?.phase === "kept"));
    expect(h.overlays.find((s) => s?.phase === "kept")).toMatchObject({ shot: true, label: "Order #12" });
    expect(h.overlays.some((s) => s?.phase === "listening" && s.shot)).toBe(true);
  });

  test("the picture refused (413): the words once by the text route with the same id", async () => {
    fake.voice.captureFail = [413];
    const h = harness({ shot: new Uint8Array(100) });
    h.flow.press("note");
    await until(() => fake.voice.live[0]?.audioBytes! >= 3200 * 12);
    h.flow.release("note");
    await until(() => fake.voice.notes.length === 1);
    expect(fake.voice.notes[0]!.route).toBe("text");
  });

  test("a note that does not arrive goes to the clipboard", async () => {
    fake.voice.captureFail = [500];
    const h = harness();
    h.flow.press("note");
    await until(() => fake.voice.live[0]?.audioBytes! >= 3200 * 12);
    h.flow.release("note");
    await until(() => h.clipboard.length === 1);
    expect(h.clipboard[0]).toContain("Hangzhou");
    expect(h.overlays.at(-1)).toMatchObject({ phase: "note", clipboard: true });
    expect(h.overlays.at(-1)?.message).toContain("Could not send to Orders (database is locked)");
  });

  test("no app takes notes: said so, nothing recorded", async () => {
    fake.voice.noTargets = true;
    const h = harness();
    h.flow.press("note");
    await until(() => h.reports.length > 0);
    expect(h.reports[0]).toContain("No app on Studio takes spoken notes");
    expect(h.mic.started).toBe(0);
  });

  test("the microphone refused", async () => {
    const h = harness({ micFail: "denied" });
    h.flow.press("field");
    await until(() => h.overlays.at(-1)?.phase === "note");
    expect(h.overlays.at(-1)?.message).toContain("microphone is not allowed");
    expect(h.flow.busy).toBe("idle");
  });

  test("Try it hands the words back and pastes nothing", async () => {
    const h = harness();
    h.flow.press("try");
    await until(() => fake.voice.live[0]?.audioBytes! >= 3200 * 12);
    h.flow.release("try");
    await until(() => h.tried.length === 1);
    expect(h.tried[0]).toEqual({ text: "Book the train to Hangzhou on Friday and send me the plan" });
    expect(h.fields).toEqual([]);
  });

  test("let go at once: nothing was heard", async () => {
    // The microphone opens but nothing reaches the Space before the key is let go.
    const h = harness({ silent: true });
    h.flow.press("try");
    expect(h.flow.listening).toBe(false);
    await until(() => h.flow.listening);
    expect(h.flow.busy).toBe("recording");
    expect(h.mic.started).toBe(1);
    await Bun.sleep(20);
    h.flow.release("try");
    expect(h.flow.listening).toBe(false);
    await until(() => h.tried.length === 1);
    expect(h.tried[0]).toEqual({ error: "Nothing was heard." });
  });
});

describe("the Space's calls", () => {
  test("multipart, the socket's address and headers", async () => {
    const m = multipart({ language: "en" }, { field: "file", name: "voice.wav", type: "audio/wav", data: new Uint8Array([1, 2, 3]) }, "B");
    const text = new TextDecoder().decode(m.body);
    expect(m.contentType).toBe("multipart/form-data; boundary=B");
    expect(text).toContain('name="language"\r\n\r\nen\r\n');
    expect(text).toContain('filename="voice.wav"\r\nContent-Type: audio/wav');
    expect(spaceSocketUrl("https://space.example.com/x", "/api/voice/realtime")).toBe("wss://space.example.com/api/voice/realtime");
    expect(spaceSocketUrl("http://127.0.0.1:8700", "/a")).toBe("ws://127.0.0.1:8700/a");
    expect(spaceSocketHeaders("https://s.example.com", cookieHeader([{ name: "a", value: "1" }, { name: "b", value: "2" }]), "UA")).toEqual({ Origin: "https://s.example.com", "User-Agent": "UA", Cookie: "a=1; b=2" });
    expect(spaceSocketHeaders("https://s.example.com", "", "UA")).toEqual({ Origin: "https://s.example.com", "User-Agent": "UA" });
  });
  test("the access layer: the socket without its cookie never reaches the Space; with it, it does", async () => {
    fake.setMode("access");
    const opened = (cookies: { name: string; value: string }[]) =>
      new Promise<boolean>((res) => {
        const ws = headerSocket(spaceSocketUrl(fake.url, "/api/voice/realtime")!, spaceSocketHeaders(fake.url, cookieHeader(cookies), "t"));
        ws.onopen = () => (ws.close(), res(true));
        ws.onerror = () => res(false);
      });
    expect(await opened([])).toBe(false);
    expect(await opened([{ name: "fake_access", value: "ok" }])).toBe(true);
  });
  test("an Origin other than the Space's is refused", async () => {
    const ok = await new Promise<boolean>((res) => {
      const ws = headerSocket(spaceSocketUrl(fake.url, "/api/voice/realtime")!, { Origin: "https://evil.example" });
      ws.onopen = () => res(true);
      ws.onerror = () => res(false);
    });
    expect(ok).toBe(false);
  });
});
