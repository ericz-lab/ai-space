/**
 * The import graph of the repository's own files, read from each file's syntax tree, and for a
 * source file the test files that reach it, nearest first.
 *
 * Edges: static imports and re-exports, `import()` and `require()` of a literal, and, in test
 * files only, a string literal naming an existing `.ts` file passed to a call (a script the test
 * spawns, such as a fake helper), resolved against the test's directory and the repository root.
 */
import ts from "typescript";
// Repository paths use "/" on every system, so the POSIX functions are the ones that match them.
import { dirname, join, normalize } from "node:path/posix";
import { parse } from "./mutators.ts";

export const isTestFile = (file: string) => /\.test\.(ts|tsx|js)$/.test(file);
export const isSourceFile = (file: string) => /\.(ts|tsx)$/.test(file) && !file.endsWith(".d.ts") && !isTestFile(file);

/** Module specifiers and spawned script paths in a file, as written. */
export function specifiersOf(file: string, text: string): { imports: string[]; paths: string[] } {
  const sf = parse(file, text);
  const imports: string[] = [];
  const paths: string[] = [];
  const test = isTestFile(file);
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      // `import type` brings no code.
      if (!(ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) && !(ts.isExportDeclaration(node) && node.isTypeOnly)) {
        imports.push(node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0]!)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      imports.push(node.arguments[0].text);
    } else if (test && ts.isStringLiteralLike(node) && /\.(ts|tsx)$/.test(node.text) && isCallArgument(node)) {
      paths.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, paths };
}

/** A path builder or a process start: `join(dir, "x.ts")`, `Bun.spawn(["bun", "x.ts"])`. */
const LAUNCH = /(^|\.)(join|resolve|spawn|spawnSync|exec|execFile|run|runCli|which)$/;

/** An argument of a path builder or a process start, or an element of an array passed to one. */
function isCallArgument(node: ts.Node): boolean {
  const p = node.parent;
  const launches = (call: ts.CallExpression) => LAUNCH.test(call.expression.getText());
  if (ts.isCallExpression(p) && p.arguments.includes(node as ts.Expression)) return launches(p);
  return ts.isArrayLiteralExpression(p) && ts.isCallExpression(p.parent) && p.parent.arguments.includes(p) && launches(p.parent);
}

/** A relative specifier resolved to a repository file, or undefined. */
export function resolveSpecifier(from: string, spec: string, files: ReadonlySet<string>): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = normalize(join(dirname(from), spec));
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (files.has(candidate)) return candidate;
  }
  return undefined;
}

export interface Graph {
  /** file -> the repository files it imports (or, for a test, spawns). */
  edges: Map<string, Set<string>>;
  tests: string[];
}

export function buildGraph(sources: Map<string, string>): Graph {
  const files = new Set(sources.keys());
  const edges = new Map<string, Set<string>>();
  for (const [file, text] of sources) {
    const out = new Set<string>();
    const { imports, paths } = specifiersOf(file, text);
    for (const spec of imports) {
      const target = resolveSpecifier(file, spec, files);
      if (target && target !== file) out.add(target);
    }
    for (const p of paths) {
      const target = resolveSpecifier(file, p.startsWith(".") ? p : `./${p}`, files)
        ?? (files.has(normalize(p)) ? normalize(p) : undefined);
      if (target && target !== file) out.add(target);
    }
    edges.set(file, out);
  }
  return { edges, tests: [...files].filter(isTestFile).sort() };
}

export const sameDirectory = (a: string, b: string) => a.slice(0, a.lastIndexOf("/")) === b.slice(0, b.lastIndexOf("/"));

/** A barrel (`index.ts`) only re-exports its directory: a step through one is not counted. */
export const isBarrel = (file: string) => /(^|\/)index\.tsx?$/.test(file);

/** The files a test file imports directly, counting what it reaches through a barrel. */
export function directOf(graph: Graph, test: string): Set<string> {
  const out = new Set<string>();
  const walk = (file: string) => {
    for (const next of graph.edges.get(file) ?? []) {
      if (out.has(next)) continue;
      out.add(next);
      if (isBarrel(next)) walk(next);
    }
  };
  walk(test);
  return out;
}

/**
 * For every file a test reaches: the tests that reach it, with the number of import steps (a step
 * into a barrel counts nothing). The file's own test (`x.test.ts` for `x.ts`) comes first however
 * it reaches the file (a command's test goes through the command line's entry), then the nearest,
 * tests in the file's directory first among equals.
 */
export function testsBySource(graph: Graph): Map<string, { test: string; distance: number }[]> {
  const out = new Map<string, { test: string; distance: number }[]>();
  for (const test of graph.tests) {
    const dist = new Map<string, number>([[test, 0]]);
    const deque = [test];
    while (deque.length) {
      const file = deque.shift()!;
      for (const next of graph.edges.get(file) ?? []) {
        const step = isBarrel(next) ? 0 : 1;
        const d = dist.get(file)! + step;
        if (dist.has(next) && dist.get(next)! <= d) continue;
        dist.set(next, d);
        if (step === 0) deque.unshift(next); else deque.push(next);
      }
    }
    for (const [file, distance] of dist) {
      if (file === test) continue;
      let list = out.get(file);
      if (!list) out.set(file, list = []);
      list.push({ test, distance: Math.max(1, distance) });
    }
  }
  for (const [file, list] of out) {
    const own = file.replace(/\.(ts|tsx)$/, "");
    const isOwn = (t: string) => t.replace(/\.test\.(ts|tsx|js)$/, "") === own;
    const sameDir = (t: string) => sameDirectory(file, t);
    list.sort((a, b) => Number(isOwn(b.test)) - Number(isOwn(a.test)) || a.distance - b.distance
      || Number(sameDir(b.test)) - Number(sameDir(a.test)) || a.test.localeCompare(b.test));
  }
  return out;
}
