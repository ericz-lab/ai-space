import { type Fields, isFields } from "../decode.ts";
import { readUsage } from "../gateway/forward.ts";
import type { GatewayLink } from "../gateway/types.ts";
import { type LiveClient, openLive } from "../speech/live.ts";
import type { SpeechService } from "../speech/service.ts";
import { languageHint, type SpeechCaller, tidyTranscript } from "../speech/types.ts";
import { pcm16Wav, wavLayout } from "../speech/wav.ts";
import { chatFailure, OperatorModelError, parseChat, postGatewayChat, tokensOf } from "./operator.ts";
import { cascadeLines } from "./prompt.ts";
import { type Clock, realClock } from "./session.ts";
import type { OperatorMessage, RealtimeAdapter, RealtimeEvent, RealtimeOpen, RealtimeSession, Scheduling, TokenCounts, ToolCall } from "./types.ts";
import { Endpointer, VAD_TUNING, type VadEvent } from "./vad.ts";

/**
 * The cascade (docs/livedesk.md#cascade): Live Desk's voice without a realtime model. Speech recognition, an
 * ordinary chat model with tools, speech synthesis, behind the same `RealtimeAdapter` as Gemini Live, so the
 * session core, the tools, the Operator and the client do not know which one they talk to.
 *
 *   mic PCM ─► Endpointer (vad.ts) ─► a live session per utterance (openLive): partials as captions, finals ─► user line
 *                                   └► else, or when it fails: the utterance WAV ─► SpeechService.transcribe ─► user line
 *     ─► chat/completions through the built-in gateway (streamed: words, tool calls, usage)
 *     ─► sentences ─► SpeechService.speak ─► 16-bit PCM WAV ─► 24 kHz pieces of 100 ms ─► `audio`
 *
 * Tools stay non-blocking: a call's result comes later through `sendToolResult`. OpenAI's chat format wants a
 * tool message for every call before the next request, so a call still running when one goes out gets a
 * placeholder there, and its real result comes later as a line of the person's side that names the call.
 */

/** The speech layer as the cascade uses it: files and speech, and live sessions (`openLive`) when it may. */
export type CascadeSpeech = Pick<SpeechService, "transcribe" | "speak" | "live" | "liveUnavailable" | "terms">;

/** The ledger's caller of the cascade's speech calls (SpeechService records them itself). */
export const CASCADE_CALLER: SpeechCaller = { app: "space", tag: "livedesk" };

/**
 * The rate every `audio` event is in. session.ts tells the client `MODEL_AUDIO_RATE` (24 kHz) in `ready` and
 * sends the PCM bytes with no rate of their own, and the client's speaker plays them at that one rate, so
 * speech of another rate is resampled here.
 */
export const CASCADE_AUDIO_RATE = 24_000;
/** One `audio` event: 100 ms at 24 kHz. */
const AUDIO_PIECE_BYTES = (CASCADE_AUDIO_RATE / 10) * 2;
/** Audio is handed to the client this far ahead of where its playback is (estimated), so a cut-off drops little. */
export const AUDIO_AHEAD_MS = 400;
const FEED_TICK_MS = 100;
/** Sustained speech of the person over the cascade's own before it counts as barge-in (an echo's click must not). */
export const BARGE_IN_MS = 300;
/** Sentences synthesised at once, ahead of the one playing. */
export const SPEAK_IN_FLIGHT = 2;
/** A sentence shorter than this waits to go with the next one (a lone short answer still goes at its end). */
export const MIN_SENTENCE_CHARS = 8;
/** Messages of the conversation kept (the system prompt aside); an assistant's calls are never split from their tool messages. */
export const HISTORY_MAX = 40;
/** A retryable chat failure is tried again once after this, or what `retry-after` named, at most `RETRY_MAX_MS`. */
export const RETRY_MS = 1000;
const RETRY_MAX_MS = 5000;
/** Recognition failures in a row that end the session (the speech layer is not there). */
export const TRANSCRIBE_FAILURES = 3;
/** After the utterance ended, how long its live session may take to say `done` before the WAV is transcribed instead. */
export const LIVE_DONE_MS = 4000;
/** Live sessions that failed in a row after which the session only transcribes (each one costs the wait). */
export const LIVE_FAILURES = 2;
/** The tool message of a call whose result is still to come. */
export const PLACEHOLDER = JSON.stringify({ status: "running", note: "the result comes later" });

