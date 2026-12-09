/**
 * The data kind's engine, pure and shared by the server (checks, `_k/` downloads) and both viewers:
 * reading a source file into typed rows, filters, what each block computes from its rows, number
 * and date formats, CSV. Dates are UTC milliseconds inside, ISO text outside.
 */
import { PageError } from "../../errors.ts";
import type { Agg, Block, Column, ColType, Dash, Filter, Interval, Source, TableColumn } from "./format.ts";
import { MAX_ROWS } from "./format.ts";

export type Value = string | number | null;
export type Row = Record<string, Value>;
/** A source read and typed: what goes to the viewers (rows as arrays, in `columns` order). */
export type Wire = { columns: Column[]; rows: Value[][] };
export type Table = { columns: Column[]; rows: Row[] };
/** What a page's view data is: the checked dash.json and every source's rows. */
export type DashData = { dash: Dash; sources: Record<string, Wire> };

// ---------------------------------------------------------------- reading sources

/** RFC 4180 CSV (or TSV): quoted fields, doubled quotes, CRLF. */
export function parseCsv(text: string, sep = ","): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === sep) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") out.push(row);
      row = [];
    } else field += c;
  }
  if (quoted) throw new Error("a quoted field is not closed");
  if (field !== "" || row.length) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") out.push(row);
  }
  return out;
}

const NUM = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
const NUM_GROUPED = /^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/;
const DATE = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?)?)?$/;

export function toNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return typeof v === "boolean" ? (v ? 1 : 0) : null;
  const s = v.trim();
  if (NUM.test(s)) return Number(s);
  if (NUM_GROUPED.test(s)) return Number(s.replace(/,/g, ""));
  return null;
}

/** A date as UTC ms: 2026, 2026-09, 2026-09-03, 2026/9/3, 2026-09-03T10:00Z; a number is taken as ms. */
export function toDate(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const m = DATE.exec(v.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, zone] = m;
  if (zone) {
    const t = Date.parse(v.trim().replace(" ", "T"));
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.UTC(Number(y), mo ? Number(mo) - 1 : 0, d ? Number(d) : 1, h ? Number(h) : 0, mi ? Number(mi) : 0, s ? Number(s) : 0);
  return Number.isFinite(t) ? t : null;
}

function inferType(values: unknown[]): ColType {
  const seen = values.filter((v) => v !== null && v !== undefined && v !== "").slice(0, 1000);
  if (!seen.length) return "string";
  if (seen.every((v) => toNumber(v) !== null)) return "number";
  if (seen.every((v) => typeof v === "string" && DATE.test(v.trim()))) return "date";
  return "string";
}

function typed(v: unknown, type: ColType): Value {
  if (v === null || v === undefined || v === "") return null;
  if (type === "number") return toNumber(v);
  if (type === "date") return toDate(v);
  return typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
}

/**
 * A source file as typed rows. Declared columns keep their type, label and format; the rest are
 * inferred. Throws `data_source_invalid` (with the file in the detail) when it is not rows, and
 * `data_unknown_column` when a declared column is not in the data.
 */
export function readSource(src: Source, text: string): Wire {
  let header: string[];
  let records: unknown[][];
  const fail = (why: string) => new PageError("data_source_invalid", 400, `${src.id} (${src.file}): ${why}`.slice(0, 300));
  if (/\.json$/i.test(src.file)) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw fail(`not JSON: ${(e as Error).message}`);
    }
    const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? ((raw as Record<string, unknown>).rows ?? (raw as Record<string, unknown>).data) : null;
    if (!Array.isArray(list)) throw fail("a JSON source is a list of objects (or { rows: [...] })");
    if (list.some((r) => !r || typeof r !== "object" || Array.isArray(r))) throw fail("every row is an object");
    const keys: string[] = [];
    for (const r of list as Record<string, unknown>[]) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
    header = keys;
    records = (list as Record<string, unknown>[]).map((r) => keys.map((k) => r[k]));
  } else {
    let cells: string[][];
    try {
      cells = parseCsv(text, /\.tsv$/i.test(src.file) ? "\t" : ",");
    } catch (e) {
      throw fail((e as Error).message);
    }
    if (!cells.length) throw fail("empty: the first line is the header");
    header = cells[0]!.map((h) => h.trim());
    if (header.some((h) => !h)) throw fail("a header cell is empty");
    const dup = header.find((h, i) => header.indexOf(h) !== i);
    if (dup) throw fail(`the column ${dup} is there twice`);
    records = cells.slice(1);
  }
  if (records.length > MAX_ROWS) throw new PageError("data_too_large", 400, `${src.id}: ${records.length} rows (at most ${MAX_ROWS})`);
  for (const c of src.columns) if (!header.includes(c.name)) throw new PageError("data_unknown_column", 400, `source ${src.id}: ${c.name} (it has ${header.join(", ").slice(0, 200)})`);
  const columns: Column[] = header.map((name, i) => src.columns.find((c) => c.name === name) ?? { name, type: inferType(records.map((r) => r[i])) });
  const rows = records.map((r) => columns.map((c, i) => typed(r[i], c.type)));
  return { columns, rows };
}

