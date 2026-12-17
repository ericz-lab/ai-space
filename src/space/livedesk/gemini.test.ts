import { describe, expect, test } from "bun:test";
import { DEFAULT_END_SILENCE_MS, GeminiLive, LIVE_TUNING, MAX_RESUMES, rulesFor, setupMessage, toolResponseMessage } from "./gemini.ts";
import type { RealtimeEvent, RealtimeOpen, RealtimeSession, ToolDecl } from "./types.ts";

/** A stand-in for the vendor's socket: records what was sent, lets the test answer and close. */
class FakeSocket {
  readyState = 0;
  binaryType = "blob";
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    if (this.readyState === 3) return;
    this.closedWith = { code, reason };
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
  }
  // ── the vendor's side ──
  accept() {
    this.readyState = 1;
    this.onopen?.();
  }
  push(msg: unknown, binary = false) {
    const text = JSON.stringify(msg);
    this.onmessage?.({ data: binary ? new TextEncoder().encode(text).buffer : text });
  }
  drop(code: number, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  json(i: number) {
    return JSON.parse(this.sent[i]!);
  }
  last() {
    return JSON.parse(this.sent.at(-1)!);
  }
}

const TOOLS: ToolDecl[] = [
  { name: "computer", description: "act", parameters: { type: "object", properties: { commands: { type: "string" } } } },
  { name: "confirm", description: "ask", parameters: { type: "object" }, blocking: true },
];

