import { isRefusal, micRefused } from "./mic.ts";
import { stored } from "./storage.ts";

/** Provisional text replaces its segment; final events commit even an empty correction. */
export class VoiceTranscript {
  private segments = new Map<number, { text: string; final: boolean }>();
  constructor(private prefix: string) {}
  update(id: number, text: string, final: boolean): string {
    if (!this.segments.get(id)?.final) this.segments.set(id, { text, final });
    return [this.prefix.trimEnd(), ...[...this.segments].sort(([a], [b]) => a - b).map(([, s]) => s.text.trim())].filter(Boolean).join(" ");
  }
}

// AudioContext resamples to 16 kHz and the node downmixes to mono. Outputs stay silent.
export const captureProcessor = `
class Capture extends AudioWorkletProcessor {
  constructor() {
    super(); this.samples = []; this.stopped = false;
    this.port.onmessage = () => { this.flush(); this.stopped = true; this.port.postMessage("stopped"); };
  }
  flush() {
    if (!this.samples.length) return;
    const buffer = new ArrayBuffer(this.samples.length * 2), view = new DataView(buffer);
    this.samples.forEach((v, i) => view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, v)) * (v < 0 ? 32768 : 32767)), true));
    this.port.postMessage(buffer, [buffer]); this.samples = [];
  }
  process(inputs) {
    if (this.stopped) return false;
    for (const value of inputs[0]?.[0] ?? []) {
      this.samples.push(value);
      if (this.samples.length === 1600) this.flush();
    }
    return true;
  }
}
registerProcessor("space-voice", Capture);
`;

/**
 * The languages voice input may name (docs/speech.md#languages): codes every provider accepts as
 * they are, with their own names for the Settings row. Any other panel language lets the provider
 * detect the language.
 */
