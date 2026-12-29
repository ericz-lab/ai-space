import { expect, test } from "bun:test";
import { heightAbove, keyboardOf } from "./above-keyboard.ts";

test("a keyboard is what takes more of the view than a browser's bars do", () => {
  // iPhone 18 Pro with an English and a nine-key Pinyin keyboard, iPhone SE; then the same in Safari, its bars shown.
  expect([keyboardOf(545, 874), keyboardOf(500, 874), keyboardOf(407, 667)]).toEqual([329, 374, 260]);
  expect([keyboardOf(874, 874), keyboardOf(714, 874), keyboardOf(553, 667)]).toEqual([0, 0, 0]);
});

test("the room above the keyboard is known before one was seen, and does not change with a lower one", () => {
  const before = heightAbove(874, 62, 0)!;
  const after = heightAbove(874, 62, 374)!;
  expect(after).toBe(438);
  expect(Math.abs(before - after)).toBeLessThanOrEqual(4);
});

test("a phone on its side keeps no room, and a height that cannot be a keyboard's is not believed", () => {
  expect(heightAbove(402, 0, 0)).toBeNull();
  expect(heightAbove(874, 62, 800)).toBe(heightAbove(874, 62, 0));
});
