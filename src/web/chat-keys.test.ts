import { expect, test } from "bun:test";
import { submitsChat } from "./chat-keys.ts";

test("Enter sends only outside composition, including Safari's confirmation event", () => {
  expect(submitsChat("Enter", false, true, 13)).toBe(false);
  expect(submitsChat("Enter", false, false, 229)).toBe(false);
  expect(submitsChat("Enter", true, false, 13)).toBe(false);
  expect(submitsChat("Enter", false, false, 13)).toBe(true);
});
