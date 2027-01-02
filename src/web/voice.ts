import { isFields } from "../space/decode.ts";
import { isRefusal, micRefused } from "./mic.ts";
import { joined } from "./spoken-words.ts";
import { stored } from "./storage.ts";

/** Provisional text replaces its segment; final events commit even an empty correction. */
export class VoiceTranscript {
  private segments = new Map<number, { text: string; final: boolean }>();
  constructor(private prefix: string) {}
  update(id: number, text: string, final: boolean): string {
    if (!this.segments.get(id)?.final) this.segments.set(id, { text, final });
    return [this.prefix.trimEnd(), joined([...this.segments].sort(([a], [b]) => a - b).map(([, s]) => s.text))].filter(Boolean).join(" ");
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

/** Where a dictation goes: live, and the whole recording as a clip when the live link is lost. */
export type VoicePaths = { live: string; clip: string };
const PANEL: VoicePaths = { live: "/api/speech/live", clip: "/api/voice/transcribe" };

/**
 * What the person should know of a recording that did not simply fail. While it goes on: `link`, without live words;
 * `ending`, `n` seconds are left of `max`. Of how it ended: `mic`, the microphone went off; `limit`, the `max` seconds were up; `silent`, no words were heard.
 */
export type VoiceNote = { kind: "link" } | { kind: "whole" } | { kind: "ending"; n: number; max: number } | { kind: "mic" } | { kind: "limit"; max: number } | { kind: "silent" };

/** The recording's frames as a WAV file. */
export function wavOf(frames: ArrayBuffer[]): Blob {
  const bytes = frames.reduce((n, f) => n + f.byteLength, 0);
  const head = new DataView(new ArrayBuffer(44));
  const word = (at: number, s: string) => [...s].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)));
  word(0, "RIFF"); head.setUint32(4, 36 + bytes, true); word(8, "WAVEfmt ");
  head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 1, true);
  head.setUint32(24, 16000, true); head.setUint32(28, 32000, true); head.setUint16(32, 2, true); head.setUint16(34, 16, true);
  word(36, "data"); head.setUint32(40, bytes, true);
  return new Blob([head.buffer, ...frames], { type: "audio/wav" });
}

/** The frames in parts of at most `bytes`, in order. */
export function partsOf(frames: ArrayBuffer[], bytes: number): ArrayBuffer[][] {
  const parts: ArrayBuffer[][] = [[]];
  let held = 0;
  for (const f of frames) {
    if (held && held + f.byteLength > bytes) {
      parts.push([]);
      held = 0;
    }
    parts.at(-1)!.push(f);
    held += f.byteLength;
  }
  return parts;
}

/** A lost microphone is asked for again (a headset put on ends the track of the old one), this long and this often in one recording. */
const MIC_AGAIN_MS = 4000;
const MIC_AGAIN = 3;
/** How long the last short frame may take. */
const FLUSH_MS = 1000;
/** Between two networks nothing gets through for a moment: when the clip is sent again. */
const CLIP_AGAIN_MS = [1000, 3000];
const CLIP_TIMEOUT_MS = 60_000;

/** What is said while the model loads (about 15 s cold) is held, up to this much; recording stops there. */
const HELD_S = 50;
const BYTES_PER_S = 16000 * 2;
export const HELD_MAX_BYTES = HELD_S * BYTES_PER_S;
/** How long one recording may be until the Space says (`dictation_seconds` of `ready`), and how long before its end the person is told. */
const MAX_S = 90;
const WARN_S = 10;
/** A clip takes at most 25 MB: a longer recording goes up in parts of ten minutes. */
const PART_BYTES = 600 * BYTES_PER_S;
/** How long a clip may take to be transcribed: a minute, and a quarter of its own length. */
const clipTimeout = (bytes: number) => CLIP_TIMEOUT_MS + (bytes / BYTES_PER_S) * 250;

