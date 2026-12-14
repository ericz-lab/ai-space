import { expect, test } from "bun:test";
import { applyMutant, findMutants, parse, shuffled, type MutatorKind } from "./mutators.ts";

const mutants = (code: string, kinds?: MutatorKind[]) =>
  findMutants(parse("x.ts", code), "x.ts", { kinds }).map(m => `${m.kind}: ${m.original} -> ${m.replacement}`);

test("operators: comparison, boundary, equality and logical", () => {
  expect(mutants("const a = x < 1 && y === z || w >= 2;", ["comparison", "boundary", "equality", "logical"])).toEqual([
    "boundary: < -> <=", "comparison: < -> >=", "logical: && -> ||", "equality: === -> !==", "logical: || -> &&",
    "comparison: >= -> <", "boundary: >= -> >",
  ]);
});

test("conditions are negated, and a negation is taken off", () => {
  expect(mutants("if (ok) f(); const v = !a ? 1 : 2; while (n > 0) n--;", ["condition"])).toEqual([
    "condition: ok -> !(ok)", "condition: !a -> a", "condition: n > 0 -> !(n > 0)",
  ]);
});

test("literals: booleans, numbers, strings", () => {
  expect(mutants(`const a = [true, 0, 1, 41, "x", "", \`t\`];`, ["boolean", "number", "string"])).toEqual([
    "boolean: true -> false", "number: 0 -> 1", "number: 1 -> 0", "number: 41 -> 42",
    `string: "x" -> ""`, `string: "" -> "__mutant__"`, "string: `t` -> \"\"",
  ]);
});

test("types, imports, property names, JSX attributes and the entry block are left alone", () => {
  const code = [
    `import { a } from "./a.ts";`,
    `export * from "./b.ts";`,
    `type T = "x" | 1 | true;`,
    `interface I { k: "y"; n: 2 }`,
    `declare const d: number;`,
    `const o = { "key": 1 > 2 ? 3 : 4 } as { key: number };`,
    `const lazy = () => import("./c.ts");`,
    `if (import.meta.main) { run("now"); }`,
  ].join("\n");
  const found = mutants(code);
  expect(found.some(m => /\.\/(a|b|c)\.ts|"x"|"y"|"key"|"now"/.test(m))).toBe(false);
  expect(found).toContain("number: 1 -> 0");
  expect(found).toContain("comparison: > -> <=");
  const jsx = findMutants(parse("x.tsx", `const e = <div className="c">{n > 0}</div>;`), "x.tsx", { kinds: ["string", "comparison"] });
  expect(jsx.map(m => m.original)).toEqual([">"]);
});

test("bare call statements are removed, logging and super calls are not", () => {
  expect(mutants("function f() { save(x); await flush(); console.log(1); a = b(); if (x) g(); }", ["call-statement"])).toEqual([
    "call-statement: save(x); -> ;", "call-statement: await flush(); -> ;", "call-statement: g(); -> {}",
  ]);
  expect(mutants("class A extends B { constructor() { super(); } }", ["call-statement"])).toEqual([]);
});

test("return values become an empty value of their shape, early returns are dropped unless awaited", () => {
  const code = `async function f(a: number) {
    if (a > 1) return "s" + a;
    if (a > 2) { return [a]; }
    if (a > 3) return await g();
    if (a > 4) return a === 2;
    return undefined;
  }`;
  expect(mutants(code, ["return-value", "early-return"])).toEqual([
    `early-return: return "s" + a; -> {}`,
    `early-return: return [a]; -> ;`, `return-value: [a] -> []`,
    `early-return: return a === 2; -> {}`, `return-value: a === 2 -> false`,
  ]);
});

test("a checker gives the shape of a return the syntax does not show", async () => {
  const ts = (await import("typescript")).default;
  const code = `function n(x: number): number { return x * 2; }\nfunction s(x: string) { return x; }\nfunction o(x: {a: 1}) { return x; }`;
  const host = ts.createCompilerHost({});
  const sf = parse("/virtual/x.ts", code);
  const original = host.getSourceFile;
  host.getSourceFile = (name, lang) => (name === "/virtual/x.ts" ? sf : original.call(host, name, lang));
  const program = ts.createProgram(["/virtual/x.ts"], { noLib: true }, host);
  const found = findMutants(program.getSourceFile("/virtual/x.ts")!, "x.ts", { checker: program.getTypeChecker(), kinds: ["return-value"] })
    .map(m => `${m.original} -> ${m.replacement}`);
  expect(found).toEqual(["x * 2 -> 0", `x -> ""`]);
});

test("applying a mutant splices its span and refuses a stale one", () => {
  const code = "const a = b < c;";
  const [m] = findMutants(parse("x.ts", code), "x.ts", { kinds: ["boundary"] });
  expect(applyMutant(code, m!)).toBe("const a = b <= c;");
  expect(() => applyMutant("const a = b > c;", m!)).toThrow("no longer reads");
});

test("the sample order depends only on the seed and the file", () => {
  const items = Array.from({ length: 20 }, (_, i) => i);
  expect(shuffled(items, 1, "a.ts")).toEqual(shuffled(items, 1, "a.ts"));
  expect(shuffled(items, 1, "a.ts")).not.toEqual(shuffled(items, 2, "a.ts"));
  expect(shuffled(items, 1, "a.ts")).not.toEqual(shuffled(items, 1, "b.ts"));
  expect([...shuffled(items, 1, "a.ts")].sort((x, y) => x - y)).toEqual(items);
});
