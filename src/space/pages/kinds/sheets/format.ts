/**
 * Spreadsheet pages: `sheet.json` at the root lists the sheets in order, each with its cells in a
 * CSV file of the page, and how each sheet is viewed (header rows, frozen panes, widths, number
 * formats, alignment, styles, conditional rules).
 *
 * ```json
 * {
 *   "title": "Q3 budget",
 *   "currency": "$",
 *   "sheets": [
 *     { "id": "budget", "title": "Budget", "file": "budget.csv", "header": 1, "footer": 1,
 *       "freeze": { "rows": 1, "cols": 1 }, "widths": { "A": 180 },
 *       "formats": { "B:D": "currency:0", "E": "percent:1" }, "align": { "F": "center" },
 *       "styles": [{ "range": "A9:F9", "bold": true, "fill": "gray" }],
 *       "rules": [{ "range": "D2:D8", "if": "<0", "color": "red" }, { "range": "E2:E8", "scale": "green" }] }
 *   ]
 * }
 * ```
 *
 * A cell that starts with `=` is a formula (formula.ts, functions.ts). `buildWorkbook` reads the
 * CSVs and works every formula out in dependency order; the server validates with it and hands the
 * result to the viewers. Pure.
 */
import { PageError } from "../../errors.ts";
import { type Box, cellName, colIndex, MAX_ROW, parseBox } from "./a1.ts";
import { CsvError, parseCsv } from "./csv.ts";
import { evaluate, FormulaError, isArea, type Node, parseFormula, refsOf, scalar, type Book } from "./formula.ts";
import { ARITY, arityProblem, DATE_FNS, FUNCTIONS } from "./functions.ts";
import { formatPattern, general } from "./numfmt.ts";
import { err, type ErrCode, type Hint, isErr, readLiteral, type Scalar } from "./values.ts";

export const SHEET_FILE = "sheet.json";
export const MAX_SHEETS = 50;
export const MAX_ROWS = 100_000;
export const MAX_COLS = 500;
export const MAX_CELLS = 600_000;
const ID = /^[A-Za-z0-9_-]{1,40}$/;

/** Named colors for fills and text; the viewer mixes each with the theme, so they read in light and dark. */
export const PALETTE = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple"] as const;
export type Color = (typeof PALETTE)[number];
export type Align = "left" | "center" | "right";
export type Look = { bold?: boolean; italic?: boolean; strike?: boolean; fill?: Color; color?: Color };
/** A rule: cells of `box` where `if` holds (of the cell, or of column `col` in the same row) get the look; or a color `scale`. */
export type Rule = Look & { box: Box; range: string; if?: string | number | boolean; col?: number; scale?: Color };

export type SheetSpec = {
  id: string;
  title: string;
  file: string;
  /** Rows at the top that are not records (titles, summaries); the last names the columns. */
  header: number;
  /** Rows at the bottom that are not records (totals): sorting and filtering leave them where they are. */
  footer: number;
  freeze: { rows: number; cols: number };
  /** Column index → px. */
  widths: Record<number, number>;
  formats: { box: Box; fmt: string }[];
  align: { box: Box; a: Align }[];
  styles: (Look & { box: Box })[];
  rules: Rule[];
};
export type Spec = { title: string; currency: string; sheets: SheetSpec[] };

/** A cell as the viewer gets it: a plain value, or an object for formulas, errors and dates/percents. */
export type Cell = null | number | string | boolean | { v?: number | string | boolean | null; e?: ErrCode; f?: string; t?: "d" | "p" };
export type SheetData = SheetSpec & { rows: number; cols: number; cells: Cell[][] };
export type Workbook = { title: string; currency: string; sheets: SheetData[] };

const bad = (detail: string) => new PageError("sheets_invalid", 400, detail.slice(0, 300));
const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
const int = (v: unknown, lo: number, hi: number, what: string, dflt: number): number => {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) throw bad(`${what}: a whole number from ${lo} to ${hi}`);
  return v;
};
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** A CSV file named by a sheet, as a clean path inside the page. */
function csvFile(v: unknown, id: string): string {
  if (typeof v !== "string" || !v.trim()) throw bad(`sheet ${id}: file`);
  const parts = v.trim().replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length || parts.some((s) => s === "..")) throw bad(`sheet ${id}: file ${v}`);
  const path = parts.join("/");
  if (!/\.csv$/i.test(path)) throw bad(`sheet ${id}: ${path} is not a .csv file`);
  return path;
}

