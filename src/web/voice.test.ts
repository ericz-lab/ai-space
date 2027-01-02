import { afterEach, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { captureProcessor, LiveVoice, partsOf, voiceLanguage, type VoiceNote, VoiceTranscript, wavOf } from "./voice.ts";

test("partials replace drafts, finals commit once, empty finals clear drafts", () => {
  const transcript = new VoiceTranscript("Existing text ");
  expect(transcript.update(0, "hel", false)).toBe("Existing text hel");
  expect(transcript.update(0, "hello", false)).toBe("Existing text hello");
  expect(transcript.update(0, "Hello.", true)).toBe("Existing text Hello.");
  expect(transcript.update(0, "stale", false)).toBe("Existing text Hello.");
  expect(transcript.update(1, "noise", false)).toBe("Existing text Hello. noise");
  expect(transcript.update(1, "", true)).toBe("Existing text Hello.");
  expect(transcript.update(2, "Next.", true)).toBe("Existing text Hello. Next.");
  expect(transcript.update(2, "Next.", true)).toBe("Existing text Hello. Next.");
  expect(new VoiceTranscript("").update(0, "Fresh", true)).toBe("Fresh");
});

test("capture emits bounded little-endian PCM and flushes its tail before stop", () => {
  const messages: (ArrayBuffer | string)[] = [];
  let Capture: any;
  runInNewContext(captureProcessor, {
    AudioWorkletProcessor: class { port = { postMessage: (data: ArrayBuffer | string) => messages.push(data), onmessage: undefined }; },
    registerProcessor: (_: string, ctor: unknown) => { Capture = ctor; },
  });
  const node = new Capture();
  for (let i = 0; i < 13; i++) node.process([[new Float32Array(128).fill(i % 2 ? -1 : 1)]]);
  expect(messages.length).toBe(1);
  expect((messages[0] as ArrayBuffer).byteLength).toBe(3200);
  const view = new DataView(messages[0] as ArrayBuffer);
  expect(view.getInt16(0, true)).toBe(32767);
  expect(view.getInt16(256, true)).toBe(-32768);
  node.port.onmessage();
  expect((messages[1] as ArrayBuffer).byteLength).toBe(128);
  expect(messages[2]).toBe("stopped");
  expect(node.process([[new Float32Array(128)]])).toBe(false);
  expect(messages.length).toBe(3);
});

test("disposing during microphone permission releases a late stream without updating UI", async () => {
  const { LiveVoice } = await import("./voice.ts");
  const contextDescriptor = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let grant!: (stream: MediaStream) => void;
  let stopped = 0;
  let closed = 0;
  const states: string[] = [];
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: class {
    state = "running";
    resume() { return Promise.resolve(); }
    close() { closed++; this.state = "closed"; return Promise.resolve(); }
  } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise<MediaStream>((resolve) => { grant = resolve; }) } } });
  const session = new LiveVoice("", () => { throw new Error("unexpected text"); }, (state) => states.push(state), () => { throw new Error("unexpected error"); });
  try {
    const started = session.start();
    await Promise.resolve();
    session.dispose();
    grant({ getTracks: () => [{ stop: () => stopped++ }] } as unknown as MediaStream);
    await started;
    expect(stopped).toBe(1);
    expect(closed).toBe(1);
    expect(states).toEqual(["connecting"]);
  } finally {
    session.dispose();
    if (contextDescriptor) Object.defineProperty(globalThis, "AudioContext", contextDescriptor);
    else Reflect.deleteProperty(globalThis, "AudioContext");
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});

