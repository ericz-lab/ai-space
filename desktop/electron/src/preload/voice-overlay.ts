/**
 * The voice overlay's bridge (src/main/voice-overlay.ts): what to draw comes in, the microphone's
 * PCM and its state go out, on the overlay's own channels and nothing else. A message that came
 * before the page listened is handed over when it does. Runs sandboxed; bundled to
 * dist/voice-overlay.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";

let view: unknown;
let onView: ((msg: unknown) => void) | null = null;
let mic: "start" | "stop" | null = null;
let onMic: ((cmd: "start" | "stop") => void) | null = null;
ipcRenderer.on("voice-overlay:view", (_e, msg) => {
  view = msg;
  onView?.(msg);
});
const micCmd = (cmd: "start" | "stop") => {
  mic = cmd;
  onMic?.(cmd);
};
ipcRenderer.on("voice-overlay:mic-start", () => micCmd("start"));
ipcRenderer.on("voice-overlay:mic-stop", () => micCmd("stop"));

contextBridge.exposeInMainWorld("voiceOverlay", {
  onView: (fn: (msg: unknown) => void) => {
    onView = fn;
    if (view !== undefined) fn(view);
  },
  onMic: (fn: (cmd: "start" | "stop") => void) => {
    onMic = fn;
    if (mic === "start") fn(mic);
  },
  mic: (state: { kind: string; detail?: string }) => ipcRenderer.send("voice-overlay:mic", state),
  audio: (pcm: ArrayBuffer) => ipcRenderer.send("voice-overlay:audio", pcm),
});
