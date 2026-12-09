/**
 * Mutation sites of one TypeScript source, found on its syntax tree.
 *
 * Every mutant is an exact text span of the original and the text that replaces it, so applying
 * one is a string splice. Type-only code (interfaces, type aliases, type annotations, `declare`),
 * import and export specifiers, comments (never nodes) and the `if (import.meta.main)` entry
 * block are not mutated. Given a type checker, a `return x` is replaced by an empty value of x's
 * type; without one only the shapes the syntax shows are used.
 */
import ts from "typescript";

export type MutatorKind =
  | "equality"        // === <-> !==, == <-> !=
  | "comparison"      // < -> >=, > -> <=, ... (the negation)
  | "boundary"        // < -> <=, > -> >=, ... (the off-by-one)
  | "logical"         // && <-> ||
  | "condition"       // if / ternary / loop condition negated
  | "boolean"         // true <-> false
  | "number"          // 0 -> 1, 1 -> 0, n -> n + 1
  | "string"          // "x" -> "", "" -> "__mutant__"
  | "call-statement"  // a statement that is a bare call removed
  | "return-value"    // return x -> return <empty value>
  | "early-return";   // an await-free return inside an if removed

export const MUTATOR_KINDS: MutatorKind[] = [
  "equality", "comparison", "boundary", "logical", "condition", "boolean",
  "number", "string", "call-statement", "return-value", "early-return",
];

export interface Mutant {
  /** Stable across runs: file, span and replacement. */
  id: string;
  file: string;
  kind: MutatorKind;
  /** 1-based line and column of the span's start. */
  line: number;
  col: number;
  start: number;
  end: number;
  original: string;
  replacement: string;
}

export interface FindOptions {
  /** When given, return values are replaced by an empty value of their type. */
  checker?: ts.TypeChecker;
  kinds?: MutatorKind[];
}

const NEGATED: Partial<Record<ts.SyntaxKind, string>> = {
  [ts.SyntaxKind.LessThanToken]: ">=",
  [ts.SyntaxKind.LessThanEqualsToken]: ">",
  [ts.SyntaxKind.GreaterThanToken]: "<=",
  [ts.SyntaxKind.GreaterThanEqualsToken]: "<",
};
const BOUNDARY: Partial<Record<ts.SyntaxKind, string>> = {
  [ts.SyntaxKind.LessThanToken]: "<=",
  [ts.SyntaxKind.LessThanEqualsToken]: "<",
  [ts.SyntaxKind.GreaterThanToken]: ">=",
  [ts.SyntaxKind.GreaterThanEqualsToken]: ">",
};
const EQUALITY: Partial<Record<ts.SyntaxKind, string>> = {
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: "!==",
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: "===",
  [ts.SyntaxKind.EqualsEqualsToken]: "!=",
  [ts.SyntaxKind.ExclamationEqualsToken]: "==",
};
const LOGICAL: Partial<Record<ts.SyntaxKind, string>> = {
  [ts.SyntaxKind.AmpersandAmpersandToken]: "||",
  [ts.SyntaxKind.BarBarToken]: "&&",
};

export function parse(file: string, text: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, kind);
}

