/**
 * Formulas: a parser to a small tree, and its evaluation against a workbook. A formula has
 * numbers, "text", TRUE/FALSE, error values, `+ - * / ^ & %`, `= <> < <= > >=`, brackets, A1
 * references and ranges (`B3`, `$B$3`, `B2:D9`, `B:B`, `B2:B`, `2:4`), other sheets (`Plan!B3`,
 * `'Q3 plan'!B2:B9`) and the functions in functions.ts. There is no array math and no spilling:
 * a range is read by the function it is given to. Pure.
 */
import { colIndex, MAX_COL, MAX_ROW } from "./a1.ts";
import { ERRORS, type Err, err, type ErrCode, isErr, type Scalar } from "./values.ts";

export type Node =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "bool"; v: boolean }
  | { t: "err"; v: ErrCode }
  | { t: "blank" }
  | { t: "ref"; sheet: number; r1: number; c1: number; r2: number; c2: number; area: boolean }
  | { t: "fn"; name: string; args: Node[] }
  | { t: "neg"; a: Node }
  | { t: "pct"; a: Node }
  | { t: "bin"; op: string; a: Node; b: Node };

/** A range as a value: read by functions, never shown. */
export type Area = { area: true; sheet: number; r1: number; c1: number; r2: number; c2: number };
export type V = Scalar | Area;
export const isArea = (v: unknown): v is Area => typeof v === "object" && v !== null && "area" in v;

export class FormulaError extends Error {}

/** What parsing needs from the workbook: which sheet a name is (-1: none), and the function names. */
export type ParseContext = { sheet: number; sheetIndex(name: string): number; known(fn: string): boolean };

export type Parsed = { node: Node; problems: string[] };

