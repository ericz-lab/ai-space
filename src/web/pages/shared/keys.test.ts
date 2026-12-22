import { expect, test } from "bun:test";
import { pressesControl } from "./keys.ts";

/** An element that is `is`, focused by the keyboard or not. */
const on = (is: string, byKey = true) => {
  const el = { closest: (list: string) => (list.split(", ").includes(is) ? el : null), matches: () => byKey };
  return el;
};

test("space and Enter belong to the control the keyboard is on", () => {
  expect(pressesControl({ key: " ", target: on("button") })).toBe(true);
  expect(pressesControl({ key: "Enter", target: on("a[href]") })).toBe(true);
  // Space does nothing on a link; the arrows do nothing on a button.
  expect(pressesControl({ key: " ", target: on("a[href]") })).toBe(false);
  expect(pressesControl({ key: "ArrowRight", target: on("button") })).toBe(false);
});

test("a clicked button, the page itself and a target without a tree leave the shortcut", () => {
  expect(pressesControl({ key: " ", target: on("button", false) })).toBe(false);
  expect(pressesControl({ key: " ", target: on("body") })).toBe(false);
  expect(pressesControl({ key: " ", target: null })).toBe(false);
  expect(pressesControl({ key: " ", target: {} })).toBe(false);
});
