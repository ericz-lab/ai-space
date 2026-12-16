import { expect, test } from "bun:test";
import { splitRows } from "./changes-rules.ts";

const of = (kinds: string) => [...kinds].map((k) => ({ kind: k === "c" ? ("context" as const) : k === "+" ? ("add" as const) : ("del" as const) }));

test("side by side: unchanged lines on both sides, a removed run beside the added run after it", () => {
  expect(splitRows(of("c--++c"))).toEqual([{ left: 0, right: 0 }, { left: 1, right: 3 }, { left: 2, right: 4 }, { left: 5, right: 5 }]);
  expect(splitRows(of("---+"))).toEqual([{ left: 0, right: 3 }, { left: 1, right: null }, { left: 2, right: null }]);
  expect(splitRows(of("c++"))).toEqual([{ left: 0, right: 0 }, { left: null, right: 1 }, { left: null, right: 2 }]);
  // An added run before a removed one is not paired with it: each stays on its side.
  expect(splitRows(of("+-"))).toEqual([{ left: null, right: 0 }, { left: 1, right: null }]);
  expect(splitRows([])).toEqual([]);
});
