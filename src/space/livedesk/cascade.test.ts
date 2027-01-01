import { describe, expect, test } from "bun:test";
import { parseProvidersYaml } from "../speech/config.ts";
import { SpeechService } from "../speech/service.ts";
import { SpeechStore } from "../speech/store.ts";
import type { SpeechAdapter } from "../speech/types.ts";
import { pcm16Wav, wavLayout } from "../speech/wav.ts";
import { BARGE_IN_MS, Cascade, CASCADE_AUDIO_RATE, type CascadeOptions, type CascadeSpeech, ChatStream, LIVE_DONE_MS, LIVE_FAILURES, PLACEHOLDER, resample, speechPcm, takeSentences } from "./cascade.ts";
import type { Clock } from "./session.ts";
import type { OperatorMessage, RealtimeEvent, RealtimeSession, ToolDecl } from "./types.ts";

// ───────────── stand-ins ─────────────

/** Timers that run only when the test moves the time on. */
class ManualClock implements Clock {
  t = 1_000_000;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(id: unknown) {
    if (typeof id === "number") this.timers.delete(id);
  }
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const next = [...this.timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
      await settle();
    }
    this.t = end;
    await settle();
  }
}

/** Lets the promises in flight run (fetch bodies, speech answers). */
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

/** `ms` of 16 kHz PCM: a tone at `amp`, or silence. */
function mic(ms: number, amp = 0): Uint8Array {
  const n = ms * 16;
  const s = new Int16Array(n);
  for (let i = 0; i < n; i++) s[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / 16_000) * amp);
  return new Uint8Array(s.buffer);
}

/** Speaks `ms` of audio into the session in 100 ms pieces. */
function say(s: RealtimeSession, ms: number, amp = 0) {
  for (let t = 0; t < ms; t += 100) s.sendAudio(mic(Math.min(100, ms - t), amp));
}

/** An utterance: a little silence, the voice, the end silence. */
function utter(s: RealtimeSession, voiceMs = 600) {
  say(s, 300);
  say(s, voiceMs, 5000);
  say(s, 900);
}

/** A WAV of `ms` of a constant sample at `rate`. */
function wavOf(ms: number, value = 1000, rate = 24_000): ArrayBuffer {
  const s = new Int16Array(Math.round((rate * ms) / 1000)).fill(value);
  return pcm16Wav(new Uint8Array(s.buffer), rate, 1);
}

