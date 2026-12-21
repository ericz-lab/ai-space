import { describe, expect, test } from "bun:test";
import { parseProvidersYaml } from "./config.ts";
import { GEMINI_LIVE_URL, GeminiAdapter, type GeminiTiming, geminiSetup, vocabularyOf } from "./gemini.ts";
import { ProviderError, tidyTranscript } from "./types.ts";

/**
 * The gemini kind: its configuration, and its socket between live.ts's protocol and a scripted stand-in for
 * the Live API's upstream (no network).
 */

/** The Live API's side: what it was sent, and a way to answer. */
class Upstream {
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Record<string, unknown>[] = [];
  closed: { code?: number; reason?: string } | undefined;
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  /** Opens, as a socket does, later. */
  open() {
    this.onopen?.();
  }
  /** One message, as text or (as Gemini also does) a binary frame of JSON text. */
  say(msg: unknown, binary = false) {
    const text = JSON.stringify(msg);
    this.onmessage?.({ data: binary ? new TextEncoder().encode(text).buffer : text });
  }
  drop(code: number, reason = "") {
    this.onclose?.({ code, reason });
  }
  get audio() {
    return this.sent.filter((m) => (m.realtimeInput as { audio?: unknown } | undefined)?.audio);
  }
}

const SPEC = { name: "gemini", kind: "gemini" as const, apiKeyEnv: "GEMINI_API_KEY", apiKey: "test-key", model: "gemini-transcribe-live-1", url: GEMINI_LIVE_URL };
const FAST: GeminiTiming = { finalWaitMs: 40, staleDraftMs: 60, setupTimeoutMs: 200 };

/** A session as live.ts drives it: the socket from `live()`, its events and its close. */
function session(timing: Partial<GeminiTiming> = FAST) {
  const ups: Upstream[] = [];
  const adapter = new GeminiAdapter(SPEC, {
    connect: (url, headers) => {
      const u = new Upstream(url, headers);
      ups.push(u);
      return u as unknown as WebSocket;
    },
    timing,
  });
  const socket = adapter.live().open!();
  const events: Record<string, unknown>[] = [];
  let opened = false;
  let closed: { code: number; reason: string } | undefined;
  socket.onopen = () => (opened = true);
  socket.onmessage = (e) => events.push(JSON.parse(String(e.data)));
  socket.onclose = (e) => (closed = { code: e.code, reason: e.reason });
  const up = ups[0]!;
  return {
    adapter, socket, up, events,
    get opened() { return opened; },
    get closed() { return closed; },
    start: (extra: Record<string, unknown> = {}) => socket.send(JSON.stringify({ type: "start", format: "pcm_s16le", sample_rate: 16000, channels: 1, language: "zh", ...extra })),
    types: () => events.map((e) => e.type),
  };
}

const interim = (text: string) => ({ serverContent: { interimInputTranscription: { text } } });
const final = (text: string) => ({ serverContent: { inputTranscription: { text } } });