export function hydrate(w: Wire): Table {
  return { columns: w.columns, rows: w.rows.map((r) => Object.fromEntries(w.columns.map((c, i) => [c.name, r[i] ?? null]))) };
}

// ---------------------------------------------------------------- filters

export type DateRange = { from: number | null; to: number | null };
export type FilterValue = string | string[] | DateRange | null;
/** Each filter's value by id: null is "all". */
export type FilterState = Record<string, FilterValue>;

export const DAY = 86_400_000;

export function defaultFilters(dash: Dash): FilterState {
  const out: FilterState = {};
  for (const f of dash.filters) {
    const d = f.default;
    if (f.type === "date") {
      const r = (d ?? {}) as { from?: string; to?: string };
      out[f.id] = r.from || r.to ? { from: r.from ? toDate(r.from) : null, to: r.to ? toDate(r.to) : null } : null;
    } else if (f.type === "multi") out[f.id] = Array.isArray(d) ? d : null;
    else out[f.id] = typeof d === "string" && d ? d : null;
  }
  return out;
}

/**
 * Filters in a query string (a block's CSV link): `?<id>=value`, a multi filter repeats it, a
 * date range is `from..to` (either side may be empty); an empty value is "all"; absent, the default.
 */
export function filterQuery(dash: Dash, state: FilterState): URLSearchParams {
  const q = new URLSearchParams();
  const base = defaultFilters(dash);
  for (const f of dash.filters) {
    const v = state[f.id] ?? null;
    if (JSON.stringify(v) === JSON.stringify(base[f.id] ?? null)) continue;
    if (!filterActive(v)) q.append(f.id, "");
    else if (f.type === "date") {
      const r = v as DateRange;
      q.append(f.id, `${r.from === null ? "" : isoDate(r.from)}..${r.to === null ? "" : isoDate(r.to)}`);
    } else for (const x of Array.isArray(v) ? v : [v as string]) q.append(f.id, x);
  }
  return q;
}

export function applyQuery(dash: Dash, base: FilterState, q: URLSearchParams): FilterState {
  const out: FilterState = { ...base };
  for (const f of dash.filters) {
    const all = q.getAll(f.id);
    if (!all.length) continue;
    if (all.every((x) => x === "")) out[f.id] = null;
    else if (f.type === "multi") out[f.id] = all.filter((x) => x !== "");
    else if (f.type === "date") {
      const [a = "", b = ""] = all[0]!.split("..");
      out[f.id] = { from: a ? toDate(a) : null, to: b ? toDate(b) : null };
    } else out[f.id] = all[0]!;
  }
  return out;
}

/** Distinct values of a filter's column, in order (dates and numbers ascending, text alphabetical). */
export function filterOptions(f: Filter, t: Table): Value[] {
  const set = new Set<Value>();
  for (const r of t.rows) set.add(r[f.column] ?? null);
  set.delete(null);
  const list = [...set];
  return list.sort((a, b) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b))));
}

