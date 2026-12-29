import { expect, test } from "bun:test";
import { besideKeyboard } from "./over-keyboard.ts";

test("a view is beside a keyboard when it lost more than a browser's bars take", () => {
  // iPhone 18 Pro with an English and a nine-key Pinyin keyboard, iPhone SE.
  for (const [view, screen] of [[545, 874], [500, 874], [407, 667]] as const) expect(besideKeyboard(view, screen)).toBe(true);
  // The same phones without one, in the client and in Safari.
  for (const [view, screen] of [[874, 874], [714, 874], [667, 667], [553, 667]] as const) expect(besideKeyboard(view, screen)).toBe(false);
});