/** Every mutant of a source file, in text order. */
export function findMutants(sf: ts.SourceFile, file = sf.fileName, options: FindOptions = {}): Mutant[] {
  const text = sf.text;
  const kinds = new Set(options.kinds ?? MUTATOR_KINDS);
  const out: Mutant[] = [];
  const seen = new Set<string>();

  const add = (kind: MutatorKind, start: number, end: number, replacement: string) => {
    if (!kinds.has(kind)) return;
    const original = text.slice(start, end);
    if (original === replacement) return;
    const id = `${file}:${start}-${end}:${replacement}`;
    if (seen.has(id)) return;
    seen.add(id);
    const pos = sf.getLineAndCharacterOfPosition(start);
    out.push({ id, file, kind, line: pos.line + 1, col: pos.character + 1, start, end, original, replacement });
  };
  const span = (node: ts.Node) => [node.getStart(sf), node.end] as const;

  const visit = (node: ts.Node): void => {
    if (isTypeOnly(node) || isEntryBlock(node)) return;

    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken;
      const ops = [NEGATED, BOUNDARY, EQUALITY, LOGICAL] as const;
      const names: MutatorKind[] = ["comparison", "boundary", "equality", "logical"];
      ops.forEach((table, i) => {
        const to = table[op.kind];
        if (to) add(names[i]!, op.getStart(sf), op.end, to);
      });
    }

    const condition = conditionOf(node);
    if (condition) {
      const [s, e] = span(condition);
      const negated = ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken
        ? condition.operand.getText(sf)
        : `!(${condition.getText(sf)})`;
      add("condition", s, e, negated);
    }

    if (node.kind === ts.SyntaxKind.TrueKeyword) add("boolean", ...span(node), "false");
    if (node.kind === ts.SyntaxKind.FalseKeyword) add("boolean", ...span(node), "true");

    if (ts.isNumericLiteral(node) && !isNameLike(node)) {
      const value = Number(node.text);
      if (Number.isFinite(value)) {
        for (const to of numberMutations(value)) add("number", ...span(node), to);
      }
    }

    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && mutableString(node)) {
      add("string", ...span(node), node.text === "" ? `"__mutant__"` : `""`);
    }

    if (ts.isExpressionStatement(node) && isBareCall(node.expression)) {
      add("call-statement", ...span(node), emptyStatement(node));
    }

    if (ts.isReturnStatement(node)) {
      if (node.expression) {
        const empty = emptyValue(node.expression, sf, options.checker);
        if (empty !== undefined) add("return-value", ...span(node.expression), empty);
      }
      if (isEarlyReturn(node) && !containsAwait(node)) add("early-return", ...span(node), emptyStatement(node));
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out.sort((a, b) => a.start - b.start || a.end - b.end || a.replacement.localeCompare(b.replacement));
}

/** The source with one mutant applied. */
export function applyMutant(text: string, m: Pick<Mutant, "start" | "end" | "original" | "replacement">): string {
  if (text.slice(m.start, m.end) !== m.original) throw new Error(`span ${m.start}-${m.end} no longer reads ${JSON.stringify(m.original)}`);
  return text.slice(0, m.start) + m.replacement + text.slice(m.end);
}

export function numberMutations(value: number): string[] {
  if (value === 0) return ["1"];
  if (value === 1) return ["0"];
  return [String(value + 1)];
}

function isTypeOnly(node: ts.Node): boolean {
  if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return true;
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return true;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node)) return true;
  if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) return true;
  if (ts.isModuleDeclaration(node)) return true;
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!modifiers?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword);
}

/** `if (import.meta.main) { ... }`: the command-line entry, which no test imports. */
function isEntryBlock(node: ts.Node): boolean {
  if (!ts.isIfStatement(node)) return false;
  const e = node.expression;
  return ts.isPropertyAccessExpression(e) && e.name.text === "main" && ts.isMetaProperty(e.expression);
}

function conditionOf(node: ts.Node): ts.Expression | undefined {
  if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) return node.expression;
  if (ts.isConditionalExpression(node)) return node.condition;
  if (ts.isForStatement(node)) return node.condition;
  return undefined;
}

/** A literal in a position that names something rather than computes it. */
function isNameLike(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p)
    || ts.isEnumMember(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isBindingElement(p)) && p.name === node) return true;
  return ts.isComputedPropertyName(p);
}

function mutableString(node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral): boolean {
  if (isNameLike(node)) return false;
  const p = node.parent;
  if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isExternalModuleReference(p) || ts.isLiteralTypeNode(p)) return false;
  if (ts.isImportAttribute?.(p)) return false;
  if (ts.isJsxAttribute(p)) return false;
  if (ts.isCallExpression(p) && (p.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(p.expression) && p.expression.text === "require"))) return false;
  // Directive prologue ("use strict").
  if (ts.isExpressionStatement(p) && (ts.isSourceFile(p.parent) || ts.isBlock(p.parent))) return false;
  return true;
}

