import { expect, test } from "bun:test";
import { menuRoom } from "./TalkMenu.tsx";

test("a menu keeps to its side while it has room there, else takes the roomier one", () => {
  expect(menuRoom(300, 250, false)).toEqual({ up: false, height: 250 });
  expect(menuRoom(400, 120, false)).toEqual({ up: true, height: 400 });
  expect(menuRoom(90, 120, false)).toEqual({ up: false, height: 120 });
  expect(menuRoom(250, 700, true)).toEqual({ up: true, height: 250 });
  expect(menuRoom(80, 700, true)).toEqual({ up: false, height: 700 });
  expect(menuRoom(-5, -20, false)).toEqual({ up: true, height: 0 });
});
