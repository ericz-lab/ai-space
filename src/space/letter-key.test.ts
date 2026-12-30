import { expect, test } from "bun:test";
import { letterOf } from "./letter-key.ts";

const press = (key: string, code: string, altKey = false) => ({ key, code, altKey });
const AZERTY = new Map([["KeyQ", "a"], ["KeyA", "q"], ["KeyW", "z"], ["KeyZ", "w"], ["KeyN", "n"], ["Semicolon", "m"], ["KeyM", ","]]);

test("the letter printed on the key, whatever its place", () => {
  expect(letterOf(press("k", "KeyK"))).toBe("k");
  expect(letterOf(press("K", "KeyK"))).toBe("k");
  // Dvorak prints K on a US keyboard's V, and a comma on its W.
  expect(letterOf(press("k", "KeyV"))).toBe("k");
  expect(letterOf(press(",", "KeyW"))).toBe("");
  // Alt on Windows and Linux leaves the letter.
  expect(letterOf(press("a", "KeyQ", true))).toBe("a");
});

test("a layout without Latin letters goes by the key's place", () => {
  expect(letterOf(press("л", "KeyK"))).toBe("k");
  expect(letterOf(press("и", "KeyB"))).toBe("b");
  expect(letterOf(press("κ", "KeyK"))).toBe("k");
  expect(letterOf(press("ф", "KeyA", true), new Map([["KeyA", "ф"]]))).toBe("a");
});

test("Option on a Mac makes another character: the layout's letter where it is known, else the place", () => {
  expect(letterOf(press("å", "KeyA", true))).toBe("a");
  expect(letterOf(press("Dead", "KeyN", true))).toBe("n");
  expect(letterOf(press("∫", "KeyB", true))).toBe("b");
  expect(letterOf(press("æ", "KeyQ", true), AZERTY)).toBe("a");
  expect(letterOf(press("‡", "KeyA", true), AZERTY)).toBe("q");
  expect(letterOf(press("µ", "Semicolon", true), AZERTY)).toBe("m");
  expect(letterOf(press("∞", "KeyM", true), AZERTY)).toBe("");
  // A German Option+L types @.
  expect(letterOf(press("@", "KeyL", true))).toBe("l");
});

test("keys without a letter have none", () => {
  for (const [key, code] of [["Enter", "Enter"], ["ArrowUp", "ArrowUp"], ["1", "Digit1"], ["é", "Digit2"], ["/", "Slash"]] as const) expect(letterOf(press(key, code))).toBe("");
});
