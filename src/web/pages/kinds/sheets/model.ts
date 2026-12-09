/**
 * One sheet as the viewer reads it, without the DOM: what each cell shows, how it looks (formats,
 * alignment, styles, conditional rules), the rows in view (sort and filter, never the file), the
 * column and row labels, and where a comment's cell is on another version. Used by grid.ts and
 * tested on its own.
 */
import { type Box, boxName, cellName, colName } from "../../../../space/pages/kinds/sheets/a1.ts";
import { criterion } from "../../../../space/pages/kinds/sheets/formula.ts";
import { cellValue, type Color, type Look, type SheetData } from "../../../../space/pages/kinds/sheets/format.ts";
import { displayValue, general } from "../../../../space/pages/kinds/sheets/numfmt.ts";
import { type Hint, isErr, isoSerial, numberText, type Scalar, serialIso } from "../../../../space/pages/kinds/sheets/values.ts";

export type Sort = { col: number; dir: 1 | -1 };
/** A cell's look in the view: its style and rules merged; `scale` is a rule's color at strength 0–1. */
export type CellLook = Look & { scale?: { color: Color; t: number } };

const num = (s: string) => numberText(s) ?? isoSerial(s.trim());

export class SheetModel {
  readonly rows: number;
  readonly cols: number;
  /** The row naming the columns (the last header row), -1 when there is none. */
  readonly headRow: number;
  /** Rows that are records: [bodyStart, bodyEnd). */
  readonly bodyStart: number;
  readonly bodyEnd: number;
  private texts: (string | undefined)[];
  private scales = new Map<number, { min: number; max: number }>();
  /** Display row → data row. */
  order: number[] = [];
  private where = new Int32Array(0);
  sort: Sort | null = null;
  readonly filters = new Map<number, Set<string>>();

  constructor(readonly sh: SheetData, readonly currency: string) {
    this.rows = sh.rows;
    this.cols = Math.max(1, sh.cols);
    this.headRow = sh.header > 0 ? Math.min(sh.header, this.rows) - 1 : -1;
    this.bodyStart = Math.min(sh.header, this.rows);
    this.bodyEnd = Math.max(this.bodyStart, this.rows - sh.footer);
    this.texts = new Array(this.rows * this.cols);
    this.arrange();
  }

  get id(): string {
    return this.sh.id;
  }

  cell(r: number, c: number): { v: Scalar; f?: string; t?: Hint } {
    return cellValue(this.sh.cells[r]?.[c]);
  }

  pattern(r: number, c: number): string | undefined {
    let p: string | undefined;
    for (const f of this.sh.formats) if (r >= f.box.r1 && r <= f.box.r2 && c >= f.box.c1 && c <= f.box.c2) p = f.fmt;
    return p;
  }

  /** What the cell shows. */
  text(r: number, c: number): string {
    if (r < 0 || c < 0 || r >= this.rows || c >= this.cols) return "";
    const k = r * this.cols + c;
    let s = this.texts[k];
    if (s === undefined) {
      const { v, t } = this.cell(r, c);
      s = displayValue(v, this.pattern(r, c), t, this.currency);
      this.texts[k] = s;
    }
    return s;
  }

  /** What the formula bar shows: the formula, or the value as it would be typed. */
  source(r: number, c: number): string {
    const { v, f, t } = this.cell(r, c);
    if (f) return f;
    if (v === null) return "";
    if (isErr(v)) return v.e;
    if (typeof v === "number") return t === "d" ? serialIso(v) : t === "p" ? `${general(Number((v * 100).toPrecision(12)))}%` : general(v);
    if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
    return v;
  }

  align(r: number, c: number): "left" | "center" | "right" {
    let a: "left" | "center" | "right" | undefined;
    for (const x of this.sh.align) if (r >= x.box.r1 && r <= x.box.r2 && c >= x.box.c1 && c <= x.box.c2) a = x.a;
    if (a) return a;
    if (r === this.headRow) return this.numeric(c) ? "right" : "left";
    const { v } = this.cell(r, c);
    if (typeof v === "number") return "right";
    if (typeof v === "boolean" || isErr(v)) return "center";
    return "left";
  }