export type CascadeOptions = {
  /** The built-in gateway: its base and a token for the session (`gatewayOperatorModel` uses the same). */
  link: Pick<GatewayLink, "base" | "issue">;
  speech: CascadeSpeech;
  /** false: no pictures are sent (a text-only model); `sendImage`'s line still goes. */
  vision: boolean;
  /** false: captions only, no speech synthesis. */
  speak: boolean;
  /** `reasoning_effort`, as the Operator's; absent = the model's default. */
  effort?: string;
  /** Hear through the speech layer's live sessions when a live provider can be used (`SPACE_LIVEDESK_CASCADE_LIVE`); else, and absent, whole-utterance transcription. */
  live?: boolean;
  /** The pause that ends the person's utterance; 0 = 800 ms. */
  endSilenceMs: number;
  fetch?: typeof fetch;
  clock?: Clock;
  log?: (line: string) => void;
  /** The wait before the one retry (tests pass 0). */
  retryMs?: number;
};

export class Cascade implements RealtimeAdapter {
  constructor(private readonly opts: CascadeOptions) {}

  async open(o: RealtimeOpen): Promise<RealtimeSession> {
    return new CascadeSession(o, this.opts);
  }
}

// ───────────── sentences and audio, pure ─────────────

/** Where a sentence ends: CJK marks, Latin ones before a space or the end, a line break. */
const SENTENCE_END = /[。！？；…]+["'”’」』)）]*|[.!?;]+["'”’)]*(?=\s|$)|\n+/g;

/**
 * The whole sentences at the start of `text`, and how many characters they took; with `final`, the rest goes
 * too. A sentence shorter than `MIN_SENTENCE_CHARS` is joined to the next one.
 */
export function takeSentences(text: string, final: boolean): { sentences: string[]; used: number } {
  const sentences: string[] = [];
  let used = 0;
  let start = 0;
  for (const m of text.matchAll(SENTENCE_END)) {
    const end = (m.index ?? 0) + m[0].length;
    const s = text.slice(start, end).trim();
    if ([...s].length >= MIN_SENTENCE_CHARS) {
      sentences.push(s);
      start = end;
      used = end;
    }
  }
  if (final) {
    const rest = text.slice(start).trim();
    if (rest) sentences.push(rest);
    used = text.length;
  }
  return { sentences: sentences.map(spoken).filter(Boolean), used };
}

/** Text as it is read out: markdown's marks aside. */
function spoken(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>|]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Signed 16-bit mono PCM from one rate to another, linearly. */
export function resample(pcm: Int16Array, from: number, to: number): Int16Array {
  if (from === to || !pcm.length) return pcm;
  const n = Math.max(1, Math.round((pcm.length * to) / from));
  const out = new Int16Array(n);
  const step = from / to;
  for (let i = 0; i < n; i++) {
    const x = i * step;
    const a = Math.floor(x);
    const b = Math.min(a + 1, pcm.length - 1);
    const f = x - a;
    out[i] = Math.round((pcm[Math.min(a, pcm.length - 1)] ?? 0) * (1 - f) + (pcm[b] ?? 0) * f);
  }
  return out;
}

/**
 * A speech answer as 24 kHz mono PCM bytes, or undefined when it is not a 16-bit PCM WAV (mp3, opus, float):
 * only that can be played. Stereo is mixed down.
 */
export function speechPcm(audio: ArrayBuffer): Uint8Array | undefined {
  const w = wavLayout(audio);
  if (!w || w.fmt.byteLength < 16) return undefined;
  const f = new DataView(w.fmt.buffer, w.fmt.byteOffset, w.fmt.byteLength);
  const format = f.getUint16(0, true);
  const channels = f.getUint16(2, true);
  const rate = f.getUint32(4, true);
  const bits = f.getUint16(14, true);
  if ((format !== 1 && format !== 0xfffe) || bits !== 16 || channels < 1 || channels > 2 || !rate) return undefined;
  const frames = Math.floor(w.dataBytes / (2 * channels));
  const v = new DataView(audio, w.dataAt, frames * 2 * channels);
  const mono = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    if (channels === 1) mono[i] = v.getInt16(i * 2, true);
    else mono[i] = Math.round((v.getInt16(i * 4, true) + v.getInt16(i * 4 + 2, true)) / 2);
  }
  const out = resample(mono, rate, CASCADE_AUDIO_RATE);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

// ───────────── the streamed answer ─────────────

type StreamCall = { id?: string; name: string; args: string; extra: Fields };

/**
 * An OpenAI Chat Completions answer streamed as server-sent events (`stream: true`): the words as they grow,
 * the tool calls put together from their pieces (by `index`), the usage of the last chunk
 * (`stream_options.include_usage`). Fields of a call the format does not name (Gemini's `extra_content`, its
 * thought signature) are kept, so the call goes back into the conversation as it came.
 */
export class ChatStream {
  text = "";
  usage: TokenCounts | undefined;
  private buf = "";
  private data: string[] = [];
  private calls: StreamCall[] = [];
  private byIndex = new Map<number, StreamCall>();
  done = false;
  /** The answer's own end was seen: `[DONE]` or a `finish_reason` (some vendors send only one of them). A body that ends without was cut off. */
  complete = false;

  /** A piece of the body; true when the words grew. */
  feed(chunk: string): boolean {
    this.buf += chunk;
    let grew = false;
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl < 0) break;
      const line = this.buf.slice(0, nl).replace(/\r$/, "");
      this.buf = this.buf.slice(nl + 1);
      if (line === "") {
        if (this.flush()) grew = true;
      } else if (line.startsWith("data:")) this.data.push(line.slice(5).trimStart());
    }
    return grew;
  }

  /** The body ended: the reply as `parseChat` gives one. */
  end(): { text?: string; calls: ToolCall[]; raw: OperatorMessage; usage?: TokenCounts } {
    if (this.buf) this.feed("\n");
    this.flush();
    const calls: ToolCall[] = [];
    const rawCalls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
    for (const [i, c] of this.calls.entries()) {
      if (!c.name) continue;
      const id = c.id || `call${i + 1}`;
      let args: Record<string, unknown> = {};
      try {
        const a: unknown = JSON.parse(c.args || "{}");
        if (isFields(a)) args = a;
      } catch {
        /* arguments that do not parse: an empty call, which the tool answers with what is missing */
      }
      calls.push({ id, name: c.name, args });
      rawCalls.push({ ...c.extra, id, type: "function", function: { name: c.name, arguments: c.args || "{}" } });
    }
    const words = this.text.trim() ? this.text : undefined;
    return { ...(words ? { text: words } : {}), calls, raw: { role: "assistant", content: words ?? null, ...(rawCalls.length ? { tool_calls: rawCalls } : {}) }, ...(this.usage ? { usage: this.usage } : {}) };
  }

  /** One event's data; true when the words grew. */
  private flush(): boolean {
    if (!this.data.length) return false;
    const payload = this.data.join("\n");
    this.data = [];
    if (payload === "[DONE]") {
      this.done = this.complete = true;
      return false;
    }
    let v: unknown;
    try {
      v = JSON.parse(payload);
    } catch {
      return false;
    }
    if (!isFields(v)) return false;
    if (isFields(v.error)) throw new OperatorModelError(`the model's stream failed: ${typeof v.error.message === "string" ? v.error.message.slice(0, 300) : "an error"}`);
    const usage = readUsage(v.usage);
    if (usage) this.usage = tokensOf(usage);
    const choice = Array.isArray(v.choices) ? v.choices[0] : undefined;
    if (isFields(choice) && typeof choice.finish_reason === "string" && choice.finish_reason) this.complete = true;
    const delta = isFields(choice) ? choice.delta : undefined;
    if (!isFields(delta)) return false;
    let grew = false;
    if (typeof delta.content === "string" && delta.content) {
      this.text += delta.content;
      grew = true;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const d of delta.tool_calls) {
        if (!isFields(d)) continue;
        const index = typeof d.index === "number" ? d.index : this.calls.length;
        let c = this.byIndex.get(index);
        if (!c) {
          c = { name: "", args: "", extra: {} };
          this.byIndex.set(index, c);
          this.calls.push(c);
        }
        if (typeof d.id === "string" && d.id && !c.id) c.id = d.id;
        const fn = isFields(d.function) ? d.function : undefined;
        if (fn && typeof fn.name === "string" && fn.name && !c.name) c.name = fn.name;
        if (fn && typeof fn.arguments === "string") c.args += fn.arguments;
        else if (fn && isFields(fn.arguments)) c.args = JSON.stringify(fn.arguments);
        for (const [k, val] of Object.entries(d)) if (!["index", "id", "type", "function"].includes(k) && !(k in c.extra)) c.extra[k] = val;
      }
    }
    return grew;
  }
}

