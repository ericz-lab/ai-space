import { expect, test } from "bun:test";
import { dropsInput, givenScript, LEAST, moved, placeRect, readItems, readPlace, shellKey, STILL_MS } from "./settings-view.ts";

const place = { section: "voice", left: 512, top: 44, right: 0, bottom: 0, focus: 0, end: false } as const;
const page = { x: 0, y: 44, width: 1280, height: 756 };

test("the page's word is taken only in its shape", () => {
  // An older Server's shell says nothing; a new one says it has a place before any section is open.
  expect(readPlace(null)).toEqual({ hosts: false, place: null });
  expect(readPlace("")).toEqual({ hosts: true, place: null });
  expect(readPlace(JSON.stringify(place))).toEqual({ hosts: true, place });
  expect(readPlace(JSON.stringify({ ...place, focus: "9", end: 1, more: "x" })).place).toEqual({ ...place, focus: 0, end: false });
  for (const bad of ["{", "null", "[]", "7", " ".repeat(400), JSON.stringify({ ...place, section: "passwords" }), JSON.stringify({ ...place, left: -1 }), JSON.stringify({ ...place, top: "44" }), JSON.stringify({ ...place, right: 1e9 }), JSON.stringify({ ...place, bottom: null })])
    expect(readPlace(bad)).toEqual({ hosts: true, place: null });
});

test("the view is inside the page's own area, whole, or not there", () => {
  expect(placeRect(place, page, 1)).toEqual({ x: 512, y: 88, width: 768, height: 712 });
  // The page's px at its zoom, the window's in the answer.
  expect(placeRect({ left: 400, top: 40, right: 0, bottom: 0 }, page, 1.25)).toEqual({ x: 500, y: 94, width: 780, height: 706 });
  // It keeps to the window's edges while the window is resized, with no word from the page.
  expect(placeRect(place, { ...page, width: 900 }, 1)?.width).toBe(388);
  // Too little to see what a press does.
  expect(placeRect({ ...place, left: 1280 - LEAST.width + 1 }, page, 1)).toBeNull();
  expect(placeRect({ ...place, bottom: 756 - 44 - LEAST.height + 1 }, page, 1)).toBeNull();
  expect(placeRect({ ...place, left: 20_000 }, page, 1)).toBeNull();
});

test("a press right after the page moved the view does nothing", () => {
  for (const type of ["mouseDown", "mouseUp"]) {
    expect(dropsInput({ type }, 0)).toBe(true);
    expect(dropsInput({ type }, STILL_MS)).toBe(false);
  }
  for (const key of ["Enter", " "]) expect(dropsInput({ type: "keyDown", key }, 10)).toBe(true);
  // Looking around in it is not pressing.
  for (const input of [{ type: "mouseMove" }, { type: "mouseWheel" }, { type: "keyDown", key: "Tab" }, { type: "keyDown", key: "ArrowDown" }]) expect(dropsInput(input, 0)).toBe(false);
  expect(moved(place, { ...place, focus: 1 })).toBe(false);
  expect(moved(place, { ...place, section: "general" })).toBe(true);
  expect(moved(place, { ...place, bottom: 60 })).toBe(true);
  expect(moved(null, place)).toBe(true);
});

test("the sections' names and icons are checked, and nothing in them is run in the page", () => {
  const item = { id: "voice", title: "Voice", icon: "data:image/svg+xml,x" };
  expect(readItems([{ ...item, more: 1 }])).toEqual([item as never]);
  for (const bad of [null, [], [{ ...item, id: "gone" }], [{ ...item, title: 1 }], [{ ...item, title: "x".repeat(61) }], [item, null]]) expect(readItems(bad)).toBeNull();
  const attributes: Record<string, string> = {};
  const root = { getAttribute: (k: string) => attributes[k] ?? null, setAttribute: (k: string, v: string) => (attributes[k] = v) };
  const given = { title: `"'\\ </script> \u2028`, items: readItems([item])!, shown: "voice" as const };
  new Function("document", givenScript(given))({ documentElement: root });
  expect(JSON.parse(attributes["data-client-settings"]!)).toEqual(given);
});

test("the page's own keys pressed in the view are the page's", () => {
  const key = (k: string, over = {}) => ({ type: "keyDown", key: k, meta: true, control: false, alt: false, shift: false, ...over });
  expect(shellKey(key("k"), "darwin")).toBe("k");
  expect(shellKey(key("B"), "darwin")).toBe("b");
  expect(shellKey(key("k", { meta: false, control: true }), "linux")).toBe("k");
  for (const other of [key("a"), key("k", { meta: false }), key("k", { shift: true }), key("k", { type: "keyUp" })]) expect(shellKey(other, "darwin")).toBeNull();
});