function harness(model = "gemini-4-live", over: Partial<RealtimeOpen> = {}) {
  const sockets: FakeSocket[] = [];
  const events: RealtimeEvent[] = [];
  const adapter = new GeminiLive({
    target: { url: "wss://live.test/ws", headers: { "x-goog-api-key": "k-123" }, model },
    connect: (url, headers) => {
      const s = new FakeSocket(url, headers);
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    setupTimeoutMs: 50,
  });
  const opening = adapter.open({ model: `gem/${model}`, system: "You help.", tools: TOOLS, language: "en-GB", onEvent: (e) => events.push(e), ...over });
  return { sockets, events, opening, sock: () => sockets.at(-1)! };
}

async function opened(model?: string, over?: Partial<RealtimeOpen>) {
  const h = harness(model, over);
  h.sock().accept();
  h.sock().push({ setupComplete: {} });
  const session = await h.opening;
  return { ...h, session };
}

describe("setup", () => {
  test("the first message is the setup: model, audio, transcription, tools, language, compression, resumption", async () => {
    const h = harness();
    expect(h.sock().url).toBe("wss://live.test/ws");
    expect(h.sock().headers).toEqual({ "x-goog-api-key": "k-123" });
    h.sock().accept();
    expect(h.sock().json(0)).toEqual({
      setup: {
        model: "models/gemini-4-live",
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { languageCode: "en-GB" } },
        systemInstruction: { parts: [{ text: "You help." }] },
        tools: [{ functionDeclarations: [
          { name: "computer", description: "act", parametersJsonSchema: TOOLS[0]!.parameters, behavior: "NON_BLOCKING" },
          { name: "confirm", description: "ask", parametersJsonSchema: { type: "object" }, behavior: "BLOCKING" },
        ] }],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 1200 } },
        contextWindowCompression: { slidingWindow: {} },
        sessionResumption: {},
      },
    });
    h.sock().push({ setupComplete: {} });
    await h.opening;
    expect(h.events).toEqual([{ type: "ready", model: "gem/gemini-4-live" }]);
  });

  test("nothing is sent before setupComplete; no language and no tools leave their fields out", async () => {
    const h = harness("gemini-4-live", { language: "", tools: [] });
    h.sock().accept();
    const setup = h.sock().json(0).setup;
    expect(setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] });
    expect(setup.tools).toBeUndefined();
    h.sock().push({ setupComplete: {} });
    const s = await h.opening;
    s.sendText("hi");
    expect(h.sock().sent).toHaveLength(2);
  });

  test("a model that refuses behavior and scheduling (3.1) gets neither, nor a language", async () => {
    const { session, sock } = await opened("gemini-3.1-flash-live-preview");
    const setup = sock().json(0).setup;
    expect(setup.tools[0].functionDeclarations.map((d: Record<string, unknown>) => d.behavior)).toEqual([undefined, undefined]);
    expect(setup.generationConfig.speechConfig).toBeUndefined();
    session.sendToolResult({ id: "c1", name: "computer" }, { ok: true }, "silent");
    expect(sock().last()).toEqual({ toolResponse: { functionResponses: [{ id: "c1", name: "computer", response: { ok: true } }] } });
  });

  test("extended thinking takes only NON_BLOCKING and no scheduling; 2.5 takes no language", () => {
    const ext = setupMessage("gemini-3.8-live-extended-thinking", { system: "", tools: TOOLS, language: "de" }).setup as Record<string, any>;
    expect(ext.tools[0].functionDeclarations.map((d: Record<string, unknown>) => d.behavior)).toEqual(["NON_BLOCKING", "NON_BLOCKING"]);
    expect(ext.systemInstruction).toBeUndefined();
    expect(rulesFor("gemini-3.8-live-extended-thinking").scheduling).toBe(false);
    const old = setupMessage("models/gemini-2.5-flash-native-audio-preview-12-2025", { system: "x", tools: [], language: "de" }).setup as Record<string, any>;
    expect(old.model).toBe("models/gemini-2.5-flash-native-audio-preview-12-2025");
    expect(old.generationConfig.speechConfig).toBeUndefined();
    expect(rulesFor("some-future-live")).toEqual({ behavior: "any", scheduling: true, language: true, thinking: "level" });
  });

  test("speed tuning is left out by default and sent where the model takes it", () => {
    const o = { system: "", tools: [], language: "" };
    // Only the end-of-turn pause is set by default (docs/livedesk.md#pauses).
    expect((setupMessage("gemini-4-live", o).setup as Record<string, any>).realtimeInputConfig).toEqual({ automaticActivityDetection: { silenceDurationMs: DEFAULT_END_SILENCE_MS } });
    expect(Object.keys(setupMessage("gemini-4-live", o, undefined, {}).setup as Record<string, unknown>)).not.toContain("realtimeInputConfig");
    const tuning = { thinkingLevel: "MINIMAL", mediaResolution: "MEDIA_RESOLUTION_LOW", turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY" };
    const now = setupMessage("gemini-4-live", o, undefined, tuning).setup as Record<string, any>;
    expect(now.generationConfig).toEqual({ responseModalities: ["AUDIO"], thinkingConfig: { thinkingLevel: "MINIMAL" }, mediaResolution: "MEDIA_RESOLUTION_LOW" });
    expect(now.realtimeInputConfig).toEqual({ turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY" });
    const vad = setupMessage("gemini-4-live", o, undefined, { endSilenceMs: 1500, endSensitivity: "END_SENSITIVITY_LOW", startSensitivity: "START_SENSITIVITY_LOW", prefixPaddingMs: 40 }).setup as Record<string, any>;
    expect(vad.realtimeInputConfig).toEqual({ automaticActivityDetection: { silenceDurationMs: 1500, endOfSpeechSensitivity: "END_SENSITIVITY_LOW", startOfSpeechSensitivity: "START_SENSITIVITY_LOW", prefixPaddingMs: 40 } });
    // 0: the vendor's default, nothing sent.
    expect(Object.keys(setupMessage("gemini-4-live", o, undefined, { ...LIVE_TUNING, endSilenceMs: 0 }).setup as Record<string, unknown>)).not.toContain("realtimeInputConfig");
    // 3.8 Live refuses a thinking level; 2.5 takes a budget, which is not sent.
    for (const m of ["gemini-3.8-live", "gemini-2.5-flash-native-audio-preview-12-2025"]) {
      const g = (setupMessage(m, o, undefined, tuning).setup as Record<string, any>).generationConfig;
      expect(g.thinkingConfig).toBeUndefined();
      expect(g.mediaResolution).toBe("MEDIA_RESOLUTION_LOW");
    }
  });

  test("a socket that closes before setupComplete fails open() with the code", async () => {
    const h = harness();
    h.sock().accept();
    h.sock().drop(1007, "Request contains an invalid argument.");
    await expect(h.opening).rejects.toThrow(/1007 Request contains an invalid argument/);
  });

  test("no setupComplete in time fails open() and closes the socket", async () => {
    const h = harness();
    h.sock().accept();
    await expect(h.opening).rejects.toThrow(/setupComplete/);
    expect(h.sock().closedWith?.code).toBe(1000);
  });

  test("connect throwing fails open()", async () => {
    const adapter = new GeminiLive({ target: { url: "wss://x", headers: {}, model: "m" }, connect: () => { throw new Error("bad url"); } });
    await expect(adapter.open({ model: "g/m", system: "", tools: [], onEvent: () => {} })).rejects.toThrow(/bad url/);
  });
});

describe("up", () => {
  test("audio, frames, images, text", async () => {
    const { session, sock } = await opened();
    session.sendAudio(new Uint8Array([1, 2, 3, 4]));
    expect(sock().last()).toEqual({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AQIDBA==" } } });
    session.sendFrame(new Uint8Array([255, 216]));
    expect(sock().last()).toEqual({ realtimeInput: { video: { mimeType: "image/jpeg", data: "/9g=" } } });
    session.sendImage(new Uint8Array([255, 216]), "after the click");
    expect(sock().last()).toEqual({ clientContent: { turns: [{ role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: "/9g=" } }, { text: "after the click" }] }], turnComplete: false } });
    session.sendText("what now");
    expect(sock().last()).toEqual({ realtimeInput: { text: "what now" } });
  });

  test("a subarray is encoded from its own bytes only", async () => {
    const { session, sock } = await opened();
    session.sendAudio(new Uint8Array([9, 9, 1, 2, 9]).subarray(2, 4));
    expect(sock().last().realtimeInput.audio.data).toBe(Buffer.from([1, 2]).toString("base64"));
  });

  test("tool results carry the scheduling; a blocking tool's does not", async () => {
    const { session, sock } = await opened();
    session.sendToolResult({ id: "c1", name: "computer" }, { ran: 3 }, "silent");
    expect(sock().last()).toEqual({ toolResponse: { functionResponses: [{ id: "c1", name: "computer", response: { ran: 3, scheduling: "SILENT" }, scheduling: "SILENT" }] } });
    session.sendToolResult({ id: "c2", name: "computer" }, "done", "when_idle");
    expect(sock().last().toolResponse.functionResponses[0]).toMatchObject({ response: { result: "done", scheduling: "WHEN_IDLE" }, scheduling: "WHEN_IDLE" });
    session.sendToolResult({ id: "c3", name: "computer" }, [1, 2], "interrupt");
    expect(sock().last().toolResponse.functionResponses[0].scheduling).toBe("INTERRUPT");
    session.sendToolResult({ id: "c4", name: "confirm" }, { allow: true }, "interrupt");
    expect(sock().last()).toEqual({ toolResponse: { functionResponses: [{ id: "c4", name: "confirm", response: { allow: true } }] } });
  });

  test("toolResponseMessage wraps a value that is not an object", () => {
    expect(toolResponseMessage({ id: "a", name: "b" }, undefined, "silent", false)).toEqual({ toolResponse: { functionResponses: [{ id: "a", name: "b", response: { result: null } }] } });
  });

  test("close sends a normal close once and says closed once; later sends do nothing", async () => {
    const { session, sock, events } = await opened();
    session.close("bye");
    session.close("again");
    session.sendText("late");
    expect(sock().closedWith).toEqual({ code: 1000, reason: "bye" });
    expect(events.filter((e) => e.type === "closed")).toEqual([{ type: "closed", reason: "bye" }]);
    expect(sock().sent).toHaveLength(1);
  });
});

