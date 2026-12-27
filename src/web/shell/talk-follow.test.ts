import { expect, test } from "bun:test";
import { follows } from "./talk-follow.ts";

const at = (top: number, height = 1000) => ({ top, height, view: 400 });

test("the view follows at the end, and the smallest move up lets go", () => {
  expect(follows(false, at(500), at(600))).toBe(true);
  expect(follows(true, at(600), at(598))).toBe(false);
  // Within what counts as the end: the direction decides, so a slow finger is not pulled back.
  expect(follows(false, at(598), at(590))).toBe(false);
  expect(follows(false, at(500), at(560))).toBe(true);
  expect(follows(false, at(300), at(500))).toBe(false);
});

test("growth and a shorter end do not let go of the newest words", () => {
  expect(follows(true, at(600), at(600, 1400))).toBe(true);
  expect(follows(true, at(600), at(550, 950))).toBe(true);
  // Shorter and longer again before the scroll was told; a move no content makes is the person's.
  expect(follows(true, at(600), at(560, 1100))).toBe(true);
  expect(follows(true, at(600), at(300, 1100))).toBe(false);
  // The way down after the button was pressed is followed all along.
  expect(follows(true, at(100), at(200))).toBe(true);
});

test("a place the view just came through, told late with nobody at it, does not let go", () => {
  // As the iPhone tells it: taken from 2442 to the end at 2525, then told to be at 2477.
  const end = { top: 2525, height: 3164, view: 639 };
  const late = { ...end, top: 2477 };
  expect(follows(true, end, late, 2442)).toBe(true);
  expect(follows(true, end, late)).toBe(false);
  // Farther up than it came from: somebody's search or key.
  expect(follows(true, end, { ...end, top: 2300 }, 2442)).toBe(false);
  // Reading further up, nothing takes the reader along.
  expect(follows(false, end, late, 2442)).toBe(false);
});
