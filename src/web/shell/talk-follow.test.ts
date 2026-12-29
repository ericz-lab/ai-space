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

test("only coming down to the end follows again: an end that came up to the reader does not", () => {
  // The words under the reader were folded away: the view is at the end, moved up by it or not moved at all.
  expect(follows(false, at(500), at(300, 700))).toBe(false);
  expect(follows(false, at(500), at(500, 900))).toBe(false);
  // The place as the browser rounds it is not a way down.
  expect(follows(false, at(599.7), at(600))).toBe(false);
  // Followed all along, it still is, however much went.
  expect(follows(true, at(600), at(300, 700))).toBe(true);
  // Pulled past the end, a phone's view springs back up to it.
  expect(follows(true, at(640), at(600))).toBe(true);
  // And goes on doing so when the end moved on meanwhile and the page went there.
  expect(follows(true, at(650, 1050), at(645, 1050), true)).toBe(true);
  expect(follows(true, at(650, 1050), at(645, 1050))).toBe(false);
  // That takes nobody along who had let go.
  expect(follows(false, at(650, 1050), at(645, 1050), true)).toBe(false);
});