export function filterActive(v: FilterValue | undefined): boolean {
  if (v === null || v === undefined || v === "") return false;
  if (typeof v === "object" && !Array.isArray(v)) return v.from !== null || v.to !== null;
  return true;
}

/** The rows of a source that pass the filters on it. */
export function applyFilters(t: Table, sourceId: string, dash: Dash, state: FilterState): Row[] {
  const mine = dash.filters.filter((f) => f.source === sourceId && filterActive(state[f.id]));
  if (!mine.length) return t.rows;
  const types = new Map(t.columns.map((c) => [c.name, c.type]));
  const tests = mine.map((f) => {
    const v = state[f.id]!;
    if (f.type === "search") {
      const q = String(v).toLowerCase().trim();
      return (r: Row) => !q || f.columns.some((c) => String(r[c] ?? "").toLowerCase().includes(q));
    }
    if (f.type === "date") {
      const { from, to } = v as DateRange;
      return (r: Row) => {
        const x = r[f.column];
        if (typeof x !== "number") return false;
        return (from === null || x >= from) && (to === null || x < to + DAY);
      };
    }
    const want = new Set((Array.isArray(v) ? v : [v]).map(String));
    const isDate = types.get(f.column) === "date";
    return (r: Row) => {
      const x = r[f.column];
      return x !== null && x !== undefined && want.has(isDate && typeof x === "number" ? isoDate(x) : String(x));
    };
  });
  return t.rows.filter((r) => tests.every((ok) => ok(r)));
}

// ---------------------------------------------------------------- what a block computes

/** Why a block cannot be drawn: an unknown source, a column the source does not have, a missing field, a column of the wrong type. */
export type Problem = { code: "source" | "column" | "needs" | "type"; source?: string; column?: string; field?: string; want?: string };

export function problemText(p: Problem): string {
  if (p.code === "source") return `no source "${p.source}" in dash.json`;
  if (p.code === "column") return `source "${p.source}" has no column "${p.column}"`;
  if (p.code === "needs") return `this block needs "${p.field}"`;
  return `column "${p.column}" is not ${p.want}`;
}

/** What is wrong with a block against the sources' columns, or null when it can be drawn. */
export function problemOf(b: Block, _dash: Dash, columns: (source: string) => Column[] | undefined): Problem | null {
  if (b.type === "text") return null;
  const source = b.source ?? "";
  const cols = columns(source);
  if (!cols) return { code: "source", source };
  const col = (name: string) => cols.find((c) => c.name === name);
  const names = [b.x, ...b.y, ...(b.group ?? []), b.per, b.label, ...(b.columns ?? []).map((c) => c.column), ...Object.keys(b.where ?? {})];
  for (const n of names) if (n && !col(n)) return { code: "column", source, column: n };
  const sortCol = b.sort?.replace(/^-/, "");
  if (b.type === "table" && sortCol && !col(sortCol)) return { code: "column", source, column: sortCol };
  const counting = (b.agg ?? (b.y.length ? "sum" : "count")) === "count";
  if (!counting || b.type === "scatter") for (const y of b.y) if (col(y)!.type !== "number") return { code: "type", source, column: y, want: "a number" };
  if (b.per && col(b.per)!.type !== "number") return { code: "type", source, column: b.per, want: "a number" };
  if (["line", "area", "bar", "pie", "scatter"].includes(b.type) && !b.x) return { code: "needs", field: "x" };
  if (b.type === "scatter") {
    if (!b.y.length) return { code: "needs", field: "y" };
    if (col(b.x!)!.type === "string") return { code: "type", source, column: b.x, want: "a number or a date" };
  }
  if (b.interval && b.x && col(b.x)!.type !== "date") return { code: "type", source, column: b.x, want: "a date" };
  if (b.type === "stat" && b.x && col(b.x)!.type === "string") return { code: "type", source, column: b.x, want: "a number or a date" };
  return null;
}

