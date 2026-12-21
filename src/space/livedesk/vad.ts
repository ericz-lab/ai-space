/**
 * The cascade's ears (docs/livedesk.md#cascade): where the person's utterance starts and ends in the
 * microphone's stream, without a vendor's voice activity detection. A small energy detector: each piece's
 * RMS against a noise floor that follows the quiet between words. Time is counted in samples of the
 * 16 kHz s16le mono stream (types.ts `RealtimeSession.sendAudio`), never by a clock, so the same audio
 * always cuts the same way.
 *
 *   idle ── voiced audio adds up to `startMs` ──► speech ── `endSilenceMs` of non-speech, or `maxMs` ──► end
 *     the last `preRollMs` before the first voiced piece is kept: the start of the first word.
 */

/** Microphone PCM: 16 kHz, 16-bit, mono. */
export const VAD_BYTES_PER_MS = 32;

export type VadTuning = {
  /** Voiced audio, adding up, before an utterance counts as started. */
  startMs: number;
  /** Non-speech in a row that ends it. */
  endSilenceMs: number;
  /** Kept from before the first voiced piece. */
  preRollMs: number;
  /** An utterance is cut here and sent as it is. */
  maxMs: number;
};

export const VAD_TUNING: VadTuning = { startMs: 200, endSilenceMs: 1200, preRollMs: 300, maxMs: 60_000 };

/** No piece quieter than this (RMS of 16-bit samples, about -45 dBFS) is speech, whatever the floor says. */
export const MIN_VOICE_RMS = 180;
/** A piece is speech when its RMS is this many times the noise floor. */
export const VOICE_OVER_FLOOR = 3;
/** The floor never goes lower than this: digital silence would make every click speech. */
const MIN_FLOOR = 20;
const START_FLOOR = 100;

/** A piece's loudness: the root mean square of its 16-bit samples. */
export function rms(pcm: Uint8Array): number {
  const n = Math.floor(pcm.byteLength / 2);
  if (!n) return 0;
  const v = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = v.getInt16(i * 2, true);
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

/** Whether a piece of this loudness is speech over this floor. */
export function voiced(level: number, floor: number): boolean {
  return level >= MIN_VOICE_RMS && level >= floor * VOICE_OVER_FLOOR;
}

/**
 * The floor after a piece: it falls quickly to a quieter piece, follows non-speech slowly, and creeps up
 * very slowly under speech, so a steady noise louder than the threshold stops counting as speech in time.
 */
export function nextFloor(floor: number, level: number, isVoiced: boolean): number {
  const f = level < floor ? floor * 0.7 + level * 0.3 : isVoiced ? floor * 0.999 + level * 0.001 : floor * 0.95 + level * 0.05;
  return Math.max(MIN_FLOOR, f);
}

export type VadEvent =
  /** The utterance started: `pcm` is its audio so far, the pre-roll and the voiced start (the end's `pcm` begins with it). */
  | { type: "start"; pcm: Uint8Array }
  /** It ended: its whole audio, pre-roll included; `capped` when `maxMs` cut it. */
  | { type: "end"; pcm: Uint8Array; capped: boolean; voicedMs: number };

const msOf = (bytes: number) => bytes / VAD_BYTES_PER_MS;

export class Endpointer {
  private floor = START_FLOOR;
  /** Before speech: the pre-roll and the candidate start. In speech: the utterance. */
  private pieces: Uint8Array[] = [];
  private bytes = 0;
  /** Before speech: voiced audio adding up (non-speech takes it back down). */
  private candidateMs = 0;
  private speech = false;
  private silenceMs = 0;
  private voicedTotalMs = 0;

  constructor(private readonly tuning: VadTuning = VAD_TUNING) {}

  /** In an utterance now. */
  get inSpeech(): boolean {
    return this.speech;
  }

  /** Voiced audio in the utterance so far (0 outside one): what barge-in waits for. */
  get voicedMs(): number {
    return this.speech ? this.voicedTotalMs : 0;
  }

  /** The noise floor now (for the tests and the trace). */
  get noiseFloor(): number {
    return this.floor;
  }

  push(pcm: Uint8Array): VadEvent[] {
    const out: VadEvent[] = [];
    if (pcm.byteLength < 2) return out;
    const level = rms(pcm);
    const isVoiced = voiced(level, this.floor);
    this.floor = nextFloor(this.floor, level, isVoiced);
    const ms = msOf(pcm.byteLength);
    this.pieces.push(pcm);
    this.bytes += pcm.byteLength;
    if (!this.speech) {
      this.candidateMs = isVoiced ? this.candidateMs + ms : Math.max(0, this.candidateMs - ms);
      if (this.candidateMs >= this.tuning.startMs) {
        this.speech = true;
        this.silenceMs = 0;
        this.voicedTotalMs = this.candidateMs;
        out.push({ type: "start", pcm: this.joined() });
      } else if (this.candidateMs === 0) {
        this.trimPreRoll();
      }
    } else {
      if (isVoiced) {
        this.silenceMs = 0;
        this.voicedTotalMs += ms;
      } else this.silenceMs += ms;
      if (this.silenceMs >= this.tuning.endSilenceMs) out.push(this.finish(false));
      else if (msOf(this.bytes) >= this.tuning.maxMs) out.push(this.finish(true));
    }
    return out;
  }

  /** Drops what is held (the adapter closes, or the session cut the utterance off). */
  reset(): void {
    this.pieces = [];
    this.bytes = 0;
    this.candidateMs = 0;
    this.speech = false;
    this.silenceMs = 0;
    this.voicedTotalMs = 0;
  }

  /** What is held, in one piece. */
  private joined(): Uint8Array {
    const pcm = new Uint8Array(this.bytes);
    let at = 0;
    for (const p of this.pieces) {
      pcm.set(p, at);
      at += p.byteLength;
    }
    return pcm;
  }

  private finish(capped: boolean): VadEvent {
    const pcm = this.joined();
    const voicedMs = this.voicedTotalMs;
    this.reset();
    return { type: "end", pcm, capped, voicedMs };
  }

  /** Keeps only the last `preRollMs` of what came before speech. */
  private trimPreRoll(): void {
    const keep = this.tuning.preRollMs * VAD_BYTES_PER_MS;
    while (this.pieces.length > 1 && this.bytes - (this.pieces[0]?.byteLength ?? 0) >= keep) this.bytes -= this.pieces.shift()?.byteLength ?? 0;
    // One piece longer than the pre-roll: its tail.
    const first = this.pieces[0];
    if (first && this.pieces.length === 1 && first.byteLength > keep) {
      this.pieces[0] = first.subarray(first.byteLength - keep);
      this.bytes = keep;
    }
  }
}
