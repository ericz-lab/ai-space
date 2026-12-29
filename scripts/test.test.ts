import { describe, expect, test } from "bun:test";
import { discover, parseArgs, shardOf } from "./test.ts";
import times from "./test-times.json";

describe("--shard", () => {
  test("every test file is in exactly one shard", async () => {
    const files = await discover();
    for (const of of [1, 2, 3]) {
      const parts = Array.from({ length: of }, (_, i) => shardOf(files, times, { index: i + 1, of }));
      expect(parts.flat().sort()).toEqual(files);
      expect(parts.every((p) => p.length > 0)).toBe(true);
    }
  });

  test("the slowest files are spread and come first, whatever order the files were found in", () => {
    const ms = { "a.test.ts": 30_000, "b.test.ts": 20_000, "c.test.ts": 9_000, "d.test.ts": 1_000 };
    const files = Object.keys(ms);
    for (const found of [files, [...files].reverse()]) {
      expect(shardOf(found, ms, { index: 1, of: 2 })).toEqual(["a.test.ts"]);
      expect(shardOf(found, ms, { index: 2, of: 2 })).toEqual(["b.test.ts", "c.test.ts", "d.test.ts"]);
    }
  });

  test("a shard that is not one of N is refused", () => {
    expect(parseArgs(["--shard", "2/2"]).shard).toEqual({ index: 2, of: 2 });
    expect(parseArgs(["--shard=1/3"]).shard).toEqual({ index: 1, of: 3 });
    expect(parseArgs([]).shard).toBeNull();
    for (const bad of ["0/2", "3/2", "1", "1/0", "a/b"]) expect(() => parseArgs(["--shard", bad])).toThrow("--shard takes I/N");
    expect(() => parseArgs(["--shard"])).toThrow("--shard takes I/N");
  });

  test("the recorded times name files that exist", async () => {
    const files = new Set(await discover());
    expect(Object.keys(times).filter((f) => !files.has(f))).toEqual([]);
  });
});