export function aggregate(rows: Row[], y: string | undefined, agg: Agg, per?: string): number | null {
  if (agg === "count" && !per) return rows.length;
  const vals: number[] = [];
  if (y) for (const r of rows) {
    const v = r[y];
    if (typeof v === "number") vals.push(v);
  }
  let out: number | null;
  if (agg === "count") out = rows.length;
  else if (!vals.length) return null;
  else if (agg === "sum") out = vals.reduce((a, b) => a + b, 0);
  else if (agg === "avg") out = vals.reduce((a, b) => a + b, 0) / vals.length;
  else if (agg === "min") out = Math.min(...vals);
  else if (agg === "max") out = Math.max(...vals);
  else {
    const s = [...vals].sort((a, b) => a - b);
    const m = s.length >> 1;
    out = s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
  }
  if (per) {
    let d = 0;
    for (const r of rows) if (typeof r[per] === "number") d += r[per] as number;
    return d ? out / d : null;
  }
  return out;
}

/** The start of a date's period (UTC; weeks start on Monday). */
export function bucket(ms: number, interval: Interval | undefined): number {
  if (!interval) return ms;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  if (interval === "year") return Date.UTC(y, 0, 1);
  if (interval === "quarter") return Date.UTC(y, m - (m % 3), 1);
  if (interval === "month") return Date.UTC(y, m, 1);
  const day = Date.UTC(y, m, d.getUTCDate());
  if (interval === "day") return day;
  return day - ((d.getUTCDay() + 6) % 7) * DAY;
}

export type Series = { key: string; name: string; values: (number | null)[] };
/** A chart's numbers: one value per x for each series (line, area, bar, pie, a stat over time). */
export type Grid = { kind: "grid"; xCol: Column; xs: Value[]; series: Series[]; y: Column | null; agg: Agg };
export type Point = { x: number; y: number; group: string; label: string };
export type Points = { kind: "points"; xCol: Column; yCol: Column; points: Point[]; groups: string[] };
/** A stat: its last period's value, the one before, every period, and the finer line under it (by each x, without the interval). */
export type Stat = { kind: "stat"; value: number | null; prev: number | null; xs: Value[]; values: (number | null)[]; spark: (number | null)[]; y: Column | null; agg: Agg; xCol?: Column };
export type TableCol = { key: string; label: string; type: ColType; format?: string; unit?: string; bar?: boolean };
export type TableOut = { kind: "table"; columns: TableCol[]; rows: Value[][]; totals: Value[] | null; count: number };
export type Computed = Grid | Points | Stat | TableOut;

const colLabel = (c: Column) => c.label ?? c.name;
const key = (v: Value) => (v === null ? "" : String(v));
export const OTHER = "\u0000other";

/** The text of a row's group columns (dates as ISO). */
function groupKey(r: Row, group: string[], cols: Map<string, Column>): string {
  return group.map((g) => {
    const v = r[g] ?? null;
    return cols.get(g)?.type === "date" && typeof v === "number" ? isoDate(v) : key(v);
  }).join(" · ");
}

