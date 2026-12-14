import { expect, test } from "bun:test";
import { dictationMode } from "./dictation.ts";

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
