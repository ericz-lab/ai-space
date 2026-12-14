import { expect, test } from "bun:test";
import { buildGraph, directOf, resolveSpecifier, specifiersOf, testsBySource } from "./graph.ts";

test("specifiers: imports, re-exports, dynamic imports; type-only imports bring no code", () => {
  const code = `import a from "./a.ts"; import type { B } from "./b.ts"; export { c } from "./c";
    export type { D } from "./d.ts"; const e = await import("./e.ts"); const f = require("./f"); import x from "react";`;
  expect(specifiersOf("src/m.ts", code).imports).toEqual(["./a.ts", "./c", "./e.ts", "./f", "react"]);
});

test("a test's string naming a .ts file is a spawned script; elsewhere it is not", () => {
  const code = `const helper = join(import.meta.dir, "fake_helper.ts"); Bun.spawn(["bun", "tools/run.ts"]);`;
  expect(specifiersOf("src/x.test.ts", code).paths).toEqual(["fake_helper.ts", "tools/run.ts"]);
  expect(specifiersOf("src/x.ts", code).paths).toEqual([]);
});

test("resolution: with and without extension, index files, never a package", () => {
  const files = new Set(["src/a.ts", "src/b/index.ts", "src/c.tsx"]);
  expect(resolveSpecifier("src/m.ts", "./a.ts", files)).toBe("src/a.ts");
  expect(resolveSpecifier("src/m.ts", "./a", files)).toBe("src/a.ts");
  expect(resolveSpecifier("src/m.ts", "./b", files)).toBe("src/b/index.ts");
  expect(resolveSpecifier("src/d/m.ts", "../c", files)).toBe("src/c.tsx");
  expect(resolveSpecifier("src/m.ts", "react", files)).toBeUndefined();
});

test("tests reach files transitively, nearest first, the file's own test first among equals", () => {
  const graph = buildGraph(new Map([
    ["src/a.ts", `import "./b.ts";`],
    ["src/b.ts", `export const b = 1;`],
    ["src/z.test.ts", `import "./b.ts";`],
    ["src/b.test.ts", `import "./b.ts";`],
    ["src/a.test.ts", `import "./a.ts";`],
    ["src/spawn.test.ts", `Bun.spawn(["bun", "src/a.ts"]);`],
  ]));
  const reach = testsBySource(graph);
  expect(reach.get("src/b.ts")).toEqual([
    { test: "src/b.test.ts", distance: 1 },
    { test: "src/z.test.ts", distance: 1 },
    { test: "src/a.test.ts", distance: 2 },
    { test: "src/spawn.test.ts", distance: 2 },
  ]);
  expect(reach.get("src/a.ts")?.map(t => t.test)).toEqual(["src/a.test.ts", "src/spawn.test.ts"]);
});

test("a step through a barrel costs nothing; tests in the file's directory come before others at the same distance", () => {
  const graph = buildGraph(new Map([
    ["src/t/index.ts", `export * from "./api.ts";`],
    ["src/t/api.ts", `export const a = 1;`],
    ["src/t/t.test.ts", `import "./index.ts";`],
    ["src/a/a.test.ts", `import "../t/api.ts";`],
  ]));
  expect(testsBySource(graph).get("src/t/api.ts")).toEqual([
    { test: "src/t/t.test.ts", distance: 1 },
    { test: "src/a/a.test.ts", distance: 1 },
  ]);
  expect([...directOf(graph, "src/t/t.test.ts")].sort()).toEqual(["src/t/api.ts", "src/t/index.ts"]);
});

test("a file's own test comes first even when it reaches the file the long way", () => {
  const graph = buildGraph(new Map([
    ["src/cli/main.ts", `import "./peer.ts";`],
    ["src/cli/peer.ts", `export const p = 1;`],
    ["src/cli/testing.ts", `import "./main.ts";`],
    ["src/cli/peer.test.ts", `import "./testing.ts";`],
    ["src/cli/main.test.ts", `import "./main.ts";`],
  ]));
  expect(testsBySource(graph).get("src/cli/peer.ts")?.map(t => t.test)).toEqual(["src/cli/peer.test.ts", "src/cli/main.test.ts"]);
});
