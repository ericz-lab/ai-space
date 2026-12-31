import { expect, test } from "bun:test";
import { withoutSaved } from "./unsaved-layout.ts";

test("what a later save carried is not left to be put back over it", () => {
  expect(withoutSaved({ screens: [{ id: "old" }] }, { screens: [{ id: "new" }] })).toEqual({});
  expect(withoutSaved({ screens: [1], hidden: ["a"] }, { hidden: [] })).toEqual({ screens: [1] });
  expect(withoutSaved({ sizes: { a: "1x1", b: "2x2" } }, { sizes: { b: "1x1" } })).toEqual({ sizes: { a: "1x1" } });
});