function cmpValues(a: Value, b: Value): number {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

function grid(b: Block, t: Table, rows: Row[], opts: { other: boolean }): Grid {
  const cols = new Map(t.columns.map((c) => [c.name, c]));
  const xCol = cols.get(b.x!)!;
  const agg = b.agg ?? (b.y.length ? "sum" : "count");
  const xv = (r: Row): Value => {
    const v = r[xCol.name] ?? null;
    return xCol.type === "date" && typeof v === "number" ? bucket(v, b.interval) : v;
  };
  // Series: one per y column, or per group value (times each y when there are several).
  const groupOf = (r: Row) => groupKey(r, b.group ?? [], cols);
  const ys = b.y.length ? b.y : [undefined];
  const seriesKeys: { key: string; name: string; y: string | undefined; group: string | null }[] = [];
  const seenSeries = new Set<string>();
  const cells = new Map<string, Row[]>();
  const xsOrder: Value[] = [];
  const xSeen = new Map<string, Value>();
  for (const r of rows) {
    const x = xv(r);
    if (x === null) continue;
    const xk = key(x);
    if (!xSeen.has(xk)) {
      xSeen.set(xk, x);
      xsOrder.push(x);
    }
    const g = b.group?.length ? groupOf(r) : null;
    for (const y of ys) {
      const sk = g === null ? (y ?? "count") : ys.length > 1 ? `${g} · ${y}` : g;
      if (!seenSeries.has(sk)) {
        seenSeries.add(sk);
        const name = g === null ? (y ? colLabel(cols.get(y)!) : "count") : ys.length > 1 ? `${g} · ${colLabel(cols.get(y!)!)}` : g || "—";
        seriesKeys.push({ key: sk, name, y, group: g });
      }
      const ck = `${xk}\u0001${sk}`;
      const list = cells.get(ck);
      if (list) list.push(r);
      else cells.set(ck, [r]);
    }
  }
  if (b.group?.length) seriesKeys.sort((a, c) => a.key.localeCompare(c.key, undefined, { numeric: true }));
  let xs = xsOrder;
  const values = (x: Value) => seriesKeys.map((s) => {
    const list = cells.get(`${key(x)}\u0001${s.key}`);
    return list ? aggregate(list, s.y, agg, b.per) : null;
  });
  let table = new Map(xs.map((x) => [key(x), values(x)]));
  const total = (x: Value) => (table.get(key(x)) ?? []).reduce<number>((a, v) => a + (v ?? 0), 0);
  const sort = b.sort ?? (xCol.type === "string" && (b.type === "bar" || b.type === "pie") ? "-y" : xCol.type === "string" ? "none" : "x");
  if (sort === "x" || sort === "-x") xs = [...xs].sort((a, c) => cmpValues(a, c) * (sort === "x" ? 1 : -1));
  else if (sort === "y" || sort === "-y") xs = [...xs].sort((a, c) => (total(a) - total(c)) * (sort === "y" ? 1 : -1));
  if (b.limit && xs.length > b.limit) {
    const kept = xs.slice(0, b.limit);
    if (opts.other && (agg === "sum" || agg === "count") && !b.per) {
      const rest = xs.slice(b.limit);
      const sums = seriesKeys.map((_, i) => rest.reduce<number>((a, x) => a + (table.get(key(x))![i] ?? 0), 0));
      table = new Map(table);
      table.set(OTHER, sums);
      kept.push(OTHER);
    }
    xs = kept;
  }
  return {
    kind: "grid",
    xCol,
    xs,
    series: seriesKeys.map((s, i) => ({ key: s.key, name: s.name, values: xs.map((x) => table.get(key(x))?.[i] ?? null) })),
    y: b.y[0] ? cols.get(b.y[0])! : null,
    agg,
  };
}

function stat(b: Block, t: Table, rows: Row[]): Stat {
  const cols = new Map(t.columns.map((c) => [c.name, c]));
  const agg = b.agg ?? (b.y.length ? "sum" : "count");
  const y = b.y[0] ? cols.get(b.y[0])! : null;
  if (!b.x) return { kind: "stat", value: aggregate(rows, y?.name, agg, b.per), prev: null, xs: [], values: [], spark: [], y, agg };
  const line = { ...b, y: b.y.slice(0, 1), group: undefined, sort: "x", limit: undefined, type: "line" as const };
  const g = grid(line, t, rows, { other: false });
  const values = g.series[0]?.values ?? [];
  const spark = b.interval ? (grid({ ...line, interval: undefined }, t, rows, { other: false }).series[0]?.values ?? []) : values;
  return { kind: "stat", value: values.at(-1) ?? null, prev: values.length > 1 ? (values.at(-2) ?? null) : null, xs: g.xs, values, spark, y, agg, xCol: g.xCol };
}

function points(b: Block, t: Table, rows: Row[]): Points {
  const cols = new Map(t.columns.map((c) => [c.name, c]));
  const xCol = cols.get(b.x!)!;
  const yCol = cols.get(b.y[0]!)!;
  const out: Point[] = [];
  const groups: string[] = [];
  for (const r of rows) {
    const x = r[xCol.name];
    const y = r[yCol.name];
    if (typeof x !== "number" || typeof y !== "number") continue;
    const group = groupKey(r, b.group ?? [], cols);
    if (!groups.includes(group)) groups.push(group);
    out.push({ x, y, group, label: b.label ? key(r[b.label] ?? null) : "" });
  }
  groups.sort((a, c) => a.localeCompare(c, undefined, { numeric: true }));
  return { kind: "points", xCol, yCol, points: b.limit ? out.slice(0, b.limit) : out, groups };
}

function table(b: Block, t: Table, rows: Row[]): TableOut {
  const cols = new Map(t.columns.map((c) => [c.name, c]));
  const group = b.group ?? [];
  const spec: TableColumn[] = b.columns ?? [...group.map((g) => ({ column: g })), ...(group.length ? b.y : t.columns.map((c) => c.name)).filter((c) => !group.includes(c)).map((c) => ({ column: c }))];
  const columns: TableCol[] = spec.map((s) => {
    const c = cols.get(s.column)!;
    const isGroupCount = group.length > 0 && !group.includes(s.column) && (s.agg ?? b.agg) === "count";
    const tc: TableCol = { key: s.column, label: s.label ?? colLabel(c), type: isGroupCount ? "number" : c.type };
    const format = s.format ?? c.format;
    if (format) tc.format = format;
    if (c.unit) tc.unit = c.unit;
    if (s.bar) tc.bar = true;
    return tc;
  });
  const aggOf = (s: { column: string; agg?: Agg }) => s.agg ?? b.agg ?? (cols.get(s.column)!.type === "number" ? "sum" : "count");
  let out: Value[][];
  if (group.length) {
    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      const k = group.map((g) => key(r[g] ?? null)).join("\u0001");
      const list = groups.get(k);
      if (list) list.push(r);
      else groups.set(k, [r]);
    }
    out = [...groups.values()].map((list) => spec.map((s) => (group.includes(s.column) ? (list[0]![s.column] ?? null) : aggregate(list, s.column, aggOf(s), b.per))));
  } else out = rows.map((r) => spec.map((s) => r[s.column] ?? null));
  const sortKey = b.sort?.replace(/^-/, "");
  const at = sortKey ? spec.findIndex((s) => s.column === sortKey) : -1;
  if (at >= 0) {
    const dir = b.sort!.startsWith("-") ? -1 : 1;
    out.sort((a, c) => cmpValues(a[at] ?? null, c[at] ?? null) * dir);
  }
  const count = out.length;
  if (b.limit) out = out.slice(0, b.limit);
  let totals: Value[] | null = null;
  if (b.totals) {
    totals = spec.map((s) => {
      if (group.includes(s.column) || s.total === false) return null;
      if (cols.get(s.column)!.type !== "number" && !group.length) return null;
      if (!group.length) return aggregate(rows, s.column, s.agg ?? "sum");
      return aggregate(rows, s.column, aggOf(s), b.per);
    });
  }
  return { kind: "table", columns, rows: out, totals, count };
}

