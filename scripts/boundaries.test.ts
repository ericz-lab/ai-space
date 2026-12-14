import { describe, expect, test } from "bun:test";
import { applyAllowed, buildGraph, check, importsOf } from "./boundaries.ts";

const run = (files: Record<string, string>, rootPackages: string[] = []) => check(buildGraph(new Map(Object.entries(files))), new Set(rootPackages)).map((v) => `${v.rule} ${v.from} -> ${v.to}`);

describe("importsOf", () => {
  test("tells type-only imports from value imports", () => {
    const text = [
      'import type { A } from "./a.ts";',
      'import { type B } from "./b.ts";',
      'import { type C, d } from "./c.ts";',
      'import "./side.ts";',
      'export type { E } from "./e.ts";',
      'export { f } from "./f.ts";',
      'const g = await import("./g.ts");',
      'const h = require("./h.ts");',
      'let i: import("./i.ts").I;',
    ].join("\n");
    expect(importsOf("x.ts", text).map((i) => `${i.spec} ${i.typeOnly ? "type" : "value"}`)).toEqual([
      "./a.ts type",
      "./b.ts type",
      "./c.ts value",
      "./side.ts value",
      "./e.ts type",
      "./f.ts value",
      "./g.ts value",
      "./h.ts value",
      "./i.ts type",
    ]);
  });
});

describe("rules", () => {
  test("layers: the Server never imports the panel or the command; a type may cross", () => {
    expect(run({
      "src/space/a.ts": 'import { w } from "../web/w.ts";\nimport { c } from "../cli/c.ts";\nimport type { T } from "../web/t.ts";',
      "src/web/w.ts": "export const w = 1;",
      "src/web/t.ts": "export type T = 1;",
      "src/cli/c.ts": 'import { s } from "../space/s.ts";\nexport const c = s;',
      "src/space/s.ts": "export const s = 1;",
    })).toEqual(["layer src/space/a.ts -> src/web/w.ts", "layer src/space/a.ts -> src/cli/c.ts"]);
  });

  test("production code never imports tests or test helpers; tests may", () => {
    expect(run({
      "src/space/a.ts": 'import { t } from "./testing.ts";',
      "src/space/a.test.ts": 'import { t } from "./testing.ts";\nimport { c } from "../cli/testing.ts";',
      "src/space/testing.ts": "export const t = 1;",
      "src/cli/testing.ts": "export const c = 1;",
    })).toEqual(["test-code src/space/a.ts -> src/space/testing.ts"]);
  });

  test("a browser bundle reaches no Bun or Node module, through any layer", () => {
    expect(run({
      "src/web/main.tsx": 'import { x } from "../space/pure.ts";\nimport type { Database } from "bun:sqlite";',
      "src/space/pure.ts": 'import { join } from "node:path";\nexport const x = join;',
      "src/web/routes.ts": 'import { join } from "node:path";',
    })).toEqual(["browser src/space/pure.ts -> node:path"]);
  });

  test("skills and templates are self-contained", () => {
    expect(run({
      "skills/a/x.ts": 'import { y } from "./y.ts";\nimport { b } from "../b/b.ts";',
      "skills/a/y.ts": "export const y = 1;",
      "skills/b/b.ts": "export const b = 1;",
      "skills/space-app/package-template/server.ts": 'import { m } from "./model.ts";\nimport { s } from "../../../src/space/s.ts";',
      "skills/space-app/package-template/model.ts": "export const m = 1;",
      "src/space/s.ts": "export const s = 1;",
    })).toEqual(["self-contained skills/a/x.ts -> skills/b/b.ts", "self-contained skills/space-app/package-template/server.ts -> src/space/s.ts"]);
  });

  test("the Electron client's tests reach only the root's packages", () => {
    expect(run({
      "desktop/electron/src/a.test.ts": 'import { a } from "./a.ts";\nimport { b } from "croner";',
      "desktop/electron/src/a.ts": 'import { marked } from "marked";\nexport const a = marked;',
    }, ["croner"])).toEqual(["electron-tests desktop/electron/src/a.ts -> marked"]);
  });

  test("paths spelled with backslashes, as on Windows, are checked the same", () => {
    expect(run({
      "src\\space\\a.ts": 'import { t } from "./testing.ts";\nimport { w } from "../web/w.ts";',
      "src\\space\\testing.ts": "export const t = 1;",
      "src\\web\\w.ts": "export const w = 1;",
    })).toEqual(["test-code src/space/a.ts -> src/space/testing.ts", "layer src/space/a.ts -> src/web/w.ts"]);
  });

  test("only the boot file and the service's own files import its barrel", () => {
    expect(run({
      "src/index.ts": 'import { a } from "./space/bus/index.ts";',
      "src/space/bus/index.ts": 'export { a } from "./a.ts";',
      "src/space/bus/a.ts": "export const a = 1;",
      "src/space/bus/b.ts": 'import { a } from "./index.ts";',
      "src/space/chat/c.ts": 'import { a } from "../bus/a.ts";\nimport type { a as A } from "../bus/index.ts";',
    })).toEqual(["barrel src/space/chat/c.ts -> src/space/bus/index.ts"]);
  });

  test("an exception that matches nothing is reported", () => {
    const v = { rule: "layer", from: "a", line: 1, to: "b", message: "" };
    expect(applyAllowed([v], [{ from: "a", to: "b", why: "x" }, { from: "c", to: "d", why: "y" }])).toEqual({ left: [], stale: [{ from: "c", to: "d", why: "y" }] });
  });
});
