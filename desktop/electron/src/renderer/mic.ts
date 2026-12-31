/** The microphone of an overlay page (voice, Live Desk): PCM at 16 kHz to the main process while it is wanted. */
import { captureProcessor } from "../../../../src/web/voice.ts";

export type MicApi = { mic(state: { kind: string; detail?: string }): void; audio(pcm: ArrayBuffer): void };

type Open = { stream: MediaStream; ctx: AudioContext; node: AudioWorkletNode };

const letGo = (stream: MediaStream, ctx?: AudioContext) => {
  stream.getTracks().forEach((t) => t.stop());
  void ctx?.close().catch(() => {});
};

/** `flush`: a stop first sends what the worklet still holds. */
export function microphone(api: MicApi, flush: boolean): { start(): Promise<void>; stop(): void } {
  let open: Open | null = null;
  /** Which start holds; a stop, or a start after it, makes one that is still opening let its microphone go. */
  let turn = 0;
  let wanted = false;

  async function start(): Promise<void> {
    if (wanted) return;
    wanted = true;
    const mine = ++turn;
    const failed = (kind: string, detail: string) => {
      if (mine !== turn) return;
      wanted = false;
      api.mic({ kind, detail });
    };
    let stream: MediaStream;
    try {
      // Echo cancellation above all: a model's voice plays on this machine, and without it the model hears itself and stops.
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      const name = (e as DOMException).name;
      return failed(name === "NotAllowedError" || name === "SecurityError" ? "denied" : name === "NotFoundError" || name === "OverconstrainedError" ? "missing" : "failed", (e as Error).message || name);
    }
    if (mine !== turn) return letGo(stream);
    let ctx: AudioContext | undefined;
    try {
      ctx = new AudioContext({ sampleRate: 16000 });
      const url = URL.createObjectURL(new Blob([captureProcessor], { type: "text/javascript" }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      if (mine !== turn) return letGo(stream, ctx);
      const node = new AudioWorkletNode(ctx, "space-voice", { channelCount: 1, channelCountMode: "explicit" });
      node.port.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) api.audio(ev.data);
      };
      ctx.createMediaStreamSource(stream).connect(node);
      open = { stream, ctx, node };
      api.mic({ kind: "open" });
    } catch (e) {
      letGo(stream, ctx);
      failed("failed", (e as Error).message);
    }
  }

  function stop(): void {
    wanted = false;
    turn++;
    const r = open;
    open = null;
    if (!r) return;
    if (!flush) {
      r.node.port.onmessage = null;
      return letGo(r.stream, r.ctx);
    }
    r.node.port.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) api.audio(ev.data);
      if (ev.data === "stopped") letGo(r.stream, r.ctx);
    };
    r.node.port.postMessage("stop");
    setTimeout(() => letGo(r.stream, r.ctx), 500);
  }

  return { start, stop };
}
