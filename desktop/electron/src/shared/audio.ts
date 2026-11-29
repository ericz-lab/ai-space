/**
 * Microphone audio as the Space's live route takes it (docs/speech.md#live-protocol): mono, 16 kHz,
 * signed 16-bit little-endian PCM. The overlay records at 16 kHz with the web panel's own worklet
 * (`captureProcessor`, src/web/voice.ts), so these are for the rest: the meter's level, and the
 * developer drive's WAV file read and brought to 16 kHz. Framing (frames of at most 3,200 bytes),
 * the backlog and the clip's WAV are core's (desktop/linux/src/core/voice.ts). Pure.
 */
export const SPEECH_RATE = 16_000;

/**
 * A streaming resampler to 16 kHz. Down (48 kHz, 44.1 kHz) averages the input samples that fall
 * into each output sample's span (a box filter, enough for speech); up (8 kHz) interpolates
 * linearly. State carries across chunks, so the output length tracks the input's time exactly.
 */
export class Resampler {
  private readonly step: number;
  private sum = 0;
  private count = 0;
  private seen = 0;
  private edge: number;
  private prev = 0;
  private havePrev = false;
  private pos = 0;

  constructor(
    readonly fromRate: number,
    readonly toRate: number = SPEECH_RATE,
  ) {
    if (!(fromRate > 0) || !(toRate > 0)) throw new Error("sample rates must be positive");
    this.step = fromRate / toRate;
    this.edge = this.step;
  }

  push(input: Float32Array): Float32Array {
    if (this.fromRate === this.toRate) return input.slice();
    return this.step > 1 ? this.down(input) : this.up(input);
  }

  private down(input: Float32Array): Float32Array {
    const out: number[] = [];
    for (let i = 0; i < input.length; i++) {
      this.sum += input[i]!;
      this.count++;
      this.seen++;
      if (this.seen >= this.edge) {
        out.push(this.sum / this.count);
        this.sum = 0;
        this.count = 0;
        this.edge += this.step;
      }
    }
    return Float32Array.from(out);
  }

  private up(input: Float32Array): Float32Array {
    const out: number[] = [];
    for (let i = 0; i < input.length; i++) {
      const cur = input[i]!;
      if (!this.havePrev) {
        this.prev = cur;
        this.havePrev = true;
        out.push(cur);
        this.pos = this.step;
        continue;
      }
      while (this.pos <= 1) {
        out.push(this.prev + (cur - this.prev) * this.pos);
        this.pos += this.step;
      }
      this.pos -= 1;
      this.prev = cur;
    }
    return Float32Array.from(out);
  }
}

/** Float samples (−1…1) as little-endian signed 16-bit bytes, clamped. */
export function pcm16FromFloat(input: Float32Array): Uint8Array {
  const out = new Uint8Array(input.length * 2);
  const v = new DataView(out.buffer);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]!));
    v.setInt16(i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return out;
}

/** The RMS of PCM16 bytes, 0…1 of full scale. */
export function rmsOfPcm16(bytes: Uint8Array): number {
  const n = Math.floor(bytes.length / 2);
  if (n === 0) return 0;
  const v = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const s = v.getInt16(i * 2, true) / 0x8000;
    sq += s * s;
  }
  return Math.sqrt(sq / n);
}

export type Wav = { sampleRate: number; channels: number; bitsPerSample: number; data: Uint8Array };

/** The PCM of a WAV file (chunks walked, `data` found); null when it is not one this can read. */
export function parseWav(bytes: Uint8Array): Wav | null {
  if (bytes.length < 12) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (off: number) => String.fromCharCode(bytes[off]!, bytes[off + 1]!, bytes[off + 2]!, bytes[off + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let off = 12;
  let fmt: Omit<Wav, "data"> | null = null;
  while (off + 8 <= bytes.length) {
    const id = tag(off);
    const len = v.getUint32(off + 4, true);
    const body = off + 8;
    if (id === "fmt " && len >= 16) {
      if (v.getUint16(body, true) !== 1) return null; // PCM only
      fmt = { channels: v.getUint16(body + 2, true), sampleRate: v.getUint32(body + 4, true), bitsPerSample: v.getUint16(body + 14, true) };
    } else if (id === "data" && fmt) {
      return { ...fmt, data: bytes.subarray(body, Math.min(bytes.length, body + len)) };
    }
    off = body + len + (len % 2);
  }
  return null;
}

/** A 16-bit PCM WAV of any rate and channel count as 16 kHz mono PCM16 bytes; null for another format. */
export function wavTo16k(bytes: Uint8Array): Uint8Array | null {
  const w = parseWav(bytes);
  if (!w || w.bitsPerSample !== 16 || w.channels < 1) return null;
  const frames = Math.floor(w.data.length / (2 * w.channels));
  const v = new DataView(w.data.buffer, w.data.byteOffset, frames * 2 * w.channels);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let s = 0;
    for (let c = 0; c < w.channels; c++) s += v.getInt16((i * w.channels + c) * 2, true) / 0x8000;
    mono[i] = s / w.channels;
  }
  return pcm16FromFloat(new Resampler(w.sampleRate).push(mono));
}