test("speech before the transcriber is ready is held and sent first, then stop", async () => {
  const { LiveVoice } = await import("./voice.ts");
  const keys = ["AudioContext", "AudioWorkletNode", "WebSocket", "navigator", "location"] as const;
  const originals = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  let worklet!: { port: { onmessage?: (e: { data: ArrayBuffer | string }) => void; postMessage(data: string): void } };
  const sent: (number | string)[] = [];
  let socket!: { onopen(): void; onmessage(e: { data: string }): void };
  const states: string[] = [];
  const node = { connect() {}, disconnect() {} };
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: class {
    state = "running"; sampleRate = 16000; destination = node;
    audioWorklet = { addModule: () => Promise.resolve() };
    resume() { return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
    createMediaStreamSource() { return node; }
  } });
  Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: class {
    connect() {} disconnect() {}
    port = { postMessage: (data: string) => { if (data === "stop") { this.port.onmessage?.({ data: new ArrayBuffer(640) }); this.port.onmessage?.({ data: "stopped" }); } } } as typeof worklet.port;
    constructor() { worklet = this; }
  } });
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: class {
    static OPEN = 1;
    readyState = 1; bufferedAmount = 0;
    onopen = () => {}; onmessage = (_: { data: string }) => {}; onerror = () => {}; onclose = () => {};
    constructor() { socket = this; }
    send(data: string | ArrayBuffer) { sent.push(typeof data === "string" ? JSON.parse(data).type : data.byteLength); }
    close() { this.readyState = 3; }
  } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [], getAudioTracks: () => [] }) } } });
  Object.defineProperty(globalThis, "location", { configurable: true, value: { href: "https://space.test/", protocol: "https:" } });
  const session = new LiveVoice("", () => {}, (state) => states.push(state), (error) => { throw new Error(error); });
  try {
    await session.start();
    expect(states).toEqual(["connecting", "recording"]);
    const frame = () => worklet.port.onmessage!({ data: new ArrayBuffer(3200) });
    frame(); frame();
    socket.onopen();
    frame();
    session.stop();
    expect(states.at(-1)).toBe("transcribing");
    expect(sent).toEqual(["start"]);
    socket.onmessage({ data: JSON.stringify({ type: "ready" }) });
    expect(sent).toEqual(["start", 3200, 3200, 3200, 640, "stop"]);
    socket.onmessage({ data: JSON.stringify({ type: "done" }) });
    expect(states.at(-1)).toBe("idle");
  } finally {
    session.dispose();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("voice language follows the panel's language unless the setting names one", () => {
  // Default: the panel's language.
  expect(voiceLanguage("", "zh")).toBe("zh");
  expect(voiceLanguage("", "en")).toBe("en");
  expect(voiceLanguage("", "zh-Hans")).toBe("zh");
  // A language voice input has no code for: the provider detects it.
  expect(voiceLanguage("", "fr")).toBe("");
  expect(voiceLanguage("", "")).toBe("");
  // Detect, whatever the panel shows.
  expect(voiceLanguage("auto", "zh")).toBe("");
  // An explicit language wins over the panel's.
  expect(voiceLanguage("en", "zh")).toBe("en");
  expect(voiceLanguage("ja", "en")).toBe("ja");
  // A saved value this panel does not know is the default.
  expect(voiceLanguage("xx", "zh")).toBe("zh");
});

test("a refused microphone is told apart from any other failure", async () => {
  const { LiveVoice } = await import("./voice.ts");
  const kept = (["AudioContext", "navigator"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: class {
    state = "running";
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  } });
  try {
    for (const [name, refused] of [["NotAllowedError", true], ["NotFoundError", false]] as const) {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: () => Promise.reject(new DOMException("no", name)) } } });
      const said: unknown[] = [];
      await new LiveVoice("", () => {}, () => {}, (_, was) => said.push(!!was)).start();
      expect(said).toEqual([refused]);
    }
  } finally {
    for (const [key, descriptor] of kept) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
  }
});

const undo: (() => void)[] = [];
afterEach(() => {
  // The last first: a test with two recordings has replaced the first one's stand-ins.
  for (const f of undo.splice(0).reverse()) f();
});
const swap = (key: string, value: unknown) => {
  const was = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  undo.push(() => void (was ? Object.defineProperty(globalThis, key, was) : Reflect.deleteProperty(globalThis, key)));
};
type Track = { onended: (() => void) | null; stop(): void; stopped: boolean };
/** What `fetch` answers for a clip: the words, a refusal, or no network. */
type ClipAnswer = string | { status: number; error: string } | "offline";