describe("down", () => {
  test("audio, both transcripts as whole lines, turnComplete ends them", async () => {
    const { sock, events } = await opened();
    events.length = 0;
    sock().push({ serverContent: { inputTranscription: { text: "open " } } });
    sock().push({ serverContent: { inputTranscription: { text: "Safari" } } }, true);
    sock().push({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQI=" } }, { text: "thought" }] } } });
    sock().push({ serverContent: { outputTranscription: { text: "Opening" } } });
    sock().push({ serverContent: { outputTranscription: { text: " it." } } });
    sock().push({ serverContent: { turnComplete: true } });
    expect(events).toEqual([
      { type: "transcript", role: "user", text: "open ", final: false },
      { type: "transcript", role: "user", text: "open Safari", final: false },
      { type: "transcript", role: "user", text: "open Safari", final: true },
      { type: "audio", pcm: new Uint8Array([1, 2]), sampleRate: 24000 },
      { type: "transcript", role: "assistant", text: "Opening", final: false },
      { type: "transcript", role: "assistant", text: "Opening it.", final: false },
      { type: "transcript", role: "assistant", text: "Opening it.", final: true },
      { type: "turnComplete" },
    ]);
  });

  test("audio without a rate is 24 kHz", async () => {
    const { sock, events } = await opened();
    sock().push({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AA==" } }] } } });
    expect(events.at(-1)).toEqual({ type: "audio", pcm: new Uint8Array([0]), sampleRate: 24000 });
  });

  test("interrupted ends the model's line first", async () => {
    const { sock, events } = await opened();
    sock().push({ serverContent: { outputTranscription: { text: "Let me" } } });
    events.length = 0;
    sock().push({ serverContent: { interrupted: true } });
    expect(events).toEqual([{ type: "transcript", role: "assistant", text: "Let me", final: true }, { type: "interrupted" }]);
  });

  test("tool calls and their cancellation", async () => {
    const { sock, events } = await opened();
    events.length = 0;
    sock().push({ toolCall: { functionCalls: [{ id: "f1", name: "computer", args: { commands: "click 1 2" } }, { name: "screenshot" }, { id: "bad" }] } });
    expect(events).toHaveLength(1);
    const call = events[0] as Extract<RealtimeEvent, { type: "toolCall" }>;
    expect(call.calls[0]).toEqual({ id: "f1", name: "computer", args: { commands: "click 1 2" } });
    expect(call.calls[1]!.name).toBe("screenshot");
    expect(call.calls[1]!.args).toEqual({});
    expect(call.calls[1]!.id).toBeTruthy();
    expect(call.calls).toHaveLength(2);
    sock().push({ toolCallCancellation: { ids: ["f1", 7] } });
    expect(events.at(-1)).toEqual({ type: "toolCancel", ids: ["f1"] });
  });

  test("usage: prompt and tool-use prompt in, response and thoughts out", async () => {
    const { sock, events } = await opened();
    sock().push({ usageMetadata: { promptTokenCount: 100, toolUsePromptTokenCount: 5, responseTokenCount: 40, thoughtsTokenCount: 2, totalTokenCount: 147 } });
    expect(events.at(-1)).toEqual({ type: "usage", inputTokens: 105, outputTokens: 42 });
    const before = events.length;
    sock().push({ usageMetadata: { totalTokenCount: 1 } });
    expect(events).toHaveLength(before);
  });

  test("junk is ignored", async () => {
    const { sock, events } = await opened();
    const before = events.length;
    sock().onmessage?.({ data: "not json" });
    sock().onmessage?.({ data: "[1,2]" });
    sock().push({ serverContent: { modelTurn: { parts: ["x", { inlineData: { mimeType: "image/png", data: "AA==" } }] } } });
    expect(events).toHaveLength(before);
  });

  test("a vendor close with an error code: error, then closed; captions in progress end", async () => {
    const { sock, events } = await opened();
    sock().push({ serverContent: { inputTranscription: { text: "hel" } } });
    events.length = 0;
    sock().drop(1008, "policy");
    expect(events).toEqual([
      { type: "error", message: "gemini: the live socket closed (1008 policy)", retryable: false },
      { type: "transcript", role: "user", text: "hel", final: true },
      { type: "closed", reason: "gemini: the live socket closed (1008 policy)" },
    ]);
  });

  test("a normal vendor close is closed without an error", async () => {
    const { sock, events } = await opened();
    sock().drop(1000, "done");
    expect(events.at(-1)).toEqual({ type: "closed", reason: "done" });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("an abnormal close with no handle: a retryable error and closed", async () => {
    const { sock, events } = await opened();
    sock().drop(1006);
    expect(events.slice(-2)).toEqual([{ type: "error", message: "gemini: the live socket closed (1006)", retryable: true }, { type: "closed", reason: "gemini: the live socket closed (1006)" }]);
  });

  test("goAway without a handle ends the session", async () => {
    const { sock, events } = await opened();
    sock().push({ goAway: { timeLeft: "50s" } });
    expect(events.at(-1)).toEqual({ type: "closed", reason: "the vendor ends the session (time left 50s)" });
    expect(sock().closedWith?.code).toBe(1000);
  });
});

describe("resumption", () => {
  async function withHandle() {
    const h = await opened();
    h.sock().push({ sessionResumptionUpdate: { newHandle: "", resumable: false } });
    h.sock().push({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } });
    return h;
  }

  test("goAway with a handle: a new socket resumes, held messages follow, the old one is closed", async () => {
    const { session, sockets, events } = await withHandle();
    const first = sockets[0]!;
    first.push({ goAway: { timeLeft: "10s" } });
    expect(sockets).toHaveLength(2);
    const second = sockets[1]!;
    second.accept();
    expect(second.json(0).setup.sessionResumption).toEqual({ handle: "h-1" });
    // While it opens: audio is dropped, text and tool results are held.
    session.sendAudio(new Uint8Array([1]));
    session.sendText("still there?");
    session.sendToolResult({ id: "c1", name: "computer" }, { ok: true }, "silent");
    expect(second.sent).toHaveLength(1);
    expect(first.sent).toHaveLength(1);
    second.push({ setupComplete: {} });
    expect(second.sent.slice(1).map((m) => Object.keys(JSON.parse(m))[0])).toEqual(["realtimeInput", "toolResponse"]);
    expect(first.closedWith?.code).toBe(1000);
    expect(events.filter((e) => e.type === "ready" || e.type === "closed" || e.type === "error")).toEqual([{ type: "ready", model: "gem/gemini-4-live" }]);
    // The new socket now carries everything.
    session.sendText("ok");
    expect(second.last()).toEqual({ realtimeInput: { text: "ok" } });
    second.push({ serverContent: { turnComplete: true } });
    expect(events.at(-1)).toEqual({ type: "turnComplete" });
  });

  test("the old socket closing while the new one opens is not the end", async () => {
    const { sockets, events } = await withHandle();
    sockets[0]!.push({ goAway: { timeLeft: "1s" } });
    sockets[0]!.drop(1001);
    expect(events.some((e) => e.type === "closed")).toBe(false);
    sockets[1]!.accept();
    sockets[1]!.push({ setupComplete: {} });
    expect(events.some((e) => e.type === "closed")).toBe(false);
  });

  test("an abnormal drop with a handle resumes unseen", async () => {
    const { sockets, events } = await withHandle();
    sockets[0]!.drop(1011, "internal");
    expect(sockets).toHaveLength(2);
    sockets[1]!.accept();
    sockets[1]!.push({ setupComplete: {} });
    expect(events.some((e) => e.type === "closed" || e.type === "error")).toBe(false);
  });

  test("a resumed socket that fails ends the session with a retryable error", async () => {
    const { sockets, events } = await withHandle();
    sockets[0]!.push({ goAway: {} });
    sockets[1]!.drop(1006);
    expect(events.slice(-2)).toMatchObject([{ type: "error", retryable: true }, { type: "closed", reason: "the session could not be resumed" }]);
    expect(sockets[0]!.closedWith?.code).toBe(1000);
  });

  test("a resumed socket with no setupComplete in time ends the session", async () => {
    const { sockets, events } = await withHandle();
    sockets[0]!.push({ goAway: {} });
    sockets[1]!.accept();
    await Bun.sleep(80);
    expect(events.at(-1)).toEqual({ type: "closed", reason: "the session could not be resumed" });
  });

  test("resumption stops after MAX_RESUMES", async () => {
    const { sockets, events } = await withHandle();
    for (let i = 0; i < MAX_RESUMES; i++) {
      sockets.at(-1)!.drop(1011);
      sockets.at(-1)!.accept();
      sockets.at(-1)!.push({ setupComplete: {} });
    }
    expect(sockets).toHaveLength(MAX_RESUMES + 1);
    sockets.at(-1)!.drop(1011);
    expect(sockets).toHaveLength(MAX_RESUMES + 1);
    expect(events.at(-1)).toMatchObject({ type: "closed" });
  });
});

test("an onEvent that throws does not break the session", async () => {
  const sockets: FakeSocket[] = [];
  const adapter = new GeminiLive({ target: { url: "wss://x", headers: {}, model: "gemini-4-live" }, connect: (u, h) => { const s = new FakeSocket(u, h); sockets.push(s); return s as unknown as WebSocket; }, log: () => {} });
  const p = adapter.open({ model: "g/m", system: "", tools: [], onEvent: () => { throw new Error("boom"); } });
  sockets[0]!.accept();
  sockets[0]!.push({ setupComplete: {} });
  const s: RealtimeSession = await p;
  s.sendText("x");
  expect(sockets[0]!.sent).toHaveLength(2);
});

test("the adapter's tuning goes into the setup it sends (SPACE_LIVEDESK_END_SILENCE_MS)", async () => {
  const sockets: FakeSocket[] = [];
  const adapter = new GeminiLive({ target: { url: "wss://x", headers: {}, model: "gemini-4-live" }, connect: (u, h) => { const s = new FakeSocket(u, h); sockets.push(s); return s as unknown as WebSocket; }, tuning: { endSilenceMs: 2000 } });
  void adapter.open({ model: "g/m", system: "", tools: [], onEvent: () => {} }).catch(() => {});
  sockets[0]!.accept();
  expect(JSON.parse(sockets[0]!.sent[0]!).setup.realtimeInputConfig).toEqual({ automaticActivityDetection: { silenceDurationMs: 2000 } });
  sockets[0]!.drop(1000);
});
