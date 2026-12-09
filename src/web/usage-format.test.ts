import { expect, test } from "bun:test";
import { fmtCost, fmtTokens, parseTokens } from "./usage-format.ts";

test("the budget form reads a token count with its unit", () => {
  expect(parseTokens("2M")).toBe(2_000_000);
  expect(parseTokens(" 500k ")).toBe(500_000);
  expect(parseTokens("1.5m")).toBe(1_500_000);
  expect(parseTokens("2,000,000")).toBe(2_000_000);
  expect(parseTokens("3 B")).toBe(3_000_000_000);
  for (const bad of ["", "lots", "0", "-5", "2MB", "1e6", "0.0001"]) expect(parseTokens(bad)).toBeUndefined();
});

test("figures as the window shows them", () => {
  expect(fmtTokens(undefined)).toBe("–");
  expect(fmtTokens(1234)).toBe("1.2K");
  expect(fmtTokens(2_000_000)).toBe("2.00M");
  expect(fmtCost(0.5)).toBe("$0.500");
  expect(fmtCost(5)).toBe("$5.00");
});