const sse = (chunks: unknown[]) => new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
const words = (...parts: string[]) => parts.map((content) => ({ choices: [{ delta: { content } }] }));
const callChunk = (id: string, name: string, args: unknown, index = 0) => ({ choices: [{ delta: { tool_calls: [{ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
const usage = { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } };

type Answer = Response | ((signal: AbortSignal) => Promise<Response>);
/** Answers with `script(n)` for the nth request (from 1); the default is a short line. */
function gateway(script: (n: number, body: { messages: OperatorMessage[] } & Record<string, unknown>) => Answer = () => sse(words("Okay, done now."))) {
  const bodies: ({ messages: OperatorMessage[] } & Record<string, unknown>)[] = [];
  const signals: AbortSignal[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const signal = init.signal as AbortSignal;
    signals.push(signal);
    const a = script(bodies.length, body);
    return typeof a === "function" ? a(signal) : a;
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies, signals };
}

/** A request that answers only when `release` is called, or fails when aborted. */
function held() {
  let release: (r: Response) => void = () => {};
  const answer = (signal: AbortSignal) =>
    new Promise<Response>((resolve, reject) => {
      release = resolve;
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  return { answer, release: (r: Response) => release(r) };
}

type SpeakFn = (text: string, signal?: AbortSignal) => Promise<{ audio: ArrayBuffer; contentType: string }>;

function speechWith(o: { heard?: string | string[] | ((n: number) => Promise<string>); speak?: SpeakFn } = {}) {
  const transcribed: { file: Blob; language: string; context: string; caller: unknown }[] = [];
  const spoken: string[] = [];
  let n = 0;
  const speech = {
    async transcribe(caller: unknown, input: { file: Blob; language: string; context: string }) {
      transcribed.push({ ...input, caller });
      n++;
      const h = o.heard ?? "open chrome";
      const text = typeof h === "function" ? await h(n) : Array.isArray(h) ? (h[n - 1] ?? "") : h;
      return { result: { text, language: "", segments: [] }, call: {} };
    },
    async speak(_caller: unknown, input: { text: string; signal?: AbortSignal }) {
      spoken.push(input.text);
      const r = await (o.speak ?? (async () => ({ audio: wavOf(250), contentType: "audio/wav" })))(input.text, input.signal);
      return { ...r, voices: [], call: {} };
    },
  } as unknown as CascadeSpeech;
  return { speech, transcribed, spoken };
}

/**
 * A live provider behind a real SpeechService (so `openLive` and live.ts's relay run as in the Server): a socket of
 * the Space's protocol whose answers `mode` picks. `ok`: a partial per frame of audio, on stop the finals and done.
 * `error`: an error at the start. `silent`: never done.
 */
type LiveMode = "ok" | "error" | "silent";
class LiveSocket {
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  started: Record<string, unknown> | undefined;
  bytes = 0;
  stopped = false;
  closedBy = "";
  constructor(private readonly mode: LiveMode, private readonly finals: string[]) {
    queueMicrotask(() => this.onopen?.());
  }
  private say(e: unknown) {
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(e) }));
  }
  send(data: string | Uint8Array) {
    if (typeof data !== "string") {
      this.bytes += data.byteLength;
      if (this.mode === "ok") this.say({ type: "partial", segment_id: 0, text: "打开 浏览" });
      return;
    }
    const m = JSON.parse(data);
    if (m.type === "start") {
      this.started = m;
      if (this.mode === "error") {
        this.say({ type: "error", code: "transcription_failed", message: "the model fell over" });
        return queueMicrotask(() => queueMicrotask(() => this.onclose?.({ code: 4500, reason: "failed" })));
      }
      this.say({ type: "ready", sample_rate: 16000, max_seconds: 600, max_frame_bytes: 3200 });
    }
    if (m.type === "stop") {
      this.stopped = true;
      if (this.mode !== "ok") return;
      this.finals.forEach((text, i) => this.say({ type: "final", segment_id: i, text }));
      this.say({ type: "done" });
      queueMicrotask(() => queueMicrotask(() => this.onclose?.({ code: 1000, reason: "done" })));
    }
  }
  close(_code?: number, reason = "") {
    this.closedBy = reason;
  }
}

/** The speech layer with a live provider: `speechWith`'s files and speech, a SpeechService's live sessions and ledger. */
function liveSpeech(o: { mode?: LiveMode; finals?: string[]; heard?: string[]; noLive?: boolean } = {}) {
  const sockets: LiveSocket[] = [];
  const adapter: SpeechAdapter = {
    name: "fast", kind: "gemini", capabilities: new Set(["live"]), selfHosted: false, limits: {},
    state: () => ({ where: "api.test", machine: "", located: true }),
    live: () => ({ url: "", headers: {}, machine: "", open: () => {
      const s = new LiveSocket(o.mode ?? "ok", o.finals ?? ["打开浏览器。", "然后新建一个标签页。"]);
      sockets.push(s);
      return s as unknown as WebSocket;
    } }),
  };
  const yaml = o.noLive ? "speech:\n  providers:\n    cloud: { kind: openai-compatible }\n" : "speech:\n  providers:\n    fast: { kind: gemini }\n  terms: [ai-space]\n";
  const { config } = parseProvidersYaml(yaml, { GEMINI_API_KEY: "k" });
  const store = new SpeechStore(":memory:");
  const service = new SpeechService({ config, adapters: o.noLive ? [{ ...adapter, name: "cloud", kind: "openai-compatible", capabilities: new Set(["transcribe"]) }] : [adapter], store, log: () => {} });
  const files = speechWith({ heard: o.heard ?? ["heard from the file"] });
  const speech = { transcribe: files.speech.transcribe, speak: files.speech.speak, live: service.live.bind(service), liveUnavailable: service.liveUnavailable.bind(service), get terms() { return service.terms; } } as unknown as CascadeSpeech;
  return { speech, transcribed: files.transcribed, spoken: files.spoken, sockets, store };
}

const TOOLS: ToolDecl[] = [{ name: "operate", description: "hand a task over", parameters: { type: "object", properties: { task: { type: "string" } } } }];

async function harness(o: { script?: Parameters<typeof gateway>[0]; speech?: ReturnType<typeof speechWith>; opts?: Partial<CascadeOptions>; language?: string } = {}) {
  const clock = new ManualClock();
  const gw = gateway(o.script);
  const sp = o.speech ?? speechWith();
  const logs: string[] = [];
  const events: RealtimeEvent[] = [];
  const adapter = new Cascade({ link: { base: () => "http://gw.test/api/model-gateway", issue: () => ({ run: "r1", token: "sgw-r1.x" }) }, speech: sp.speech, vision: true, speak: false, endSilenceMs: 800, fetch: gw.fetch, clock, log: (l) => logs.push(l), retryMs: 0, ...o.opts });
  const session = await adapter.open({ model: "ds/deepseek-chat", system: "SYSTEM PROMPT", tools: TOOLS, ...(o.language ? { language: o.language } : {}), onEvent: (e) => events.push(e) });
  await clock.advance(0);
  const types = () => events.map((e) => e.type);
  const of = <T extends RealtimeEvent["type"]>(t: T) => events.filter((e): e is Extract<RealtimeEvent, { type: T }> => e.type === t);
  return { clock, session, events, types, of, logs, ...gw, ...sp };
}

const textOf = (m: OperatorMessage | undefined) => (m && typeof m.content === "string" ? m.content : m && Array.isArray(m.content) ? m.content.map((p) => (p.type === "text" ? p.text : "[image]")).join(" ") : "");
const images = (body: { messages: OperatorMessage[] }) => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url").map((p) => (p.type === "image_url" ? p.image_url.url : "")) : []));

// ───────────── pure parts ─────────────

describe("sentences, audio and the stream", () => {
  test("sentences: CJK and Latin ends, a short one waits for the next, the rest at the end", () => {
    expect(takeSentences("好的。我来打开 Chrome 浏览器。然后", false)).toEqual({ sentences: ["好的。我来打开 Chrome 浏览器。"], used: "好的。我来打开 Chrome 浏览器。".length });
    expect(takeSentences("Version 3.5 is out. Next", false).sentences).toEqual(["Version 3.5 is out."]);
    expect(takeSentences("好的。", false).sentences).toEqual([]);
    expect(takeSentences("好的。", true).sentences).toEqual(["好的。"]);
    expect(takeSentences("**Done**: the file is saved!", true).sentences).toEqual(["Done: the file is saved!"]);
  });

  test("resample: 16 kHz to 24 kHz is half as long again, linear between samples", () => {
    const out = resample(new Int16Array([0, 300, 600, 900]), 16_000, 24_000);
    expect(out.length).toBe(6);
    expect([...out.slice(0, 3)]).toEqual([0, 200, 400]);
  });

  test("speechPcm: 16-bit WAV at any rate to 24 kHz mono; anything else is not playable", () => {
    expect(speechPcm(wavOf(100, 1000, 24_000))!.byteLength).toBe(4800);
    expect(speechPcm(wavOf(100, 1000, 16_000))!.byteLength).toBe(4800);
    const stereo = pcm16Wav(new Uint8Array(new Int16Array([100, 300, 100, 300]).buffer), 24_000, 2);
    expect([...new Int16Array(speechPcm(stereo)!.slice().buffer)]).toEqual([200, 200]);
    expect(speechPcm(new TextEncoder().encode("ID3 an mp3").buffer)).toBeUndefined();
    const float = pcm16Wav(new Uint8Array(8), 24_000, 1);
    new DataView(float).setUint16(20, 3, true);
    expect(wavLayout(float)).toBeDefined();
    expect(speechPcm(float)).toBeUndefined();
  });

  test("the stream: words, a call put together from pieces with its extra fields, the usage", () => {
    const s = new ChatStream();
    const body = [
      'data: {"choices":[{"delta":{"content":"On it."}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","extra_content":{"google":{"thought_signature":"sig"}},"function":{"name":"operate","arguments":"{\\"ta"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"sk\\":\\"x\\"}"}}]}}]}\r\n\r\n',
      'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":3}}}\n\ndata: [DONE]\n\n',
    ].join("");
    // Cut anywhere: the pieces of a line come together.
    for (let i = 0; i < body.length; i += 7) s.feed(body.slice(i, i + 7));
    const r = s.end();
    expect(r.text).toBe("On it.");
    expect(r.calls).toEqual([{ id: "c1", name: "operate", args: { task: "x" } }]);
    const raw: unknown = r.raw;
    expect(raw).toEqual({ role: "assistant", content: "On it.", tool_calls: [{ extra_content: { google: { thought_signature: "sig" } }, id: "c1", type: "function", function: { name: "operate", arguments: '{"task":"x"}' } }] });
    expect(r.usage).toEqual({ inputTokens: 2, outputTokens: 2, cacheReadTokens: 3 });
    expect(s.done).toBe(true);
  });
});

// ───────────── the adapter ─────────────

describe("Cascade", () => {
  test("an utterance: recognised from a WAV of its length, answered with the prompt and tools, words, a call, turnComplete", async () => {
    const h = await harness({ language: "zh-CN", script: () => sse([...words("好的，", "我来打开。"), callChunk("c1", "operate", { task: "open Chrome" }), usage]) });
    expect(h.types()).toEqual(["ready"]);
    utter(h.session, 600);
    await h.clock.advance(0);
    expect(h.transcribed.length).toBe(1);
    const t = h.transcribed[0]!;
    expect(t.caller).toEqual({ app: "space", tag: "livedesk" });
    expect(t.language).toBe("zh");
    expect(t.context).toBe("");
    const wav = await t.file.arrayBuffer();
    // 300 ms of pre-roll, 600 ms of voice, 800 ms of end silence, 16 kHz s16le.
    expect(wavLayout(wav)!.dataBytes).toBe((300 + 600 + 800) * 32);
    expect(h.of("transcript")[0]).toEqual({ type: "transcript", role: "user", text: "open chrome", final: true });
    const body = h.bodies[0]!;
    expect(body.model).toBe("ds/deepseek-chat");
    expect(body.stream).toBe(true);
    expect(body.tool_choice).toBe("auto");
    expect(body.tools).toEqual([{ type: "function", function: { name: "operate", description: "hand a task over", parameters: TOOLS[0]!.parameters } }]);
    expect(textOf(body.messages[0])).toStartWith("SYSTEM PROMPT");
    expect(textOf(body.messages[0])).toContain("speech recognition");
    expect(body.messages[1]).toMatchObject({ role: "user" });
    expect(textOf(body.messages[1])).toContain("open chrome");
    const assistant = h.of("transcript").filter((e) => e.role === "assistant");
    // The whole line so far each time (how many partial events depends on how the body arrives), then the final one.
    expect(assistant.at(-1)).toEqual({ type: "transcript", role: "assistant", text: "好的，我来打开。", final: true });
    expect(assistant.slice(0, -1).every((e) => !e.final && "好的，我来打开。".startsWith(e.text))).toBe(true);
    expect(h.of("toolCall")).toEqual([{ type: "toolCall", calls: [{ id: "c1", name: "operate", args: { task: "open Chrome" } }] }]);
    expect(h.of("usage")).toEqual([{ type: "usage", inputTokens: 120, outputTokens: 30 }]);
    expect(h.types().at(-1)).toBe("turnComplete");
  });

  test("an empty recognition starts nothing; a non-streamed JSON answer is read too", async () => {
    const h = await harness({ speech: speechWith({ heard: ["  ", "hello"] }), script: () => Response.json({ choices: [{ message: { content: "Hi." } }] }) });
    utter(h.session);
    await h.clock.advance(0);
    expect(h.bodies.length).toBe(0);
    expect(h.of("transcript")).toEqual([]);
    utter(h.session);
    await h.clock.advance(0);
    expect(h.bodies.length).toBe(1);
    expect(h.of("transcript").at(-1)).toEqual({ type: "transcript", role: "assistant", text: "Hi.", final: true });
    expect(h.types().at(-1)).toBe("turnComplete");
  });

  test("a result before the next request is its tool message", async () => {
    const h = await harness({ script: (n) => (n === 1 ? sse([callChunk("c1", "operate", { task: "x" })]) : sse(words("It is open."))) });
    h.session.sendText("open it");
    await h.clock.advance(0);
    h.session.sendToolResult({ id: "c1", name: "operate" }, { outcome: "done" }, "when_idle");
    await h.clock.advance(0);
    expect(h.bodies.length).toBe(2);
    const m = h.bodies[1]!.messages;
    expect(m.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ id: "c1" }] });
    expect(m.at(-1)).toEqual({ role: "tool", tool_call_id: "c1", content: '{"outcome":"done"}' });
  });

  test("a result after the next request went out: a placeholder there, then a line that names the call", async () => {
    const second = held();
    const h = await harness({ script: (n) => (n === 1 ? sse([callChunk("c1", "operate", { task: "x" })]) : n === 2 ? second.answer : sse(words("All done now."))) });
    h.session.sendText("open it");
    await h.clock.advance(0);
    h.session.sendText("and how is the weather");
    await h.clock.advance(0);
    const m2 = h.bodies[1]!.messages;
    expect(m2.find((m) => m.role === "tool")).toEqual({ role: "tool", tool_call_id: "c1", content: PLACEHOLDER });
    expect(JSON.parse(PLACEHOLDER)).toEqual({ status: "running", note: "the result comes later" });
    // The result comes while that request runs: it waits for it to end.
    h.session.sendToolResult({ id: "c1", name: "operate" }, { outcome: "done" }, "when_idle");
    await h.clock.advance(0);
    expect(h.bodies.length).toBe(2);
    second.release(sse(words("Sunny.")));
    await h.clock.advance(0);
    expect(h.bodies.length).toBe(3);
    const last = h.bodies[2]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(textOf(last)).toContain('[result of operate (call c1)]: {"outcome":"done"}');
  });

  test("silent records the result and starts nothing; it goes with the next request", async () => {
    const h = await harness({ script: (n) => (n === 1 ? sse([callChunk("c1", "note", { text: "hi" })]) : sse(words("Okay then."))) });
    h.session.sendText("write hi");
    await h.clock.advance(0);
    h.session.sendToolResult({ id: "c1", name: "note" }, { ok: true }, "silent");
    await h.clock.advance(5000);
    expect(h.bodies.length).toBe(1);
    h.session.sendText("thanks");
    await h.clock.advance(0);
    expect(h.bodies[1]!.messages.find((m) => m.role === "tool")).toEqual({ role: "tool", tool_call_id: "c1", content: '{"ok":true}' });
  });

  test("when_idle waits for the speech queue to play out; interrupt cuts in at once", async () => {
    const h = await harness({ opts: { speak: true }, script: (n) => (n === 1 ? sse([...words("I am opening it right now. "), callChunk("c1", "operate", { task: "x" })]) : sse(words("Done with that."))) });
    h.session.sendText("open it");
    await h.clock.advance(0);
    expect(h.spoken).toEqual(["I am opening it right now."]);
    expect(h.of("audio").length).toBeGreaterThan(0);
    expect(h.of("audio").every((e) => e.sampleRate === CASCADE_AUDIO_RATE && e.pcm.byteLength <= 4800)).toBe(true);
    h.session.sendToolResult({ id: "c1", name: "operate" }, { outcome: "done" }, "when_idle");
    await h.clock.advance(0);
    // 250 ms of speech: still playing.
    expect(h.bodies.length).toBe(1);
    expect(h.types()).not.toContain("turnComplete");
    await h.clock.advance(300);
    expect(h.types()).toContain("turnComplete");
    expect(h.bodies.length).toBe(2);

    // interrupt: while a long answer is spoken, a result cuts it off and a request goes now.
    const long = await harness({ opts: { speak: true }, speech: speechWith({ speak: async (text) => ({ audio: wavOf(3000, text.startsWith("This") ? 111 : 222), contentType: "audio/wav" }) }), script: (n) => (n === 1 ? sse([...words("This is a long sentence to say. "), callChunk("c1", "confirm", {})]) : sse(words("Asking now."))) });
    long.session.sendText("delete it");
    await long.clock.advance(0);
    const first = () => long.of("audio").filter((e) => new Int16Array(e.pcm.slice().buffer)[0] === 111).length;
    const before = first();
    expect(before).toBeGreaterThan(0);
    long.session.sendToolResult({ id: "c1", name: "confirm" }, { asked: true }, "interrupt");
    await long.clock.advance(0);
    expect(long.bodies.length).toBe(2);
    await long.clock.advance(1000);
    // Nothing more of the cut-off sentence; the new answer's sentence plays.
    expect(long.spoken.at(-1)).toBe("Asking now.");
    expect(first()).toBe(before);
    expect(long.of("audio").length).toBeGreaterThan(before);
    expect(long.types()).not.toContain("interrupted");
  });

  test("when_idle waits for a running request", async () => {
    const first = held();
    const h = await harness({ script: (n) => (n === 1 ? sse([callChunk("c1", "delegate", { task: "x" })]) : n === 2 ? first.answer : sse(words("Here it is."))) });
    h.session.sendText("look it up");
    await h.clock.advance(0);
    h.session.sendText("meanwhile, hello");
    await h.clock.advance(0);
    h.session.sendToolResult({ id: "c1", name: "delegate" }, { answer: 42 }, "when_idle");
    await h.clock.advance(1000);
    expect(h.bodies.length).toBe(2);
    first.release(sse(words("Hello there.")));
    await h.clock.advance(0);
    expect(h.bodies.length).toBe(3);
  });

  test("pictures: only the newest frame, the sharp one when newer with its line, never kept in history", async () => {
    const h = await harness();
    h.session.sendFrame(new Uint8Array([1]));
    h.session.sendFrame(new Uint8Array([2]));
    h.session.sendImage(new Uint8Array([9]), "The screen after your actions.");
    await h.clock.advance(1000);
    // sendImage alone starts nothing.
    expect(h.bodies.length).toBe(0);
    h.session.sendText("what do you see");
    await h.clock.advance(0);
    const b1 = h.bodies[0]!;
    expect(images(b1)).toEqual([`data:image/jpeg;base64,${Buffer.from([9]).toString("base64")}`]);
    expect(textOf(b1.messages.at(-1))).toContain("The screen after your actions.");
    h.session.sendFrame(new Uint8Array([3]));
    h.session.sendText("and now");
    await h.clock.advance(0);
    const b2 = h.bodies[1]!;
    // One picture, the newest frame, on the last message only; the earlier turn is text alone.
    expect(images(b2)).toEqual([`data:image/jpeg;base64,${Buffer.from([3]).toString("base64")}`]);
    expect(Array.isArray(b2.messages.at(-1)!.content)).toBe(true);
    expect(b2.messages.slice(0, -1).every((m) => !Array.isArray(m.content))).toBe(true);
    expect(textOf(b2.messages.at(-1))).not.toContain("The screen after your actions.");
  });

  test("vision off: no picture at all, the sharp screenshot's line alone", async () => {
    const h = await harness({ opts: { vision: false } });
    h.session.sendFrame(new Uint8Array([1]));
    h.session.sendImage(new Uint8Array([9]), "The screen after your actions.");
    h.session.sendText("go on");
    await h.clock.advance(0);
    expect(images(h.bodies[0]!)).toEqual([]);
    expect(textOf(h.bodies[0]!.messages[0])).toContain("cannot see the screen");
    expect(textOf(h.bodies[0]!.messages.at(-1))).toContain("The screen after your actions.");
  });

  test("speech: sentences synthesised ahead and played strictly in order", async () => {
    const waits: Record<string, number> = { "First sentence here.": 50, "Second sentence here.": 0 };
    const sp = speechWith({
      speak: async (text) => {
        await Bun.sleep(waits[text] ?? 0);
        return { audio: wavOf(100, text.startsWith("First") ? 111 : 222), contentType: "audio/wav" };
      },
    });
    const h = await harness({ speech: sp, opts: { speak: true }, script: () => sse(words("First sentence here. ", "Second sentence here.")) });
    h.session.sendText("talk");
    await h.clock.advance(0);
    await Bun.sleep(80);
    await h.clock.advance(1000);
    expect(sp.spoken).toEqual(["First sentence here.", "Second sentence here."]);
    const values = h.of("audio").map((e) => new Int16Array(e.pcm.slice().buffer)[0]);
    expect(values).toEqual([111, 222]);
    expect(h.types().at(-1)).toBe("turnComplete");
  });

  test("speech that is not a PCM WAV: captions only for the session; a failed speak does not fail the turn", async () => {
    const mp3 = speechWith({ speak: async () => ({ audio: new TextEncoder().encode("ID3...").buffer, contentType: "audio/mpeg" }) });
    const a = await harness({ speech: mp3, opts: { speak: true }, script: () => sse(words("One sentence here. Two sentences here.")) });
    a.session.sendText("talk");
    await a.clock.advance(1000);
    expect(a.of("audio")).toEqual([]);
    expect(a.logs.filter((l) => l.includes("not 16-bit PCM WAV")).length).toBe(1);
    expect(a.types().at(-1)).toBe("turnComplete");
    a.session.sendText("again");
    await a.clock.advance(1000);
    expect(mp3.spoken.length).toBeLessThanOrEqual(2);

    const failing = speechWith({
      speak: async () => {
        throw new Error("tts down");
      },
    });
    const b = await harness({ speech: failing, opts: { speak: true }, script: () => sse(words("Here is the answer.")) });
    b.session.sendText("talk");
    await b.clock.advance(1000);
    expect(b.of("transcript").at(-1)).toEqual({ type: "transcript", role: "assistant", text: "Here is the answer.", final: true });
    expect(b.types().at(-1)).toBe("turnComplete");
    expect(b.types()).not.toContain("error");
  });

  test("speak off: no synthesis at all", async () => {
    const h = await harness({ opts: { speak: false } });
    h.session.sendText("talk");
    await h.clock.advance(1000);
    expect(h.spoken).toEqual([]);
    expect(h.of("audio")).toEqual([]);
    expect(h.types().at(-1)).toBe("turnComplete");
  });

  test("barge-in: sustained speech aborts the request and the queued speech, then is heard as usual", async () => {
    const first = held();
    const h = await harness({ opts: { speak: true }, speech: speechWith({ heard: ["open it", "no, stop"] }), script: (n) => (n === 1 ? first.answer : sse(words("Stopped it now."))) });
    utter(h.session);
    await h.clock.advance(0);
    expect(h.bodies.length).toBe(1);
    say(h.session, 300);
    // Less than the barge-in's 300 ms of voice: nothing yet.
    say(h.session, BARGE_IN_MS - 100, 5000);
    expect(h.types()).not.toContain("interrupted");
    say(h.session, 200, 5000);
    expect(h.types()).toContain("interrupted");
    expect(h.signals[0]!.aborted).toBe(true);
    say(h.session, 900);
    await h.clock.advance(0);
    expect(h.of("transcript").filter((e) => e.role === "user").map((e) => e.text)).toEqual(["open it", "no, stop"]);
    expect(h.bodies.length).toBe(2);

    // While it speaks: the queued sentences go and nothing more is played.
    const s2 = speechWith({ speak: async () => ({ audio: wavOf(3000), contentType: "audio/wav" }) });
    const g = await harness({ opts: { speak: true }, speech: s2, script: () => sse(words("A long first sentence. A long second sentence.")) });
    g.session.sendText("talk");
    await g.clock.advance(0);
    const played = g.of("audio").length;
    say(g.session, 300);
    say(g.session, 400, 5000);
    expect(g.types()).toContain("interrupted");
    await g.clock.advance(2000);
    expect(g.of("audio").length).toBe(played);
  });

  test("a short sound over its own speech is taken as its echo", async () => {
    const s = speechWith({ speak: async () => ({ audio: wavOf(5000), contentType: "audio/wav" }) });
    const h = await harness({ opts: { speak: true }, speech: s, script: () => sse(words("A long sentence to speak.")) });
    h.session.sendText("talk");
    await h.clock.advance(0);
    say(h.session, 300);
    say(h.session, 200, 5000);
    say(h.session, 900);
    await h.clock.advance(0);
    expect(h.transcribed.length).toBe(0);
    expect(h.types()).not.toContain("interrupted");
  });

  test("errors: 429 and 5xx are tried once more, then retryable; a refusal is not; the network is", async () => {
    const busy = await harness({ script: () => new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { "retry-after": "1" } }) });
    busy.session.sendText("hi");
    await busy.clock.advance(0);
    await busy.clock.advance(1000);
    expect(busy.bodies.length).toBe(2);
    expect(busy.of("error")).toEqual([{ type: "error", message: expect.stringContaining("slow down"), retryable: true }]);

    const once = await harness({ script: (n) => (n === 1 ? new Response("bad gateway", { status: 502 }) : sse(words("Fine now."))) });
    once.session.sendText("hi");
    await once.clock.advance(0);
    expect(once.of("error")).toEqual([]);
    expect(once.of("transcript").at(-1)).toMatchObject({ text: "Fine now.", final: true });

    const refused = await harness({ script: () => new Response('{"error":{"message":"bad request"}}', { status: 400 }) });
    refused.session.sendText("hi");
    await refused.clock.advance(0);
    expect(refused.bodies.length).toBe(1);
    expect(refused.of("error")).toEqual([{ type: "error", message: expect.stringContaining("bad request"), retryable: false }]);

    const down = await harness({
      script: () => {
        throw new TypeError("Unable to connect");
      },
    });
    down.session.sendText("hi");
    await down.clock.advance(0);
    expect(down.of("error")).toEqual([{ type: "error", message: expect.stringContaining("Unable to connect"), retryable: true }]);
  });

  test("a stream that ends before its answer: asked once more when nothing was said, else an error and nothing said twice", async () => {
    const body = (chunks: unknown[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    const finish = (reason: string | null) => ({ choices: [{ delta: {}, finish_reason: reason }] });

    const again = await harness({ script: (n) => (n === 1 ? body([finish(null), callChunk("c1", "operate", { task: "half" })]) : sse(words("Fine now."))) });
    again.session.sendText("hi");
    await again.clock.advance(0);
    expect(again.bodies.length).toBe(2);
    expect(again.of("toolCall")).toEqual([]);
    expect(again.of("transcript").filter((e) => e.role === "assistant" && e.final).map((e) => e.text)).toEqual(["Fine now."]);
    expect(again.of("error")).toEqual([]);

    const cut = await harness({ script: () => body(words("This much was said. And then")), opts: { speak: true } });
    cut.session.sendText("hi");
    await cut.clock.advance(0);
    expect(cut.bodies.length).toBe(1);
    expect(cut.spoken).toEqual(["This much was said."]);
    expect(cut.of("error")).toEqual([{ type: "error", message: expect.stringContaining("ended before its answer"), retryable: true }]);
    expect(cut.of("turnComplete")).toEqual([]);

    // A vendor that says how it finished and sends no [DONE].
    const quiet = await harness({ script: () => body([...words("All of it."), finish("stop"), usage]) });
    quiet.session.sendText("hi");
    await quiet.clock.advance(0);
    expect(quiet.of("transcript").at(-1)).toMatchObject({ text: "All of it.", final: true });
    expect(quiet.of("usage").length).toBe(1);
    expect(quiet.of("error")).toEqual([]);
  });

  test("recognition that fails is logged; three in a row end the session", async () => {
    const sp = speechWith({
      heard: async () => {
        throw new Error("asr down");
      },
    });
    const h = await harness({ speech: sp });
    utter(h.session);
    await h.clock.advance(0);
    expect(h.of("error")).toEqual([]);
    expect(h.logs.some((l) => l.includes("asr down"))).toBe(true);
    utter(h.session);
    utter(h.session);
    await h.clock.advance(0);
    expect(h.of("error")).toEqual([{ type: "error", message: expect.stringContaining("asr down"), retryable: false }]);
    expect(h.bodies.length).toBe(0);
  });

  test("close: closed once, the request aborted, nothing after", async () => {
    const r = held();
    const h = await harness({ script: () => r.answer });
    h.session.sendText("hi");
    await h.clock.advance(0);
    h.session.close("stop");
    h.session.close("again");
    await h.clock.advance(0);
    expect(h.signals[0]!.aborted).toBe(true);
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "stop" }]);
    h.session.sendText("more");
    utter(h.session);
    await h.clock.advance(1000);
    expect(h.types().at(-1)).toBe("closed");
    expect(h.bodies.length).toBe(1);
  });

  test("history stays bounded and never starts at a tool message", async () => {
    let n = 0;
    const h = await harness({ script: () => (++n % 2 ? sse([callChunk(`c${n}`, "note", {})]) : sse(words("Okay, noted."))) });
    for (let i = 0; i < 30; i++) {
      h.session.sendText(`line ${i}`);
      await h.clock.advance(0);
      h.session.sendToolResult({ id: `c${n}`, name: "note" }, { ok: true }, "silent");
    }
    const last = h.bodies.at(-1)!.messages;
    expect(last.length).toBeLessThanOrEqual(41);
    expect(last[1]!.role).not.toBe("tool");
  });
});

