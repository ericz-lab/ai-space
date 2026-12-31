import { describe, expect, test } from "bun:test";
import { parseWindow, placeWindow, strayedFromFullScreen, WINDOW_SIZE, type WindowKept, zoomLevel } from "./window-state.ts";

const LAPTOP = { x: 0, y: 25, width: 1470, height: 860 };
const DESK = { x: 1470, y: -300, width: 2560, height: 1415 };
const at = (x: number, y: number, width = 1200, height = 800): WindowKept => ({ bounds: { x, y, width, height }, maximized: false, fullScreen: false });

describe("the window's place at a start", () => {
  test("nothing kept: the size it always had, in the middle", () => {
    expect(placeWindow(null, [LAPTOP])).toEqual(WINDOW_SIZE);
  });
  test("where it stood, on any display, also partly over an edge", () => {
    expect(placeWindow(at(100, 60), [LAPTOP])).toEqual({ x: 100, y: 60, width: 1200, height: 800 });
    expect(placeWindow(at(1600, -200, 2000, 1300), [LAPTOP, DESK])).toEqual({ x: 1600, y: -200, width: 2000, height: 1300 });
    expect(placeWindow(at(1200, 500), [LAPTOP])).toEqual({ x: 1200, y: 500, width: 1200, height: 800 });
  });
  test("its display is gone: its size as far as there is room, in the middle of the main one", () => {
    expect(placeWindow(at(1600, -200, 2000, 1300), [LAPTOP])).toEqual({ width: 1470, height: 860 });
    expect(placeWindow(at(1600, 100, 1000, 700), [LAPTOP])).toEqual({ width: 1000, height: 700 });
  });
  test("a top nobody could take hold of does not count as there", () => {
    expect(placeWindow(at(1400, 100), [LAPTOP]).x).toBeUndefined(); // 70 points of it
    expect(placeWindow(at(100, -500), [LAPTOP]).x).toBeUndefined(); // only its foot
    expect(placeWindow(at(100, 880), [LAPTOP]).x).toBeUndefined();
  });
  test("a display that got smaller, and no display at all", () => {
    expect(placeWindow(at(10, 30, 3000, 2000), [LAPTOP])).toEqual({ x: 10, y: 30, width: 1470, height: 860 });
    expect(placeWindow(at(0, 0, 300, 200), [])).toEqual({ width: 820, height: 540 });
  });
});

test("the file: what is no window is nothing", () => {
  const kept: WindowKept = { ...at(1, 2), maximized: true };
  expect(parseWindow(JSON.stringify(kept))).toEqual(kept);
  expect(parseWindow('{"bounds":{"x":1,"y":2,"width":900,"height":700}}')).toEqual({ bounds: { x: 1, y: 2, width: 900, height: 700 }, maximized: false, fullScreen: false });
  for (const bad of [undefined, null, "", "{", "null", "[]", "{}", '{"bounds":{"x":"1","y":2,"width":3,"height":4}}', '{"bounds":{"x":1,"y":2,"width":0,"height":4}}', '{"bounds":{"x":1e9,"y":2,"width":3,"height":4}}']) expect(parseWindow(bad)).toBeNull();
});

test("zoom goes by half steps, back to actual size, and ends somewhere", () => {
  expect([zoomLevel(0, 1), zoomLevel(0.5, 1), zoomLevel(0, -1), zoomLevel(3, 0)]).toEqual([0.5, 1, -0.5, 0]);
  expect(zoomLevel(Math.log(1.25) / Math.log(1.2), 1)).toBe(1.5); // from a level between two steps
  expect([zoomLevel(6, 1), zoomLevel(-4, -1)]).toEqual([6, -4]);
});

test("a full screen that strayed: the window reaches out of its display", () => {
  const notched = { x: 0, y: 0, width: 1728, height: 1117 };
  expect(strayedFromFullScreen({ x: -38, y: 33, width: 1728, height: 1084 }, notched)).toBe(true); // as seen on 2026-12-31
  expect(strayedFromFullScreen({ x: 0, y: 40, width: 1728, height: 1084 }, notched)).toBe(true);
  expect(strayedFromFullScreen({ x: 0, y: 33, width: 1728, height: 1084 }, notched)).toBe(false); // below the notch
  expect(strayedFromFullScreen({ x: 868, y: 33, width: 860, height: 1084 }, notched)).toBe(false); // beside another in Split View
  expect(strayedFromFullScreen({ x: 1728, y: -300, width: 2560, height: 1440 }, { x: 1728, y: -300, width: 2560, height: 1440 })).toBe(false);
});
