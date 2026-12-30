import { expect, test } from "bun:test";
import { imeKey, passedOn, submitsChat } from "./ime-keys.ts";

const press = (over: Partial<KeyboardEvent> = {}) => ({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, timeStamp: 0, ...over });

test("Enter sends; with Shift, or taken by an input method, it does not", () => {
  expect(submitsChat(press())).toBe(true);
  expect(submitsChat(press({ shiftKey: true }))).toBe(false);
  expect(submitsChat(press({ key: "a", keyCode: 65 }))).toBe(false);
  // Chrome: the key comes while it composes. Safari: after the end, with key code 229.
  expect(submitsChat(press({ isComposing: true }))).toBe(false);
  expect(submitsChat(press({ keyCode: 229 }))).toBe(false);
});

test("React's event is read through to the browser's", () => {
  expect(imeKey({ nativeEvent: press() })).toBe(false);
  expect(imeKey({ nativeEvent: press({ keyCode: 229 }) })).toBe(true);
});

test("Safari: an ordinary Enter pressed before the end it caused is the input method's, and only that one", () => {
  const keys = passedOn();
  keys.ended({ timeStamp: 1000 });
  const enter = press({ timeStamp: 997 });
  expect(keys.pressed(enter)).toBe(true);
  expect(keys.is(enter)).toBe(true);
  // Rounded to the same millisecond.
  keys.ended({ timeStamp: 2000 });
  expect(keys.pressed(press({ timeStamp: 2000 }))).toBe(true);
  // The next press is the person's, and the first one is over.
  expect(keys.pressed(press({ timeStamp: 2030 }))).toBe(false);
  expect(keys.is(enter)).toBe(false);
});

test("Safari: a quick Enter after Space picked the candidate is the person's", () => {
  const keys = passedOn();
  keys.ended({ timeStamp: 1000 });
  expect(keys.pressed(press({ key: " ", keyCode: 229, timeStamp: 998 }))).toBe(false);
  // Even one that waited for a busy page and is older than the end.
  expect(keys.pressed(press({ timeStamp: 999 }))).toBe(false);
  // Picked with the mouse: no key came with the end.
  keys.ended({ timeStamp: 5000 });
  expect(keys.pressed(press({ timeStamp: 5020 }))).toBe(false);
});

test("Safari: a comma that ends a composition is still typed, Escape closes nothing, and other clocks do not hold a key back", () => {
  const keys = passedOn();
  keys.ended({ timeStamp: 1000 });
  expect(keys.pressed(press({ key: ",", keyCode: 188, timeStamp: 997 }))).toBe(false);
  keys.ended({ timeStamp: 1000 });
  expect(keys.pressed(press({ key: "Escape", keyCode: 27, timeStamp: 997 }))).toBe(true);
  keys.ended({ timeStamp: 100_000 });
  expect(keys.pressed(press({ timeStamp: 0 }))).toBe(false);
});
