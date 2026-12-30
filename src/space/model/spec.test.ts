import { describe, expect, test } from "bun:test";
import { parseRunInput, parseWindow } from "./spec.ts";
import { DEFAULT_SYSTEM } from "./types.ts";

describe("parseRunInput", () => {
  test("validates modes and preserves native full instructions unless customized", () => {
    expect(parseRunInput({ prompt: "x", mode: "full" })).toMatchObject({ mode: "full", system: "" });
    for (const mode of ["slim", "full"]) expect(parseRunInput({ prompt: "x", mode, system: "Custom role" })).toMatchObject({ mode, system: "Custom role" });
    expect(parseRunInput({ prompt: "x", mode: "slim" }).system).toBe(DEFAULT_SYSTEM);
    for (const mode of ["lean", "", null, false]) expect(() => parseRunInput({ prompt: "x", mode })).toThrow(/mode/);
    expect(() => parseRunInput({ prompt: "x", mode: "slim", tools: ["Read"] })).toThrow(/slim/);
    expect(parseRunInput({ prompt: "x", mode: "full", tools: ["Read"] }).tools).toEqual(["Read"]);
    expect(parseRunInput({ prompt: "x", mode: "full" })).not.toHaveProperty("permissionMode");
    expect(parseRunInput({ prompt: "x", mode: "full", permissionMode: "bypassPermissions" }).permissionMode).toBe("bypassPermissions");
    expect(() => parseRunInput({ prompt: "x", mode: "full", permissionMode: "root" })).toThrow("permissionMode must be one of");
    for (const mode of [undefined, "slim"]) expect(() => parseRunInput({ prompt: "x", mode, permissionMode: "bypassPermissions" })).toThrow("permissionMode requires full mode");
  });
  test("fills the defaults and keeps what was given", () => {
    expect(parseRunInput({ prompt: "hi" })).toEqual({ prompt: "hi", system: DEFAULT_SYSTEM, model: "sonnet", tag: "other", tools: [], timeoutMs: 120_000, maxTokens: 4096 });
    expect(parseRunInput({ prompt: "hi" }, { model: "haiku" }).model).toBe("haiku");
    expect(parseRunInput({ prompt: "hi", system: "Be brief.", model: "claude-opus-5", tag: "digest", tools: ["WebSearch", " WebFetch "], timeoutMs: 5000, maxTokens: 100 })).toEqual({
      prompt: "hi",
      system: "Be brief.",
      model: "claude-opus-5",
      tag: "digest",
      tools: ["WebSearch", "WebFetch"],
      timeoutMs: 5000,
      maxTokens: 100,
    });
  });

  test("caps the timeout and rejects bad shapes with the reason", () => {
    expect(parseRunInput({ prompt: "hi", timeoutMs: 1e9 }).timeoutMs).toBe(30 * 60_000);
    expect(() => parseRunInput({})).toThrow(/prompt is required/);
    expect(() => parseRunInput({ prompt: "  " })).toThrow(/prompt is required/);
    expect(() => parseRunInput({ prompt: "x", system: " " })).toThrow(/system/);
    expect(() => parseRunInput({ prompt: "x", system: "x".repeat(200_001) })).toThrow(/system is longer/);
    expect(parseRunInput({ prompt: "x", model: "api/claude-haiku-4-5" }).model).toBe("api/claude-haiku-4-5");
    expect(() => parseRunInput({ prompt: "x", model: "so nnet" })).toThrow(/model/);
    // More than one slash is a gateway vendor's own name; whether the space has it is asked later.
    expect(parseRunInput({ prompt: "x", model: "a/b/c" }).model).toBe("a/b/c");
    expect(() => parseRunInput({ prompt: "x", model: "a/b/c d" })).toThrow(/model/);
    expect(() => parseRunInput({ prompt: "x", model: "a;rm" })).toThrow(/model/);
    expect(() => parseRunInput({ prompt: "x", tag: "Bad Tag" })).toThrow(/tag/);
    expect(() => parseRunInput({ prompt: "x", tools: "WebSearch" })).toThrow(/tools must be an array/);
    expect(() => parseRunInput({ prompt: "x", tools: ["Bash(rm -rf /)"] })).toThrow(/invalid tool name/);
    expect(() => parseRunInput({ prompt: "x", timeoutMs: -1 })).toThrow(/timeoutMs/);
    expect(() => parseRunInput({ prompt: "x", maxTokens: 1.5 })).toThrow(/maxTokens/);
    expect(() => parseRunInput({ prompt: "x", thinking: -1 })).toThrow(/thinking/);
    expect(parseRunInput({ prompt: "x", thinking: 0 }).thinking).toBe(0);
    expect(parseRunInput({ prompt: "x", thinking: 1e9 }).thinking).toBe(128_000);
    expect("thinking" in parseRunInput({ prompt: "x" })).toBe(false);
  });

  test("tool names with a matcher are allowed", () => {
    expect(parseRunInput({ prompt: "x", tools: ["Bash(git:*)", "Read"] }).tools).toEqual(["Bash(git:*)", "Read"]);
  });
});

describe("parseWindow", () => {
  test("defaults to 24h and accepts the known windows only", () => {
    expect(parseWindow(null)).toBe("24h");
    expect(parseWindow("5h")).toBe("5h");
    expect(parseWindow("30d")).toBe("30d");
    expect(() => parseWindow("1y")).toThrow(/window must be one of/);
  });
});