describe("Cascade hearing through a live session", () => {
  const userLines = (h: { of: (t: "transcript") => Extract<RealtimeEvent, { type: "transcript" }>[] }) => h.of("transcript").filter((e) => e.role === "user");

  test("captions while the person speaks, the finals joined are the line and start the turn; no file is transcribed", async () => {
    const sp = liveSpeech();
    const h = await harness({ language: "zh-CN", speech: sp, opts: { live: true } });
    utter(h.session, 600);
    await h.clock.advance(0);
    const socket = sp.sockets[0]!;
    expect(socket.started).toEqual({ type: "start", format: "pcm_s16le", sample_rate: 16000, channels: 1, language: "zh", source: "space/livedesk", context: "ai-space" });
    // The whole utterance, the pre-roll included: 300 ms before the voice, 600 ms of it, the 800 ms of silence that ended it.
    expect(socket.bytes).toBe((300 + 600 + 800) * 32);
    expect(socket.stopped).toBe(true);
    expect(userLines(h)).toEqual([
      { type: "transcript", role: "user", text: "打开浏览", final: false },
      { type: "transcript", role: "user", text: "打开浏览器。", final: false },
      { type: "transcript", role: "user", text: "打开浏览器。然后新建一个标签页。", final: false },
      { type: "transcript", role: "user", text: "打开浏览器。然后新建一个标签页。", final: true },
    ]);
    expect(h.transcribed.length).toBe(0);
    expect(h.bodies.length).toBe(1);
    expect(textOf(h.bodies[0]!.messages.at(-1))).toContain("打开浏览器。然后新建一个标签页。");
    expect(sp.store.recent()).toEqual([expect.objectContaining({ app: "space", tag: "livedesk", capability: "live", provider: "fast", status: "ok", chars: 16 })]);
  });

  test("a live session that fails: the utterance's WAV is transcribed instead; two in a row and the session only transcribes", async () => {
    const sp = liveSpeech({ mode: "error", heard: ["first", "second", "third"] });
    const h = await harness({ speech: sp, opts: { live: true } });
    utter(h.session);
    await h.clock.advance(0);
    expect(h.transcribed.length).toBe(1);
    expect(userLines(h)).toEqual([{ type: "transcript", role: "user", text: "first", final: true }]);
    expect(h.logs.some((l) => l.includes("live recognition failed") && l.includes("the model fell over"))).toBe(true);
    utter(h.session);
    await h.clock.advance(0);
    utter(h.session);
    await h.clock.advance(0);
    expect(sp.sockets.length).toBe(LIVE_FAILURES);
    expect(h.transcribed.length).toBe(3);
    expect(userLines(h).map((e) => e.text)).toEqual(["first", "second", "third"]);
    expect(h.logs.some((l) => l.includes("only transcribes"))).toBe(true);
  });

  test("no done in time after the utterance ended: transcribed instead, the live session closed and recorded", async () => {
    const sp = liveSpeech({ mode: "silent" });
    const h = await harness({ speech: sp, opts: { live: true } });
    utter(h.session);
    await h.clock.advance(0);
    expect(h.transcribed.length).toBe(0);
    expect(h.bodies.length).toBe(0);
    await h.clock.advance(LIVE_DONE_MS);
    expect(h.transcribed.length).toBe(1);
    expect(userLines(h).at(-1)).toEqual({ type: "transcript", role: "user", text: "heard from the file", final: true });
    expect(h.bodies.length).toBe(1);
    expect(sp.sockets[0]!.closedBy).toBe("client left");
    expect(sp.store.recent().length).toBe(1);
  });

  test("an echo over its own speech, and close, end the live session; barge-in keeps it: that utterance is heard live", async () => {
    const s = liveSpeech();
    const long = speechWith({ speak: async () => ({ audio: wavOf(5000), contentType: "audio/wav" }) });
    const echo = await harness({ opts: { speak: true, live: true }, speech: { ...s, speech: { ...s.speech, speak: long.speech.speak } as CascadeSpeech }, script: () => sse(words("A long sentence to speak.")) });
    echo.session.sendText("talk");
    await echo.clock.advance(0);
    say(echo.session, 300);
    say(echo.session, 200, 5000);
    say(echo.session, 900);
    await echo.clock.advance(0);
    expect(s.sockets.length).toBe(1);
    expect(s.sockets[0]!.stopped).toBe(false);
    expect(s.sockets[0]!.closedBy).toBe("client left");
    expect(s.store.recent().length).toBe(1);
    expect(echo.transcribed.length).toBe(0);

    const c = liveSpeech();
    const closing = await harness({ speech: c, opts: { live: true } });
    say(closing.session, 300);
    say(closing.session, 400, 5000);
    await closing.clock.advance(0);
    expect(c.sockets.length).toBe(1);
    closing.session.close("bye");
    await closing.clock.advance(0);
    expect(c.sockets[0]!.closedBy).toBe("client left");
    expect(c.store.recent().length).toBe(1);

    const b = liveSpeech({ finals: ["停一下"] });
    const first = held();
    const barge = await harness({ opts: { speak: true, live: true }, speech: b, script: (n) => (n === 1 ? first.answer : sse(words("Stopped it now."))) });
    barge.session.sendText("go");
    await barge.clock.advance(0);
    say(barge.session, 300);
    say(barge.session, 500, 5000);
    expect(barge.types()).toContain("interrupted");
    say(barge.session, 900);
    await barge.clock.advance(0);
    expect(b.sockets.length).toBe(1);
    expect(userLines(barge).at(-1)).toEqual({ type: "transcript", role: "user", text: "停一下", final: true });
    expect(barge.bodies.length).toBe(2);
  });

  test("setting off, or no live provider: whole-utterance transcription as before, silently", async () => {
    const off = liveSpeech();
    const h = await harness({ speech: off, opts: { live: false } });
    utter(h.session);
    await h.clock.advance(0);
    expect(off.sockets.length).toBe(0);
    expect(h.transcribed.length).toBe(1);

    const none = liveSpeech({ noLive: true });
    const n = await harness({ speech: none, opts: { live: true } });
    utter(n.session);
    await n.clock.advance(0);
    expect(none.sockets.length).toBe(0);
    expect(n.transcribed.length).toBe(1);
    expect(n.logs).toEqual([]);
    expect(userLines(n)).toEqual([{ type: "transcript", role: "user", text: "heard from the file", final: true }]);
  });
});