  private numericCols = new Map<number, boolean>();
  /** Most of the column's records are numbers (its header is then right-aligned). */
  numeric(c: number): boolean {
    let hit = this.numericCols.get(c);
    if (hit === undefined) {
      let n = 0;
      let all = 0;
      for (let r = this.bodyStart; r < Math.min(this.bodyEnd, this.bodyStart + 200); r++) {
        const { v } = this.cell(r, c);
        if (v === null) continue;
        all++;
        if (typeof v === "number") n++;
      }
      hit = all > 0 && n * 2 > all;
      this.numericCols.set(c, hit);
    }
    return hit;
  }

  look(r: number, c: number): CellLook {
    const out: CellLook = {};
    for (const s of this.sh.styles) if (r >= s.box.r1 && r <= s.box.r2 && c >= s.box.c1 && c <= s.box.c2) Object.assign(out, strip(s));
    // Rules after styles; the first rule that gives a property wins.
    const given = new Set<string>();
    this.sh.rules.forEach((rule, i) => {
      const b = rule.box;
      if (r < b.r1 || r > b.r2 || c < b.c1 || c > b.c2 || r < this.bodyStart) return;
      if (rule.scale) {
        const { v } = this.cell(r, c);
        if (typeof v !== "number" || given.has("fill")) return;
        const s = this.scaleOf(i);
        out.scale = { color: rule.scale, t: s.max > s.min ? (v - s.min) / (s.max - s.min) : 1 };
        given.add("fill");
        return;
      }
      const tested = this.cell(r, rule.col ?? c).v;
      if (!criterion(rule.if as Scalar, num)(tested)) return;
      for (const k of ["bold", "italic", "strike", "fill", "color"] as const) {
        if (rule[k] === undefined || given.has(k)) continue;
        (out as Record<string, unknown>)[k] = rule[k];
        given.add(k);
        if (k === "fill") delete out.scale;
      }
    });
    return out;
  }

  private scaleOf(i: number): { min: number; max: number } {
    let s = this.scales.get(i);
    if (!s) {
      const b = this.sh.rules[i]!.box;
      let min = Infinity;
      let max = -Infinity;
      for (let r = Math.max(b.r1, this.bodyStart); r <= Math.min(b.r2, this.rows - 1); r++) {
        for (let c = b.c1; c <= Math.min(b.c2, this.cols - 1); c++) {
          const { v } = this.cell(r, c);
          if (typeof v === "number") {
            min = Math.min(min, v);
            max = Math.max(max, v);
          }
        }
      }
      s = { min, max };
      this.scales.set(i, s);
    }
    return s;
  }

  /** The column's name from the header row ("" without one). */
  colLabel(c: number): string {
    return this.headRow >= 0 ? this.text(this.headRow, c).trim() : "";
  }

  /** A record's name: what its first column shows. */
  rowLabel(r: number): string {
    return this.text(r, 0).trim();
  }

  // ---------------------------------------------------------------- the rows in view

  /** Puts the rows in view order: heading rows, the records sorted and filtered, the footer rows. */
  arrange() {
    let body: number[] = [];
    for (let r = this.bodyStart; r < this.bodyEnd; r++) body.push(r);
    for (const [c, allowed] of this.filters) body = body.filter((r) => allowed.has(this.text(r, c)));
    if (this.sort) {
      const { col, dir } = this.sort;
      const rank = (v: Scalar) => (v === null || v === "" ? 4 : typeof v === "number" ? 0 : typeof v === "string" ? 1 : typeof v === "boolean" ? 2 : 3);
      body.sort((a, b) => {
        const x = this.cell(a, col).v;
        const y = this.cell(b, col).v;
        const ra = rank(x);
        const rb = rank(y);
        // Blanks and errors stay last either way.
        if (ra !== rb) return ra >= 3 || rb >= 3 ? ra - rb : (ra - rb) * dir;
        if (ra === 0) return ((x as number) - (y as number)) * dir || a - b;
        if (ra === 1) return (x as string).localeCompare(y as string, undefined, { numeric: true, sensitivity: "base" }) * dir || a - b;
        if (ra === 2) return (Number(x) - Number(y)) * dir || a - b;
        return a - b;
      });
    }
    const order: number[] = [];
    for (let r = 0; r < this.bodyStart; r++) order.push(r);
    order.push(...body);
    for (let r = this.bodyEnd; r < this.rows; r++) order.push(r);
    this.order = order;
    this.where = new Int32Array(this.rows).fill(-1);
    order.forEach((r, d) => (this.where[r] = d));
  }

