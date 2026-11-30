import { expect, test } from "bun:test";

// The module reads the window's bridge when it loads; none is needed for its pure parts.
(globalThis as { window?: unknown }).window ??= { space: {}, addEventListener() {} };
const { cleanPage } = await import("./panel-reports.ts");

test("the page the panel says it shows is the library, a screen's index, or nothing", () => {
  expect(cleanPage("library")).toBe("library");
  expect(cleanPage("2")).toBe(2);
  expect(cleanPage("x")).toBeNull();
});
