/**
 * The assistant's microphone (docs/assistant.md#the-widget): live dictation only, press to start and
 * press to stop. Live is the panel's own (voice.ts `LiveVoice`) on the app's route
 * `/_space/assistant/speech/live`; where the browser has no AudioWorklet or the Space cannot dictate
 * live, the clip is recorded and sent to `/_space/assistant/speech/transcribe` when it stops.
 */
import { isFields } from "../../space/decode.ts";
import { isRefusal } from "../mic.ts";
import { LiveVoice, type VoiceNote, type VoiceState } from "../voice.ts";
import type { Speech } from "./rules.ts";

const CLIP_PATH = "/_space/assistant/speech/transcribe";

export type DictationMode = "live" | "clip";

/** How this page can dictate, or null when the microphone is not shown (not a secure page, no microphone, nothing the Space can run). */
export function dictationMode(speech: Speech, env: { secure: boolean; microphone: boolean; worklet: boolean; recorder: boolean }): DictationMode | null {
  if (!env.secure || !env.microphone) return null;
  if (speech.live.available && env.worklet) return "live";
  if (speech.transcribe.available && env.recorder) return "clip";
  return null;
}

/** The browser's side of `dictationMode`. */
export const browserDictation = () => ({
  secure: window.isSecureContext,
  microphone: !!navigator.mediaDevices?.getUserMedia,
  worklet: typeof AudioWorkletNode !== "undefined",
  recorder: typeof MediaRecorder !== "undefined",
});

/** One press-to-start, press-to-stop session. `onText` gets what was dictated so far (partials replace themselves). */
export class Dictation {
  private live?: LiveVoice;
  private recorder?: MediaRecorder;
  private stream?: MediaStream;
  private disposed = false;

  constructor(private mode: DictationMode, private language: string, private onText: (dictated: string) => void, private onState: (state: VoiceState) => void, private onError: (message: string, refused?: boolean) => void, private onNote: (note: VoiceNote | null) => void = () => {}) {}

  async start(): Promise<void> {
    if (this.mode === "live") {
      this.live = new LiveVoice("", this.onText, this.onState, this.onError, this.language, { live: "/_space/assistant/speech/live", clip: CLIP_PATH }, this.onNote);
      await this.live.start();
      return;
    }
    this.onState("connecting");
    try {
      const stream = (this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }));
      if (this.disposed) { stream.getTracks().forEach((t) => t.stop()); return; }
      const chunks: Blob[] = [];
      const rec = (this.recorder = new MediaRecorder(stream));
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        if (this.disposed) return;
        void this.send(new Blob(chunks, { type: rec.mimeType || "audio/webm" }));
      };
      rec.start();
      this.onState("recording");
    } catch (e) {
      this.onError(e instanceof Error ? e.message : String(e), isRefusal(e));
      this.onState("idle");
    }
  }

  private async send(clip: Blob) {
    this.onState("transcribing");
    try {
      const form = new FormData();
      form.append("file", clip, clip.type.includes("ogg") ? "clip.ogg" : clip.type.includes("mp4") ? "clip.m4a" : "clip.webm");
      if (this.language) form.append("language", this.language);
      const r = await fetch(CLIP_PATH, { method: "POST", body: form });
      const raw: unknown = await r.json().catch(() => null);
      const body = isFields(raw) ? raw : {};
      if (!r.ok || body.ok === false) throw new Error((typeof body.error === "string" && body.error) || `HTTP ${r.status}`);
      const text = typeof body.text === "string" ? body.text : "";
      if (this.disposed) return;
      if (text.trim()) this.onText(text);
      else this.onNote({ kind: "silent" });
    } catch (e) {
      if (!this.disposed) this.onError(e instanceof Error ? e.message : String(e));
    }
    if (!this.disposed) this.onState("idle");
  }

  stop(): void {
    if (this.live) return this.live.stop();
    if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop();
  }

  dispose(): void {
    this.disposed = true;
    this.live?.dispose();
    if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
  }
}
