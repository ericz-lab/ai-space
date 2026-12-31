import { describe, expect, test } from "bun:test";
import { parseActionSpec } from "./spec.ts";

const withDefault = (type: string, value: unknown) => parseActionSpec({ title: "New", effect: "write", result: "receipt", inputs: [{ name: "when", type, label: "When", default: value }] }, "action");

describe("input defaults", () => {
  test("a choice's default written as a number is the option's text", () => {
    const spec = parseActionSpec({ title: "New", effect: "write", result: "receipt", inputs: [{ name: "n", type: "choice", label: "N", options: ["5", "7"], default: 5 }] }, "action");
    expect(spec.inputs[0]!.default).toBe("5");
  });

  test("a date or time default must exist, not only look like one", () => {
    expect(withDefault("date", "2026-02-28").inputs[0]!.default).toBe("2026-02-28");
    expect(withDefault("date", "tomorrow").inputs[0]!.default).toBe("tomorrow");
    expect(withDefault("time", "23:59").inputs[0]!.default).toBe("23:59");
    expect(() => withDefault("date", "2026-02-30")).toThrow(/default: must be YYYY-MM-DD/);
    expect(() => withDefault("time", "25:99")).toThrow(/default: must be HH:MM/);
  });
});