export const VOICE_LANGUAGES = [
  { code: "zh", label: "中文" },
  { code: "en", label: "English" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
] as const;

/** Settings › General › Voice language: "" the panel's language (the default), "auto" detect, or a code. */
export type VoiceLanguageSetting = "" | "auto" | (typeof VOICE_LANGUAGES)[number]["code"];

const VOICE_LANGUAGE_KEY = "panel-voice-language";
const isVoiceCode = (s: string): s is (typeof VOICE_LANGUAGES)[number]["code"] => VOICE_LANGUAGES.some((l) => l.code === s);

/** The `language` voice input sends: the setting's code, else the panel's; empty lets the provider detect it. */
export function voiceLanguage(setting: string, panelLang: string): string {
  if (setting === "auto") return "";
  if (isVoiceCode(setting)) return setting;
  const primary = panelLang.split("-")[0]?.toLowerCase() ?? "";
  return isVoiceCode(primary) ? primary : "";
}

/** The saved setting, "" when none (or no storage). */
export function loadVoiceLanguage(): VoiceLanguageSetting {
  const saved = stored.get(VOICE_LANGUAGE_KEY) ?? "";
  return saved === "auto" || isVoiceCode(saved) ? saved : "";
}

export function saveVoiceLanguage(setting: VoiceLanguageSetting): void {
  if (setting) stored.set(VOICE_LANGUAGE_KEY, setting);
  else stored.remove(VOICE_LANGUAGE_KEY);
}

export type VoiceState = "connecting" | "recording" | "transcribing" | "idle";

/** What is said while the model loads (about 15 s cold) is held, up to this much; recording stops there. */
export const HELD_MAX_BYTES = 50 * 16000 * 2;

/** One cancellable session; no callbacks or microphone tracks survive disposal. */
export class LiveVoice {
  private socket?: WebSocket;
  private stream?: MediaStream;
  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private source?: MediaStreamAudioSourceNode;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private stopping = false;
  private audioDone = false;
  private ready = false;
  private held: ArrayBuffer[] = [];
  private heldBytes = 0;
  private flushedBytes = 0;
  private transcript: VoiceTranscript;
  /**
   * `language`: what `voiceLanguage` chose; empty lets the provider detect it. `path`: the live
   * route, the panel's own unless another page dictates through its app (`/_space/assistant/speech/live`).
   */
  constructor(prefix: string, private onText: (text: string) => void, private onState: (state: VoiceState) => void, private onError: (error: string, refused?: boolean) => void, private language = "", private path = "/api/speech/live") {
    this.transcript = new VoiceTranscript(prefix);
  }
  private deadline(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail("Voice connection timed out"), ms);
  }
  private fail(message: string, refused?: boolean) {
    if (this.disposed) return;
    this.onError(message, refused);
    this.finish();
  }
  private releaseAudio() {
    const { source, node, stream, context } = this;
    this.source = undefined;
    this.node = undefined;
    this.stream = undefined;
    this.context = undefined;
    source?.disconnect();
    node?.disconnect();
    stream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    if (context && context.state !== "closed") void context.close().catch(() => {});
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.releaseAudio();
    this.held = [];
    this.socket?.close();
  }
  private finish() {
    this.dispose();
    this.onState("idle");
  }
  /** A frame to the service; the held burst after ready may fill the socket's buffer once. */
  private send(frame: ArrayBuffer) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 512_000 + this.flushedBytes) this.fail("Voice connection is too slow");
    else socket.send(frame);
  }
  stop() {
    if (this.disposed || this.stopping) return;
    if (!this.node) { this.finish(); return; }
    this.stopping = true;
    this.onState("transcribing");
    this.deadline(70_000);
    // Flush the worklet's last short frame before sending stop on the socket.
    this.node.port.postMessage("stop");
  }
  async start() {
    this.onState("connecting");
    this.deadline(130_000);
    try {
      const context = this.context = new AudioContext({ sampleRate: 16000 });
      await context.resume();
      if (this.disposed) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (this.disposed) { stream.getTracks().forEach((t) => t.stop()); return; }
      this.stream = stream;
      if (context.sampleRate !== 16000) throw new Error("16 kHz audio is unavailable");
      const module = URL.createObjectURL(new Blob([captureProcessor], { type: "text/javascript" }));
      try { await context.audioWorklet.addModule(module); } finally { URL.revokeObjectURL(module); }
      if (this.disposed) return;
      const node = this.node = new AudioWorkletNode(context, "space-voice", { channelCount: 1, channelCountMode: "explicit" });
      node.onprocessorerror = () => this.fail("Microphone processing failed");
      const source = this.source = context.createMediaStreamSource(stream);
      stream.getAudioTracks().forEach((track) => { track.onended = () => this.fail("Microphone disconnected"); });
      // Record at once; until the service is ready the frames are held, then sent first.
      node.port.onmessage = ({ data }) => {
        if (this.disposed) return;
        if (data === "stopped") {
          this.releaseAudio();
          this.audioDone = true;
          if (this.ready) this.socket?.send(JSON.stringify({ type: "stop" }));
          else if (!this.heldBytes) this.finish();
        } else if (!this.ready) {
          this.held.push(data);
          this.heldBytes += data.byteLength;
          if (this.heldBytes >= HELD_MAX_BYTES) this.stop();
        } else this.send(data);
      };
      source.connect(node); node.connect(context.destination);
      this.onState("recording");
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.stop(), 90_000);
      // The Space's live dictation (docs/speech.md#live-protocol): whichever provider it is configured with.
      const url = new URL(this.path, location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = this.socket = new WebSocket(url);
      socket.onopen = () => socket.send(JSON.stringify({ type: "start", format: "pcm_s16le", sample_rate: 16000, channels: 1, language: this.language, tag: "voice-input" }));
      socket.onmessage = ({ data }) => {
        if (this.disposed) return;
        try {
          const event = JSON.parse(data);
          if (event.type === "ready" && !this.ready) {
            this.ready = true;
            this.flushedBytes = this.heldBytes;
            for (const frame of this.held) this.send(frame);
            this.held = [];
            this.heldBytes = 0;
            if (this.audioDone) socket.send(JSON.stringify({ type: "stop" }));
          } else if ((event.type === "partial" || event.type === "final") && Number.isInteger(event.segment_id) && typeof event.text === "string") {
            this.onText(this.transcript.update(event.segment_id, event.text, event.type === "final"));
          } else if (event.type === "done") this.finish();
          else if (event.type === "error") this.fail(event.message || "Transcription failed");
        } catch { this.fail("Invalid voice response"); }
      };
      socket.onerror = () => this.fail("Voice connection failed");
      socket.onclose = () => { if (!this.disposed) this.fail("Voice connection closed before completion"); };
    } catch (error) {
      // Refused: the page's one notice says it, and where the switch is.
      const refused = isRefusal(error);
      if (refused && !this.disposed && micRefused(error.message)) return this.finish();
      this.fail(error instanceof Error ? error.message : String(error), refused);
    }
  }
}