/** A recording over a made-up microphone, link and clip route: `say` is 100 ms of sound each, numbered, so that what arrives can be told apart. */
async function recording(opts: { clip?: ClipAnswer[]; mics?: (() => Promise<unknown>)[]; frozen?: boolean } = {}) {
  let port!: { onmessage(e: { data: unknown }): void };
  let socket!: { onopen(): void; onmessage(e: { data: string }): void; onclose(): void; readyState: number };
  const tracks: Track[] = [], sent: unknown[] = [], clips: { url: string; frames: number[]; language: unknown }[] = [];
  const texts: string[] = [], states: string[] = [], errors: string[] = [], notes: (VoiceNote | null)[] = [];
  const node = { connect() {}, disconnect() {} };
  swap("AudioContext", class {
    state = "running"; sampleRate = 16000; destination = node; audioWorklet = { addModule: async () => {} };
    async resume() {} async close() {}
    createMediaStreamSource() { return node; }
  });
  swap("AudioWorkletNode", class {
    connect() {} disconnect() {}
    port = { onmessage: (_: { data: unknown }) => {}, postMessage: () => { if (!opts.frozen) this.port.onmessage({ data: "stopped" }); } };
    constructor() { port = this.port; }
  });
  swap("WebSocket", class {
    static OPEN = 1;
    readyState = 1; bufferedAmount = 0;
    constructor() { socket = this as never; }
    send(data: string | ArrayBuffer) { sent.push(typeof data === "string" ? JSON.parse(data).type : new Uint8Array(data)[0]); }
    close() { this.readyState = 3; }
  });
  const mic = async () => {
    const track: Track = { onended: null, stopped: false, stop() { this.stopped = true; } };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };
  const mics = [mic, ...(opts.mics ?? [])];
  swap("navigator", { mediaDevices: { getUserMedia: () => (mics.shift() ?? mic)() } });
  swap("location", { href: "https://space.test/", protocol: "https:" });
  const answers = [...(opts.clip ?? [])];
  swap("fetch", async (url: string, init: { body: FormData }) => {
    const bytes = new Uint8Array(await (init.body.get("file") as Blob).arrayBuffer());
    clips.push({ url, frames: Array.from({ length: (bytes.length - 44) / 3200 }, (_, i) => bytes[44 + i * 3200]!), language: init.body.get("language") });
    const a = answers.shift();
    if (a === undefined || a === "offline") throw new TypeError("Failed to fetch");
    return typeof a === "string" ? Response.json({ ok: true, text: a }) : Response.json({ ok: false, error: a.error }, { status: a.status });
  });
  const voice = new LiveVoice("Before", (t) => texts.push(t), (s) => states.push(s), (e) => errors.push(e), "zh", undefined, (n) => notes.push(n));
  undo.push(() => voice.dispose());
  await voice.start();
  let n = 0;
  return {
    voice, tracks, sent, clips, texts, states, errors, notes, mic,
    say: (frames: number) => { for (let i = 0; i < frames; i++) port.onmessage({ data: new Uint8Array(3200).fill(++n).buffer }); },
    hear: (event: Record<string, unknown>) => socket.onmessage({ data: JSON.stringify(event) }),
    drop: () => { socket.readyState = 3; socket.onclose?.(); },
    until: async (what: () => boolean) => { for (let i = 0; !what(); i++) { if (i > 3000) throw new Error("never happened"); await Bun.sleep(1); } },
  };
}

