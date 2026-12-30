import { expect, spyOn, test } from "bun:test";
import { Dictation, dictationMode } from "./dictation.ts";

const on = { available: true };
const off = { available: false, reason: "no provider" };
const env = { secure: true, microphone: true, worklet: true, recorder: true };

test("live where it can, the clip fallback where it cannot, nothing otherwise", () => {
  expect(dictationMode({ live: on, transcribe: on }, env)).toBe("live");
  expect(dictationMode({ live: on, transcribe: on }, { ...env, worklet: false })).toBe("clip");
  expect(dictationMode({ live: off, transcribe: on }, env)).toBe("clip");
  expect(dictationMode({ live: off, transcribe: off }, env)).toBeNull();
  expect(dictationMode({ live: on, transcribe: on }, { ...env, secure: false })).toBeNull();
  expect(dictationMode({ live: on, transcribe: on }, { ...env, microphone: false })).toBeNull();
  expect(dictationMode({ live: off, transcribe: on }, { ...env, recorder: false })).toBeNull();
});

test("a clip without a word in it says that nothing was heard", async () => {
  const kept = (["MediaRecorder", "navigator"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, value: class {
    state = "inactive"; mimeType = "audio/webm";
    ondataavailable = (_: { data: Blob }) => {}; onstop = () => {};
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.ondataavailable({ data: new Blob(["x"]) }); this.onstop(); }
  } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } } });
  const answer = spyOn(globalThis, "fetch");
  try {
    for (const [text, notes] of [[" ", [{ kind: "silent" }]], ["Words.", []]] as const) {
      answer.mockResolvedValue(Response.json({ ok: true, text }));
      const said: unknown[] = [];
      let idle!: () => void;
      const over = new Promise<void>((r) => (idle = r));
      const d = new Dictation("clip", "en", () => {}, (s) => s === "idle" && idle(), (e) => said.push(e), (n) => said.push(n));
      await d.start();
      d.stop();
      await over;
      expect(said).toEqual([...notes]);
    }
  } finally {
    answer.mockRestore();
    for (const [key, was] of kept) if (was) Object.defineProperty(globalThis, key, was);
      else Reflect.deleteProperty(globalThis, key);
  }
});