/** The rows a block draws from: its source, filtered by the page's filters and the block's own `where`. */
export function blockRows(b: Block, dash: Dash, t: Table, state: FilterState): Row[] {
  let rows = applyFilters(t, b.source!, dash, state);
  if (b.where) {
    const types = new Map(t.columns.map((c) => [c.name, c.type]));
    for (const [col, want] of Object.entries(b.where)) {
      const set = new Set(want);
      const isDate = types.get(col) === "date";
      rows = rows.filter((r) => {
        const v = r[col];
        return v !== null && v !== undefined && set.has(isDate && typeof v === "number" ? isoDate(v) : String(v));
      });
    }
  }
  return rows;
}

/** What a block shows, from its rows (call problemOf first). */
export function compute(b: Block, t: Table, rows: Row[]): Computed {
  if (b.type === "stat") return stat(b, t, rows);
  if (b.type === "scatter") return points(b, t, rows);
  if (b.type === "table") return table(b, t, rows);
  return grid(b, t, rows, { other: b.type === "pie" });
}

// ---------------------------------------------------------------- the rows behind a block

export type DataView = { header: string[]; types: ColType[]; formats: (string | undefined)[]; rows: Value[][]; interval?: Interval };

/** A block's computed numbers as a table: what "show data" shows and the block's CSV. */
export function dataView(b: Block, c: Computed, otherLabel = "Other"): DataView {
  if (c.kind === "grid") {
    const fmt = b.format ?? c.y?.format;
    return {
      header: [colLabel(c.xCol), ...c.series.map((s) => s.name)],
      types: [c.xCol.type, ...c.series.map(() => "number" as const)],
      formats: [undefined, ...c.series.map(() => fmt)],
      rows: c.xs.map((x, i) => [x === OTHER ? otherLabel : x, ...c.series.map((s) => s.values[i] ?? null)]),
      ...(b.interval ? { interval: b.interval } : {}),
    };
  }
  if (c.kind === "stat") {
    const name = c.y ? colLabel(c.y) : "count";
    const fmt = b.format ?? c.y?.format;
    if (!c.xCol) return { header: [name], types: ["number"], formats: [fmt], rows: [[c.value]] };
    return { header: [colLabel(c.xCol), name], types: [c.xCol.type, "number"], formats: [undefined, fmt], rows: c.xs.map((x, i) => [x, c.values[i] ?? null]), ...(b.interval ? { interval: b.interval } : {}) };
  }
  if (c.kind === "points") {
    const lead = b.label ? [b.label] : [];
    const grp = b.group?.length ? [b.group.join(" · ")] : [];
    return {
      header: [...lead, ...grp, colLabel(c.xCol), colLabel(c.yCol)],
      types: [...lead.map(() => "string" as const), ...grp.map(() => "string" as const), c.xCol.type, c.yCol.type],
      formats: [...lead.map(() => undefined), ...grp.map(() => undefined), c.xCol.format, c.yCol.format],
      rows: c.points.map((p) => [...(b.label ? [p.label] : []), ...(grp.length ? [p.group] : []), p.x, p.y]),
    };
  }
  return { header: c.columns.map((x) => x.label), types: c.columns.map((x) => x.type), formats: c.columns.map((x) => x.format), rows: c.rows };
}

