/**
 * Live Desk's speaker (docs/electron-desktop.md#live-desk): the model's speech comes over the socket
 * as signed 16-bit little-endian mono PCM in pieces of any size, at `ready.audio.sampleRate`, and is
 * played without gaps by an AudioWorklet in the overlay's page (src/renderer/livedesk/overlay.tsx).
 *
 * `PcmJitter` is that worklet's buffer, here so it is tested without audio:
 * - It waits until `startMs` of speech is held before it plays (the network's jitter is absorbed
 *   there), or until no new piece has come for `startMs` (the end of a short line is not kept back).
 * - Running dry while playing gives silence and waits again (counted in `underruns`: the end of a
 *   line looks the same).
 * - `flush` drops everything at once (the person spoke over the model).
 * - More than `maxMs` held drops the oldest (a stalled speaker never grows without bound).
 * - A piece with an odd number of bytes keeps its last byte for the next.
 *
 * The class refers to nothing outside itself: the page builds the worklet's source from
 * `PcmJitter.toString()`, so the code that is tested is the code that plays.
 */
export class PcmJitter {
  sampleRate: number;
  startSamples: number;
  maxSamples: number;
  chunks: Float32Array[] = [];
  /** Read position in the first chunk. */
  offset = 0;
  held = 0;
  playing = false;
  /** Output samples since the last piece came in. */
  quiet = 0;
  carry = -1;
  underruns = 0;
  dropped = 0;

  constructor(sampleRate: number, startMs = 80, maxMs = 30_000) {
    this.sampleRate = sampleRate;
    this.startSamples = Math.round((sampleRate * startMs) / 1000);
    this.maxSamples = Math.round((sampleRate * maxMs) / 1000);
  }

  /** A piece of PCM16 LE as it came off the socket. */
  pushBytes(bytes: Uint8Array): void {
    let b = bytes;
    if (this.carry >= 0) {
      const joined = new Uint8Array(b.length + 1);
      joined[0] = this.carry;
      joined.set(b, 1);
      b = joined;
      this.carry = -1;
    }
    if (b.length % 2 === 1) {
      this.carry = b[b.length - 1]!;
      b = b.subarray(0, b.length - 1);
    }
    const n = b.length >> 1;
    if (!n) return;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = b[2 * i]! | (b[2 * i + 1]! << 8);
      if (s >= 0x8000) s -= 0x10000;
      out[i] = s / (s < 0 ? 32768 : 32767);
    }
    this.chunks.push(out);
    this.held += n;
    this.quiet = 0;
    while (this.held > this.maxSamples && this.chunks.length > 1) {
      const first = this.chunks.shift()!;
      const left = first.length - this.offset;
      this.held -= left;
      this.dropped += left;
      this.offset = 0;
    }
  }

  /** Fills `out` (one render quantum); returns how many samples were speech. */
  pull(out: Float32Array): number {
    if (!this.playing) {
      if (this.held > 0 && (this.held >= this.startSamples || this.quiet >= this.startSamples)) this.playing = true;
      else {
        if (this.held > 0) this.quiet += out.length;
        out.fill(0);
        return 0;
      }
    }
    let i = 0;
    while (i < out.length && this.chunks.length) {
      const c = this.chunks[0]!;
      const take = Math.min(out.length - i, c.length - this.offset);
      out.set(c.subarray(this.offset, this.offset + take), i);
      i += take;
      this.offset += take;
      this.held -= take;
      if (this.offset >= c.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    if (i < out.length) {
      out.fill(0, i);
      this.playing = false;
      this.quiet = 0;
      // The end of a line, or the network behind: silence, and wait for `startMs` again.
      this.underruns++;
    }
    return i;
  }

  flush(): void {
    this.chunks = [];
    this.offset = 0;
    this.held = 0;
    this.playing = false;
    this.quiet = 0;
    this.carry = -1;
  }

  /** Milliseconds of speech held. */
  heldMs(): number {
    return (this.held * 1000) / this.sampleRate;
  }
}

/**
 * The worklet's source: `PcmJitter` and a processor `space-speaker` around it. Messages to its
 * port: an ArrayBuffer of PCM16, or "flush".
 */
export function speakerProcessor(): string {
  return `const PcmJitter = ${PcmJitter.toString()};
class Speaker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.jb = new PcmJitter(sampleRate);
    this.port.onmessage = (e) => {
      if (e.data === "flush") this.jb.flush();
      else if (e.data instanceof ArrayBuffer) this.jb.pushBytes(new Uint8Array(e.data));
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || !out[0]) return true;
    this.jb.pull(out[0]);
    for (let c = 1; c < out.length; c++) out[c].set(out[0]);
    return true;
  }
}
registerProcessor("space-speaker", Speaker);
`;
}