test("the link drops while speaking: the recording goes on, and the whole of it is transcribed at the end", async () => {
  const r = await recording({ clip: ["All of it, to the end."] });
  r.say(1);
  r.hear({ type: "ready" });
  r.hear({ type: "partial", segment_id: 0, text: "All" });
  r.say(1);
  r.drop();
  expect([r.states.at(-1), r.errors, r.notes]).toEqual(["recording", [], [{ kind: "link" }]]);
  r.say(2);
  r.voice.stop();
  await r.until(() => r.states.at(-1) === "idle");
  expect(r.clips).toEqual([{ url: "/api/voice/transcribe", frames: [1, 2, 3, 4], language: "zh" }]);
  expect(r.texts.at(-1)).toBe("Before All of it, to the end.");
  expect([r.errors, r.notes.at(-1)]).toEqual([[], null]);
});

test("the link drops in a long recording: it goes up in parts of ten minutes, and their words are joined in order", async () => {
  const r = await recording({ clip: ["The first ten minutes.", "The rest."] });
  r.hear({ type: "ready", dictation_seconds: 2400 });
  r.say(1);
  r.drop();
  r.say(6004);
  r.voice.stop();
  await r.until(() => r.states.at(-1) === "idle");
  expect(r.clips.map((c) => c.frames.length)).toEqual([6000, 5]);
  expect([r.texts.at(-1), r.errors]).toEqual(["Before The first ten minutes. The rest.", []]);
});

test("the link drops, or reports a failure, while the last words are awaited: they come from the clip", async () => {
  for (const breaks of ["drop", "error"] as const) {
    const r = await recording({ clip: ["To the end."] });
    r.hear({ type: "ready" });
    r.say(2);
    r.voice.stop();
    expect(r.sent).toEqual([1, 2, "stop"]);
    if (breaks === "drop") r.drop();
    else r.hear({ type: "error", message: "the model stopped" });
    await r.until(() => r.states.at(-1) === "idle");
    expect([r.texts.at(-1), r.errors, r.notes]).toEqual(["Before To the end.", [], []]);
  }
});

test("between two networks the clip is sent again; refused, the words shown stay and the reason is told", async () => {
  const again = await recording({ clip: ["offline", "Got through."] });
  again.say(1);
  again.drop();
  again.voice.stop();
  await again.until(() => again.states.at(-1) === "idle");
  expect([again.clips.length, again.texts.at(-1), again.errors]).toEqual([2, "Before Got through.", []]);
  const refused = await recording({ clip: [{ status: 503, error: "no provider" }] });
  refused.hear({ type: "ready" });
  refused.hear({ type: "partial", segment_id: 0, text: "Half" });
  refused.say(1);
  refused.drop();
  refused.voice.stop();
  await refused.until(() => refused.states.at(-1) === "idle");
  expect([refused.clips.length, refused.texts, refused.errors]).toEqual([1, ["Before Half"], ["no provider"]]);
});

test("a provider that takes whole recordings: the person is told when the words come", async () => {
  const r = await recording();
  r.hear({ type: "ready", words: "end" });
  r.say(2);
  expect(r.notes).toEqual([{ kind: "whole" }]);
  r.voice.stop();
  r.hear({ type: "final", segment_id: 0, text: "All of it" });
  r.hear({ type: "done" });
  expect([r.texts.at(-1), r.notes.at(-1), r.errors]).toEqual(["Before All of it", null, []]);
});

test("a refusal before it began, or a link that never was, fails at once: nothing was said yet", async () => {
  const refused = await recording();
  refused.say(1);
  refused.hear({ type: "error", message: "no live provider" });
  const never = await recording();
  never.drop();
  expect([refused.errors, never.errors]).toEqual([["no live provider"], ["Voice connection closed before completion"]]);
  expect([refused.clips, never.clips]).toEqual([[], []]);
});

test("a call takes the microphone: it ends as Stop does, with the last words, and says so", async () => {
  const r = await recording({ mics: [() => Promise.reject(new DOMException("taken", "NotReadableError"))] });
  r.hear({ type: "ready" });
  r.say(2);
  r.tracks[0]!.onended!();
  await r.until(() => r.states.at(-1) === "transcribing");
  expect(r.sent).toEqual([1, 2, "stop"]);
  r.hear({ type: "final", segment_id: 0, text: "The last words." });
  r.hear({ type: "done" });
  expect([r.states.at(-1), r.texts.at(-1), r.errors, r.notes]).toEqual(["idle", "Before The last words.", [], [{ kind: "mic" }]]);
});

