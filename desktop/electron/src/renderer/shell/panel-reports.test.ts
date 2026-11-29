import { expect, test } from "bun:test";

// The module reads the window's bridge when it loads; none is needed for its pure parts.
(globalThis as { window?: unknown }).window ??= { space: {}, addEventListener() {} };
const { cleanPage, cleanPreview } = await import("./panel-reports.ts");

test("what the panel says its screens hold is taken bounded and typed", () => {
  expect(cleanPreview("nope")).toBeNull();
  const p = cleanPreview([{ name: "Home", tiles: [{ icon: "/api/apps/notes/icon", title: "Notes" }, { icon: 5 }], widgets: [{ w: 3, h: 10, title: "x" }] }, null]);
  expect(p).toEqual([
    { name: "Home", tiles: [{ icon: "/api/apps/notes/icon", title: "Notes" }, { icon: "", title: "" }], widgets: [{ w: 1, h: 60, title: "x" }] },
    { name: "", tiles: [], widgets: [] },
  ]);
  expect(cleanPreview([{ tiles: Array.from({ length: 50 }, () => ({ icon: "x", title: "y" })) }])![0]!.tiles.length).toBe(24);
  expect(cleanPage("library")).toBe("library");
  expect(cleanPage("2")).toBe(2);
});
