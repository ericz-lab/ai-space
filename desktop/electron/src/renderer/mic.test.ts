import { afterEach, expect, test } from "bun:test";
import { microphone } from "./mic.ts";

const real = { navigator: globalThis.navigator, AudioContext: globalThis.AudioContext, AudioWorkletNode: globalThis.AudioWorkletNode };
afterEach(() => {
  Object.defineProperty(globalThis, "navigator", { value: real.navigator, configurable: true });
  Object.assign(globalThis, { AudioContext: real.AudioContext, AudioWorkletNode: real.AudioWorkletNode });
});

/** Microphones that open when told; counts what is on. */
function machine() {
  const on = { streams: 0, contexts: 0 };
  const opens: (() => void)[] = [];
  const getUserMedia = () => new Promise((r) => opens.push(() => {
    on.streams++;
    let live = true;
    r({ getTracks: () => [{ stop: () => { if (live) { live = false; on.streams--; } } }] });
  }));
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: { getUserMedia } }, configurable: true });
  class Context {
    audioWorklet = { addModule: async () => {} };
    constructor() { on.contexts++; }
    createMediaStreamSource() { return { connect() {} }; }
    async close() { on.contexts--; }
  }
  class Node { port = { onmessage: null, postMessage() {} }; }
  Object.assign(globalThis, { AudioContext: Context, AudioWorkletNode: Node });
  return { on, opens };
}

test("a stop and a start while the microphone opens leave one microphone, and the next stop lets it go", async () => {
  const { on, opens } = machine();
  const said: string[] = [];
  const mic = microphone({ mic: (s) => said.push(s.kind), audio() {} }, false);
  const first = mic.start();
  mic.stop();
  const second = mic.start();
  for (const open of opens) open();
  await Promise.all([first, second]);
  expect(on).toEqual({ streams: 1, contexts: 1 });
  expect(said).toEqual(["open"]);
  mic.stop();
  expect(on).toEqual({ streams: 0, contexts: 0 });
});
