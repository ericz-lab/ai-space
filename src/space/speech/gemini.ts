import { type Fields, fieldsOrNull, isFields } from "../decode.ts";
import type { GatewayLink } from "../gateway/types.ts";
import { openSocket } from "../proxy-env.ts";
import { type GeminiSpec, type LiveTarget, ProviderError, type ProviderState, type SpeechAdapter, type SpeechCapability, tidyTranscript } from "./types.ts";

/**
 * The `gemini` kind (docs/speech.md#gemini): live transcription through Google's Live API
 * (`BidiGenerateContent`) with its transcription model, translated into the Space's live protocol
 * (docs/speech.md#live-protocol). It does nothing else: no files, no speech.
 *
 *   Space (live.ts)                         this socket                    Gemini
 *   start {language, context}        ─►     setup {model, languageCodes, customVocabulary}
 *                                    ◄─     ready                    ◄─   setupComplete
 *   binary PCM 16 kHz                ─►     realtimeInput.audio (base64; held until setupComplete)
 *                                    ◄─     partial {segment_id}     ◄─   serverContent.interimInputTranscription (the draft so far)
 *                                    ◄─     final {segment_id}       ◄─   serverContent.inputTranscription (the segment, once)
 *   stop                             ─►     realtimeInput.audioStreamEnd; the pending final, then done, close 1000
 *   cancel                           ─►     close
 *
 * Gemini runs its own voice activity detection: a segment's final comes about a second after its speech ends.
 * A segment was seen to get drafts and never a final, so a draft is committed as the segment's final when no
 * final came: `FINAL_WAIT_MS` after `stop`, or after `STALE_DRAFT_MS` with no change while the session runs.
 */

export const GEMINI_LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const GEMINI_DEFAULT_MODEL = "gemini-transcribe-live-1";
export const GEMINI_KEY_ENV = "GEMINI_API_KEY";

/** One Live API stream lasts at most 10 minutes. */
export const GEMINI_MAX_SECONDS = 600;
/** What the Space's protocol allows a client to send per frame (100 ms at 16 kHz). */
const MAX_FRAME_BYTES = 3200;
/** The Live API takes at most this many vocabulary entries. */
export const MAX_VOCABULARY = 1000;
/** After `stop`, how long the segment under way may take to get its final. */
export const FINAL_WAIT_MS = 2500;
/** A draft that has not changed this long with no final is committed while the session runs. */
export const STALE_DRAFT_MS = 3000;
/** How long `setupComplete` may take (it took about 0.3 s). */
export const SETUP_TIMEOUT_MS = 10_000;
/** Audio held while the setup is answered: about a minute of 100 ms frames, as live.ts holds. */
const MAX_HELD = 640;

/** The Space's language hints (`languageHint`) as the BCP-47 codes the Live API names; another one is left to detection. */
export const GEMINI_LANGUAGES: Record<string, string> = { zh: "cmn-Hans-CN", en: "en-US", ja: "ja-JP", ko: "ko-KR" };

/** Close codes towards live.ts: 1000 when done; one in 4000–4999 for an error event, which live.ts passes to its client. */
const CLOSE = { done: 1000, auth: 4401, invalid_request: 4400, rate_limited: 4429, transcription_failed: 4500 } as const;
type ErrorCode = Exclude<keyof typeof CLOSE, "done">;

export type GeminiConnect = (url: string, headers: Record<string, string>) => WebSocket;
const defaultConnect: GeminiConnect = (url, headers) => openSocket(url, { headers });

export type GeminiTiming = { finalWaitMs: number; staleDraftMs: number; setupTimeoutMs: number };
export type GeminiDeps = { connect?: GeminiConnect; timing?: Partial<GeminiTiming>; gateway?: Pick<GatewayLink, "provider"> };

export class GeminiAdapter implements SpeechAdapter {
  readonly kind = "gemini" as const;
  readonly capabilities: ReadonlySet<SpeechCapability> = new Set<SpeechCapability>(["live"]);
  /** Google's cloud: a local-only app never reaches it. */
  readonly selfHosted = false;
  readonly limits = {};

  constructor(readonly spec: GeminiSpec, private readonly deps: GeminiDeps = {}) {}

  get name(): string {
    return this.spec.name;
  }

