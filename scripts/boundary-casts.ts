#!/usr/bin/env bun
/**
 * `bun run boundary-casts`: a ratchet on unchecked casts of data that has just been parsed.
 *
 * `JSON.parse(...)`, `x.json()` (a Response, Request, Bun file or shell output) and `YAML.parse(...)`
 * return `any`: a value of whatever shape the other side sent. Casting that straight to a type
 * (`JSON.parse(s) as T`, `(await res.json()) as T`, `as unknown as T`, `const x: T = JSON.parse(s)`)
 * tells the compiler a shape nobody checked. Data from outside this process is decoded instead, with
 * `src/space/decode.ts`, where it enters.
 *
 * Found on the syntax tree (the TypeScript parser, as `boundaries.ts`), in every tracked TypeScript
 * file that is not a test or a test helper. `as unknown` is not a cast to a shape and is not counted.
 *
 * The casts that remain are counted per file in `boundary-casts.json`. The check fails when a file
 * has more than its count, and also when it has fewer: lower the number (`--update` does, and never
 * raises one), so the baseline only goes down.
 */
import { join, resolve } from "node:path";
import ts from "typescript";
import { isTest, isTestHelper, repoPath } from "./boundaries.ts";

export type Cast = { line: number; source: "JSON.parse" | ".json()" | "YAML.parse"; code: string };
export type Baseline = Record<string, number>;

const BASELINE = "scripts/boundary-casts.json";

function sourceOf(call: ts.CallExpression): Cast["source"] | null {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return null;
  const name = callee.name.text;
  const owner = callee.expression;
  if (name === "parse" && ts.isIdentifier(owner) && owner.text === "JSON") return "JSON.parse";
  if (name === "parse" && ((ts.isIdentifier(owner) && owner.text === "YAML") || (ts.isPropertyAccessExpression(owner) && owner.name.text === "YAML"))) return "YAML.parse";
  if (name === "json" && call.arguments.length === 0) return ".json()";
  return null;
}

/** Whether a type node is `unknown` or `any`: not a claim about the shape. */
const isOpaque = (t: ts.TypeNode) => t.kind === ts.SyntaxKind.UnknownKeyword || t.kind === ts.SyntaxKind.AnyKeyword;

/**
 * Whether the parsed value reaches a shape claim without a check: walks up from the call through
 * parentheses, `await`, `!`, `?? fallback`, `|| fallback`, `.catch(...)` and casts, and stops at the
 * first other node.
 */
function claimed(call: ts.CallExpression): boolean {
  let node: ts.Node = call;
  for (;;) {
    const parent: ts.Node = node.parent;
    if (ts.isParenthesizedExpression(parent) || ts.isAwaitExpression(parent) || ts.isNonNullExpression(parent)) {
      node = parent;
    } else if (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) {
      if (!isOpaque(parent.type) && !(ts.isTypeReferenceNode(parent.type) && parent.type.typeName.getText() === "const")) return true;
      node = parent;
    } else if (ts.isBinaryExpression(parent) && parent.left === node && (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      node = parent;
    } else if (ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === "catch" && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
      node = parent.parent;
    } else if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
      return !!parent.type && !isOpaque(parent.type);
    } else {
      return false;
    }
  }
}

/** The unchecked casts of parsed data in one file. */
export function castsOf(path: string, text: string): Cast[] {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true, kind);
  const out: Cast[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const source = sourceOf(node);
      if (source && claimed(node)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        out.push({ line, source, code: text.split("\n")[line - 1]!.trim().slice(0, 160) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Files the ratchet reads: TypeScript, not declarations, tests, test helpers, mobile or node_modules. */
export function counted(path: string): boolean {
  const p = repoPath(path);
  return /\.tsx?$/.test(p) && !p.endsWith(".d.ts") && !p.startsWith("mobile/") && !p.includes("node_modules/") && !isTest(p) && !isTestHelper(p);
}

export type Finding = { file: string; message: string };

/** Compares the casts found with the baseline: over it, and under it (a stale count). */
export function compare(found: Map<string, Cast[]>, baseline: Baseline): Finding[] {
  const out: Finding[] = [];
  const files = new Set([...found.keys(), ...Object.keys(baseline)].map(repoPath));
  const norm = new Map([...found].map(([f, c]) => [repoPath(f), c] as const));
  const base = new Map(Object.entries(baseline).map(([f, n]) => [repoPath(f), n] as const));
  for (const file of [...files].sort()) {
    const casts = norm.get(file) ?? [];
    const allowed = base.get(file) ?? 0;
    if (casts.length > allowed) {
      const where = casts.map((c) => `  ${file}:${c.line}: ${c.source}: ${c.code}`).join("\n");
      out.push({ file, message: `${file}: ${casts.length} unchecked cast(s) of parsed data, baseline ${allowed}; decode it with src/space/decode.ts instead:\n${where}` });
    } else if (casts.length < allowed) {
      out.push({ file, message: `${file}: ${casts.length} unchecked cast(s), baseline ${allowed}; lower it in ${BASELINE} (bun run boundary-casts --update)` });
    }
  }
  return out;
}

/** The baseline with every count lowered to what was found; a count is never raised. */
export function lowered(found: Map<string, Cast[]>, baseline: Baseline): Baseline {
  const norm = new Map([...found].map(([f, c]) => [repoPath(f), c.length] as const));
  const out: Baseline = {};
  for (const [file, n] of Object.entries(baseline).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const now = Math.min(n, norm.get(repoPath(file)) ?? 0);
    if (now > 0) out[repoPath(file)] = now;
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const root = resolve(import.meta.dir, "..");
  const listed = (await Bun.$`git ls-files -co --exclude-standard`.cwd(root).quiet().text()).split("\n");
  const found = new Map<string, Cast[]>();
  let files = 0;
  for (const f of listed) {
    if (!counted(f)) continue;
    const file = Bun.file(join(root, f));
    if (!(await file.exists())) continue;
    files++;
    const casts = castsOf(f, await file.text());
    if (casts.length) found.set(repoPath(f), casts);
  }
  const baselineFile = Bun.file(join(root, BASELINE));
  const baseline = (await baselineFile.exists()) ? parseBaseline(await baselineFile.text()) : {};
  if (argv.includes("--list")) {
    for (const [file, casts] of found) for (const c of casts) console.log(`${file}:${c.line}: ${c.source}: ${c.code}`);
    return 0;
  }
  if (argv.includes("--update")) {
    await Bun.write(baselineFile, `${JSON.stringify(lowered(found, baseline), null, 2)}\n`);
  }
  const findings = compare(found, argv.includes("--update") ? lowered(found, baseline) : baseline);
  for (const f of findings) console.error(f.message);
  const total = [...found.values()].reduce((n, c) => n + c.length, 0);
  if (findings.length) {
    console.error(`\nboundary-casts: ${findings.length} file(s) off the baseline. See the top of scripts/boundary-casts.ts.`);
    return 1;
  }
  console.log(`boundary-casts: ${files} files, ${total} unchecked cast(s) in ${found.size} file(s), none above the baseline`);
  return 0;
}

/** The baseline file: an object of repository paths to positive integers, nothing else. */
export function parseBaseline(text: string): Baseline {
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${BASELINE} must be an object of file paths to counts`);
  const out: Baseline = {};
  for (const [file, n] of Object.entries(raw)) {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new Error(`${BASELINE}: ${file} must have a positive integer count`);
    out[repoPath(file)] = n;
  }
  return out;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
