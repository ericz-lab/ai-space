import { expect, test } from "bun:test";
import { fingerDevice, phoneDevice } from "./by-finger.ts";

test("a phone is used with a finger, a Linux one too, whose main pointer is said to be a mouse", () => {
  const onePlus = { width: 419, height: 936 };
  expect(fingerDevice({ coarse: false, touch: true, screen: onePlus })).toBe(true);
  expect(fingerDevice({ coarse: false, touch: true, screen: { width: 936, height: 419 } })).toBe(true);
  expect(fingerDevice({ coarse: true, touch: true, screen: { width: 402, height: 874 } })).toBe(true);
  expect(fingerDevice({ coarse: true, touch: true, screen: { width: 820, height: 1180 } })).toBe(true);
});

test("a computer is not, with a touch screen neither: its screen is a computer's however narrow the window", () => {
  expect(fingerDevice({ coarse: false, touch: true, screen: { width: 1536, height: 864 } })).toBe(false);
  // A 1280x800 laptop at 150%.
  expect(fingerDevice({ coarse: false, touch: true, screen: { width: 853, height: 533 } })).toBe(false);
  expect(fingerDevice({ coarse: false, touch: false, screen: { width: 1440, height: 900 } })).toBe(false);
});

test("a phone is told by its screen and its touch alone: a mouse beside it changes nothing", () => {
  expect(phoneDevice({ touch: true, screen: { width: 419, height: 936 } })).toBe(true);
  expect(phoneDevice({ touch: false, screen: { width: 419, height: 936 } })).toBe(false);
  expect(phoneDevice({ touch: true, screen: { width: 820, height: 1180 } })).toBe(false);
});