  /** The socket and the key: the spec's own, or its gateway provider's as gateway.yaml has them now. */
  private where(): { url: string; key?: string; problem?: string } {
    const via = this.spec.gateway;
    if (!via) return { url: this.spec.url, ...(this.spec.apiKey ? { key: this.spec.apiKey } : { problem: `${this.spec.apiKeyEnv} is not set` }) };
    const p = this.deps.gateway?.provider(via.provider);
    const problem = !p ? `${via.provider} is not a provider of gateway.yaml`
      : p.disabled ? `the model gateway's provider ${via.provider} is turned off`
      : !p.realtime ? `the model gateway's provider ${via.provider} has no realtime socket`
      : !p.apiKey ? `the model gateway's provider ${via.provider} has no key (${p.apiKeyEnv ?? "no apiKeyEnv"})`
      : undefined;
    return { url: p?.realtime ?? "", ...(problem ? { problem } : { key: p!.apiKey }) };
  }

  state(): ProviderState {
    const { url, key, problem } = this.where();
    let host = url;
    try {
      host = new URL(url).host;
    } catch {
      /* checked at load */
    }
    // Nothing is probed: a session costs money. Signed in means the key is there.
    return { where: host, machine: "", located: true, signedIn: Boolean(key), ...(problem ? { detail: problem } : {}) };
  }

  /** A socket of this process that speaks the Space's protocol to live.ts and the Live API's upstream. */
  live(): LiveTarget {
    const { url, key, problem } = this.where();
    if (!key) throw new ProviderError(`${this.name}: ${problem ?? "no key"}`, 502, "auth");
    const { model } = this.spec;
    const connect = this.deps.connect ?? defaultConnect;
    const timing = { finalWaitMs: FINAL_WAIT_MS, staleDraftMs: STALE_DRAFT_MS, setupTimeoutMs: SETUP_TIMEOUT_MS, ...this.deps.timing };
    // live.ts uses only the members GeminiLiveSocket has (binaryType, the four handlers, send, close).
    return { url, headers: {}, machine: "", open: () => new GeminiLiveSocket({ name: this.name, url, model, key, connect, timing }) as unknown as WebSocket };
  }

  /** Billed by tokens at a price not verified here: unpriced. */
  cost(): number | undefined {
    return undefined;
  }
}

/** The Space's `start` as a Live API `setup`: the language as Gemini names it, the context's parts as its vocabulary. */
export function geminiSetup(model: string, start: Fields): Fields {
  const language = typeof start.language === "string" ? GEMINI_LANGUAGES[start.language] : undefined;
  const vocabulary = vocabularyOf(typeof start.context === "string" ? start.context : "");
  const transcription: Fields = { ...(language ? { languageCodes: [language] } : {}), ...(vocabulary.length ? { customVocabulary: vocabulary } : {}) };
  return { setup: { model: `models/${model}`, generationConfig: { responseModalities: ["TEXT"] }, inputAudioTranscription: transcription } };
}

/**
 * The words of a `context` (the Space's terms, then the client's own, joined with commas by `speechContext`)
 * as vocabulary entries: split at the commas, each once, at most `MAX_VOCABULARY`.
 */
export function vocabularyOf(context: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of context.split(/\s*[,，、\n]\s*/)) {
    const word = part.trim();
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    out.push(word);
    if (out.length >= MAX_VOCABULARY) break;
  }
  return out;
}

type Handler<E> = ((e: E) => void) | null;
type CloseLike = { code: number; reason: string };

/** Why the Live API refused or ended a stream, as an error code of the Space's protocol. */
function codeOf(text: string): ErrorCode {
  if (/api key|api_key|permission|unauthori[sz]ed|unauthenticated|forbidden|\b40[13]\b/i.test(text)) return "auth";
  if (/quota|resource.?exhausted|rate limit|too many requests|\b429\b/i.test(text)) return "rate_limited";
  if (/invalid|not found|unsupported|\b400\b|\b404\b/i.test(text)) return "invalid_request";
  return "transcription_failed";
}

/**
 * One live session towards the Live API, shaped as the WebSocket live.ts drives. Its `onopen` fires when
 * the upstream socket opens; an upstream that never opens closes this one without `onopen`, which live.ts
 * reads as a link failure and moves to the next candidate.
 */
export class GeminiLiveSocket {
  binaryType = "arraybuffer";
  onopen: Handler<unknown> = null;
  onmessage: Handler<{ data: string }> = null;
  onclose: Handler<CloseLike> = null;
  onerror: Handler<unknown> = null;

