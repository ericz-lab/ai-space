import { describe, expect, test } from "bun:test";
import type { DashboardItem } from "../../space/dashboards/types.ts";
import { CELL, type Placed, ZOOM, boxOf, drawnFor, keepInSight, placed, putAt, showing, sizeTo, viewOn, zoomAt } from "./canvas-rules.ts";

const card = (id: string, w: number, h: number, at?: [number, number]): DashboardItem => ({ id, ref: `app:${id}`, w, h, ...(at ? { x: at[0], y: at[1] } : {}) });
const at = (items: Placed[]) => Object.fromEntries(items.map((i) => [i.id, [i.x, i.y]]));
const apart = (items: Placed[]) => items.every((a) => items.every((b) => a === b || a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y));

describe("places", () => {
  test("cards without one fill four columns in their order, around those that have one", () => {
    expect(at(placed([card("a", 2, 2), card("b", 1, 2), card("c", 2, 1), card("d", 1, 1)]))).toEqual({ a: [0, 0], b: [2, 0], c: [0, 2], d: [3, 0] });
    expect(at(placed([card("a", 1, 1), card("b", 4, 2, [0, 0]), card("c", 1, 1, [-3, -2])]))).toEqual({ a: [0, 2], b: [0, 0], c: [-3, -2] });
    expect(at(placed([card("a", 6, 1), card("b", 1, 1)]))).toEqual({ a: [0, 0], b: [0, 1] });
  });

  test("cards a command laid over each other come apart", () => {
    const all = placed([card("a", 2, 2, [0, 0]), card("b", 1, 1, [1, 1]), card("c", 1, 1, [1, 2])]);
    expect(apart(all)).toBe(true);
    expect(at(all)).toEqual({ a: [0, 0], b: [1, 2], c: [1, 3] });
  });

  test("a card dropped on others stays where it was dropped, on a quarter of a cell, and they move down", () => {
    const all = placed([card("a", 1, 1, [0, 0]), card("b", 1, 2, [1, 0]), card("c", 1, 1, [1, 2])]);
    const next = putAt(all, "a", 1.1, 0.4);
    expect(at(next)).toEqual({ a: [1, 0.5], b: [1, 1.5], c: [1, 3.5] });
    expect(apart(next)).toBe(true);
    // Its turn in the list, which a phone shows, follows.
    expect(putAt(all, "a", 1, 5).map((i) => i.id)).toEqual(["b", "c", "a"]);
    expect(putAt(all, "a", 0.05, 0)).toBe(all);
    expect(at(putAt(all, "a", -9.9, -4))).toMatchObject({ a: [-10, -4] });
  });

  test("a card grows and shrinks within its limits, and pushes what it reaches", () => {
    const all = placed([card("a", 1, 1, [0, 0]), card("b", 1, 1, [0, 1])]);
    expect(sizeTo(all, "a", 1.6, 2.1).map((i) => [i.w, i.h, i.y])).toEqual([[1.5, 2, 0], [1, 1, 2]]);
    expect(sizeTo(all, "a", 99, 0)[0]).toMatchObject({ w: 8, h: 0.5 });
  });
});

test("a widget keeps its size in its own box, grows with a larger card and shrinks in a smaller one", () => {
  expect([[1, 2], [2, 2], [1, 4], [2, 4]].map(([w, h]) => drawnFor(w!, h!))).toEqual(["1x1", "2x1", "1x2", "2x2"].map((size) => ({ size, scale: 1 })));
  expect(drawnFor(4, 8)).toMatchObject({ size: "2x2", scale: expect.closeTo(2, 1) });
  expect(drawnFor(2, 5)).toMatchObject({ size: "2x2", scale: 1 });
  expect(drawnFor(0.5, 1)).toEqual({ size: "1x1", scale: 0.5 });
});

describe("the view", () => {
  const win = { width: 1000, height: 600 };
  const wide = placed([card("a", 4, 2), card("b", 4, 8)]);

  test("zooming keeps what is under the pointer, within the limits", () => {
    const v = zoomAt({ x: 40, y: 10, z: 1 }, 2, 300, 200);
    expect([(300 - v.x) / v.z, (200 - v.y) / v.z]).toEqual([260, 190]);
    expect([zoomAt(v, 99, 0, 0).z, zoomAt(v, 0, 0, 0).z]).toEqual([ZOOM.max, ZOOM.min]);
  });

  test("the first view is as wide as the window, never above 100%; the whole one is as high too", () => {
    const first = viewOn(wide, win, 28);
    expect(first.z).toBeCloseTo((1000 - 56) / (4 * CELL.w - 16));
    expect([first.x, first.y]).toEqual([28, 28]);
    expect(viewOn(wide, win, 28, true).z).toBeCloseTo((600 - 56) / (10 * CELL.h - 16));
    expect(viewOn(placed([card("a", 1, 1, [-5, 3])]), win, 28)).toEqual({ x: 28 + 5 * CELL.w, y: 28 - 3 * CELL.h, z: 1 });
    expect(viewOn([], win, 28)).toEqual({ x: 28, y: 28, z: 1 });
  });

  test("some of the cards stays in the window, and a card asked for comes in", () => {
    const lost = keepInSight({ x: 9999, y: -9999, z: 1 }, wide, win);
    expect([lost.x, lost.y]).toEqual([1000 - 80, 80 - (10 * CELL.h - 16)]);
    const v = { x: 0, y: 0, z: 1 };
    expect(keepInSight(v, wide, win)).toEqual(v);
    const low = placed([card("a", 1, 1, [0, 9])])[0]!;
    const b = boxOf(low), to = showing(v, low, win, 28);
    expect(b.top + b.height + to.y).toBe(600 - 28);
    expect(showing(to, low, win, 28)).toEqual(to);
  });
});