// ───────────── the session ─────────────

type Picture = { jpeg: Uint8Array; seq: number };
type SpeechJob = { text: string; controller: AbortController; state: "waiting" | "running" | "done"; pcm?: Uint8Array };
type Request = { controller: AbortController; text: string; spokenUpTo: number };
/** One utterance's live session: its finals and the draft under way; `result` the line once `done`, undefined when it failed or was cancelled. */
type Hearing = {
  client?: LiveClient;
  finals: string[];
  draft: string;
  caption: string;
  state: "open" | "done" | "failed" | "cancelled";
  result: Promise<string | undefined>;
  settle: (line: string | undefined) => void;
  timer?: unknown;
};

/** A JPEG as an image_url data URL. */
const dataUrl = (jpeg: Uint8Array) => `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;

class CascadeSession implements RealtimeSession {
  private closed = false;
  private readonly clock: Clock;
  private readonly log: (line: string) => void;
  private readonly vad: Endpointer;
  private readonly grant: { run: string; token: string };
  private readonly system: string;
  private readonly tools: Fields[];
  private readonly language: string;

  private history: OperatorMessage[] = [];
  /** Calls of the last answer with no tool message yet; `result` once it came. */
  private open: { id: string; name: string; result?: { value: unknown } }[] = [];
  /** Calls answered by a placeholder: their result goes as a line of the person's side. */
  private late = new Set<string>();
  /** Lines for the next request (late results), in order. */
  private lines: string[] = [];

  private frame: Picture | undefined;
  private sharp: (Picture & { text?: string; textSent: boolean }) | undefined;
  private picSeq = 0;
  /** The newest picture sent so far. */
  private sentSeq = 0;

  private request: Request | undefined;
  /** A `when_idle` result waits for quiet. */
  private wantIdle = false;
  /** The answer ended; `turnComplete` waits for its speech. */
  private answerDone = false;
  private doneTimer: unknown;

  private speakOff: boolean;
  private jobs: SpeechJob[] = [];
  private audio: Uint8Array[] = [];
  /** When the client will have played what was sent (estimated from the audio's length). */
  private playUntil = 0;
  private feedTimer: unknown;

  /** Utterances are recognised one after another, in order. */
  private hearing: Promise<void> = Promise.resolve();
  private transcribing = 0;
  private transcribeFailures = 0;
  private readonly hearAbort = new AbortController();
  /** The live session of the utterance under way, if it has one. */
  private live: Hearing | undefined;
  /** Live sessions not ended yet (the one under way and those waiting for `done`): close cancels them. */
  private lives = new Set<Hearing>();
  private liveFailures = 0;
  /** The utterance under way started while the cascade was speaking or answering. */
  private overBusy = false;
  private bargedIn = false;

  constructor(
    private readonly o: RealtimeOpen,
    private readonly opts: CascadeOptions,
  ) {
    this.clock = opts.clock ?? realClock;
    this.log = opts.log ?? (() => {});
    this.vad = new Endpointer({ ...VAD_TUNING, endSilenceMs: opts.endSilenceMs || 800 });
    this.grant = opts.link.issue();
    this.system = o.system + cascadeLines({ vision: opts.vision });
    this.tools = o.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    this.language = languageHint(o.language ?? "");
    this.speakOff = !opts.speak;
    // After open() resolved, as the other adapters: the session has its RealtimeSession first.
    this.clock.setTimeout(() => this.emit({ type: "ready", model: o.model }), 0);
  }

  private emit(e: RealtimeEvent): void {
    if (!this.closed) this.o.onEvent(e);
  }

  // ───────────── the contract ─────────────

  sendAudio(pcm: Uint8Array): void {
    if (this.closed) return;
    // A piece of an utterance under way goes to its live session (the piece that starts one comes with its start).
    const inUtterance = this.vad.inSpeech;
    const events = this.vad.push(pcm);
    if (inUtterance && this.live?.state === "open") this.live.client?.send(pcm);
    for (const e of events) this.heard(e);
    if (this.vad.inSpeech && !this.bargedIn && this.vad.voicedMs >= BARGE_IN_MS && this.busy()) this.bargeIn();
  }

  sendFrame(jpeg: Uint8Array): void {
    if (this.closed || !this.opts.vision) return;
    this.frame = { jpeg, seq: ++this.picSeq };
  }

  /** Never starts a request: the picture and its line ride on the next one. */
  sendImage(jpeg: Uint8Array, text?: string): void {
    if (this.closed) return;
    this.sharp = { jpeg, seq: ++this.picSeq, ...(text?.trim() ? { text: text.trim() } : {}), textSent: false };
  }

  sendText(text: string): void {
    if (this.closed) return;
    this.startRequest(text);
  }

  sendToolResult(call: Pick<ToolCall, "id" | "name">, result: unknown, scheduling: Scheduling): void {
    if (this.closed) return;
    const pending = this.open.find((c) => c.id === call.id);
    if (pending) pending.result = { value: result };
    else {
      // After a placeholder (or a call this conversation no longer holds): a line that names the call.
      this.late.delete(call.id);
      this.lines.push(`[result of ${call.name} (call ${call.id})]: ${JSON.stringify(result ?? null)}`);
    }
    if (scheduling === "silent") return;
    if (scheduling === "interrupt") {
      this.cutOwn();
      return this.startRequest();
    }
    this.wantIdle = true;
    this.maybeIdle();
  }

  close(reason = "closed"): void {
    if (this.closed) return;
    this.cutOwn();
    this.hearAbort.abort();
    for (const h of [...this.lives]) this.cancelLive(h);
    this.live = undefined;
    this.vad.reset();
    this.clock.clearTimeout(this.doneTimer);
    this.emit({ type: "closed", reason });
    this.closed = true;
  }

  // ───────────── hearing ─────────────

  private heard(e: VadEvent): void {
    if (e.type === "start") {
      this.overBusy = this.busy();
      this.bargedIn = false;
      this.live = this.canHearLive() ? this.openLive(e.pcm) : undefined;
      return;
    }
    const live = this.live;
    this.live = undefined;
    // Over the cascade's own speech, too short to be barge-in: most likely its echo.
    if (this.overBusy && !this.bargedIn && e.voicedMs < BARGE_IN_MS) {
      if (live) this.cancelLive(live);
      return this.maybeIdle();
    }
    this.transcribing++;
    // The WAV is built either way: it is what is transcribed when the live session gives nothing usable.
    const wav = pcm16Wav(e.pcm, 16_000, 1);
    if (live?.state === "open") {
      live.client?.stop();
      live.timer = this.clock.setTimeout(() => this.failLive(live, `no done within ${LIVE_DONE_MS / 1000} s of the end of the utterance`), LIVE_DONE_MS);
    }
    this.hearing = this.hearing.then(() => this.hear(wav, live));
  }

  // ───────────── hearing live ─────────────

  /** Live is on, has not failed too often in this session, and the speech layer has a live provider for Live Desk. */
  private canHearLive(): boolean {
    if (!this.opts.live || this.liveFailures >= LIVE_FAILURES) return false;
    return !this.opts.speech.liveUnavailable(CASCADE_CALLER, { streams: true });
  }

  /** A live session for the utterance that just started, sent its audio so far (the pre-roll included). */
  private openLive(pcm: Uint8Array): Hearing {
    let settle: (line: string | undefined) => void = () => {};
    const result = new Promise<string | undefined>((r) => (settle = r));
    const h: Hearing = { finals: [], draft: "", caption: "", state: "open", result, settle };
    this.lives.add(h);
    h.client = openLive({
      service: this.opts.speech,
      caller: CASCADE_CALLER,
      start: { language: this.language },
      onEvent: (e) => this.liveEvent(h, e),
      onClose: (code, reason) => this.failLive(h, `the live session closed before done (${code}${reason ? ` ${reason}` : ""})`),
    });
    if (h.state === "open") h.client.send(pcm);
    return h;
  }

  private liveEvent(h: Hearing, e: Fields): void {
    if (h.state !== "open" || this.closed) return;
    if (e.type === "partial" && typeof e.text === "string") h.draft = e.text;
    else if (e.type === "final" && typeof e.text === "string") {
      if (e.text.trim()) h.finals.push(e.text);
      h.draft = "";
    } else if (e.type === "done") return this.endLive(h, tidyTranscript(h.finals.join(" ")));
    else if (e.type === "error") return this.failLive(h, `${typeof e.code === "string" ? e.code : "error"}: ${typeof e.message === "string" ? e.message : "live recognition failed"}`);
    else return;
    // The line so far, while the person speaks: the client shows it as the caption of their turn.
    const caption = tidyTranscript([...h.finals, h.draft].join(" "));
    if (caption && caption !== h.caption) {
      h.caption = caption;
      this.emit({ type: "transcript", role: "user", text: caption, final: false });
    }
  }

  private endLive(h: Hearing, line: string): void {
    if (h.state !== "open") return;
    h.state = "done";
    this.clock.clearTimeout(h.timer);
    this.lives.delete(h);
    this.liveFailures = 0;
    h.settle(line);
  }

  /** The live session gave nothing usable: the utterance's WAV is transcribed instead. */
  private failLive(h: Hearing, why: string): void {
    if (h.state !== "open") return;
    h.state = "failed";
    this.clock.clearTimeout(h.timer);
    this.lives.delete(h);
    h.client?.cancel();
    if (!this.closed) {
      this.liveFailures++;
      this.log(`cascade: live recognition failed (${why}), transcribing the utterance instead${this.liveFailures >= LIVE_FAILURES ? `; ${LIVE_FAILURES} in a row, so this session only transcribes from now on` : ""}`);
    }
    h.settle(undefined);
  }

  /** Not wanted any more (an echo, the session closed): the provider's socket closed, the row written, nothing heard. */
  private cancelLive(h: Hearing): void {
    if (h.state !== "open") return;
    h.state = "cancelled";
    this.clock.clearTimeout(h.timer);
    this.lives.delete(h);
    h.client?.cancel();
    h.settle(undefined);
  }

  /** The utterance's line: its live session's when that gave one, else its WAV transcribed. */
  private async hear(wav: ArrayBuffer, live: Hearing | undefined): Promise<void> {
    const line = live ? await live.result : undefined;
    if (this.closed) return;
    if (line === undefined) return this.transcribe(wav);
    this.transcribing--;
    this.heardLine(line);
  }

  private async transcribe(wav: ArrayBuffer): Promise<void> {
    let text = "";
    try {
      const { result } = await this.opts.speech.transcribe(CASCADE_CALLER, { file: new Blob([wav], { type: "audio/wav" }), filename: "livedesk.wav", language: this.language, context: "", signal: this.hearAbort.signal });
      text = result.text.trim();
      this.transcribeFailures = 0;
    } catch (e) {
      if (this.closed) return;
      this.transcribeFailures++;
      this.log(`cascade: speech recognition failed (${this.transcribeFailures} in a row): ${(e as Error).message}`);
      if (this.transcribeFailures >= TRANSCRIBE_FAILURES) {
        this.transcribing--;
        return this.emit({ type: "error", message: `speech recognition failed ${TRANSCRIBE_FAILURES} times in a row: ${(e as Error).message}`, retryable: false });
      }
    }
    this.transcribing--;
    if (this.closed) return;
    this.heardLine(text);
  }

  /** The person's line: dropped when empty (noise), else their transcript and a new request. */
  private heardLine(text: string): void {
    if (!text) return this.maybeIdle();
    this.emit({ type: "transcript", role: "user", text, final: true });
    this.startRequest(text);
  }

  /** Answering, or speech queued or (by its length) still playing. */
  private busy(): boolean {
    return Boolean(this.request) || this.jobs.length > 0 || this.audio.length > 0 || this.clock.now() < this.playUntil;
  }

  private bargeIn(): void {
    this.bargedIn = true;
    this.log("cascade: the person spoke over the answer");
    this.cutOwn();
    this.emit({ type: "interrupted" });
  }

  // ───────────── thinking ─────────────

  /** The person's words or the session's line, if any, then a new request; one running is cut off. */
  private startRequest(user?: string): void {
    this.cutOwn();
    this.wantIdle = false;
    this.settleOpen();
    if (this.lines.length) {
      this.addUser(this.lines.join("\n"));
      this.lines = [];
    }
    if (user) this.addUser(user);
    const picture = this.picture();
    if (picture.note) this.addUser(picture.note);
    this.trim();
    const messages: OperatorMessage[] = [{ role: "system", content: this.system }, ...this.history];
    if (picture.jpeg) {
      const last = messages[messages.length - 1];
      const image = { type: "image_url" as const, image_url: { url: dataUrl(picture.jpeg) } };
      if (last?.role === "user") messages[messages.length - 1] = { role: "user", content: [...(typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content), image] };
      else messages.push({ role: "user", content: [{ type: "text", text: "The screen now." }, image] });
    }
    const body = JSON.stringify({
      model: this.o.model,
      messages,
      ...(this.tools.length ? { tools: this.tools, tool_choice: "auto" } : {}),
      stream: true,
      stream_options: { include_usage: true },
      ...(this.opts.effort ? { reasoning_effort: this.opts.effort } : {}),
    });
    const req: Request = { controller: new AbortController(), text: "", spokenUpTo: 0 };
    this.request = req;
    void this.run(req, body);
  }

  /** Every call of the last answer gets its tool message now: its result, or the placeholder. */
  private settleOpen(): void {
    for (const c of this.open) {
      this.history.push({ role: "tool", tool_call_id: c.id, content: c.result ? JSON.stringify(c.result.value ?? null) : PLACEHOLDER });
      if (!c.result) this.late.add(c.id);
    }
    this.open = [];
  }

  /** A line of the person's side: joined to the last one when that is one too. */
  private addUser(text: string): void {
    const last = this.history[this.history.length - 1];
    if (last?.role === "user" && typeof last.content === "string") last.content = `${last.content}\n${text}`;
    else this.history.push({ role: "user", content: text });
  }

  /**
   * The picture for this request: the sharp screenshot when it is newer than the last picture sent, else the
   * newest frame; with vision off none. The sharp one's line goes once, as text, with vision on or off.
   */
  private picture(): { jpeg?: Uint8Array; note?: string } {
    const s = this.sharp;
    const note = s && !s.textSent && s.text ? s.text : undefined;
    if (s) s.textSent = true;
    const out = note ? { note } : {};
    if (!this.opts.vision) return out;
    const pic = s && s.seq > this.sentSeq ? s : this.frame;
    if (!pic) return out;
    this.sentSeq = Math.max(this.sentSeq, pic.seq);
    return { ...out, jpeg: pic.jpeg };
  }

  /** The last `HISTORY_MAX` messages, never starting at a tool message (its call went with the cut). */
  private trim(): void {
    if (this.history.length <= HISTORY_MAX) return;
    this.history = this.history.slice(this.history.length - HISTORY_MAX);
    while (this.history[0]?.role === "tool") this.history.shift();
  }

  private async run(req: Request, body: string): Promise<void> {
    const signal = req.controller.signal;
    let reply: ReturnType<ChatStream["end"]> | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        reply = await this.ask(req, body);
        break;
      } catch (e) {
        if (signal.aborted || this.closed || req !== this.request) return;
        // A busy vendor, a stream cut off or an answer that never came (the network); not a request it refused, nor a gateway that is off.
        const retryable = e instanceof OperatorModelError ? e.status === undefined || e.status === 429 || e.status >= 500 : !/gateway is off/.test((e as Error).message);
        if (retryable && attempt === 0 && !req.text) {
          const wait = Math.min(RETRY_MAX_MS, e instanceof OperatorModelError && e.retryAfterMs !== undefined ? e.retryAfterMs : (this.opts.retryMs ?? RETRY_MS));
          this.log(`cascade: the chat request failed, once more in ${wait} ms: ${(e as Error).message}`);
          if (!(await this.sleep(wait, signal))) return;
          continue;
        }
        this.request = undefined;
        return this.emit({ type: "error", message: `the chat model failed: ${(e as Error).message}`, retryable });
      }
    }
    if (signal.aborted || this.closed || req !== this.request) return;
    this.request = undefined;
    if (reply.text) {
      this.emit({ type: "transcript", role: "assistant", text: reply.text, final: true });
      this.speakText(req, reply.text, true);
    }
    if (reply.text || reply.calls.length) this.history.push(reply.raw);
    if (reply.calls.length) {
      this.open = reply.calls.map((c) => ({ id: c.id, name: c.name }));
      this.emit({ type: "toolCall", calls: reply.calls });
    }
    if (reply.usage) this.emit({ type: "usage", ...reply.usage });
    this.answerDone = true;
    this.maybeTurnComplete();
  }

  /** One request: streamed, or a whole JSON answer when the provider did not stream. */
  private async ask(req: Request, body: string): Promise<ReturnType<ChatStream["end"]>> {
    const res = await postGatewayChat({ link: this.opts.link, token: this.grant.token, ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}) }, body, req.controller.signal);
    if (!res.ok) throw chatFailure(res, await res.text());
    if (!(res.headers.get("content-type") ?? "").includes("text/event-stream") || !res.body) {
      const r = parseChat(await res.text());
      return { ...(r.text ? { text: r.text } : {}), calls: r.calls, raw: r.raw, ...(r.usage ? { usage: r.usage } : {}) };
    }
    const stream = new ChatStream();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (req !== this.request || this.closed) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (stream.feed(decoder.decode(value, { stream: true }))) {
        req.text = stream.text;
        this.emit({ type: "transcript", role: "assistant", text: stream.text, final: false });
        this.speakText(req, stream.text, false);
      }
      if (stream.done) break;
    }
    const reply = stream.end();
    // Half an answer is none: its tool calls may be half written too.
    if (!stream.complete) throw new OperatorModelError("the model's stream ended before its answer did");
    return reply;
  }

  /** false when the wait was cut off. */
  private sleep(ms: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      if (!ms) return resolve(!signal.aborted);
      const t = this.clock.setTimeout(() => resolve(!signal.aborted), ms);
      signal.addEventListener("abort", () => (this.clock.clearTimeout(t), resolve(false)), { once: true });
    });
  }

  /**
   * Stops what the cascade itself is doing: the request (what it said so far stays in the conversation, its
   * caption ends), the sentences queued and in synthesis, the audio not yet handed over. The client plays out
   * at most `AUDIO_AHEAD_MS` of what it already has.
   */
  private cutOwn(): void {
    const req = this.request;
    if (req) {
      this.request = undefined;
      req.controller.abort();
      if (req.text.trim()) {
        this.history.push({ role: "assistant", content: req.text });
        this.emit({ type: "transcript", role: "assistant", text: req.text, final: true });
      }
    }
    for (const j of this.jobs) j.controller.abort();
    this.jobs = [];
    this.audio = [];
    this.clock.clearTimeout(this.feedTimer);
    this.feedTimer = undefined;
    this.playUntil = Math.min(this.playUntil, this.clock.now());
    this.answerDone = false;
    this.clock.clearTimeout(this.doneTimer);
  }

  /** A `when_idle` result starts a request once nothing is said or answered and the person is not speaking. */
  private maybeIdle(): void {
    if (!this.wantIdle || this.closed || this.request || this.answerDone || this.busy() || this.vad.inSpeech || this.transcribing) return;
    this.startRequest();
  }

  private maybeTurnComplete(): void {
    if (!this.answerDone || this.closed || this.jobs.length || this.audio.length) return;
    const left = this.playUntil - this.clock.now();
    this.clock.clearTimeout(this.doneTimer);
    if (left > 0) {
      this.doneTimer = this.clock.setTimeout(() => this.maybeTurnComplete(), left);
      return;
    }
    this.answerDone = false;
    this.emit({ type: "turnComplete" });
    this.maybeIdle();
  }

  // ───────────── speaking ─────────────

  private speakText(req: Request, text: string, final: boolean): void {
    if (this.speakOff) return;
    const { sentences, used } = takeSentences(text.slice(req.spokenUpTo), final);
    req.spokenUpTo += used;
    for (const s of sentences) this.jobs.push({ text: s, controller: new AbortController(), state: "waiting" });
    if (sentences.length) this.pumpSpeech();
  }

  private pumpSpeech(): void {
    if (this.closed) return;
    let running = this.jobs.filter((j) => j.state === "running").length;
    for (const j of this.jobs) {
      if (running >= SPEAK_IN_FLIGHT) break;
      if (j.state !== "waiting") continue;
      running++;
      this.synthesise(j);
    }
    // Strictly in order: a sentence plays only after the one before it.
    while (this.jobs[0]?.state === "done") {
      const j = this.jobs.shift();
      if (!j?.pcm) continue;
      for (let at = 0; at < j.pcm.byteLength; at += AUDIO_PIECE_BYTES) this.audio.push(j.pcm.slice(at, at + AUDIO_PIECE_BYTES));
    }
    this.feed();
  }

  private synthesise(j: SpeechJob): void {
    j.state = "running";
    this.opts.speech
      .speak(CASCADE_CALLER, { text: j.text, voices: [], signal: j.controller.signal })
      .then((r) => {
        if (j.controller.signal.aborted || this.speakOff) return;
        const pcm = speechPcm(r.audio);
        if (pcm) return void (j.pcm = pcm);
        this.log(`cascade: the speech provider answered ${r.contentType || "audio"} that is not 16-bit PCM WAV, which the client cannot play: captions only for this session`);
        this.speakOff = true;
      })
      .catch((e: unknown) => {
        // The caption is shown anyway: one sentence is not heard.
        if (!j.controller.signal.aborted) this.log(`cascade: speech synthesis failed, caption only: ${(e as Error).message}`);
      })
      .finally(() => {
        j.state = "done";
        if (this.speakOff) {
          for (const x of this.jobs) x.controller.abort();
          this.jobs = [];
        }
        this.pumpSpeech();
      });
  }

  /** Hands audio to the client as its playback (by the audio's length) comes within `AUDIO_AHEAD_MS`. */
  private feed(): void {
    if (this.closed) return;
    const now = this.clock.now();
    if (this.playUntil < now) this.playUntil = now;
    while (this.audio.length && this.playUntil - now < AUDIO_AHEAD_MS) {
      const pcm = this.audio.shift();
      if (!pcm) break;
      this.emit({ type: "audio", pcm, sampleRate: CASCADE_AUDIO_RATE });
      this.playUntil += pcm.byteLength / ((CASCADE_AUDIO_RATE * 2) / 1000);
    }
    if (this.audio.length) {
      if (this.feedTimer === undefined)
        this.feedTimer = this.clock.setTimeout(() => {
          this.feedTimer = undefined;
          this.feed();
        }, FEED_TICK_MS);
      return;
    }
    this.maybeTurnComplete();
  }
}
