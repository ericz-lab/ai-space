import { expect, test } from "bun:test";
import { contrast, paletteProblem, paletteTokens } from "./palette.ts";

const LIGHT = { ground: "#f7f7f7", sheet: "#ffffff", text: "#1a1c1f", accent: "#0169cc" };
const DARK = { ground: "#101010", sheet: "#1b1b1b", text: "#e6e6e6", accent: "#7cbcff" };

test("contrast is WCAG's", () => {
  expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
  expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
});

test("a readable set is taken for its own scheme only", () => {
  expect(paletteProblem(LIGHT, "light")).toBeNull();
  expect(paletteProblem(DARK, "dark")).toBeNull();
  expect(paletteProblem(DARK, "light")).toContain("the sheet #1b1b1b is dark");
});

test("a refusal names the pair and its ratio", () => {
  expect(paletteProblem({ ...LIGHT, accent: "#7cbcff" }, "light")).toBe("light: accent #7cbcff on sheet #ffffff is 2.0:1, at least 4.5:1 is needed");
  expect(paletteProblem({ ...LIGHT, ground: "#888888" }, "light")).toContain("text #1a1c1f on ground #888888");
});

test("secondary text of the weakest text that is taken still reads", () => {
  const p = { ...LIGHT, text: "#525252" };
  expect(paletteProblem(p, "light")).toBe(null);
  const a = Number(/, ([\d.]+)\)$/.exec(paletteTokens(p, "light").muted)![1]);
  const seen = `#${[0, 1, 2].map(() => Math.round(0x52 * a + 0xf7 * (1 - a)).toString(16)).join("")}`;
  expect(contrast(seen, LIGHT.ground)).toBeGreaterThanOrEqual(4.5);
});

test("a filled button's words read on its accent", () => {
  expect(paletteTokens(LIGHT, "light").onAccent).toBe("#ffffff");
  expect(paletteTokens(DARK, "dark").onAccent).toBe("#0e1116");
});