export function isoDate(ms: number, interval?: Interval): string {
  const s = new Date(ms).toISOString();
  if (interval === "year") return s.slice(0, 4);
  if (interval === "month") return s.slice(0, 7);
  if (interval === "quarter") return `${s.slice(0, 4)}-Q${Math.floor(new Date(ms).getUTCMonth() / 3) + 1}`;
  return s.endsWith("T00:00:00.000Z") ? s.slice(0, 10) : s.replace(".000Z", "Z");
}

const csvCell = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toCsv(v: DataView): string {
  const cell = (x: Value, i: number) => (x === null ? "" : typeof x === "number" && v.types[i] === "date" ? isoDate(x, v.interval) : String(x));
  return [v.header.map(csvCell).join(","), ...v.rows.map((r) => r.map((x, i) => csvCell(cell(x, i))).join(","))].join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------- formats

export type Lang = "zh" | "en";
const locale = (lang: Lang) => (lang === "zh" ? "zh-CN" : "en-US");

/**
 * A number in a block's format: `number` (`number:2` for fixed decimals), `integer`, `percent`
 * (a fraction: 0.12 is 12%; `percent:1`), `compact` (12.3K), `currency:USD` (`currency:CNY:0`).
 * Without one: as many decimals as the size needs. `unit` follows the number.
 */
export function formatNumber(v: number | null, format: string | undefined, lang: Lang, unit?: string, compactAuto = false): string {
  if (v === null || !Number.isFinite(v)) return "—";
  const [kind = "", a, b] = (format ?? "").split(":");
  const digits = (s: string | undefined) => (s !== undefined && /^\d$/.test(s) ? Number(s) : undefined);
  let o: Intl.NumberFormatOptions;
  const abs = Math.abs(v);
  const auto = abs === 0 || abs >= 100 ? 0 : abs >= 10 ? 1 : abs >= 1 ? 2 : 3;
  if (kind === "percent") {
    const d = digits(a) ?? (Math.abs(v * 100) >= 10 ? 0 : 1);
    o = { style: "percent", minimumFractionDigits: d, maximumFractionDigits: d };
  } else if (kind === "currency" && a && /^[A-Za-z]{3}$/.test(a)) {
    const d = digits(b);
    o = { style: "currency", currency: a.toUpperCase(), ...(d !== undefined ? { minimumFractionDigits: d, maximumFractionDigits: d } : abs >= 1000 ? { maximumFractionDigits: 0 } : {}) };
    if (compactAuto && abs >= 10_000) o = { ...o, notation: "compact", maximumFractionDigits: 1, minimumFractionDigits: 0 };
    else if (compactAuto && Number.isInteger(v)) o = { ...o, minimumFractionDigits: 0, maximumFractionDigits: 0 };
  } else if (kind === "integer") o = { maximumFractionDigits: 0 };
  else if (kind === "compact" || (compactAuto && abs >= 10_000 && kind !== "number")) o = { notation: "compact", maximumFractionDigits: abs >= 1e3 && abs < 1e4 ? 1 : 1 };
  else {
    const d = digits(a);
    o = d !== undefined ? { minimumFractionDigits: d, maximumFractionDigits: d } : { maximumFractionDigits: auto };
  }
  let s: string;
  try {
    s = new Intl.NumberFormat(locale(lang), o).format(v);
  } catch {
    s = String(v);
  }
  return unit ? `${s} ${unit}` : s;
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();
function dtf(lang: Lang, o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = `${lang}${JSON.stringify(o)}`;
  let f = dateFormats.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat(locale(lang), { ...o, timeZone: "UTC" });
    dateFormats.set(k, f);
  }
  return f;
}

/** A date for people, as precise as its period: "Sep 2026", "Q3 2026", "Sep 3, 2026". */
export function formatDate(ms: number | null, interval: Interval | undefined, lang: Lang): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  if (interval === "year") return String(d.getUTCFullYear());
  if (interval === "quarter") return lang === "zh" ? `${d.getUTCFullYear()} 年第 ${Math.floor(d.getUTCMonth() / 3) + 1} 季度` : `Q${Math.floor(d.getUTCMonth() / 3) + 1} ${d.getUTCFullYear()}`;
  if (interval === "month") return dtf(lang, { year: "numeric", month: "short" }).format(d);
  const hasTime = ms % DAY !== 0;
  return dtf(lang, { year: "numeric", month: "short", day: "numeric", ...(hasTime && !interval ? { hour: "2-digit", minute: "2-digit" } : {}) }).format(d);
}

