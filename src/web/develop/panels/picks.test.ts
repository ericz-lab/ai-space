import { expect, test } from "bun:test";
import { consoleNoteOf, offerImages, setConsoleNote, takeOffered } from "./picks.ts";

test("pictures the desktop Preview took wait per session until the composer takes them", () => {
  const a = new File([new Uint8Array([1])], "a.png", { type: "image/png" });
  const b = new File([new Uint8Array([2])], "b.png", { type: "image/png" });
  offerImages(1, [a]);
  offerImages(1, [b]);
  offerImages(2, [a]);
  expect(takeOffered(1).map((f) => f.name)).toEqual(["a.png", "b.png"]);
  expect(takeOffered(1)).toEqual([]);
  expect(takeOffered(2)).toHaveLength(1);
});

test("a console note is one per session, and an empty one is none", () => {
  setConsoleNote(3, { label: "Console of a (2)", block: "<preview-console>…</preview-console>" });
  expect(consoleNoteOf(3)?.label).toBe("Console of a (2)");
  expect(consoleNoteOf(4)).toBeNull();
  setConsoleNote(3, { label: "x", block: "" });
  expect(consoleNoteOf(3)).toBeNull();
  setConsoleNote(3, { label: "y", block: "B" });
  setConsoleNote(3, null);
  expect(consoleNoteOf(3)).toBeNull();
});