function range(v: unknown, where: string): Box {
  const b = typeof v === "string" ? parseBox(v) : null;
  if (!b) throw bad(`${where}: ${JSON.stringify(v ?? null)} is not a range like B2:D9, B, B:D or 3:5`);
  return b;
}

function color(v: unknown, where: string): Color | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !(PALETTE as readonly string[]).includes(v)) throw bad(`${where}: a color of ${PALETTE.join(", ")}`);
  return v as Color;
}

function look(o: Record<string, unknown>, where: string): Look {
  const out: Look = {};
  for (const k of ["bold", "italic", "strike"] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== "boolean") throw bad(`${where}: ${k} is true or false`);
    out[k] = o[k] as boolean;
  }
  const fill = color(o.fill, `${where} fill`);
  const ink = color(o.color, `${where} color`);
  if (fill) out.fill = fill;
  if (ink) out.color = ink;
  return out;
}

/** A map of range → setting ("B:D": "currency"), in its written order. */
function ranged<T>(v: unknown, where: string, read: (x: unknown, key: string) => T): { box: Box; value: T }[] {
  if (v === undefined) return [];
  const o = obj(v);
  if (!o) throw bad(`${where}: an object of range → value`);
  const keys = Object.keys(o);
  if (keys.length > 200) throw bad(`${where}: at most 200 ranges`);
  return keys.map((k) => ({ box: range(k, where), value: read(o[k], k) }));
}

function list(v: unknown, where: string, max: number): Record<string, unknown>[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) throw bad(`${where}: a list of at most ${max}`);
  return v.map((x, i) => {
    const o = obj(x);
    if (!o) throw bad(`${where} ${i + 1}: an object`);
    return o;
  });
}

function sheetSpec(o: Record<string, unknown>, i: number, has: (path: string) => boolean): SheetSpec {
  const id = typeof o.id === "string" ? o.id : "";
  if (!ID.test(id)) throw bad(`sheet ${i + 1}: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 40)`);
  const file = csvFile(o.file, id);
  if (!has(file)) throw new PageError("sheets_file_missing", 400, `${id}: ${file}`);
  const w = `sheet ${id}`;
  const header = int(o.header, 0, 50, `${w}: header`, 1);
  const footer = int(o.footer, 0, 1000, `${w}: footer`, 0);
  const fz = o.freeze === undefined ? {} : obj(o.freeze);
  if (!fz) throw bad(`${w}: freeze is { "rows": n, "cols": n }`);
  const freeze = { rows: int(fz.rows, 0, 50, `${w}: freeze.rows`, Math.min(header, 50)), cols: int(fz.cols, 0, 20, `${w}: freeze.cols`, 0) };
  const widths: Record<number, number> = {};
  for (const { box, value } of ranged(o.widths, `${w}: widths`, (x, k) => {
    if (typeof x !== "number" || !Number.isFinite(x) || x < 24 || x > 1200) throw bad(`${w}: widths ${k}: px from 24 to 1200`);
    return Math.round(x);
  })) {
    if (box.r1 !== 0 || box.r2 !== MAX_ROW) throw bad(`${w}: widths: columns like "A" or "B:D"`);
    for (let c = box.c1; c <= Math.min(box.c2, MAX_COLS - 1); c++) widths[c] = value;
  }
  const formats = ranged(o.formats, `${w}: formats`, (x, k) => {
    const p = typeof x === "string" ? formatPattern(x) : null;
    if (!p) throw bad(`${w}: formats ${k}: ${JSON.stringify(x)} (integer, decimal:2, percent:1, currency, currency:0, date, text, or a pattern like #,##0.0)`);
    return p;
  }).map(({ box, value }) => ({ box, fmt: value }));
  const align = ranged(o.align, `${w}: align`, (x, k) => {
    if (x !== "left" && x !== "center" && x !== "right") throw bad(`${w}: align ${k}: left, center or right`);
    return x as Align;
  }).map(({ box, value }) => ({ box, a: value }));
  const styles = list(o.styles, `${w}: styles`, 200).map((s, k) => ({ box: range(s.range, `${w}: style ${k + 1}`), ...look(s, `${w}: style ${k + 1}`) }));
  const rules = list(o.rules, `${w}: rules`, 50).map((r, k) => {
    const where = `${w}: rule ${k + 1}`;
    const box = range(r.range, where);
    const rule: Rule = { box, range: String(r.range), ...look(r, where) };
    const scale = color(r.scale, `${where} scale`);
    if (scale) rule.scale = scale;
    if (r.if !== undefined) {
      if (typeof r.if !== "string" && typeof r.if !== "number" && typeof r.if !== "boolean") throw bad(`${where}: if is a text like ">=100" or "Done", a number or true/false`);
      rule.if = typeof r.if === "string" ? r.if.slice(0, 200) : r.if;
    }
    if ((rule.if === undefined) === (scale === undefined)) throw bad(`${where}: give either "if" (with a look) or "scale"`);
    if (rule.if !== undefined && !rule.fill && !rule.color && !rule.bold && !rule.italic && !rule.strike) throw bad(`${where}: a look (fill, color, bold, italic or strike)`);
    if (r.column !== undefined) {
      const c = typeof r.column === "string" ? colIndex(r.column) : -1;
      if (c < 0) throw bad(`${where}: column is a letter like "D"`);
      rule.col = c;
    }
    return rule;
  });
  return { id, title: str(o.title, 80) ?? id, file, header, footer, freeze, widths, formats, align, styles, rules };
}

