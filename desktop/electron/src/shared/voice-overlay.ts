/**
 * The voice overlay's channels between its window's preload (src/preload/voice-overlay.ts) and the
 * main process (src/main/voice-overlay.ts): `view`, `micStart` and `micStop` go to the page, `mic`
 * (the microphone's state) and `audio` (its PCM) come from it, and `act`, what the person does about a correction. Both sides use these names.
 */
export const VO = {
  view: "voice-overlay:view",
  mic: "voice-overlay:mic",
  audio: "voice-overlay:audio",
  micStart: "voice-overlay:mic-start",
  micStop: "voice-overlay:mic-stop",
  act: "voice-overlay:act",
} as const;
