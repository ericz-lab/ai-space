/**
 * The capsule microphone's AudioWorklet: the input's first channel, at the context's rate, posted to
 * the page in chunks of about 20 ms (the page resamples to 16 kHz, cuts 100 ms frames and draws the
 * level: shared/audio.ts). Bundled to dist/renderer/capsule-worklet.js.
 */
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

class CapsuleCapture extends AudioWorkletProcessor {
  private buf = new Float32Array(Math.max(128, Math.round(sampleRate / 50)));
  private fill = 0;

  process(inputs: Float32Array[][]): boolean {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    let off = 0;
    while (off < ch.length) {
      const n = Math.min(this.buf.length - this.fill, ch.length - off);
      this.buf.set(ch.subarray(off, off + n), this.fill);
      this.fill += n;
      off += n;
      if (this.fill === this.buf.length) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(this.buf.length);
        this.fill = 0;
      }
    }
    return true;
  }
}

registerProcessor("capsule-capture", CapsuleCapture);
