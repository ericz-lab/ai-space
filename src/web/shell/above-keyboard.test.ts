import { expect, test } from "bun:test";
import { LEAST_LINUX, heightAbove, keyboardOf, usualOf } from "./above-keyboard.ts";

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

test("in Safari the keyboard and the bar on it take more of a lower page", () => {
  // iPhone 16 Pro: 714 of page, 384 of them left over an English keyboard, about 45 less over a nine-key Pinyin one.
  expect(keyboardOf(384, 714)).toBe(330);
  expect(heightAbove(714, 0, 0, 0.53)!).toBeLessThanOrEqual(384 - 45);
  expect(heightAbove(714, 0, 330, 0.53)).toBe(384);
});

test("a Linux phone's low keyboard is one in the client, and not in a browser, whose bars take as much", () => {
  // OnePlus 9 Pro with Phosh: 210 of 936.
  expect(keyboardOf(726, 936, LEAST_LINUX)).toBe(210);
  expect(keyboardOf(726, 936)).toBe(0);
  // The client's bar and the system's are none.
  expect(keyboardOf(936 - 44 - 60, 936, LEAST_LINUX)).toBe(0);
  // The room is the same before one was seen and after, and a browser does not believe one kept that low.
  expect(heightAbove(936, 0, 0, 210 / 936, LEAST_LINUX)).toBe(726);
  expect(heightAbove(936, 0, 210, 210 / 936, LEAST_LINUX)).toBe(726);
  expect(heightAbove(936, 0, 210)).toBe(heightAbove(936, 0, 0));
});

test("a page that ends before the screen does is Safari's, unless it is a phone client's: Android's stands between the system's bars", () => {
  // iPhone 16 Pro in Safari and in the client; then a phone of 360x800 whose status bar and three buttons take 44 and 48.
  expect([usualOf(714, 874, false), usualOf(874, 874, true)]).toEqual([0.53, 0.43]);
  expect([usualOf(708, 800, true), usualOf(708, 800, false)]).toEqual([0.43, 0.53]);
  // Its room above a keyboard is not the lower one of a browser's page.
  expect([heightAbove(708, 0, 0, usualOf(708, 800, true)), heightAbove(708, 0, 0, usualOf(708, 800, false))]).toEqual([404, 333]);
});