/**
 * One cancellable session; no callbacks or microphone tracks survive disposal. The recording is kept until it is over: when
 * the live link is lost it goes on, and the whole of it is transcribed as a clip once the person stops.
 */
export class LiveVoice {
  private socket?: WebSocket;
  private stream?: MediaStream;
  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private source?: MediaStreamAudioSourceNode;
  private timer?: ReturnType<typeof setTimeout>;
  private flushing?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private stopping = false;
  private audioDone = false;
  private ready = false;
  private recorded: ArrayBuffer[] = [];
  private recordedBytes = 0;
  private maxS = MAX_S;
  /** Keeps a phone's screen on: a page in the dark hears nothing. */
  private awake?: WakeLockSentinel;
  /** Why the live link is gone; the words then come from the clip. */
  private lostLink?: string;
  private readonly cancel = new AbortController();
  private micLosses = 0;
  private note: VoiceNote | null = null;
  /** Words were heard, and not taken back as a noise. */
  private heard = false;
  private flushedBytes = 0;
  private transcript: VoiceTranscript;
  /**
   * `language`: what `voiceLanguage` chose; empty lets the provider detect it. `path`: the live
   * route, the panel's own unless another page dictates through its app (`/_space/assistant/speech/live`).
   * `onNote`: something the person should know while it goes on (null: no more), or of how it ended; the words are not affected.
   */
  constructor(private prefix: string, private onText: (text: string) => void, private onState: (state: VoiceState) => void, private onError: (error: string, refused?: boolean) => void, private language = "", private paths: VoicePaths = PANEL, private onNote: (note: VoiceNote | null) => void = () => {}) {
    this.transcript = new VoiceTranscript(prefix);
  }
  private deadline(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.lost("Voice connection timed out"), ms);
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
    void this.awake?.release().catch(() => {});
    this.awake = undefined;
    source?.disconnect();
    node?.disconnect();
    stream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    if (context && context.state !== "closed") void context.close().catch(() => {});
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.flushing);
    this.releaseAudio();
    this.recorded = [];
    this.socket?.close();
    this.cancel.abort();
  }
  private finish() {
    this.dispose();
    if (this.note?.kind === "link" || this.note?.kind === "whole" || this.note?.kind === "ending") this.say(null);
    this.onState("idle");
  }
  /** All the words there are have come. None at all is said: an empty box alone looks like a failure. Why the microphone went off says more. */
  private complete() {
    if (!this.heard && this.note?.kind !== "mic") this.say({ kind: "silent" });
    this.finish();
  }
  /** A frame to the service; the held burst after ready may fill the socket's buffer once. */
  private send(frame: ArrayBuffer) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 512_000 + this.flushedBytes) this.lost("Voice connection is too slow");
    else socket.send(frame);
  }
  private say(note: VoiceNote | null) {
    this.note = note;
    this.onNote(note);
  }
  /** The live link is gone: what was recorded is kept, and the recording goes on. */
  private lost(reason: string) {
    if (this.disposed || this.lostLink !== undefined) return;
    if (!this.recordedBytes) return this.fail(reason);
    this.lostLink = reason;
    this.closeSocket();
    if (this.audioDone) void this.sendClip();
    else if (!this.stopping) this.say({ kind: "link" });
  }
  private closeSocket() {
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    socket.close();
  }
  /** The whole recording, in place of the words the live link brought. */
  private async sendClip() {
    clearTimeout(this.timer);
    const all = new VoiceTranscript(this.prefix);
    let text = "";
    for (const [i, part] of partsOf(this.recorded, PART_BYTES).entries()) {
      const said = await this.transcribePart(part);
      if (said === undefined) return;
      if (said.trim()) text = all.update(i, said, true);
    }
    // Nothing heard in it: what the live link brought before stays.
    if (text) {
      this.heard = true;
      this.onText(text);
    }
    this.complete();
  }
  /** The words of one part; undefined once the session is over, which it is when they do not come. */
  private async transcribePart(part: ArrayBuffer[]): Promise<string | undefined> {
    const clip = wavOf(part);
    for (let tried = 0; ; tried++) {
      try {
        const form = new FormData();
        form.append("file", clip, "clip.wav");
        if (this.language) form.append("language", this.language);
        const r = await fetch(this.paths.clip, { method: "POST", body: form, signal: AbortSignal.any([this.cancel.signal, AbortSignal.timeout(clipTimeout(clip.size))]) });
        const raw: unknown = await r.json().catch(() => null);
        if (this.disposed) return;
        const said = isFields(raw) ? raw : {};
        if (!r.ok || typeof said.text !== "string") return void this.fail(typeof said.error === "string" ? said.error : `HTTP ${r.status}`);
        return said.text;
      } catch (error) {
        if (this.disposed) return;
        const wait = CLIP_AGAIN_MS[tried];
        // `fetch` says a network failure with a TypeError; a timeout has had its time.
        if (wait === undefined || !(error instanceof TypeError)) return void this.fail(this.lostLink!);
        await new Promise((r) => setTimeout(r, wait));
        if (this.disposed) return;
      }
    }
  }
  private openMic(): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  }
  private listen(context: AudioContext, node: AudioWorkletNode, stream: MediaStream) {
    this.stream = stream;
    this.source = context.createMediaStreamSource(stream);
    stream.getAudioTracks().forEach((track) => { track.onended = () => void this.micLost(); });
    this.source.connect(node);
  }
  /** The microphone's track ended: a call took it, or another one took its place, which is there when asked for. Without one it is as if the person had stopped. */
  private async micLost() {
    const { context, node, stream, source } = this;
    if (this.disposed || this.stopping || !context || !node) return;
    source?.disconnect();
    stream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    let late = false;
    const again = ++this.micLosses > MIC_AGAIN ? null : await Promise.race([
      this.openMic().then((got) => {
        if (late || this.disposed || this.stopping) got.getTracks().forEach((track) => track.stop());
        return got;
      }, () => null),
      new Promise<null>((r) => setTimeout(() => ((late = true), r(null)), MIC_AGAIN_MS)),
    ]);
    if (this.disposed || this.stopping) return;
    if (again) return this.listen(context, node, again);
    this.stop();
    this.say({ kind: "mic" });
  }

  /** What is left of the time, counted from what is recorded. */
  private armLimit() {
    clearTimeout(this.timer);
    const max = this.maxS, left = max - this.recordedBytes / BYTES_PER_S;
    this.timer = setTimeout(() => {
      this.say({ kind: "ending", n: WARN_S, max });
      this.timer = setTimeout(() => this.limit(max), WARN_S * 1000);
    }, Math.max(0, left - WARN_S) * 1000);
  }
  /** The time is up: as if the person had stopped, and said so. */
  private limit(max: number) {
    if (this.disposed || this.stopping) return;
    this.stop();
    this.say({ kind: "limit", max });
  }

  stop() {
    if (this.disposed || this.stopping) return;
    if (!this.node) { this.finish(); return; }
    this.stopping = true;
    this.onState("transcribing");
    if (this.note) this.say(null);
    this.deadline(70_000);
    // Flush the worklet's last short frame before sending stop on the socket. Audio the system has suspended (a call) answers nothing.
    this.node.port.postMessage("stop");
    this.flushing = setTimeout(() => this.audioEnded(), FLUSH_MS);
  }
  /** The last frame is in. */
  private audioEnded() {
    clearTimeout(this.flushing);
    if (this.disposed || this.audioDone) return;
    this.releaseAudio();
    this.audioDone = true;
    if (this.lostLink !== undefined) void this.sendClip();
    else if (this.ready) this.socket?.send(JSON.stringify({ type: "stop" }));
    else if (!this.recordedBytes) this.complete();
  }
  async start() {
    this.onState("connecting");
    this.deadline(130_000);
    try {
      const context = this.context = new AudioContext({ sampleRate: 16000 });
      await context.resume();
      if (this.disposed) return;
      const stream = await this.openMic();
      if (this.disposed) { stream.getTracks().forEach((t) => t.stop()); return; }
      this.stream = stream;
      if (context.sampleRate !== 16000) throw new Error("16 kHz audio is unavailable");
      const module = URL.createObjectURL(new Blob([captureProcessor], { type: "text/javascript" }));
      try { await context.audioWorklet.addModule(module); } finally { URL.revokeObjectURL(module); }
      if (this.disposed) return;
      const node = this.node = new AudioWorkletNode(context, "space-voice", { channelCount: 1, channelCountMode: "explicit" });
      node.onprocessorerror = () => this.fail("Microphone processing failed");
      // Record at once; until the service is ready the frames are held, then sent first.
      node.port.onmessage = ({ data }) => {
        if (this.disposed) return;
        if (data === "stopped") this.audioEnded();
        else if (!this.audioDone) {
          this.recorded.push(data);
          this.recordedBytes += data.byteLength;
          if (this.lostLink !== undefined) return;
          if (this.ready) this.send(data);
          else if (this.recordedBytes >= HELD_MAX_BYTES) this.limit(HELD_S);
          else if (!this.note && !this.stopping && this.recordedBytes >= HELD_MAX_BYTES - WARN_S * BYTES_PER_S) this.say({ kind: "ending", n: WARN_S, max: HELD_S });
        }
      };
      this.listen(context, node, stream);
      node.connect(context.destination);
      this.onState("recording");
      this.armLimit();
      void navigator.wakeLock?.request("screen").then((lock) => {
        if (this.node) this.awake = lock;
        else void lock.release();
      }, () => {});
      // The Space's live dictation (docs/speech.md#live-protocol): whichever provider it is configured with.
      const url = new URL(this.paths.live, location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = this.socket = new WebSocket(url);
      socket.onopen = () => socket.send(JSON.stringify({ type: "start", format: "pcm_s16le", sample_rate: 16000, channels: 1, language: this.language, tag: "voice-input" }));
      socket.onmessage = ({ data }) => {
        if (this.disposed) return;
        try {
          const event = JSON.parse(data);
          if (event.type === "ready" && !this.ready) {
            this.ready = true;
            if (typeof event.dictation_seconds === "number" && event.dictation_seconds > 0 && !this.stopping) {
              this.maxS = event.dictation_seconds;
              this.armLimit();
            }
            if (this.note?.kind === "ending" && this.note.max === HELD_S) this.say(null);
            this.flushedBytes = this.recordedBytes;
            // The provider takes whole recordings only (docs/speech.md#live-protocol): nothing shows until the end, which looks like a failure unsaid.
            if (event.words === "end" && !this.note && !this.stopping) this.say({ kind: "whole" });
            for (const frame of this.recorded) this.send(frame);
            if (this.audioDone) this.socket?.send(JSON.stringify({ type: "stop" }));
          } else if ((event.type === "partial" || event.type === "final") && Number.isInteger(event.segment_id) && typeof event.text === "string") {
            const text = this.transcript.update(event.segment_id, event.text, event.type === "final");
            this.heard = text.trim() !== this.prefix.trim();
            this.onText(text);
          } else if (event.type === "done") this.complete();
          // Refused before it began: a clip would fare no better. Later it had begun to hear, so the recording is worth another try.
          else if (event.type === "error") {
            if (this.ready) this.lost(event.message || "Transcription failed");
            else this.fail(event.message || "Transcription failed");
          }
        } catch { this.fail("Invalid voice response"); }
      };
      socket.onerror = () => this.lost("Voice connection failed");
      socket.onclose = () => this.lost("Voice connection closed before completion");
    } catch (error) {
      // Refused: the page's one notice says it, and where the switch is.
      const refused = isRefusal(error);
      if (refused && !this.disposed && micRefused(error.message)) return this.finish();
      this.fail(error instanceof Error ? error.message : String(error), refused);
    }
  }
}
