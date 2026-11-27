/**
 * Microphone audio as the Space's live route takes it (docs/speech.md#live-protocol): mono,
 * 16 kHz, signed 16-bit little-endian PCM, at most 100 ms (3,200 bytes) per frame. The capsule's
 * page captures at the device's rate and runs these on every chunk; the main process uses the WAV
 * helpers for the clip fallback (`POST /api/voice/transcribe`). Pure: no DOM, no Node, no Electron.
 */

export const SPEECH_RATE = 16_000;
/** 100 ms of 16 kHz PCM16. */
export const FRAME_BYTES = 3_200;
export const FRAME_SAMPLES = FRAME_BYTES / 2;

/**
 * A streaming resampler to 16 kHz. Down (48 kHz, 44.1 kHz → 16 kHz) averages the input samples
 * that fall into each output sample's span (a box filter, enough against aliasing for speech);
 * up (8 kHz → 16 kHz) interpolates linearly. State carries across chunks, so chunk boundaries
 * leave no clicks and the output length tracks the input's time exactly.
 */
export class Resampler {
  private readonly step: number;
  /** Down: the running bin. */
  private sum = 0;
  private count = 0;
  /** Down: input samples seen so far; the next output's span ends at `edge`. */
  private seen = 0;
  private edge: number;
  /** Up: the last input sample and the fractional position of the next output. */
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
      // Outputs between prev (at 0) and cur (at 1).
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

/** Float samples (−1…1) as signed 16-bit, clamped. */
export function floatToPcm16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]!));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/** Little-endian bytes of PCM16 samples (the byte order the route takes, whatever the host's). */
export function pcm16Bytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i]!, true);
  return out;
}

/** Cuts a stream of PCM16 bytes into frames of exactly 3,200 bytes; `flush` gives the rest. */
export class Framer {
  private buf = new Uint8Array(FRAME_BYTES);
  private fill = 0;

  push(bytes: Uint8Array): Uint8Array[] {
    const frames: Uint8Array[] = [];
    let off = 0;
    while (off < bytes.length) {
      const n = Math.min(FRAME_BYTES - this.fill, bytes.length - off);
      this.buf.set(bytes.subarray(off, off + n), this.fill);
      this.fill += n;
      off += n;
      if (this.fill === FRAME_BYTES) {
        frames.push(this.buf);
        this.buf = new Uint8Array(FRAME_BYTES);
        this.fill = 0;
      }
    }
    return frames;
  }

  /** The partial last frame (an even number of bytes), or null when there is none. */
  flush(): Uint8Array | null {
    if (this.fill === 0) return null;
    const out = this.buf.slice(0, this.fill - (this.fill % 2));
    this.buf = new Uint8Array(FRAME_BYTES);
    this.fill = 0;
    return out.length ? out : null;
  }
}

/**
 * How loud a chunk is, 0…1, for the level bars: the RMS in dBFS mapped from −60 dB (0) to −6 dB (1),
 * so ordinary speech moves the bars and silence keeps them low.
 */
export function levelOf(input: Float32Array): number {
  if (input.length === 0) return 0;
  let sq = 0;
  for (let i = 0; i < input.length; i++) sq += input[i]! * input[i]!;
  const rms = Math.sqrt(sq / input.length);
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 60) / 54));
}

/** A WAV file (PCM16 mono) around the given PCM bytes. */
export function wavFromPcm16(chunks: readonly Uint8Array[], rate = SPEECH_RATE): Uint8Array {
  const size = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(44 + size);
  const v = new DataView(out.buffer);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  v.setUint32(4, 36 + size, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, "data");
  v.setUint32(40, size, true);
  let off = 44;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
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
