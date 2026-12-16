/**
 * Live Desk's overlay bridge (src/main/livedesk-overlay.ts): what to draw and the model's speech
 * come in, the microphone's PCM and its state go out, on the overlay's own channels and nothing
 * else. What came before the page listened is handed over when it does (the last `hello` and the
 * inputs after it). Runs sandboxed; bundled to dist/livedesk-overlay.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { LD } from "../shared/livedesk.ts";

let held: unknown[] = [];
let onPush: ((msg: unknown) => void) | null = null;
let onSpeaker: ((pcm: Uint8Array) => void) | null = null;
let mic: "start" | "stop" | null = null;
let onMic: ((cmd: "start" | "stop") => void) | null = null;

ipcRenderer.on(LD.push, (_e, msg: unknown) => {
  if (onPush) return onPush(msg);
  // A `hello` starts afresh; at most a few hundred inputs wait for the page.
  if (msg && typeof msg === "object" && (msg as { kind?: unknown }).kind === "hello") held = [];
  if (held.length < 500) held.push(msg);
});
ipcRenderer.on(LD.speaker, (_e, pcm: unknown) => {
  if (onSpeaker && pcm instanceof Uint8Array) onSpeaker(pcm);
});
const micCmd = (cmd: "start" | "stop") => {
  mic = cmd;
  onMic?.(cmd);
};
ipcRenderer.on(LD.micStart, () => micCmd("start"));
ipcRenderer.on(LD.micStop, () => micCmd("stop"));

contextBridge.exposeInMainWorld("liveDesk", {
  onPush: (fn: (msg: unknown) => void) => {
    onPush = fn;
    for (const m of held.splice(0)) fn(m);
  },
  onSpeaker: (fn: (pcm: Uint8Array) => void) => {
    onSpeaker = fn;
  },
  onMic: (fn: (cmd: "start" | "stop") => void) => {
    onMic = fn;
    if (mic === "start") fn(mic);
  },
  mic: (state: { kind: string; detail?: string }) => ipcRenderer.send(LD.mic, state),
  audio: (pcm: ArrayBuffer) => ipcRenderer.send(LD.micAudio, pcm),
});