test("a headset takes over: the dictation goes on with the new microphone, and gives up on one that keeps ending", async () => {
  const r = await recording();
  r.hear({ type: "ready" });
  r.say(1);
  r.tracks[0]!.onended!();
  await r.until(() => !!r.tracks[1]?.onended);
  expect([r.tracks[0]!.stopped, r.states.at(-1), r.notes]).toEqual([true, "recording", []]);
  r.say(1);
  expect(r.sent).toEqual([1, 2]);
  for (const i of [1, 2]) {
    r.tracks[i]!.onended!();
    await r.until(() => !!r.tracks[i + 1]?.onended);
  }
  r.tracks[3]!.onended!();
  await r.until(() => r.states.at(-1) === "transcribing");
  expect([r.sent.at(-1), r.tracks.length, r.tracks.every((t) => t.stopped)]).toEqual(["stop", 4, true]);
});

test("stopped while a new microphone is asked for: it is let go when it comes", async () => {
  let grant!: (s: unknown) => void;
  const r = await recording({ mics: [() => new Promise((ok) => (grant = ok))] });
  r.hear({ type: "ready" });
  r.say(1);
  r.tracks[0]!.onended!();
  r.voice.stop();
  grant(await r.mic());
  await r.until(() => r.tracks[1]!.stopped);
  expect([r.sent, r.notes]).toEqual([[1, "stop"], []]);
});

test("audio the system has suspended answers no stop: what was recorded is transcribed all the same", async () => {
  const r = await recording({ frozen: true });
  r.hear({ type: "ready" });
  r.say(1);
  r.voice.stop();
  await r.until(() => r.sent.at(-1) === "stop");
  expect(r.tracks[0]!.stopped).toBe(true);
});

