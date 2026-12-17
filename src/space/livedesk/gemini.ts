import type { RealtimeTarget } from "../gateway/types.ts";
import { type Fields, fieldsOrNull, isFields } from "../decode.ts";
import type { RealtimeAdapter, RealtimeEvent, RealtimeOpen, RealtimeSession, Scheduling, ToolCall, ToolDecl } from "./types.ts";

/**
 * The Gemini Live adapter (docs/livedesk.md, docs/model-gateway.md#realtime): one `RealtimeSession`
 * over Google's BidiGenerateContent socket. The address and the key come from the gateway
 * (`ModelGateway.realtime`); this file only speaks the protocol. Field names follow Google's pages,
 * read 2026-12-15: aistudio.google.com/api-reference/live (the messages), /docs/live-api/tools
 * (function calling per model), /docs/live-api/capabilities (language, transcription, per-model
 * rules), /docs/live-api/session-management (resumption, goAway, compression).
 *
 * Captions: Gemini sends transcription in pieces with no end marker. Each `transcript` event carries
 * the whole line so far (a caption replaces its line); `final: true` ends it. The person's line ends
 * when the model starts answering (audio, its own words or a tool call) or at `turnComplete`; the
 * model's at `turnComplete` or `interrupted`.
 */

/** Opens the vendor's socket; tests pass a fake. Bun's WebSocket takes headers as its second argument. */
export type Connect = (url: string, headers: Record<string, string>) => WebSocket;

const defaultConnect: Connect = (url, headers) => new WebSocket(url, { headers } as unknown as string[]);

/** How long the vendor may take to answer `setupComplete`. */
export const SETUP_TIMEOUT_MS = 15_000;
/** The model's audio when its mime type names no rate: the Live API answers 24 kHz PCM. */
export const OUTPUT_SAMPLE_RATE = 24_000;
/** Messages held while a resumed socket opens (text, images, tool results; audio and frames are dropped). */
export const MAX_HELD = 200;
/**
 * `turnComplete` of the image's client turn. false: the picture is added and no reply is asked for, but the
 * reference says the server then "awaits additional messages before starting generation", an open client
 * turn that may hold back the reply a `WHEN_IDLE` tool response should start. true: the picture alone
 * starts the model's turn (and, on 3.8/3.1/2.5, "unconditionally interrupts generation"). Kept false, the
 * meaning the contract gives `sendImage` (never starts a reply by itself); flip it to compare on the real model.
 */
export const IMAGE_TURN_COMPLETE: boolean = false;
/** Resumptions one session may make: each connection lasts about ten minutes, a session at most 30 (docs/livedesk.md). */
export const MAX_RESUMES = 10;

/**
 * What a model accepts of the fields that differ between generations (the tools and capabilities
 * pages' tables). A field a model does not accept is left out, not sent and refused.
 *
 * - `behavior`: `any` (BLOCKING or NON_BLOCKING per declaration), `non_blocking` (only NON_BLOCKING:
 *   a declaration that asks to block is sent non-blocking), `none` (synchronous only: no field).
 * - `scheduling`: whether a function response may carry SILENT / WHEN_IDLE / INTERRUPT.
 * - `language`: whether `speechConfig.languageCode` is accepted (2.5 picks the language itself; 3.1's
 *   row says nothing, so it is left out there rather than risk a refused setup).
 */
export type ModelRules = { behavior: "any" | "non_blocking" | "none"; scheduling: boolean; language: boolean; thinking: "level" | "none" };

const CURRENT: ModelRules = { behavior: "any", scheduling: true, language: true, thinking: "level" };
const RULES: Record<string, ModelRules> = {
  "gemini-4-live": CURRENT,
  // "thinkingLevel is not supported; omit from setup" (capabilities page).
  "gemini-3.8-live": { ...CURRENT, thinking: "none" },
  "gemini-3.8-live-extended-thinking": { behavior: "non_blocking", scheduling: false, language: true, thinking: "level" },
  "gemini-3.1-flash-live-preview": { behavior: "none", scheduling: false, language: false, thinking: "level" },
};
/** The 2.5 native-audio previews come with dated suffixes; the page names `-12-2025`. They take `thinkingBudget`, not a level (not sent). */
const GEMINI_25: ModelRules = { behavior: "any", scheduling: true, language: false, thinking: "none" };

