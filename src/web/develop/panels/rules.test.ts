import { describe, expect, test } from "bun:test";
import { PANEL_WIDTH, changedMarks, clampWidth, inSession, sizeWords, typedCommand } from "./rules.ts";

describe("the panels' rules", () => {
  test("a path from the top as a path in the session's directory", () => {
    expect(inSession("", "src/a.ts")).toBe("src/a.ts");
    expect(inSession("app", "app/src/a.ts")).toBe("src/a.ts");
    expect(inSession("app", "application/a.ts")).toBeNull();
    expect(inSession("app", "other/a.ts")).toBeNull();
  });

  test("the changed files and every folder above one", () => {
    const m = changedMarks("app", ["app/src/deep/a.ts", "app/b.ts", "lib/c.ts"]);
    expect([...m.files].sort()).toEqual(["b.ts", "src/deep/a.ts"]);
    expect([...m.dirs].sort()).toEqual(["src", "src/deep"]);
  });

  test("the width stays within its bounds and a share of the page", () => {
    expect(clampWidth(100, 1440)).toBe(PANEL_WIDTH.min);
    expect(clampWidth(2000, 1440)).toBe(864);
    expect(clampWidth(2000, 3000)).toBe(PANEL_WIDTH.max);
    expect(clampWidth(Number.NaN, 1440)).toBe(PANEL_WIDTH.initial);
    expect(clampWidth(500, 400)).toBe(PANEL_WIDTH.min);
  });

  test("sizes in words, and a command typed without the Enter that would run it", () => {
    expect([sizeWords(812), sizeWords(14_500), sizeWords(3 * 1024 * 1024)]).toEqual(["812 B", "14 KB", "3.0 MB"]);
    expect(sizeWords(1024 * 1024 - 1)).toBe("1.0 MB");
    expect(typedCommand("bun test\n")).toBe("bun test");
    expect(typedCommand("a\nb\r\n")).toBe("a b");
  });
});