  /** Where a data row is in view; -1 when a filter hides it. */
  displayOf(r: number): number {
    return r >= 0 && r < this.rows ? this.where[r]! : -1;
  }

  setSort(s: Sort | null) {
    this.sort = s;
    this.arrange();
  }

  /** Only rows whose cell in column c shows one of `allowed`; null clears the column's filter. */
  setFilter(c: number, allowed: Set<string> | null) {
    if (allowed) this.filters.set(c, allowed);
    else this.filters.delete(c);
    this.arrange();
  }

  clearView() {
    this.sort = null;
    this.filters.clear();
    this.arrange();
  }

  get filtered(): boolean {
    return this.filters.size > 0;
  }

  /** The texts a column's records show, with how many records show each, in sheet order. */
  distinct(c: number): { text: string; n: number }[] {
    const m = new Map<string, number>();
    for (let r = this.bodyStart; r < this.bodyEnd; r++) {
      const s = this.text(r, c);
      m.set(s, (m.get(s) ?? 0) + 1);
    }
    return [...m].map(([text, n]) => ({ text, n }));
  }

  // ---------------------------------------------------------------- selections and comments

  /** Count, sum and average of a range's numbers (as `SUM` reads them) and its non-blank cells. */
  stats(b: Box): { count: number; numbers: number; sum: number; pattern?: string; hint?: Hint } {
    let count = 0;
    let numbers = 0;
    let sum = 0;
    let pattern: string | undefined;
    let hint: Hint;
    for (let r = b.r1; r <= Math.min(b.r2, this.rows - 1); r++) {
      if (this.displayOf(r) < 0) continue;
      for (let c = b.c1; c <= Math.min(b.c2, this.cols - 1); c++) {
        const { v, t } = this.cell(r, c);
        if (v === null || v === "") continue;
        count++;
        if (typeof v === "number") {
          if (!numbers) {
            pattern = this.pattern(r, c);
            hint = t;
          }
          numbers++;
          sum += v;
        }
      }
    }
    return { count, numbers, sum, ...(pattern ? { pattern } : {}), ...(hint ? { hint } : {}) };
  }

  /** Tab-separated text of a range as it shows, rows in view order (for the clipboard). */
  tsv(b: Box): string {
    const lines: string[] = [];
    for (const r of this.order) {
      if (r < b.r1 || r > b.r2) continue;
      const row: string[] = [];
      for (let c = b.c1; c <= Math.min(b.c2, this.cols - 1); c++) row.push(this.text(r, c).replace(/[\t\r\n]+/g, " "));
      lines.push(row.join("\t"));
    }
    return lines.join("\n");
  }

  corner(r: number, c: number): Corner {
    return { r, c, col: this.colLabel(c).slice(0, 80), row: r >= this.bodyStart ? this.rowLabel(r).slice(0, 80) : "" };
  }

  /** What a comment on a cell or range keeps to find it again, and what the agent is told. */
  anchor(b: Box): { key: string; label: string; detail: string; data: AnchorData } {
    const one = b.r1 === b.r2 && b.c1 === b.c2;
    const name = boxName(b);
    const data: AnchorData = { s: this.id, n: this.rows, m: this.cols, a: this.corner(b.r1, b.c1) };
    if (!one) data.b = this.corner(b.r2, b.c2);
    const head = this.colLabel(b.c1);
    const label = one && head && b.r1 !== this.headRow ? `${name} · ${head}` : name;
    return { key: `${this.id}!${name}`, label: label.slice(0, 120), detail: this.detail(b), data };
  }

  private describeCell(r: number, c: number): string {
    const { v, f } = this.cell(r, c);
    const shown = this.text(r, c);
    const raw = this.source(r, c);
    if (f) return `${cellName(r, c)} ${f} → ${shown || "(blank)"}`;
    if (v === null) return `${cellName(r, c)} (blank)`;
    return `${cellName(r, c)} = ${JSON.stringify(shown)}${raw !== shown ? ` (${raw})` : ""}`;
  }

