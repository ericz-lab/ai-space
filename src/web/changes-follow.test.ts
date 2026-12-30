import { describe, expect, test } from "bun:test";
import { seenText } from "../space/worktrees/seen-lines.ts";
import { parseSection } from "../space/worktrees/diff.ts";
import { type Selection, follow } from "./changes-rules.ts";

/** A file's hunks from patch lines. */
const file = (...lines: string[]) => ({ hunks: parseSection(lines).hunks });
const pick = (anchor: number, end = anchor): Selection => ({ path: "a.ts", hunk: 0, anchor, end });

describe("an open comment box when the diff is read again", () => {
  const before = file("@@ -1,5 +1,5 @@", " a", " b", "-c", "+C", " d", " e");

  test("nothing changed there: it stays", () => {
    expect(follow(before, before, pick(3))).toEqual(pick(3));
  });

  test("lines added above, or a hunk before it: it goes with its lines, whichever way it was picked", () => {
    const now = file("@@ -0,0 +1,2 @@", "+x", "+y", "@@ -1,5 +3,7 @@", "+n1", "+n2", " a", " b", "-c", "+C", " d", " e");
    expect(follow(before, now, pick(3))).toEqual({ ...pick(5), hunk: 1 });
    expect(follow(before, now, pick(3, 1))).toEqual({ ...pick(5, 3), hunk: 1 });
  });

  test("the lines changed, are gone, or are there twice: it is not guessed", () => {
    expect(follow(before, file("@@ -1,5 +1,5 @@", " a", " b", "-c", "+CC", " d", " e"), pick(3))).toBeNull();
    expect(follow(before, { hunks: [] }, pick(3))).toBeNull();
    const twice = [" a", " b", "-c", "+C", " d", " e"];
    expect(follow(before, file("@@ -1,12 +2,12 @@", "+n", ...twice, ...twice), pick(3))).toBeNull();
  });
});

test("what a comment was written on: its lines by their numbers, two around them", () => {
  const { lines } = file("@@ -1,5 +1,5 @@", " a", " b", "-c", "+C", " d", " e", " f").hunks[0]!;
  expect(seenText(lines, "new", 3, 3)).toBe(" b\n-c\n+C\n d\n e");
  expect(seenText(lines, "old", 1, 1)).toBe(" a\n b\n-c");
  expect(seenText(lines, "new", 3, 9)).toBeUndefined();
});