  private readonly up: WebSocket;
  private upOpen = false;
  private setupSent = false;
  private ready = false;
  private ended = false;
  private held: Uint8Array[] = [];
  private stopping = false;
  private streamEnded = false;
  private segment = 0;
  /** The draft of the segment under way, as Gemini last sent it; "" when none. */
  private draft = "";
  /** Speech started (Gemini's `ACTIVITY_START`) and its segment has no final yet. */
  private activity = false;
  /** The text a draft was committed as when no final came: its late final, should one come, is not sent twice. */
  private committed: string | undefined;
  private setupTimer: ReturnType<typeof setTimeout> | undefined;
  private staleTimer: ReturnType<typeof setTimeout> | undefined;
  private finalTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly o: { name: string; url: string; model: string; key: string; connect: GeminiConnect; timing: GeminiTiming }) {
    let up: WebSocket;
    try {
      up = o.connect(o.url, { "x-goog-api-key": o.key });
    } catch (e) {
      // As a socket that never opened, after live.ts set its handlers.
      const reason = (e as Error).message.slice(0, 100);
      this.up = { close() {} } as unknown as WebSocket;
      queueMicrotask(() => this.end({ code: 1006, reason }));
      return;
    }
    this.up = up;
    up.binaryType = "arraybuffer";
    up.onopen = () => {
      if (this.ended) return;
      this.upOpen = true;
      this.onopen?.({});
    };
    up.onmessage = (e: MessageEvent) => this.upstream(e.data);
    up.onclose = (e: CloseEvent) => this.upClosed(e.code, e.reason);
    up.onerror = () => {
      /* onclose follows with the code */
    };
  }

  // ───────────── from live.ts ─────────────

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.ended) return;
    if (typeof data !== "string") {
      const frame = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (this.stopping) return;
      if (!this.ready) {
        if (this.held.length >= MAX_HELD) return this.fail("invalid_request", "too much audio before Gemini answered the setup");
        this.held.push(frame.slice());
        return;
      }
      return this.audio(frame);
    }
    let msg: Fields | null;
    try {
      msg = fieldsOrNull(JSON.parse(data));
    } catch {
      return;
    }
    if (!msg) return;
    if (msg.type === "start" && !this.setupSent) {
      this.setupSent = true;
      this.upSend(geminiSetup(this.o.model, msg));
      this.setupTimer = setTimeout(() => this.fail("transcription_failed", `Gemini did not answer the setup within ${Math.round(this.o.timing.setupTimeoutMs / 1000)} s`), this.o.timing.setupTimeoutMs);
    } else if (msg.type === "stop") this.stop();
    else if (msg.type === "cancel") this.end({ code: CLOSE.done, reason: "cancelled" });
  }

  /** live.ts closes it when its client left (or after the session ended). */
  close(_code?: number, _reason?: string): void {
    this.end({ code: CLOSE.done, reason: "client left" });
  }

  // ───────────── the session ─────────────

  private audio(frame: Uint8Array): void {
    this.upSend({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).toString("base64") } } });
  }

  private stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.clearStale();
    // Before the setup is answered the end of the stream waits for the audio held.
    if (this.ready) this.endStream();
  }

  /** The audio ends: the pending final within `finalWaitMs`, else the draft as it is; then done. */
  private endStream(): void {
    if (this.streamEnded) return;
    this.streamEnded = true;
    this.upSend({ realtimeInput: { audioStreamEnd: true } });
    if (!this.pending()) return this.done();
    this.finalTimer = setTimeout(() => {
      this.commitDraft();
      this.done();
    }, this.o.timing.finalWaitMs);
  }

  private pending(): boolean {
    return Boolean(this.draft) || this.activity;
  }

  private done(): void {
    if (this.ended) return;
    this.emit({ type: "done" });
    this.end({ code: CLOSE.done, reason: "done" });
  }

  private upstream(raw: unknown): void {
    if (this.ended) return;
    const text = typeof raw === "string" ? raw : raw instanceof ArrayBuffer || ArrayBuffer.isView(raw) ? new TextDecoder().decode(raw instanceof ArrayBuffer ? raw : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)) : "";
    let msg: Fields | null;
    try {
      msg = fieldsOrNull(JSON.parse(text));
    } catch {
      return;
    }
    if (!msg) return;
    if (isFields(msg.error)) {
      const said = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error).slice(0, 200);
      return this.fail(codeOf(`${said} ${String(msg.error.code ?? "")} ${String(msg.error.status ?? "")}`), `Gemini: ${said}`);
    }
    if (msg.setupComplete !== undefined && !this.ready) {
      this.ready = true;
      clearTimeout(this.setupTimer);
      this.emit({ type: "ready", sample_rate: 16000, max_seconds: GEMINI_MAX_SECONDS, max_frame_bytes: MAX_FRAME_BYTES });
      for (const frame of this.held) this.audio(frame);
      this.held = [];
      if (this.stopping) this.endStream();
      return;
    }
    if (isFields(msg.voiceActivity)) {
      const type = msg.voiceActivity.type ?? msg.voiceActivity.voiceActivityType;
      if (type === "ACTIVITY_START") this.activity = true;
      else if (type === "ACTIVITY_END" && !this.draft) this.activity = false;
    }
    const content = isFields(msg.serverContent) ? msg.serverContent : undefined;
    if (!content) return;
    const interim = isFields(content.interimInputTranscription) ? content.interimInputTranscription.text : undefined;
    if (typeof interim === "string") this.interim(interim);
    const final = isFields(content.inputTranscription) ? content.inputTranscription.text : undefined;
    if (typeof final === "string") this.final(final.trim());
  }

  private interim(text: string): void {
    const draft = tidyTranscript(text);
    if (!draft) return;
    // A new segment's draft: a late final from here on is its own, not the one committed before.
    this.committed = undefined;
    this.activity = true;
    if (draft === this.draft) return;
    this.draft = draft;
    this.emit({ type: "partial", segment_id: this.segment, text: draft });
    this.clearStale();
    if (!this.stopping) this.staleTimer = setTimeout(() => this.commitDraft(), this.o.timing.staleDraftMs);
  }

  private final(text: string): void {
    // The late final of a draft committed without one.
    if (this.committed !== undefined && !this.draft) {
      this.committed = undefined;
      return this.afterFinal();
    }
    this.commit(text);
    this.afterFinal();
  }

  private afterFinal(): void {
    if (this.streamEnded && !this.pending()) {
      clearTimeout(this.finalTimer);
      this.done();
    }
  }

  /** The draft under way as the segment's final, when Gemini sent none. */
  private commitDraft(): void {
    if (this.ended || !this.draft) return;
    const text = this.draft;
    this.commit(text);
    this.committed = text;
  }

  private commit(text: string): void {
    this.clearStale();
    this.emit({ type: "final", segment_id: this.segment, text });
    this.segment++;
    this.draft = "";
    this.activity = false;
  }

  private clearStale(): void {
    clearTimeout(this.staleTimer);
    this.staleTimer = undefined;
  }

  private upClosed(code: number, reason: string): void {
    if (this.ended) return;
    if (!this.upOpen) return this.end({ code: code || 1006, reason: reason || "Gemini's socket did not open" });
    const said = `Gemini closed the stream (${code}${reason ? ` ${reason}` : ""})`;
    // What it had heard is kept; then the session cannot go on.
    this.commitDraft();
    this.fail(this.ready ? codeOf(reason) : codeOf(reason || "setup refused"), this.ready ? said : `Gemini refused the setup (${code}${reason ? ` ${reason}` : ""})`);
  }

  private fail(code: ErrorCode, message: string): void {
    if (this.ended) return;
    this.emit({ type: "error", code, message });
    this.end({ code: CLOSE[code], reason: message.slice(0, 120) });
  }

  private emit(event: Fields): void {
    if (!this.ended) this.onmessage?.({ data: JSON.stringify(event) });
  }

  private upSend(msg: Fields): void {
    if (!this.upOpen || this.ended) return;
    try {
      this.up.send(JSON.stringify(msg));
    } catch {
      /* onclose follows */
    }
  }

  /** Once: the timers, the upstream socket, then this socket's `onclose`. */
  private end(e: CloseLike): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.setupTimer);
    clearTimeout(this.finalTimer);
    this.clearStale();
    this.held = [];
    try {
      this.up.close(1000, e.reason.slice(0, 120));
    } catch {
      /* already closed */
    }
    this.onclose?.(e);
  }
}
