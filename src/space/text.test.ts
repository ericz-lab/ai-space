import { expect, test } from "bun:test";
import { clip, cutText } from "./text.ts";

test("text that fits is left alone, and a long one ends in an ellipsis within the limit", () => {
  expect(clip("abc", 3)).toBe("abc");
  expect(clip("abcd", 3)).toBe("ab…");
  expect(clip("一二三四", 3)).toBe("一二…");
  expect(cutText("abcd", 3)).toBe("abc");
  expect(cutText("abcd", 0)).toBe("");
});

test("a cut never falls inside a character, wherever the limit is", () => {
  for (const whole of ["😀", "👩‍👩‍👧‍👦", "🇨🇳", "👍🏽", "e\u0301"]) {
    const text = `ab${whole}${whole}cd`;
    const ends = ["", "a", "ab", `ab${whole}`, `ab${whole}${whole}`, `ab${whole}${whole}c`];
    for (let max = 0; max < text.length; max++) {
      expect(ends).toContain(cutText(text, max));
      expect(cutText(text, max).length).toBeLessThanOrEqual(max);
      expect(clip(text, max).isWellFormed()).toBe(true);
    }
  }
});

test("a character without an end is cut all the same, and far into a long text too", () => {
  expect(cutText(`a${"\u0301".repeat(500)}`, 200)).toHaveLength(200);
  expect(cutText("👩‍👩‍👧‍👦", 4).isWellFormed()).toBe(true);
  expect(cutText("😀".repeat(1000), 1001)).toBe("😀".repeat(500));
  expect(cutText("🇨🇳".repeat(300), 1001)).toBe("🇨🇳".repeat(250));
});
