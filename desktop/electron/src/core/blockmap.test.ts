import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { type Blocks, bytesOf, fetched, plan, readBlocks } from "./blockmap.ts";

const K = 1024;
const blocks = (...b: [string, number][]): Blocks => ({ sums: b.map(([s]) => s), sizes: b.map(([, n]) => n) });
const file = (o: unknown) => gzipSync(JSON.stringify(o));

describe("a block map", () => {
  test("is read as electron-builder writes it, and nothing else is", () => {
    const f = { name: "file", offset: 0, checksums: ["a", "b"], sizes: [3, 4] };
    expect(readBlocks(file({ version: "2", files: [f] }))).toEqual(blocks(["a", 3], ["b", 4]));
    for (const bad of [{}, { files: [] }, { files: [f, f] }, { files: [{ ...f, offset: 9 }] }, { files: [{ ...f, sizes: [3] }] }, { files: [{ ...f, sizes: [3, -1] }] }, { files: [{ ...f, checksums: ["a", 1] }] }]) expect(readBlocks(file(bad))).toBeNull();
    expect(readBlocks(new TextEncoder().encode("<html>"))).toBeNull();
  });

  test("says what of the next file is in the old one, wherever it stands there", () => {
    const old = blocks(["a", 100 * K], ["b", 200 * K], ["c", 100 * K]);
    const next = blocks(["new", 10 * K], ["b", 200 * K], ["c", 100 * K], ["more", 5 * K], ["more2", 5 * K], ["a", 100 * K]);
    const pieces = plan(old, next);
    expect(pieces).toEqual([
      { at: 0, size: 10 * K },
      { at: 10 * K, size: 300 * K, from: 100 * K },
      { at: 310 * K, size: 10 * K },
      { at: 320 * K, size: 100 * K, from: 0 },
    ]);
    expect(fetched(pieces)).toBe(20 * K);
    expect(pieces.reduce((n, p) => n + p.size, 0)).toBe(bytesOf(next));
  });

  test("a short stretch between two new ones is fetched with them; one at an end is not", () => {
    const old = blocks(["a", 10 * K], ["b", 10 * K]);
    expect(plan(old, blocks(["x", K], ["a", 10 * K], ["y", K]))).toEqual([{ at: 0, size: 12 * K }]);
    expect(plan(old, blocks(["a", 10 * K], ["y", K]))).toEqual([{ at: 0, size: 10 * K, from: 0 }, { at: 10 * K, size: K }]);
    expect(plan(old, old)).toEqual([{ at: 0, size: 20 * K, from: 0 }]);
  });
});