const CELL = String.raw`\$?[A-Za-z]{1,3}\$?\d{1,7}`;
const COLS = String.raw`\$?[A-Za-z]{1,3}`;
const ROWS = String.raw`\$?\d{1,7}`;
const END = String.raw`(?![\w.(!$])`;
const RE_SHEET_Q = /'((?:[^']|'')+)'!/y;
const RE_SHEET = /([A-Za-z_À-￿][\w.À-￿]*)!/y;
const RE_AREA = new RegExp(`(${CELL}):(${CELL})${END}`, "y");
const RE_OPEN = new RegExp(`(${CELL}):(${COLS})${END}`, "y");
const RE_CELL = new RegExp(`(${CELL})${END}`, "y");
const RE_COLS = new RegExp(`(${COLS}):(${COLS})${END}`, "y");
const RE_ROWS = new RegExp(`(${ROWS}):(${ROWS})${END}`, "y");
const RE_FN = /([A-Za-z_][A-Za-z0-9_.]*)\s*\(/y;
const RE_NAME = /[A-Za-z_À-￿][\w.À-￿]*/y;
const RE_NUM = /(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/y;
const RE_ERR = /#(REF!|DIV\/0!|NAME\?|VALUE!|N\/A|NUM!|NULL!|CYCLE!|ERROR!)/y;

function cellAt(s: string): { r: number; c: number } {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(s)!;
  const c = colIndex(m[1]!);
  const r = Number(m[2]) - 1;
  if (c < 0 || r < 0 || r > MAX_ROW) throw new FormulaError(`${s} is not a cell`);
  return { r, c };
}

/** Parses a formula (with or without its leading `=`). Throws FormulaError when it cannot be read. */
export function parseFormula(text: string, ctx: ParseContext): Parsed {
  const s = text.startsWith("=") ? text.slice(1) : text;
  const problems: string[] = [];
  let i = 0;
  const ws = () => {
    while (i < s.length && /\s/.test(s[i]!)) i++;
  };
  const at = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i;
    const m = re.exec(s);
    if (m) i = re.lastIndex;
    return m;
  };
  const peek = (str: string) => s.startsWith(str, i);
  const fail = (what: string): never => {
    throw new FormulaError(`${what} at ${i < s.length ? `"${s.slice(i, i + 12)}"` : "the end"}`);
  };

  const ref = (sheet: number, sheetGiven: boolean): Node | null => {
    const start = i;
    let m: RegExpExecArray | null;
    const node = (r1: number, c1: number, r2: number, c2: number, area: boolean): Node => ({
      t: "ref", sheet, r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2), area,
    });
    if ((m = at(RE_AREA))) {
      const a = cellAt(m[1]!);
      const b = cellAt(m[2]!);
      return node(a.r, a.c, b.r, b.c, true);
    }
    if ((m = at(RE_OPEN))) {
      const a = cellAt(m[1]!);
      const c = colIndex(m[2]!.replace("$", ""));
      if (c < 0) throw new FormulaError(`${m[2]} is not a column`);
      return node(a.r, a.c, MAX_ROW, c, true);
    }
    if ((m = at(RE_CELL))) {
      const a = cellAt(m[1]!);
      return node(a.r, a.c, a.r, a.c, false);
    }
    if ((m = at(RE_COLS))) {
      const a = colIndex(m[1]!.replace("$", ""));
      const b = colIndex(m[2]!.replace("$", ""));
      if (a >= 0 && b >= 0) return node(0, a, MAX_ROW, b, true);
      i = start;
    }
    if (sheetGiven || /\d/.test(s[i] ?? "") || s[i] === "$") {
      if ((m = at(RE_ROWS))) {
        const a = Number(m[1]!.replace("$", "")) - 1;
        const b = Number(m[2]!.replace("$", "")) - 1;
        if (a >= 0 && b >= 0 && a <= MAX_ROW && b <= MAX_ROW) return node(a, 0, b, MAX_COL, true);
        i = start;
      }
    }
    return null;
  };

  const primary = (): Node => {
    ws();
    const ch = s[i];
    if (ch === undefined) return fail("a value is missing");
    if (ch === "(") {
      i++;
      const e = expr();
      ws();
      if (s[i] !== ")") fail("a ) is missing");
      i++;
      return e;
    }
    if (ch === '"') {
      let out = "";
      i++;
      for (;;) {
        if (i >= s.length) fail("a text is not closed");
        if (s[i] === '"') {
          if (s[i + 1] === '"') {
            out += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        out += s[i++];
      }
      return { t: "str", v: out };
    }
    if (ch === "#") {
      const m = at(RE_ERR);
      if (!m) fail("an unknown error value");
      const code = m![0] === "#NULL!" ? "#ERROR!" : (m![0] as ErrCode);
      return { t: "err", v: ERRORS.includes(code) ? code : "#ERROR!" };
    }
    // Another sheet's cells.
    let m: RegExpExecArray | null;
    if ((m = at(RE_SHEET_Q)) || (m = at(RE_SHEET))) {
      const name = m[1]!.replace(/''/g, "'");
      const idx = ctx.sheetIndex(name);
      const r = ref(idx, true);
      if (!r) fail(`a cell or range after ${name}!`);
      if (idx < 0) {
        problems.push(`no sheet named "${name}"`);
        return { t: "err", v: "#REF!" };
      }
      return r!;
    }
    if (/[\d.$]/.test(ch)) {
      const r = ref(ctx.sheet, false);
      if (r) return r;
      if (ch !== "$") {
        const n = at(RE_NUM);
        if (n) return { t: "num", v: Number(n[0]) };
      }
      return fail("a value cannot be read");
    }
    if ((m = at(RE_FN))) {
      const name = m[1]!.toUpperCase();
      const args: Node[] = [];
      ws();
      if (s[i] === ")") i++;
      else {
        for (;;) {
          ws();
          if (s[i] === "," || s[i] === ")") args.push({ t: "blank" });
          else args.push(expr());
          ws();
          if (s[i] === ",") {
            i++;
            continue;
          }
          if (s[i] === ")") {
            i++;
            break;
          }
          fail(`a , or ) is missing in ${name}(`);
        }
      }
      if (!ctx.known(name)) {
        problems.push(`unknown function ${name}`);
        return { t: "err", v: "#NAME?" };
      }
      return { t: "fn", name, args };
    }
    const r = ref(ctx.sheet, false);
    if (r) return r;
    if ((m = at(RE_NAME))) {
      const up = m[0].toUpperCase();
      if (up === "TRUE" || up === "FALSE") return { t: "bool", v: up === "TRUE" };
      problems.push(`unknown name ${m[0]}`);
      return { t: "err", v: "#NAME?" };
    }
    return fail("a value cannot be read");
  };

  const postfix = (): Node => {
    let a = primary();
    for (;;) {
      ws();
      if (s[i] !== "%") return a;
      i++;
      a = { t: "pct", a };
    }
  };
  const unary = (): Node => {
    ws();
    if (s[i] === "-") {
      i++;
      return { t: "neg", a: unary() };
    }
    if (s[i] === "+") {
      i++;
      return unary();
    }
    return postfix();
  };
  const binary = (next: () => Node, ops: string[]) => (): Node => {
    let a = next();
    for (;;) {
      ws();
      const op = ops.find((o) => peek(o));
      if (!op) return a;
      i += op.length;
      a = { t: "bin", op, a, b: next() };
    }
  };
  const pow = binary(unary, ["^"]);
  const mul = binary(pow, ["*", "/"]);
  const add = binary(mul, ["+", "-"]);
  const concat = binary(add, ["&"]);
  const cmp = binary(concat, ["<>", "<=", ">=", "<", ">", "="]);
  function expr(): Node {
    return cmp();
  }

  ws();
  if (i >= s.length) throw new FormulaError("the formula is empty");
  const node = expr();
  ws();
  if (i < s.length) fail("something follows the formula");
  return { node, problems };
}

/** Every cell or range a formula reads, for the order of evaluation. */
export function refsOf(node: Node, out: Extract<Node, { t: "ref" }>[] = []): Extract<Node, { t: "ref" }>[] {
  switch (node.t) {
    case "ref": out.push(node); break;
    case "fn": for (const a of node.args) refsOf(a, out); break;
    case "neg": case "pct": refsOf(node.a, out); break;
    case "bin": refsOf(node.a, out); refsOf(node.b, out); break;
  }
  return out;
}

// ---------------------------------------------------------------- evaluation

/** What evaluation reads: a cell's value (blank past the sheet's end), a sheet's size, today. */
export interface Book {
  value(sheet: number, r: number, c: number): Scalar;
  size(sheet: number): { rows: number; cols: number };
  today: number;
}

/** A range's rows and columns, its open ends cut at the sheet's size. */
export function areaDims(a: Area, book: Book): { rows: number; cols: number } {
  const size = book.size(a.sheet);
  const r2 = a.r2 >= MAX_ROW ? Math.max(a.r1, size.rows - 1) : a.r2;
  const c2 = a.c2 >= MAX_COL ? Math.max(a.c1, size.cols - 1) : a.c2;
  return { rows: r2 - a.r1 + 1, cols: c2 - a.c1 + 1 };
}

/** Each cell of a range that is inside the sheet's data, row by row (cells past it are blank). */
export function eachCell(a: Area, book: Book, fn: (v: Scalar, i: number, j: number) => void | false) {
  const size = book.size(a.sheet);
  const d = areaDims(a, book);
  const rows = Math.min(d.rows, size.rows - a.r1);
  const cols = Math.min(d.cols, size.cols - a.c1);
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) if (fn(book.value(a.sheet, a.r1 + i, a.c1 + j), i, j) === false) return;
}

/** The value at row i, column j of a range (blank past the sheet's data). */
export function areaAt(a: Area, book: Book, i: number, j: number): Scalar {
  return book.value(a.sheet, a.r1 + i, a.c1 + j);
}

/** A value where one value is wanted: a one-cell range is its cell; a larger one is #VALUE!. */
export function scalar(v: V, book: Book): Scalar {
  if (!isArea(v)) return v;
  if (v.r1 === v.r2 && v.c1 === v.c2) return book.value(v.sheet, v.r1, v.c1);
  return err("#VALUE!");
}

export function toNum(v: Scalar): number | Err {
  if (typeof v === "number") return v;
  if (v === null) return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (isErr(v)) return v;
  const t = v.trim();
  if (t === "") return err("#VALUE!");
  const n = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?%?$/.test(t) ? Number(t.replace("%", "")) / (t.endsWith("%") ? 100 : 1) : NaN;
  return Number.isFinite(n) ? n : err("#VALUE!");
}

export function toText(v: Scalar, general: (n: number) => string): string | Err {
  if (v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (isErr(v)) return v;
  return general(v);
}

export function toBool(v: Scalar): boolean | Err {
  if (typeof v === "boolean") return v;
  if (v === null) return false;
  if (typeof v === "number") return v !== 0;
  if (isErr(v)) return v;
  const u = v.trim().toUpperCase();
  if (u === "TRUE") return true;
  if (u === "FALSE") return false;
  return err("#VALUE!");
}

/** Spreadsheet order: numbers < text < booleans; text without case. Blank is 0 or "" as the other side. */
export function compare(a: Scalar, b: Scalar): number {
  if (a === null) a = typeof b === "string" ? "" : typeof b === "boolean" ? false : 0;
  if (b === null) b = typeof a === "string" ? "" : typeof a === "boolean" ? false : 0;
  const rank = (x: Scalar) => (typeof x === "number" ? 0 : typeof x === "string" ? 1 : 2);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === "number") return a - (b as number);
  if (typeof a === "string") {
    const x = a.toLowerCase();
    const y = (b as string).toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return Number(a) - Number(b);
}

export type Fn = (args: V[], book: Book, general: (n: number) => string) => V;

export function evaluate(node: Node, book: Book, fns: Record<string, Fn>, general: (n: number) => string): V {
  switch (node.t) {
    case "num": case "str": case "bool": return node.v;
    case "err": return err(node.v);
    case "blank": return null;
    case "ref":
      if (node.sheet < 0) return err("#REF!");
      if (!node.area) return book.value(node.sheet, node.r1, node.c1);
      return { area: true, sheet: node.sheet, r1: node.r1, c1: node.c1, r2: node.r2, c2: node.c2 };
    case "fn": {
      const f = fns[node.name];
      if (!f) return err("#NAME?");
      return f(node.args.map((a) => evaluate(a, book, fns, general)), book, general);
    }
    case "neg": {
      const n = toNum(scalar(evaluate(node.a, book, fns, general), book));
      return typeof n === "number" ? -n : n;
    }
    case "pct": {
      const n = toNum(scalar(evaluate(node.a, book, fns, general), book));
      return typeof n === "number" ? n / 100 : n;
    }
    case "bin": {
      const a = scalar(evaluate(node.a, book, fns, general), book);
      const b = scalar(evaluate(node.b, book, fns, general), book);
      if (isErr(a)) return a;
      if (isErr(b)) return b;
      if (node.op === "&") {
        const x = toText(a, general);
        const y = toText(b, general);
        return isErr(x) ? x : isErr(y) ? y : x + y;
      }
      if (["=", "<>", "<", ">", "<=", ">="].includes(node.op)) {
        const c = compare(a, b);
        switch (node.op) {
          case "=": return c === 0;
          case "<>": return c !== 0;
          case "<": return c < 0;
          case ">": return c > 0;
          case "<=": return c <= 0;
          default: return c >= 0;
        }
      }
      const x = toNum(a);
      const y = toNum(b);
      if (isErr(x)) return x;
      if (isErr(y)) return y;
      let r: number;
      switch (node.op) {
        case "+": r = x + y; break;
        case "-": r = x - y; break;
        case "*": r = x * y; break;
        case "/":
          if (y === 0) return err("#DIV/0!");
          r = x / y;
          break;
        default:
          if (x === 0 && y < 0) return err("#DIV/0!");
          r = x ** y;
      }
      return Number.isFinite(r) ? r : err("#NUM!");
    }
  }
}

// ---------------------------------------------------------------- criteria (SUMIF, COUNTIF, rules)

/**
 * A criterion as SUMIF and COUNTIF read it: a number or TRUE/FALSE (equal), or a text with an
 * optional operator (`>=10`, `<>Done`, `=`, `<>`) and `*` / `?` wildcards (`~` escapes them). Text
 * is matched without case; a number after an operator compares numbers; `""` matches blanks.
 */
export function criterion(c: Scalar, parseNumber: (s: string) => number | null): (v: Scalar) => boolean {
  if (typeof c === "number") return (v) => (typeof v === "number" ? v === c : typeof v === "string" && parseNumber(v) === c);
  if (typeof c === "boolean") return (v) => v === c;
  if (c === null) return (v) => v === null || v === "";
  if (isErr(c)) return (v) => isErr(v) && v.e === c.e;
  const m = /^(<>|<=|>=|<|>|=)?([\s\S]*)$/.exec(c)!;
  const op = m[1] ?? "";
  const rest = m[2]!;
  const n = parseNumber(rest);
  if (n !== null && op !== "") {
    return (v) => {
      if (typeof v !== "number") return op === "<>";
      switch (op) {
        case "=": return v === n;
        case "<>": return v !== n;
        case "<": return v < n;
        case ">": return v > n;
        case "<=": return v <= n;
        default: return v >= n;
      }
    };
  }
  if (n !== null) return (v) => (typeof v === "number" ? v === n : typeof v === "string" && v.trim().toLowerCase() === rest.trim().toLowerCase());
  if (rest === "") {
    if (op === "<>") return (v) => v !== null && v !== "";
    return (v) => v === null || v === "";
  }
  if (op === "<" || op === ">" || op === "<=" || op === ">=") {
    return (v) => {
      if (typeof v !== "string") return false;
      const k = compare(v, rest);
      return op === "<" ? k < 0 : op === ">" ? k > 0 : op === "<=" ? k <= 0 : k >= 0;
    };
  }
  const re = wildcard(rest);
  const textOf = (v: Scalar) => (v === null ? "" : typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : isErr(v) ? v.e : String(v));
  if (op === "<>") return (v) => !re.test(textOf(v));
  return (v) => v !== null && re.test(textOf(v));
}

/** A text with * and ? wildcards as a whole-text, case-blind pattern. */
export function wildcard(s: string): RegExp {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "~" && i + 1 < s.length && "*?~".includes(s[i + 1]!)) {
      out += `\\${s[++i]}`;
      continue;
    }
    out += ch === "*" ? "[\\s\\S]*" : ch === "?" ? "[\\s\\S]" : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}