/**
 * Setup fields that change the model's speed, each left out (the vendor's default) unless set here. What was
 * measured on `gemini-4-live` on 2026-12-16 (docs/livedesk.md#speed), with a three-step task against fake tools:
 *
 * - `thinkingLevel`: the default (left out) is `MINIMAL` per the thinking page, and it still thinks: 30 to 350
 *   thought tokens a step. Setting `MINIMAL` explicitly was no faster (median 3.4 s from a result to the next
 *   call, against 1.3 s left out). `LOW` and above make scheduling and `BLOCKING` tools an error on this model.
 *   Sent only to a model whose row says `thinking: "level"`.
 * - `mediaResolution` (`MEDIA_RESOLUTION_LOW` / `_MEDIUM` / `_HIGH`): `LOW` took a screen whose picture changes
 *   every second from a median of 9.5 s (and growing, 28 s by the fifth step) to 1.8 s. Off: the sharp
 *   screenshot goes up as a video frame too, and whether small text stays readable at `LOW` was not checked.
 * - `turnCoverage` (`TURN_INCLUDES_ONLY_ACTIVITY` / `_ALL_INPUT` / `_AUDIO_ACTIVITY_AND_ALL_VIDEO`, the default
 *   from 3.1 on): `TURN_INCLUDES_ONLY_ACTIVITY` did the same, to 1.5 s. Off: frames sent while the person is
 *   silent (the sharp screenshot among them) are then left out of the turn, so the model may not see the screen.
 *
 * The session core keeps the changing frames away instead while the model works (session.ts `FRAMES_WHILE_WORKING`).
 */
export type LiveTuning = {
  thinkingLevel?: string;
  mediaResolution?: string;
  turnCoverage?: string;
  /**
   * The vendor's voice activity detection (`realtimeInputConfig.automaticActivityDetection`, docs/livedesk.md#pauses):
   * `endSilenceMs` is `silenceDurationMs`, "the required duration of detected non-speech before end-of-speech is
   * committed"; `endSensitivity` `endOfSpeechSensitivity` (`END_SENSITIVITY_HIGH`, the default, ends speech more
   * often; `END_SENSITIVITY_LOW` less often); `startSensitivity` `startOfSpeechSensitivity`; `prefixPaddingMs` the
   * audio kept from before speech was detected. Each left out (the vendor's default) unless set.
   */
  endSilenceMs?: number;
  endSensitivity?: string;
  startSensitivity?: string;
  prefixPaddingMs?: number;
};
/**
 * The pause that ends the person's turn (`silenceDurationMs`). The capabilities page (read 2026-12-16): "The
 * server's internal default is approximately 800ms", recommended 500 to 800 ms for quick turns. In the voice
 * session of 2026-12-16 the person's sentences were cut at their pauses and each piece started a task, so
 * Live Desk waits longer: 1200 ms, at the cost of every answer starting about 0.4 s later after the person
 * stops. `SPACE_LIVEDESK_END_SILENCE_MS` sets it (0: the vendor's default).
 */
export const DEFAULT_END_SILENCE_MS = 1200;
export const LIVE_TUNING: LiveTuning = { endSilenceMs: DEFAULT_END_SILENCE_MS };

/** `realtimeInputConfig` as the tuning asks it, or undefined when it asks nothing. */
function realtimeInputConfig(t: LiveTuning): Fields | undefined {
  const vad: Fields = {
    ...(t.startSensitivity ? { startOfSpeechSensitivity: t.startSensitivity } : {}),
    ...(t.endSensitivity ? { endOfSpeechSensitivity: t.endSensitivity } : {}),
    ...(t.prefixPaddingMs !== undefined ? { prefixPaddingMs: t.prefixPaddingMs } : {}),
    ...(t.endSilenceMs ? { silenceDurationMs: t.endSilenceMs } : {}),
  };
  const out: Fields = { ...(t.turnCoverage ? { turnCoverage: t.turnCoverage } : {}), ...(Object.keys(vad).length ? { automaticActivityDetection: vad } : {}) };
  return Object.keys(out).length ? out : undefined;
}