/** Any value of a column for people. */
export function formatValue(v: Value, type: ColType, format: string | undefined, lang: Lang, interval?: Interval, unit?: string): string {
  if (v === null) return "—";
  if (type === "date" && typeof v === "number") return formatDate(v, interval, lang);
  if (type === "number" && typeof v === "number") return formatNumber(v, format, lang, unit);
  return String(v);
}

// ---------------------------------------------------------------- the page's data

/** Reads every source of a checked dash.json; throws the source's PageError. */
export async function loadData(dash: Dash, readFile: (p: string) => Promise<Uint8Array | null>): Promise<DashData> {
  const sources: Record<string, Wire> = {};
  let rows = 0;
  for (const s of dash.sources) {
    const bytes = await readFile(s.file);
    if (!bytes) throw new PageError("data_source_missing", 400, `${s.id}: ${s.file}`);
    const w = readSource(s, new TextDecoder().decode(bytes));
    rows += w.rows.length;
    if (rows > MAX_ROWS) throw new PageError("data_too_large", 400, `more than ${MAX_ROWS} rows across sources`);
    sources[s.id] = w;
  }
  return { dash, sources };
}

/** Every block that cannot be drawn and why (the page's `_k/check`). */
export function checkBlocks(d: DashData): { id: string; title: string; problem: string }[] {
  const out: { id: string; title: string; problem: string }[] = [];
  for (const b of d.dash.blocks) {
    const p = problemOf(b, d.dash, (s) => d.sources[s]?.columns);
    if (p) out.push({ id: b.id, title: b.title, problem: problemText(p) });
  }
  return out;
}