/** Reads and checks `sheet.json`; `has` says whether the page has a file. Throws a `sheets_*` PageError. */
export function parseSpec(text: string, has: (path: string) => boolean): Spec {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON: ${(e as Error).message}`);
  }
  const r = obj(raw);
  if (!r) throw bad("not an object");
  if (!Array.isArray(r.sheets) || !r.sheets.length) throw bad("sheets: a list of at least one sheet");
  if (r.sheets.length > MAX_SHEETS) throw bad(`sheets: at most ${MAX_SHEETS}`);
  const sheets: SheetSpec[] = [];
  for (const [i, s] of (r.sheets as unknown[]).entries()) {
    const o = obj(s);
    if (!o) throw bad(`sheet ${i + 1}: an object`);
    const sh = sheetSpec(o, i, has);
    if (sheets.some((x) => x.id === sh.id)) throw new PageError("sheets_duplicate_sheet", 400, `id ${sh.id}`);
    if (sheets.some((x) => x.title.toLowerCase() === sh.title.toLowerCase())) throw new PageError("sheets_duplicate_sheet", 400, `title ${sh.title}`);
    sheets.push(sh);
  }
  const currency = r.currency === undefined ? "$" : str(r.currency, 8);
  if (currency === undefined) throw bad("currency: a symbol such as $, €, ¥ or CHF");
  return { title: str(r.title, 200) ?? "", currency, sheets };
}

// ---------------------------------------------------------------- the workbook, worked out

export type Problem = { sheet: string; file: string; cell: string; message: string };

type Grid = { rows: number; cols: number; vals: Scalar[]; hints: Hint[]; fid: Int32Array; colF: number[][] };
type Formula = { s: number; r: number; c: number; text: string; node: Node | null };

/** The rows of a CSV, trailing blank records dropped. */
function records(text: string, file: string): string[][] {
  let rows: string[][];
  try {
    rows = parseCsv(text);
  } catch (e) {
    if (e instanceof CsvError) throw new PageError("sheets_csv", 400, `${file}: ${e.message}`);
    throw e;
  }
  while (rows.length && rows[rows.length - 1]!.every((f) => f === "")) rows.pop();
  return rows;
}

/** The cells a function answers from: for a table and a column (row) written as a number, that column (row) alone. */
function lookedUp(name: string, args: Node[]): Node[] {
  const table = args[name.endsWith("LOOKUP") ? 1 : 0];
  if (table?.t !== "ref") return table ? [table] : [];
  const nth = (i: number) => {
    const a = args[i];
    return a?.t === "num" && a.v >= 1 ? Math.floor(a.v) - 1 : undefined;
  };
  const col = name === "VLOOKUP" ? nth(2) : name === "INDEX" ? nth(2) : undefined;
  const row = name === "HLOOKUP" ? nth(2) : undefined;
  if (col !== undefined && table.c1 + col <= table.c2) return [{ ...table, c1: table.c1 + col, c2: table.c1 + col }];
  if (row !== undefined && table.r1 + row <= table.r2) return [{ ...table, r1: table.r1 + row, r2: table.r1 + row }];
  return [table];
}

function hintOf(node: Node, hint: (s: number, r: number, c: number) => Hint, book: Book): Hint {
  switch (node.t) {
    case "ref":
      return node.area ? undefined : hint(node.sheet, node.r1, node.c1);
    case "fn": {
      if (DATE_FNS.has(node.name)) return "d";
      if (["MIN", "MAX", "IF", "IFERROR", "IFNA", "INDEX", "VLOOKUP", "HLOOKUP", "XLOOKUP", "LARGE", "SMALL", "MEDIAN", "AVERAGE"].includes(node.name)) {
        // The answer comes from the cells read: it looks like them.
        const from = node.name === "IF" || node.name === "IFERROR" || node.name === "IFNA" ? node.args.slice(1) : node.name === "XLOOKUP" ? node.args.slice(2, 4) : lookedUp(node.name, node.args);
        for (const a of from) {
          if (a.t === "ref" && a.sheet >= 0) {
            const size = book.size(a.sheet);
            const r2 = Math.min(a.r2, size.rows - 1, a.r1 + 200);
            const c2 = Math.min(a.c2, size.cols - 1);
            for (let r = r2; r >= a.r1; r--) for (let c = a.c1; c <= c2; c++) {
              const h = hint(a.sheet, r, c);
              if (h) return h;
            }
          } else {
            const h = hintOf(a, hint, book);
            if (h) return h;
          }
        }
      }
      return undefined;
    }
    case "bin": {
      if (node.op !== "+" && node.op !== "-") return undefined;
      const a = hintOf(node.a, hint, book);
      const b = hintOf(node.b, hint, book);
      if (a === "d" && b !== "d") return "d";
      if (node.op === "+" && b === "d" && a !== "d") return "d";
      return a === "p" && b === "p" ? "p" : undefined;
    }
    case "neg":
      return hintOf(node.a, hint, book) === "p" ? "p" : undefined;
    default:
      return undefined;
  }
}

/** The index of a sheet by title (or id), without case; -1 when there is none. */
function sheetIndexer(specs: SheetSpec[]) {
  return (name: string) => {
    const n = name.toLowerCase();
    const i = specs.findIndex((s) => s.title.toLowerCase() === n);
    return i >= 0 ? i : specs.findIndex((s) => s.id.toLowerCase() === n);
  };
}

function arityProblems(node: Node, out: string[]) {
  if (node.t === "fn") {
    const p = arityProblem(node.name, node.args.length);
    if (p) out.push(p);
    for (const a of node.args) arityProblems(a, out);
  } else if (node.t === "neg" || node.t === "pct") arityProblems(node.a, out);
  else if (node.t === "bin") {
    arityProblems(node.a, out);
    arityProblems(node.b, out);
  }
}

/**
 * Reads every sheet's CSV and works the formulas out, each after the cells it reads; cells in a
 * cycle are #CYCLE!. Problems (a formula that cannot be read, an unknown function or sheet) are
 * listed; their cells show #ERROR!, #NAME? or #REF!. Throws `sheets_csv` / `sheets_too_large`.
 */
export function buildWorkbook(spec: Spec, csvText: (file: string) => string, today: number): { book: Workbook; problems: Problem[] } {
  const problems: Problem[] = [];
  const grids: Grid[] = [];
  const formulas: Formula[] = [];
  let total = 0;
  const raws = spec.sheets.map((sh) => records(csvText(sh.file), sh.file));
  for (const [s, rows] of raws.entries()) {
    const sh = spec.sheets[s]!;
    const cols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    if (rows.length > MAX_ROWS) throw new PageError("sheets_too_large", 400, `${sh.file}: ${rows.length} rows (at most ${MAX_ROWS})`);
    if (cols > MAX_COLS) throw new PageError("sheets_too_large", 400, `${sh.file}: ${cols} columns (at most ${MAX_COLS})`);
    total += rows.length * cols;
    if (total > MAX_CELLS) throw new PageError("sheets_too_large", 400, `more than ${MAX_CELLS} cells in all`);
    grids.push({ rows: rows.length, cols, vals: new Array(rows.length * cols).fill(null), hints: new Array(rows.length * cols).fill(undefined), fid: new Int32Array(rows.length * cols).fill(-1), colF: Array.from({ length: cols }, () => []) });
  }
  const book: Book = {
    value: (s, r, c) => {
      const g = grids[s];
      return g && r >= 0 && c >= 0 && r < g.rows && c < g.cols ? g.vals[r * g.cols + c]! : null;
    },
    size: (s) => grids[s] ?? { rows: 0, cols: 0 },
    today,
  };
  const sheetIndex = sheetIndexer(spec.sheets);
  const known = (fn: string) => fn in ARITY;
  for (const [s, rows] of raws.entries()) {
    const g = grids[s]!;
    const sh = spec.sheets[s]!;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      for (let c = 0; c < row.length; c++) {
        const lit = readLiteral(row[c]!);
        const k = r * g.cols + c;
        if (lit.formula === undefined) {
          g.vals[k] = lit.v;
          g.hints[k] = lit.hint;
          continue;
        }
        const f: Formula = { s, r, c, text: lit.formula, node: null };
        try {
          const p = parseFormula(lit.formula, { sheet: s, sheetIndex, known });
          f.node = p.node;
          arityProblems(p.node, p.problems);
          for (const m of p.problems) problems.push({ sheet: sh.title, file: sh.file, cell: cellName(r, c), message: m });
        } catch (e) {
          if (!(e instanceof FormulaError)) throw e;
          // A formula with commas that was not quoted is cut at its first comma by the CSV.
          const open = (lit.formula.match(/\(/g) ?? []).length > (lit.formula.match(/\)/g) ?? []).length;
          const hint = open && c + 1 < row.length ? ' (a formula with commas must be in double quotes in the CSV: "=SUM(A1,B1)")' : "";
          problems.push({ sheet: sh.title, file: sh.file, cell: cellName(r, c), message: e.message + hint });
        }
        g.fid[k] = formulas.length;
        g.colF[c]!.push(r);
        formulas.push(f);
      }
    }
  }

  // The formulas a formula reads, for the order.
  const depsOf = (f: Formula): number[] => {
    if (!f.node) return [];
    const out: number[] = [];
    for (const ref of refsOf(f.node)) {
      const g = grids[ref.sheet];
      if (!g) continue;
      const r2 = Math.min(ref.r2, g.rows - 1);
      const c2 = Math.min(ref.c2, g.cols - 1);
      if (ref.r1 === r2 && ref.c1 === c2) {
        const id = g.fid[ref.r1 * g.cols + ref.c1];
        if (id !== undefined && id >= 0) out.push(id);
        continue;
      }
      for (let c = ref.c1; c <= c2; c++) {
        const rows = g.colF[c]!;
        // First formula row at or after r1.
        let lo = 0;
        let hi = rows.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (rows[mid]! < ref.r1) lo = mid + 1;
          else hi = mid;
        }
        for (let k = lo; k < rows.length && rows[k]! <= r2; k++) out.push(g.fid[rows[k]! * g.cols + c]!);
      }
    }
    return out;
  };

  // Depth first, without recursion: the finishing order is the evaluation order; a formula met again while open is a cycle.
  const n = formulas.length;
  const state = new Uint8Array(n);
  const cyclic = new Uint8Array(n);
  const pos = new Int32Array(n).fill(-1);
  const order: number[] = [];
  const stack: { f: number; deps: number[]; k: number }[] = [];
  for (let start = 0; start < n; start++) {
    if (state[start]) continue;
    state[start] = 1;
    pos[start] = 0;
    stack.push({ f: start, deps: depsOf(formulas[start]!), k: 0 });
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      if (top.k < top.deps.length) {
        const g = top.deps[top.k++]!;
        if (state[g] === 0) {
          state[g] = 1;
          pos[g] = stack.length;
          stack.push({ f: g, deps: depsOf(formulas[g]!), k: 0 });
        } else if (state[g] === 1) {
          for (let k = pos[g]!; k < stack.length; k++) cyclic[stack[k]!.f] = 1;
        }
        continue;
      }
      state[top.f] = 2;
      order.push(top.f);
      stack.pop();
    }
  }

  const hint = (s: number, r: number, c: number): Hint => {
    const g = grids[s];
    return g && r < g.rows && c < g.cols ? g.hints[r * g.cols + c] : undefined;
  };
  for (const id of order) {
    const f = formulas[id]!;
    const g = grids[f.s]!;
    const k = f.r * g.cols + f.c;
    if (!f.node) {
      g.vals[k] = err("#ERROR!");
      continue;
    }
    if (cyclic[id]) {
      g.vals[k] = err("#CYCLE!");
      continue;
    }
    let v: Scalar;
    try {
      const out = evaluate(f.node, book, FUNCTIONS, general);
      v = isArea(out) ? scalar(out, book) : out;
    } catch {
      v = err("#ERROR!");
    }
    if (typeof v === "number" && !Number.isFinite(v)) v = err("#NUM!");
    g.vals[k] = v;
    if (typeof v === "number") g.hints[k] = hintOf(f.node, hint, book);
  }

  const sheets: SheetData[] = spec.sheets.map((sh, s) => {
    const g = grids[s]!;
    const cells: Cell[][] = [];
    for (let r = 0; r < g.rows; r++) {
      const row: Cell[] = [];
      for (let c = 0; c < g.cols; c++) {
        const k = r * g.cols + c;
        const v = g.vals[k]!;
        const id = g.fid[k]!;
        const h = g.hints[k];
        if (id < 0 && !isErr(v) && !h) row.push(v);
        else {
          const cell: Exclude<Cell, null | number | string | boolean> = {};
          if (isErr(v)) cell.e = v.e;
          else cell.v = v;
          if (id >= 0) cell.f = formulas[id]!.text;
          if (h) cell.t = h;
          row.push(cell);
        }
      }
      while (row.length && row[row.length - 1] === null) row.pop();
      cells.push(row);
    }
    return { ...sh, rows: g.rows, cols: g.cols, cells };
  });
  return { book: { title: spec.title, currency: spec.currency, sheets }, problems };
}

/** A sheet.json and its files as a workbook; the first problem of a formula is thrown as `sheets_formula`. */
export function readWorkbook(text: string, has: (path: string) => boolean, csvText: (file: string) => string, today: number, strict: boolean): Workbook {
  const spec = parseSpec(text, has);
  const { book, problems } = buildWorkbook(spec, csvText, today);
  if (strict && problems.length) {
    const p = problems[0]!;
    const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
    throw new PageError("sheets_formula", 400, `${p.file} ${p.cell}: ${p.message}${more}`);
  }
  return book;
}

/** A cell's value and hint, from the viewer's form. */
export function cellValue(cell: Cell | undefined): { v: Scalar; f?: string; t?: Hint } {
  if (cell === undefined || cell === null) return { v: null };
  if (typeof cell !== "object") return { v: cell };
  return { v: cell.e ? err(cell.e) : (cell.v ?? null), ...(cell.f ? { f: cell.f } : {}), ...(cell.t ? { t: cell.t } : {}) };
}

/** The pattern a cell is shown with (the last matching `formats` entry), if any. */
export function patternAt(sh: SheetSpec, r: number, c: number): string | undefined {
  let p: string | undefined;
  for (const f of sh.formats) if (r >= f.box.r1 && r <= f.box.r2 && c >= f.box.c1 && c <= f.box.c2) p = f.fmt;
  return p;
}
