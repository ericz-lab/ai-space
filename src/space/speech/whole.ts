import { fieldsOrNull } from "../decode.ts";
import { classifyFailure } from "../model/failure.ts";
import { pcm16Wav } from "./wav.ts";

/**
 * The live protocol over a provider that only takes files (docs/speech.md#live-protocol): what the person
 * says is kept while they speak and transcribed when they stop, so a client talks to one protocol whatever
 * the provider can do. `ready` says so with `words: "end"`; there are no partials.
 *
 * A file has a limit of its own (25 MB for most), so a long recording goes up in parts, each as soon as it is
 * full, one after the other: one part is one segment. `transcribe` is the service's own, with its provider
 * choice, its fallback and its ledger row for each part.
 */

const SAMPLE_RATE = 16_000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
/** One part: ten minutes, 19 MB as WAV. */
export const PART_SECONDS = 600;
/** The longest session: the most a dictation may be set to (length.ts). */
export const WHOLE_MAX_SECONDS = 2_700;
/** Less than this holds no word, and an API refuses it. */
const MIN_BYTES = BYTES_PER_SECOND / 10;

/** Close codes towards live.ts, as gemini.ts gives them: 1000 when done, one in 4000–4999 after an error event. */
const CLOSE = { auth: 4401, rate_limited: 4429, transcription_failed: 4500 } as const;

export type WholeTranscribe = (input: { file: Blob; language: string; context: string; signal: AbortSignal }) => Promise<{ text: string; language: string }>;

/** One session, shaped as the WebSocket live.ts drives (as `GeminiLiveSocket` is): binaryType, the handlers, send and close. */
export class WholeSocket {
  binaryType = "arraybuffer";
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;

  private language = "";
  private context = "";
  private part: Uint8Array[] = [];
  private partBytes = 0;
  private segment = 0;
  private work: Promise<void> = Promise.resolve();
  private stopping = false;
  private ended = false;
  private readonly gone = new AbortController();

  constructor(private readonly transcribe: WholeTranscribe, private readonly partBytesMax = PART_SECONDS * BYTES_PER_SECOND) {
    queueMicrotask(() => !this.ended && this.onopen?.({}));
  }

  send(data: string | Uint8Array): void {
    if (this.ended || this.stopping) return;
    if (typeof data !== "string") {
      this.part.push(data.slice());
      this.partBytes += data.byteLength;
      if (this.partBytes >= this.partBytesMax) this.flush();
      return;
    }
    const msg = fieldsOrNull(JSON.parse(data));
    if (msg?.type === "start") {
      if (typeof msg.language === "string") this.language = msg.language;
      if (typeof msg.context === "string") this.context = msg.context;
      this.emit({ type: "ready", sample_rate: SAMPLE_RATE, max_seconds: WHOLE_MAX_SECONDS, max_frame_bytes: BYTES_PER_SECOND / 10, words: "end" });
    } else if (msg?.type === "stop") {
      this.stopping = true;
      this.flush();
      void this.work.then(() => {
        this.emit({ type: "done" });
        this.end(1000, "done");
      });
    } else if (msg?.type === "cancel") this.end(1000, "cancelled");
  }

  close(): void {
    this.end(1000, "client left");
  }

  /** The part so far goes up after the ones before it, and its words come as one segment. */
  private flush(): void {
    const pcm = Buffer.concat(this.part);
    this.part = [];
    this.partBytes = 0;
    if (pcm.byteLength < MIN_BYTES) return;
    this.work = this.work.then(async () => {
      if (this.ended) return;
      try {
        const file = new Blob([pcm16Wav(pcm, SAMPLE_RATE, 1)], { type: "audio/wav" });
        const r = await this.transcribe({ file, language: this.language, context: this.context, signal: this.gone.signal });
        this.emit({ type: "final", segment_id: this.segment++, text: r.text.trim(), ...(r.language ? { language: r.language } : {}) });
      } catch (e) {
        const message = (e as Error).message;
        const kind = classifyFailure(message).kind;
        const code = kind === "auth" ? "auth" : kind === "rate" || kind === "quota" ? "rate_limited" : "transcription_failed";
        this.emit({ type: "error", code, message });
        this.end(CLOSE[code], message.slice(0, 120));
      }
    });
  }

  private emit(event: Record<string, unknown>): void {
    if (!this.ended) this.onmessage?.({ data: JSON.stringify(event) });
  }

  private end(code: number, reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.part = [];
    this.gone.abort();
    this.onclose?.({ code, reason });
  }
}