/** A model the tables do not name is taken as the current generation's. */
export function rulesFor(model: string): ModelRules {
  const m = model.replace(/^models\//, "");
  return RULES[m] ?? (m.startsWith("gemini-2.5-flash-native-audio") || m.startsWith("gemini-live-2.5") ? GEMINI_25 : CURRENT);
}

const SCHEDULING: Record<Scheduling, string> = { silent: "SILENT", when_idle: "WHEN_IDLE", interrupt: "INTERRUPT" };

/** The setup message (BidiGenerateContentSetup), with a resumption handle when one is given. */
export function setupMessage(model: string, o: Pick<RealtimeOpen, "system" | "tools" | "language">, handle?: string, tuning: LiveTuning = LIVE_TUNING): Fields {
  const rules = rulesFor(model);
  const input = realtimeInputConfig(tuning);
  const declarations = o.tools.map((t) => declaration(t, rules));
  const language = o.language?.trim();
  return {
    setup: {
      model: model.startsWith("models/") ? model : `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        ...(language && rules.language ? { speechConfig: { languageCode: language } } : {}),
        ...(tuning.thinkingLevel && rules.thinking === "level" ? { thinkingConfig: { thinkingLevel: tuning.thinkingLevel } } : {}),
        ...(tuning.mediaResolution ? { mediaResolution: tuning.mediaResolution } : {}),
      },
      ...(input ? { realtimeInputConfig: input } : {}),
      ...(o.system ? { systemInstruction: { parts: [{ text: o.system }] } } : {}),
      ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      // Audio with video is cut after two minutes without compression (session-management page).
      contextWindowCompression: { slidingWindow: {} },
      // Asked for from the start, so a goAway can be followed by a new socket that carries on.
      sessionResumption: handle ? { handle } : {},
    },
  };
}

function declaration(t: ToolDecl, rules: ModelRules): Fields {
  // ToolDecl carries JSON Schema; `parametersJsonSchema` takes it as is (no OpenAPI subset to convert to).
  const d: Fields = { name: t.name, description: t.description, parametersJsonSchema: t.parameters };
  if (rules.behavior === "any") d.behavior = t.blocking ? "BLOCKING" : "NON_BLOCKING";
  else if (rules.behavior === "non_blocking") d.behavior = "NON_BLOCKING";
  return d;
}

/**
 * A tool's result as a function response. `response` must be an object: a plain object is sent as
 * is (an `error` key marks a failure, as the API reference says), anything else as `{ result }`.
 * Scheduling is set where the API reference puts it (`FunctionResponse.scheduling`) and where the
 * tools guide's examples put it (inside `response`), so either reading takes it; it is left out for a
 * model that does not accept it and for a blocking tool, where the reference says it does not apply.
 */
export function toolResponseMessage(call: Pick<ToolCall, "id" | "name">, result: unknown, scheduling: Scheduling, withScheduling: boolean): Fields {
  const body: Fields = isFields(result) ? { ...result } : { result: result === undefined ? null : result };
  const s = SCHEDULING[scheduling];
  if (withScheduling) body.scheduling = s;
  return { toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: body, ...(withScheduling ? { scheduling: s } : {}) }] } };
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

/** The rate in a mime type such as `audio/pcm;rate=24000`. */
function rateOf(mime: string): number {
  const m = /rate=(\d+)/.exec(mime);
  const r = m ? Number(m[1]) : NaN;
  return Number.isFinite(r) && r > 0 ? r : OUTPUT_SAMPLE_RATE;
}

/** Close codes worth a resumed socket: going away, abnormal, internal error, try again later. */
const RETRYABLE_CLOSE = new Set([1001, 1006, 1011, 1012, 1013, 1014]);

export type GeminiOptions = {
  /** Where and how to open the socket: `ModelGateway.realtime(id)`. */
  target: Pick<RealtimeTarget, "url" | "headers" | "model">;
  connect?: Connect;
  setupTimeoutMs?: number;
  log?: (line: string) => void;
  /** The setup's tuning; default `LIVE_TUNING`. */
  tuning?: LiveTuning;
};

export class GeminiLive implements RealtimeAdapter {
  constructor(private readonly opts: GeminiOptions) {}

  open(o: RealtimeOpen): Promise<RealtimeSession> {
    return new Promise((resolve, reject) => {
      const s = new Session(this.opts, o, resolve, reject);
      s.start();
    });
  }
}

type Line = { text: string };

class Session implements RealtimeSession {
  private readonly connect: Connect;
  private readonly rules: ModelRules;
  private readonly blocking: Set<string>;
  private socket: WebSocket | undefined;
  /** Set once the first setupComplete came: the session is open for its caller. */
  private ready = false;
  /** A socket being set up to resume on; `socket` stays the old one until it is ready. */
  private resuming: WebSocket | undefined;
  private held: string[] = [];
  private handle: string | undefined;
  private resumes = 0;
  private ended = false;
  private setupTimer: ReturnType<typeof setTimeout> | undefined;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private user: Line = { text: "" };
  private assistant: Line = { text: "" };

  constructor(
    private readonly opts: GeminiOptions,
    private readonly o: RealtimeOpen,
    private readonly resolve: (s: RealtimeSession) => void,
    private readonly reject: (e: Error) => void,
  ) {
    this.connect = opts.connect ?? defaultConnect;
    this.rules = rulesFor(opts.target.model);
    this.blocking = new Set(o.tools.filter((t) => t.blocking).map((t) => t.name));
  }

  start(): void {
    let ws: WebSocket;
    try {
      ws = this.dial();
    } catch (e) {
      this.ended = true;
      return this.reject(new Error(`gemini: could not open the live socket: ${(e as Error).message}`));
    }
    this.socket = ws;
    this.setupTimer = setTimeout(() => {
      if (this.ready || this.ended) return;
      this.ended = true;
      this.drop(ws, 1000, "setup timed out");
      this.reject(new Error("gemini: no setupComplete within the deadline"));
    }, this.opts.setupTimeoutMs ?? SETUP_TIMEOUT_MS);
  }

  /** One socket; its first message is the setup, with the resumption handle when it resumes. */
  private dial(): WebSocket {
    const ws = this.connect(this.opts.target.url, this.opts.target.headers);
    ws.binaryType = "arraybuffer";
    const handle = this.handle;
    ws.onopen = () => {
      if (this.ended) return;
      ws.send(JSON.stringify(setupMessage(this.opts.target.model, this.o, handle, this.opts.tuning)));
    };
    ws.onmessage = (e) => this.message(ws, e.data);
    ws.onclose = (e) => this.closed(ws, e.code, e.reason);
    ws.onerror = () => {
      /* onclose follows with the code */
    };
    return ws;
  }

  // ───────────── up ─────────────

  sendAudio(pcm: Uint8Array): void {
    this.send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: b64(pcm) } } }, false);
  }

  sendFrame(jpeg: Uint8Array): void {
    this.send({ realtimeInput: { video: { mimeType: "image/jpeg", data: b64(jpeg) } } }, false);
  }

  /**
   * A client content turn (`IMAGE_TURN_COMPLETE`): added to the conversation in order. The API reference
   * says client content interrupts what the model is generating, so the session core sends it between
   * turns (after a batch of actions), not while the model speaks. The session's default sends the sharp
   * screenshot as a video frame instead (session.ts `SHARP_VIA`).
   */
  sendImage(jpeg: Uint8Array, text?: string): void {
    const parts: Fields[] = [{ inlineData: { mimeType: "image/jpeg", data: b64(jpeg) } }];
    if (text) parts.push({ text });
    this.send({ clientContent: { turns: [{ role: "user", parts }], turnComplete: IMAGE_TURN_COMPLETE } }, true);
  }

  sendText(text: string): void {
    this.send({ realtimeInput: { text } }, true);
  }

  sendToolResult(call: Pick<ToolCall, "id" | "name">, result: unknown, scheduling: Scheduling): void {
    const withScheduling = this.rules.scheduling && !this.blocking.has(call.name);
    this.send(toolResponseMessage(call, result, scheduling, withScheduling), true);
  }

  close(reason = "closed"): void {
    if (this.ended) return;
    this.end(reason);
  }

  /** `keep`: held while a resumed socket opens; audio and frames are not (they are stale by then). */
  private send(msg: Fields, keep: boolean): void {
    if (this.ended || !this.ready) return;
    const data = JSON.stringify(msg);
    if (this.resuming) {
      if (keep && this.held.length < MAX_HELD) this.held.push(data);
      return;
    }
    if (this.socket?.readyState === 1) this.socket.send(data);
  }

  // ───────────── down ─────────────

  private emit(e: RealtimeEvent): void {
    try {
      this.o.onEvent(e);
    } catch (err) {
      this.opts.log?.(`gemini: onEvent threw: ${(err as Error).message}`);
    }
  }

  private message(ws: WebSocket, data: unknown): void {
    if (this.ended || (ws !== this.socket && ws !== this.resuming)) return;
    const text = typeof data === "string" ? data : data instanceof ArrayBuffer ? new TextDecoder().decode(data) : ArrayBuffer.isView(data) ? new TextDecoder().decode(data) : undefined;
    if (text === undefined) return;
    let msg: Fields | null;
    try {
      msg = fieldsOrNull(JSON.parse(text));
    } catch {
      return;
    }
    if (!msg) return;
    if (msg.setupComplete !== undefined) return this.setupDone(ws);
    // A socket still being resumed on says nothing else before its setupComplete that matters here.
    if (ws !== this.socket) return;
    if (isFields(msg.serverContent)) this.content(msg.serverContent);
    if (isFields(msg.toolCall)) this.toolCall(msg.toolCall);
    if (isFields(msg.toolCallCancellation) && Array.isArray(msg.toolCallCancellation.ids)) {
      const ids = msg.toolCallCancellation.ids.filter((i): i is string => typeof i === "string");
      if (ids.length) this.emit({ type: "toolCancel", ids });
    }
    if (isFields(msg.usageMetadata)) this.usage(msg.usageMetadata);
    if (isFields(msg.sessionResumptionUpdate)) {
      const u = msg.sessionResumptionUpdate;
      if (u.resumable === true && typeof u.newHandle === "string" && u.newHandle) this.handle = u.newHandle;
    }
    if (msg.goAway !== undefined) {
      const left = isFields(msg.goAway) && typeof msg.goAway.timeLeft === "string" ? msg.goAway.timeLeft : "";
      this.goAway(left);
    }
  }

  private setupDone(ws: WebSocket): void {
    if (ws === this.resuming) {
      // The resumed socket carries on: the old one is closed and what was held goes out in order.
      const old = this.socket;
      this.socket = ws;
      this.resuming = undefined;
      clearTimeout(this.resumeTimer);
      if (old) this.drop(old, 1000, "resumed");
      for (const m of this.held) ws.send(m);
      this.held = [];
      this.opts.log?.(`gemini: resumed (${this.resumes})`);
      return;
    }
    if (this.ready) return;
    this.ready = true;
    clearTimeout(this.setupTimer);
    this.emit({ type: "ready", model: this.o.model });
    this.resolve(this);
  }

  private content(c: Fields): void {
    if (c.interrupted === true) {
      this.finish("assistant");
      this.emit({ type: "interrupted" });
    }
    if (isFields(c.inputTranscription) && typeof c.inputTranscription.text === "string" && c.inputTranscription.text) {
      this.grow("user", c.inputTranscription.text);
    }
    if (isFields(c.modelTurn) && Array.isArray(c.modelTurn.parts)) {
      for (const part of c.modelTurn.parts) {
        if (!isFields(part) || !isFields(part.inlineData)) continue;
        const mime = typeof part.inlineData.mimeType === "string" ? part.inlineData.mimeType : "";
        if (!mime.startsWith("audio/") || typeof part.inlineData.data !== "string") continue;
        this.finish("user");
        this.emit({ type: "audio", pcm: new Uint8Array(Buffer.from(part.inlineData.data, "base64")), sampleRate: rateOf(mime) });
      }
    }
    if (isFields(c.outputTranscription) && typeof c.outputTranscription.text === "string" && c.outputTranscription.text) {
      this.finish("user");
      this.grow("assistant", c.outputTranscription.text);
    }
    if (c.turnComplete === true) {
      this.finish("user");
      this.finish("assistant");
      this.emit({ type: "turnComplete" });
    }
  }

  private grow(role: "user" | "assistant", piece: string): void {
    const line = role === "user" ? this.user : this.assistant;
    line.text += piece;
    this.emit({ type: "transcript", role, text: line.text, final: false });
  }

  private finish(role: "user" | "assistant"): void {
    const line = role === "user" ? this.user : this.assistant;
    if (!line.text) return;
    this.emit({ type: "transcript", role, text: line.text, final: true });
    line.text = "";
  }

  private toolCall(t: Fields): void {
    if (!Array.isArray(t.functionCalls)) return;
    const calls: ToolCall[] = [];
    for (const f of t.functionCalls) {
      if (!isFields(f) || typeof f.name !== "string") continue;
      calls.push({ id: typeof f.id === "string" && f.id ? f.id : crypto.randomUUID(), name: f.name, args: isFields(f.args) ? f.args : {} });
    }
    if (!calls.length) return;
    this.finish("user");
    this.emit({ type: "toolCall", calls });
  }

  /**
   * Usage as the vendor reports it, per message: input is the prompt (and what tool use added to
   * it), output the answer and its thinking, both billed as output.
   */
  private usage(u: Fields): void {
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    const has = (k: string) => typeof u[k] === "number";
    if (!["promptTokenCount", "responseTokenCount", "toolUsePromptTokenCount", "thoughtsTokenCount"].some(has)) return;
    const inputTokens = n(u.promptTokenCount) + n(u.toolUsePromptTokenCount);
    const outputTokens = n(u.responseTokenCount) + n(u.thoughtsTokenCount);
    this.emit({ type: "usage", inputTokens, outputTokens });
  }

  /** The vendor will close this socket soon: carry on on a new one when a handle allows, else end. */
  private goAway(left: string): void {
    if (this.resuming) return;
    if (!this.resume()) this.end(`the vendor ends the session${left ? ` (time left ${left})` : ""}`);
  }

  /** Open a socket that resumes with the last handle; false when there is none or the budget is spent. */
  private resume(): boolean {
    if (!this.handle || this.resumes >= MAX_RESUMES) return false;
    this.resumes++;
    let ws: WebSocket;
    try {
      ws = this.resuming = this.dial();
    } catch (e) {
      this.opts.log?.(`gemini: could not resume: ${(e as Error).message}`);
      this.resuming = undefined;
      return false;
    }
    clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => {
      if (this.ended || this.resuming !== ws) return;
      this.emit({ type: "error", message: "gemini: the resumed socket gave no setupComplete within the deadline", retryable: true });
      this.end("the session could not be resumed");
    }, this.opts.setupTimeoutMs ?? SETUP_TIMEOUT_MS);
    return true;
  }

  private closed(ws: WebSocket, code: number, reason: string): void {
    if (this.ended) return;
    const why = `gemini: the live socket closed (${code}${reason ? ` ${reason.slice(0, 200)}` : ""})`;
    if (!this.ready) {
      // Before setupComplete: the caller's open() fails with the reason (a refused setup is 1007 or 1008).
      this.ended = true;
      clearTimeout(this.setupTimer);
      return this.reject(new Error(why));
    }
    if (ws === this.resuming) {
      // The resumed socket did not come up: the old one may still be open until its goAway runs out.
      this.resuming = undefined;
      this.held = [];
      this.emit({ type: "error", message: `could not resume: ${why}`, retryable: true });
      return this.end("the session could not be resumed");
    }
    // The old socket running out while the resumed one opens: expected, the new one takes over.
    if (ws !== this.socket || this.resuming) return;
    // A socket that dropped while a handle is held: resume once, unseen by the caller.
    if (RETRYABLE_CLOSE.has(code) && this.resume()) return;
    if (code !== 1000) this.emit({ type: "error", message: why, retryable: RETRYABLE_CLOSE.has(code) });
    this.end(code === 1000 ? reason || "closed by the vendor" : why);
  }

  private end(reason: string): void {
    this.ended = true;
    clearTimeout(this.setupTimer);
    clearTimeout(this.resumeTimer);
    this.finish("user");
    this.finish("assistant");
    for (const ws of [this.socket, this.resuming]) if (ws) this.drop(ws, 1000, reason);
    this.socket = this.resuming = undefined;
    this.held = [];
    this.emit({ type: "closed", reason });
  }

  private drop(ws: WebSocket, code: number, reason: string): void {
    try {
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason.slice(0, 120));
    } catch {
      /* already closed */
    }
  }
}