test("the clip is a WAV file of 16 kHz mono PCM", async () => {
  const v = new DataView(await wavOf([new ArrayBuffer(3200), new ArrayBuffer(640)]).arrayBuffer());
  const word = (at: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => v.getUint8(at + i)));
  expect([word(0), word(8), word(12), word(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
  expect([v.getUint32(4, true), v.getUint16(22, true), v.getUint32(24, true), v.getUint32(28, true), v.getUint16(34, true), v.getUint32(40, true), v.byteLength]).toEqual([3876, 1, 16000, 32000, 16, 3840, 3884]);
});

test("Stop before the microphone gave anything, with the service ready, still asks for what it heard", async () => {
  const r = await recording();
  r.hear({ type: "ready" });
  r.voice.stop();
  expect([r.sent, r.states.at(-1)]).toEqual([["stop"], "transcribing"]);
});

/** `setTimeout` for waits of ten seconds and more: run by hand, by their length. */
function longWaits() {
  const real = globalThis.setTimeout, waits = new Map<number, () => void>();
  swap("setTimeout", (f: () => void, ms: number) => (ms < 10_000 ? real(f, ms) : void waits.set(ms, f)));
  return (ms: number) => waits.get(ms)!();
}

test("the 90 seconds: said before they are up and when they are, and the last words still come", async () => {
  const after = longWaits();
  const r = await recording();
  r.hear({ type: "ready" });
  r.say(1);
  after(80_000);
  expect([r.states.at(-1), r.notes]).toEqual(["recording", [{ kind: "ending", n: 10, max: 90 }]]);
  after(10_000);
  expect([r.states.at(-1), r.sent, r.notes.at(-1)]).toEqual(["transcribing", [1, "stop"], { kind: "limit", max: 90 }]);
  r.hear({ type: "final", segment_id: 0, text: "The last words." });
  r.hear({ type: "done" });
  expect([r.states.at(-1), r.texts.at(-1), r.notes.at(-1)]).toEqual(["idle", "Before The last words.", { kind: "limit", max: 90 }]);
});

test("the Space's own length holds from ready on, counted from what is recorded", async () => {
  const after = longWaits();
  const r = await recording();
  r.say(100);
  r.hear({ type: "ready", max_seconds: 2700, dictation_seconds: 2400 });
  after(2_380_000);
  expect(r.notes.at(-1)).toEqual({ kind: "ending", n: 10, max: 2400 });
  after(10_000);
  expect([r.states.at(-1), r.notes.at(-1)]).toEqual(["transcribing", { kind: "limit", max: 2400 }]);
});

test("a long recording is cut into parts, in order and whole", () => {
  const frames = Array.from({ length: 7 }, () => new ArrayBuffer(100));
  expect(partsOf(frames, 300).map((p) => p.length)).toEqual([3, 3, 1]);
  expect(partsOf(frames, 300).flat()).toEqual(frames);
  expect(partsOf(frames, 10_000)).toHaveLength(1);
});

test("stopped in the last ten seconds, nothing is left to say", async () => {
  const after = longWaits();
  const r = await recording();
  r.hear({ type: "ready" });
  r.say(1);
  after(80_000);
  r.voice.stop();
  after(10_000);
  expect(r.notes).toEqual([{ kind: "ending", n: 10, max: 90 }, null]);
});

test("while the model loads the limit is 50 seconds, said the same way; ready in time, the 90 hold again", async () => {
  const loads = await recording();
  loads.say(400);
  expect(loads.notes).toEqual([{ kind: "ending", n: 10, max: 50 }]);
  loads.say(100);
  expect([loads.states.at(-1), loads.notes.at(-1)]).toEqual(["transcribing", { kind: "limit", max: 50 }]);
  const ready = await recording();
  ready.say(400);
  ready.hear({ type: "ready" });
  ready.say(200);
  expect([ready.states.at(-1), ready.notes.at(-1)]).toEqual(["recording", null]);
});

test("a dictation that heard no words says so, live or from the clip", async () => {
  const live = await recording();
  live.hear({ type: "ready" });
  live.say(2);
  live.hear({ type: "partial", segment_id: 0, text: "uh" });
  live.voice.stop();
  // What was only a noise is taken back.
  live.hear({ type: "final", segment_id: 0, text: "" });
  live.hear({ type: "done" });
  expect([live.states.at(-1), live.errors, live.notes]).toEqual(["idle", [], [{ kind: "silent" }]]);
  const clip = await recording({ clip: [" "] });
  clip.say(1);
  clip.drop();
  clip.voice.stop();
  await clip.until(() => clip.states.at(-1) === "idle");
  expect([clip.texts, clip.errors, clip.notes.at(-1)]).toEqual([[], [], { kind: "silent" }]);
});

test("words from the live link stay when the clip has none, and nothing is said of silence", async () => {
  const r = await recording({ clip: [""] });
  r.hear({ type: "ready" });
  r.hear({ type: "partial", segment_id: 0, text: "Half" });
  r.say(1);
  r.drop();
  r.voice.stop();
  await r.until(() => r.states.at(-1) === "idle");
  expect([r.texts.at(-1), r.notes.at(-1)]).toEqual(["Before Half", null]);
});

test("silent until its time was up: that nothing was heard; the microphone that went off is still named", async () => {
  const after = longWaits();
  const up = await recording();
  up.hear({ type: "ready" });
  up.say(1);
  after(80_000);
  after(10_000);
  up.hear({ type: "done" });
  expect(up.notes.at(-1)).toEqual({ kind: "silent" });
  const off = await recording({ mics: [() => Promise.reject(new DOMException("taken", "NotReadableError"))] });
  off.hear({ type: "ready" });
  off.say(1);
  off.tracks[0]!.onended!();
  await off.until(() => off.states.at(-1) === "transcribing");
  off.hear({ type: "done" });
  expect(off.notes).toEqual([{ kind: "mic" }]);
});