  /** For the agent: the address, the column and row names, the formulas and values. */
  detail(b: Box): string {
    const one = b.r1 === b.r2 && b.c1 === b.c2;
    const col = (c: number) => this.colLabel(c);
    const row = (r: number) => (r >= this.bodyStart ? this.rowLabel(r) : "");
    if (one) {
      const parts = [`cell ${cellName(b.r1, b.c1)} (CSV line ${b.r1 + 1}, field ${b.c1 + 1})`];
      if (col(b.c1) && b.r1 !== this.headRow) parts.push(`column "${col(b.c1)}"`);
      if (row(b.r1) && b.c1 !== 0) parts.push(`row "${row(b.r1)}"`);
      if (b.r1 === this.headRow) parts.push("the header row");
      return `${parts.join(", ")}: ${this.describeCell(b.r1, b.c1)}`;
    }
    const rows = b.r2 - b.r1 + 1;
    const cols = b.c2 - b.c1 + 1;
    const parts = [`range ${boxName(b)} (${rows} row${rows === 1 ? "" : "s"} × ${cols} column${cols === 1 ? "" : "s"}; CSV lines ${b.r1 + 1}–${b.r2 + 1}, fields ${b.c1 + 1}–${b.c2 + 1})`];
    const names = (a: string, z: string) => (a === z ? `"${a}"` : `"${a}" to "${z}"`);
    if (col(b.c1) || col(b.c2)) parts.push(`columns ${names(col(b.c1), col(b.c2))}`);
    if (row(b.r1) || row(b.r2)) parts.push(`rows ${names(row(b.r1), row(b.r2))}`);
    const st = this.stats(b);
    if (st.numbers) parts.push(`sum ${general(st.sum)}`);
    const cells: string[] = [];
    let len = 0;
    outer: for (let r = b.r1; r <= Math.min(b.r2, this.rows - 1); r++) {
      for (let c = b.c1; c <= Math.min(b.c2, this.cols - 1); c++) {
        const d = this.describeCell(r, c);
        if (len + d.length > 1100) {
          cells.push("…");
          break outer;
        }
        cells.push(d);
        len += d.length + 2;
      }
    }
    return `${parts.join(", ")}. Cells: ${cells.join("; ")}`;
  }

  /**
   * Where a comment's cell or range is in this version: by the column's header and the row's
   * first-column value (nearest to where it was), else at its address when the sheet kept its
   * size (cells edited in place), else nowhere (its row or column is gone).
   */
  locate(data: AnchorData): Box | null {
    const a = this.find(data.a, data);
    if (!a) return null;
    const b = data.b ? this.find(data.b, data) : a;
    if (!b) return null;
    return { r1: Math.min(a.r, b.r), c1: Math.min(a.c, b.c), r2: Math.max(a.r, b.r), c2: Math.max(a.c, b.c) };
  }

  private find(k: Corner, data: AnchorData): { r: number; c: number } | null {
    const nearest = (list: number[], to: number) => list.reduce((best, x) => (Math.abs(x - to) < Math.abs(best - to) ? x : best), list[0]!);
    let c = k.c;
    if (k.col && this.headRow >= 0) {
      const found: number[] = [];
      for (let x = 0; x < this.cols; x++) if (this.colLabel(x) === k.col) found.push(x);
      if (found.length) c = nearest(found, k.c);
      else if (this.cols !== data.m) return null;
    }
    if (c >= this.cols) return null;
    let r = k.r;
    if (k.row && k.r >= this.bodyStart) {
      const found: number[] = [];
      for (let x = this.bodyStart; x < this.rows; x++) if (this.rowLabel(x) === k.row) found.push(x);
      if (found.length) r = nearest(found, k.r);
      else if (this.rows !== data.n) return null;
    } else if (this.rows !== data.n && k.r >= this.bodyStart && !k.row) {
      // A record without a name, in a sheet that changed size: its address is the best guess.
      r = k.r;
    }
    if (r >= this.rows) return null;
    return { r, c };
  }
}

/** A corner of a commented cell or range: its address and its column and row names. */
export type Corner = { r: number; c: number; col: string; row: string };
/** An item anchor's `data`: sheet id, the sheet's size then, and the corners. */
export type AnchorData = { s: string; n: number; m: number; a: Corner; b?: Corner };

function strip(s: Look & { box: Box }): Look {
  const { box: _box, ...rest } = s;
  return rest;
}

export { colName };
