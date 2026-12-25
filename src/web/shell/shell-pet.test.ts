import { expect, test } from "bun:test";
import { freeStrip } from "./ShellPet.tsx";

const page = { left: 272, right: 1432, top: 8, bottom: 892 };
const box = (left: number, right: number, bottom = 876) => ({ left, right, top: bottom - 84, bottom });

test("the pet has the floor beside the message box, to its right", () => {
  expect(freeStrip(page, [box(500, 1204)], 900)).toEqual({ left: 1212, right: 1424, bottom: 8 });
});

test("a box high on the page leaves it the whole floor", () => {
  expect(freeStrip(page, [box(500, 1204, 600)], 900)).toEqual({ left: 280, right: 1424, bottom: 8 });
});

test("no strip where the box, or something else, takes the room", () => {
  expect(freeStrip({ ...page, right: 852 }, [box(300, 824)], 900)).toBeNull();
  expect(freeStrip(page, [box(400, 1204), box(1210, 1300)], 900)).toEqual({ left: 1308, right: 1424, bottom: 8 });
  expect(freeStrip(page, [box(272, 1432)], 900)).toBeNull();
});