describe("gemini configuration", () => {
  test("defaults: GEMINI_API_KEY, the transcription model, Google's socket; live only; off without the key", () => {
    const on = parseProvidersYaml("speech:\n  providers:\n    gemini: { kind: gemini }\n", { GEMINI_API_KEY: "k" });
    expect(on.config.providers[0]).toEqual({ name: "gemini", kind: "gemini", apiKeyEnv: "GEMINI_API_KEY", apiKey: "k", model: "gemini-transcribe-live-1", url: GEMINI_LIVE_URL });
    expect(on.config.default).toEqual({ live: "gemini" });
    expect(on.config.off).toEqual({});
    const off = parseProvidersYaml("speech:\n  providers:\n    g: { kind: gemini, apiKeyEnv: MY_KEY, model: models/other-live }\n", {});
    expect(off.config.off).toEqual({ g: "MY_KEY is not set" });
    expect(off.config.providers[0]).toMatchObject({ apiKeyEnv: "MY_KEY", model: "other-live" });
  });

  test("it serves live only: an asr default naming it is refused; unknown keys and a plain ws:// to the internet too", () => {
    const both = "speech:\n  default: { asr: gpu, tts: gpu, live: gemini }\n  providers:\n    gpu: { kind: voice-studio }\n    gemini: { kind: gemini }\n";
    expect(parseProvidersYaml(both, {}).config.default).toEqual({ asr: "gpu", tts: "gpu", live: "gemini" });
    expect(() => parseProvidersYaml("speech:\n  default: { asr: gemini }\n  providers:\n    gemini: { kind: gemini }\n", {})).toThrow("cannot transcribe");
    expect(() => parseProvidersYaml("speech:\n  providers:\n    gemini: { kind: gemini, voice: x }\n", {})).toThrow('unknown key "voice"');
    expect(() => parseProvidersYaml("speech:\n  providers:\n    gemini: { kind: gemini, url: 'ws://example.com/x' }\n", {})).toThrow("wss://");
    expect(parseProvidersYaml("speech:\n  providers:\n    gemini: { kind: gemini, url: 'ws://127.0.0.1:9/x' }\n", {}).config.providers[0]).toMatchObject({ url: "ws://127.0.0.1:9/x" });
  });

  test("its cell: the API host, signed in by the key, cloud, unpriced; no key is an auth failure before any socket", () => {
    const a = new GeminiAdapter(SPEC);
    expect(a.state()).toEqual({ where: "generativelanguage.googleapis.com", machine: "", located: true, signedIn: true });
    expect(a.selfHosted).toBe(false);
    expect([...a.capabilities]).toEqual(["live"]);
    expect(a.cost()).toBeUndefined();
    const none = new GeminiAdapter({ ...SPEC, apiKey: undefined });
    expect(none.state()).toMatchObject({ signedIn: false, detail: "GEMINI_API_KEY is not set" });
    let err: unknown;
    try {
      none.live();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("auth");
  });
});

describe("gemini live session", () => {
  test("start becomes the setup: the model, the key in a header, the language as Gemini names it, the context as vocabulary", () => {
    const s = session();
    expect(s.up.url).toBe(GEMINI_LIVE_URL);
    expect(s.up.headers).toEqual({ "x-goog-api-key": "test-key" });
    s.up.open();
    expect(s.opened).toBe(true);
    s.start({ context: "skill, ai-space, Claude Code, skill" });
    expect(s.up.sent[0]).toEqual({ setup: { model: "models/gemini-transcribe-live-1", generationConfig: { responseModalities: ["TEXT"] }, inputAudioTranscription: { languageCodes: ["cmn-Hans-CN"], customVocabulary: ["skill", "ai-space", "Claude Code"] } } });
    // No hint, or one Gemini is not given: it detects; no context: no vocabulary.
    expect(geminiSetup("m", { type: "start", language: "" })).toEqual({ setup: { model: "models/m", generationConfig: { responseModalities: ["TEXT"] }, inputAudioTranscription: {} } });
    expect(geminiSetup("m", { language: "fr" }).setup).toMatchObject({ inputAudioTranscription: {} });
    expect(geminiSetup("m", { language: "en" }).setup).toMatchObject({ inputAudioTranscription: { languageCodes: ["en-US"] } });
    expect(vocabularyOf(Array.from({ length: 1200 }, (_, i) => `w${i}`).join(", ")).length).toBe(1000);
  });

  test("audio is held until setupComplete, then sent as base64 PCM; ready carries the protocol's fields", () => {
    const s = session();
    s.up.open();
    s.start();
    s.socket.send(new Uint8Array([1, 2, 3, 4]));
    expect(s.up.audio).toEqual([]);
    s.up.say({ setupComplete: {} }, true);
    expect(s.events[0]).toEqual({ type: "ready", sample_rate: 16000, max_seconds: 600, max_frame_bytes: 3200 });
    expect(s.up.audio).toEqual([{ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: Buffer.from([1, 2, 3, 4]).toString("base64") } } }]);
    s.socket.send(new Uint8Array([5, 6]));
    expect(s.up.audio.length).toBe(2);
  });

  test("drafts become partials of the segment under way, a final commits it once, the next segment gets the next id", () => {
    const s = session();
    s.up.open();
    s.start();
    s.up.say({ setupComplete: {} });
    s.up.say({ voiceActivity: { type: "ACTIVITY_START" } });
    s.up.say(interim("然后 打开"));
    s.up.say(interim("然后 打开谷歌浏览器, 新建一个标"));
    s.up.say(final("然后打开谷歌浏览器，新建一个标签页。"));
    s.up.say({ usageMetadata: { totalTokenCount: 12 } });
    s.up.say(interim("hello  there"));
    s.up.say(final("Hello there."));
    expect(s.events.slice(1)).toEqual([
      { type: "partial", segment_id: 0, text: "然后打开" },
      { type: "partial", segment_id: 0, text: "然后打开谷歌浏览器,新建一个标" },
      { type: "final", segment_id: 0, text: "然后打开谷歌浏览器，新建一个标签页。" },
      { type: "partial", segment_id: 1, text: "hello there" },
      { type: "final", segment_id: 1, text: "Hello there." },
    ]);
  });

  test("stop: the end of the audio, the pending final, done, close 1000", async () => {
    const s = session();
    s.up.open();
    s.start();
    s.up.say({ setupComplete: {} });
    s.up.say(interim("你好"));
    s.socket.send(JSON.stringify({ type: "stop" }));
    expect(s.up.sent.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
    expect(s.closed).toBeUndefined();
    s.up.say(final("你好。"));
    expect(s.types()).toEqual(["ready", "partial", "final", "done"]);
    expect(s.closed).toEqual({ code: 1000, reason: "done" });
    expect(s.up.closed?.code).toBe(1000);

    // Nothing under way: done at once. A stop before the setup is answered waits for it and the audio held.
    const quiet = session();
    quiet.up.open();
    quiet.start();
    quiet.socket.send(new Uint8Array([1, 2]));
    quiet.socket.send(JSON.stringify({ type: "stop" }));
    expect(quiet.up.sent.length).toBe(1);
    quiet.up.say({ setupComplete: {} });
    expect(quiet.up.sent.slice(1).map((m) => Object.keys(m.realtimeInput as object)[0])).toEqual(["audio", "audioStreamEnd"]);
    expect(quiet.types()).toEqual(["ready", "done"]);
  });

  test("no final after stop: the draft is committed as the final, tidied, then done", async () => {
    const s = session();
    s.up.open();
    s.start();
    s.up.say({ setupComplete: {} });
    s.up.say(interim("新建 一个 标签"));
    s.socket.send(JSON.stringify({ type: "stop" }));
    await Bun.sleep(FAST.finalWaitMs + 30);
    expect(s.events.slice(1)).toEqual([
      { type: "partial", segment_id: 0, text: "新建一个标签" },
      { type: "final", segment_id: 0, text: "新建一个标签" },
      { type: "done" },
    ]);
    expect(s.closed?.code).toBe(1000);
  });

  test("a draft unchanged while the session runs is committed; its late final is not sent twice", async () => {
    const s = session();
    s.up.open();
    s.start();
    s.up.say({ setupComplete: {} });
    s.up.say(interim("第一句"));
    await Bun.sleep(FAST.staleDraftMs + 30);
    expect(s.events.at(-1)).toEqual({ type: "final", segment_id: 0, text: "第一句" });
    s.up.say(final("第一句。"));
    s.up.say(interim("第二句"));
    s.up.say(final("第二句。"));
    expect(s.events.slice(1)).toEqual([
      { type: "partial", segment_id: 0, text: "第一句" },
      { type: "final", segment_id: 0, text: "第一句" },
      { type: "partial", segment_id: 1, text: "第二句" },
      { type: "final", segment_id: 1, text: "第二句。" },
    ]);
  });

  test("an upstream that never opens closes without onopen: live.ts's link failure", async () => {
    const s = session();
    s.up.drop(1006);
    expect(s.opened).toBe(false);
    expect(s.closed?.code).toBe(1006);
    expect(s.events).toEqual([]);
  });

  test("a refused key or setup, a stream that ends, an error message: an error event with its code, then the close", () => {
    const key = session();
    key.up.open();
    key.start();
    key.up.drop(1008, "API key not valid. Please pass a valid API key.");
    expect(key.events).toEqual([{ type: "error", code: "auth", message: "Gemini refused the setup (1008 API key not valid. Please pass a valid API key.)" }]);
    expect(key.closed?.code).toBe(4401);

    const model = session();
    model.up.open();
    model.start();
    model.up.drop(1007, "models/nope is not found for API version v1beta");
    expect(model.events[0]).toMatchObject({ type: "error", code: "invalid_request" });

    // Mid-session: what was heard is committed first.
    const mid = session();
    mid.up.open();
    mid.start();
    mid.up.say({ setupComplete: {} });
    mid.up.say(interim("说到一半"));
    mid.up.drop(1011, "Internal error");
    expect(mid.events.slice(1)).toEqual([
      { type: "partial", segment_id: 0, text: "说到一半" },
      { type: "final", segment_id: 0, text: "说到一半" },
      { type: "error", code: "transcription_failed", message: "Gemini closed the stream (1011 Internal error)" },
    ]);
    expect(mid.closed?.code).toBe(4500);

    const quota = session();
    quota.up.open();
    quota.start();
    quota.up.say({ error: { code: 429, message: "Resource has been exhausted", status: "RESOURCE_EXHAUSTED" } });
    expect(quota.events[0]).toMatchObject({ type: "error", code: "rate_limited" });
  });

  test("a setup never answered times out; cancel and the client's close end it quietly", async () => {
    const s = session();
    s.up.open();
    s.start();
    await Bun.sleep(FAST.setupTimeoutMs + 30);
    expect(s.events[0]).toMatchObject({ type: "error", code: "transcription_failed", message: expect.stringContaining("did not answer the setup") });

    const c = session();
    c.up.open();
    c.start();
    c.up.say({ setupComplete: {} });
    c.socket.send(JSON.stringify({ type: "cancel" }));
    expect(c.types()).toEqual(["ready"]);
    expect(c.closed).toEqual({ code: 1000, reason: "cancelled" });
    expect(c.up.closed?.code).toBe(1000);
  });

  test("tidyTranscript: stray spaces in CJK go, Latin words keep theirs", () => {
    expect(tidyTranscript(" 然后 打开谷歌浏览器, 新建一个标 ")).toBe("然后打开谷歌浏览器,新建一个标");
    expect(tidyTranscript("open  the\nfile")).toBe("open the file");
    expect(tidyTranscript("打开 Chrome 浏览器")).toBe("打开 Chrome 浏览器");
    expect(tidyTranscript("こんにちは 世界")).toBe("こんにちは世界");
    expect(tidyTranscript("안녕 하세요")).toBe("안녕 하세요");
  });
});