function isBareCall(e: ts.Expression): boolean {
  const call = ts.isAwaitExpression(e) ? e.expression : ts.isVoidExpression(e) ? e.expression : e;
  if (!ts.isCallExpression(call)) return false;
  if (call.expression.kind === ts.SyntaxKind.SuperKeyword) return false;
  // Logging changes nothing a test can see; removing it is noise.
  let callee: ts.Expression = call.expression;
  while (ts.isPropertyAccessExpression(callee)) callee = callee.expression;
  return !(ts.isIdentifier(callee) && callee.text === "console");
}

/** Replacement for a whole statement: nothing inside a block, an empty block where one statement is required. */
function emptyStatement(node: ts.Statement): string {
  const p = node.parent;
  return ts.isBlock(p) || ts.isSourceFile(p) || ts.isCaseClause(p) || ts.isDefaultClause(p) || ts.isModuleBlock(p) ? ";" : "{}";
}

/** A return inside an `if` (directly or in its block) that is not the function body's last statement. */
function isEarlyReturn(node: ts.ReturnStatement): boolean {
  let p: ts.Node = node.parent;
  if (ts.isBlock(p)) p = p.parent;
  return ts.isIfStatement(p);
}

function containsAwait(node: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node) => {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isAwaitExpression(n)) { found = true; return; }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return found;
}

/** An empty or zero value of the expression's plausible shape, or undefined when there is none. */
export function emptyValue(e: ts.Expression, sf: ts.SourceFile, checker?: ts.TypeChecker): string | undefined {
  let x: ts.Expression = e;
  while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isSatisfiesExpression(x) || ts.isNonNullExpression(x)) x = x.expression;
  const text = x.getText(sf);
  if (text === "undefined" || text === "null" || text === `""` || text === "''" || text === "``" || text === "0" || text === "[]" || text === "{}") return undefined;
  // Literal booleans are the boolean mutator's.
  if (x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return undefined;
  // Syntax first: the shapes that need no types.
  if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x) || ts.isTemplateExpression(x)) return `""`;
  if (ts.isNumericLiteral(x)) return text === "0" ? undefined : "0";
  if (ts.isArrayLiteralExpression(x)) return "[]";
  if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken) return "false";
  if (ts.isBinaryExpression(x) && (NEGATED[x.operatorToken.kind] || BOUNDARY[x.operatorToken.kind] || EQUALITY[x.operatorToken.kind])) return "false";
  if (!checker) return undefined;
  let type: ts.Type;
  try {
    type = checker.getTypeAtLocation(e);
  } catch {
    return undefined;
  }
  const parts = type.isUnion() ? type.types : [type];
  const has = (flag: ts.TypeFlags) => parts.some(t => (t.flags & flag) !== 0);
  if (has(ts.TypeFlags.Undefined) || has(ts.TypeFlags.Void)) return "undefined";
  if (has(ts.TypeFlags.Null)) return "null";
  if (parts.every(t => t.flags & ts.TypeFlags.StringLike)) return `""`;
  if (parts.every(t => t.flags & ts.TypeFlags.NumberLike)) return "0";
  if (parts.every(t => t.flags & ts.TypeFlags.BooleanLike)) return "false";
  if (parts.every(t => checker.isArrayType(t) || checker.isTupleType(t))) return "[]";
  return undefined;
}

/** A small seeded generator (mulberry32), so a sample is the same on every run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * The mutants of one file in a seeded random order. The order depends only on the seed and the
 * file's path, so a file's sample does not change with the other files in a run.
 */
export function shuffled<T>(items: readonly T[], seed: number, key: string): T[] {
  const next = rng(seed ^ hash(key));
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
