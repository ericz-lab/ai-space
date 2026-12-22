/**
 * Data pages (dashboards and data reports): a page whose root has `dash.json` is drawn from data
 * files in the folder. The marker is declarative: the agent writes the data and what to show, the
 * viewer computes every number and chart from the rows (engine.ts) and draws them (src/web/pages/kinds/data).
 *
 * ```json
 * {
 *   "title": "Q3 sales", "description": "...", "asOf": "2026-09-30",
 *   "sources": [{ "id": "sales", "title": "Weekly sales", "file": "data/sales.csv",
 *                 "note": "Export from the shop system", "link": "https://...", "updated": "2026-10-01",
 *                 "columns": { "week": "date", "revenue": { "type": "number", "label": "Revenue", "format": "currency:USD" } } }],
 *   "filters": [{ "id": "channel", "source": "sales", "column": "channel", "type": "multi" }],
 *   "blocks": [{ "id": "rev", "type": "stat", "title": "Revenue", "source": "sales", "y": "revenue", "x": "week", "interval": "month" }]
 * }
 * ```
 *
 * Checked at publish (codes `data_*`): the JSON, ids, sources and their files, filters. What a
 * block names inside a source (its columns) is not: a block that cannot be drawn says why in its
 * own place and the rest of the page works (`problems` in engine.ts, `_k/check` on the page).
 * Pure: the server checks with it and both viewers read with it.
 */
import { PageError } from "../../errors.ts";

export const DASH_FILE = "dash.json";
/** Bytes of all source files together, and rows across sources, a page may carry. */
export const MAX_SOURCE_BYTES = 8_000_000;
export const MAX_ROWS = 60_000;
export const MAX_BLOCKS = 80;
export const MAX_SOURCES = 20;
export const MAX_FILTERS = 12;

export type ColType = "string" | "number" | "date";
export type Column = { name: string; type: ColType; label?: string; format?: string; unit?: string };
export type Source = { id: string; title: string; file: string; note?: string; link?: string; updated?: string; columns: Column[] };
export type FilterType = "select" | "multi" | "date" | "search";
export type Filter = { id: string; label: string; source: string; column: string; columns: string[]; type: FilterType; default?: string | string[] | { from?: string; to?: string } };
export type Agg = "sum" | "avg" | "count" | "min" | "max" | "median";
export type Interval = "day" | "week" | "month" | "quarter" | "year";
export const BLOCK_TYPES = ["stat", "line", "area", "bar", "pie", "scatter", "table", "text"] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];
export type TableColumn = { column: string; label?: string; format?: string; agg?: Agg; bar?: boolean; /** false: nothing in the totals row (a price, a rate). */ total?: boolean };
export type Block = {
  id: string;
  type: BlockType;
  title: string;
  /** Columns of the 12-column grid it takes (on a wide screen). */
  span: number;
  note?: string;
  source?: string;
  x?: string;
  y: string[];
  group?: string[];
  agg?: Agg;
  /** Divide the aggregated y by the sum of this column (revenue per order). */
  per?: string;
  interval?: Interval;
  sort?: string;
  limit?: number;
  where?: Record<string, string[]>;
  stacked?: boolean;
  horizontal?: boolean;
  donut?: boolean;
  format?: string;
  unit?: string;
  height?: number;
  target?: number;
  good?: "up" | "down";
  label?: string;
  columns?: TableColumn[];
  totals?: boolean;
  text?: string;
};
export type Dash = { title: string; description?: string; asOf?: string; sources: Source[]; filters: Filter[]; blocks: Block[] };

const ID = /^[A-Za-z0-9_-]{1,40}$/;
const AGGS: Agg[] = ["sum", "avg", "count", "min", "max", "median"];
const INTERVALS: Interval[] = ["day", "week", "month", "quarter", "year"];
const FILTERS: FilterType[] = ["select", "multi", "date", "search"];
const TYPES: ColType[] = ["string", "number", "date"];

const bad = (detail: string) => new PageError("data_invalid", 400, detail.slice(0, 300));
const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const names = (v: unknown, what: string): string[] => {
  if (v === undefined) return [];
  const list = Array.isArray(v) ? v : [v];
  if (!list.length || list.length > 12 || list.some((s) => typeof s !== "string" || !s.trim())) throw bad(`${what}: a column name or a list of them`);
  return (list as string[]).map((s) => s.trim());
};

/** A file of the folder as a clean relative path; CSV, TSV or JSON. */
function sourceFile(v: unknown, id: string): string {
  if (typeof v !== "string" || !v.trim()) throw bad(`source ${id}: file`);
  const parts = v.trim().replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length || parts.some((s) => s === "..")) throw bad(`source ${id}: file ${v}`);
  const path = parts.join("/");
  if (!/\.(csv|tsv|json)$/i.test(path)) throw bad(`source ${id}: ${path} is not a .csv, .tsv or .json file`);
  return path;
}

function column(name: string, v: unknown): Column {
  if (typeof v === "string") {
    if (!TYPES.includes(v as ColType)) throw bad(`column ${name}: type ${v} (string, number or date)`);
    return { name, type: v as ColType };
  }
  const o = obj(v);
  const type = (o.type ?? "string") as ColType;
  if (!TYPES.includes(type)) throw bad(`column ${name}: type ${String(o.type)} (string, number or date)`);
  const c: Column = { name, type };
  const label = str(o.label, 80);
  if (label) c.label = label;
  const format = str(o.format, 40);
  if (format) c.format = format;
  const unit = str(o.unit, 20);
  if (unit) c.unit = unit;
  return c;
}

function unique(seen: Set<string>, id: string, what: string) {
  if (seen.has(id)) throw new PageError("data_duplicate_id", 400, `${what} ${id}`);
  seen.add(id);
}

/** Reads and checks `dash.json`; `has` says whether the page has a file. Columns of sources are as declared (completed when the files are read). */
export function parseDash(text: string, has: (path: string) => boolean): Dash {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("not an object");
  const r = raw as Record<string, unknown>;

  if (!Array.isArray(r.sources)) throw bad("sources: a list (it may be empty for a page of text only)");
  if (r.sources.length > MAX_SOURCES) throw bad(`sources: at most ${MAX_SOURCES}`);
  const sources: Source[] = [];
  const sourceIds = new Set<string>();
  for (const [i, s] of (r.sources as unknown[]).entries()) {
    const o = obj(s);
    const id = typeof o.id === "string" ? o.id : "";
    if (!ID.test(id)) throw bad(`source ${i + 1}: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 40)`);
    unique(sourceIds, id, "source");
    const file = sourceFile(o.file, id);
    if (!has(file)) throw new PageError("data_source_missing", 400, `${id}: ${file}`);
    const src: Source = { id, title: str(o.title, 120) ?? id, file, columns: [] };
    const note = str(o.note, 1000);
    if (note) src.note = note;
    const link = str(o.link, 500);
    if (link) {
      if (!/^https?:\/\//i.test(link)) throw bad(`source ${id}: link must start with http:// or https://`);
      src.link = link;
    }
    const updated = str(o.updated, 40);
    if (updated) src.updated = updated;
    if (o.columns !== undefined) {
      const cols = obj(o.columns);
      if (Array.isArray(o.columns) || typeof o.columns !== "object") throw bad(`source ${id}: columns is an object of name: type`);
      for (const [name, v] of Object.entries(cols)) src.columns.push(column(name, v));
    }
    sources.push(src);
  }

  const filters: Filter[] = [];
  if (r.filters !== undefined) {
    if (!Array.isArray(r.filters) || r.filters.length > MAX_FILTERS) throw bad(`filters: a list of at most ${MAX_FILTERS}`);
    const ids = new Set<string>();
    for (const [i, f] of (r.filters as unknown[]).entries()) {
      const o = obj(f);
      const cols = names(o.column, `filter ${i + 1}: column`);
      if (!cols.length) throw bad(`filter ${i + 1}: column`);
      const id = typeof o.id === "string" ? o.id : cols[0]!;
      if (!ID.test(id)) throw bad(`filter ${i + 1}: id ${JSON.stringify(id)}`);
      unique(ids, id, "filter");
      const source = typeof o.source === "string" ? o.source : sources.length === 1 ? sources[0]!.id : "";
      if (!sourceIds.has(source)) throw new PageError("data_unknown_source", 400, `filter ${id}: ${source || "(no source)"}`);
      const type = (o.type ?? "select") as FilterType;
      if (!FILTERS.includes(type)) throw bad(`filter ${id}: type ${String(o.type)} (select, multi, date or search)`);
      if (type !== "search" && cols.length > 1) throw bad(`filter ${id}: only a search filter takes several columns`);
      const filter: Filter = { id, label: str(o.label, 80) ?? "", source, column: cols[0]!, columns: cols, type };
      if (o.default !== undefined) {
        const d = o.default;
        if (type === "date") {
          const dd = obj(d);
          filter.default = { ...(str(dd.from, 40) ? { from: str(dd.from, 40) } : {}), ...(str(dd.to, 40) ? { to: str(dd.to, 40) } : {}) };
        } else if (type === "multi") filter.default = names(d, `filter ${id}: default`);
        else if (typeof d === "string") filter.default = d;
        else throw bad(`filter ${id}: default`);
      }
      filters.push(filter);
    }
  }

  if (!Array.isArray(r.blocks) || !r.blocks.length) throw bad("blocks: a list of at least one block");
  if (r.blocks.length > MAX_BLOCKS) throw bad(`blocks: at most ${MAX_BLOCKS}`);
  const blocks: Block[] = [];
  const blockIds = new Set<string>();
  for (const [i, b] of (r.blocks as unknown[]).entries()) {
    const o = obj(b);
    const id = typeof o.id === "string" ? o.id : "";
    if (!ID.test(id)) throw bad(`block ${i + 1}: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 40)`);
    unique(blockIds, id, "block");
    const type = o.type as BlockType;
    if (!BLOCK_TYPES.includes(type)) throw new PageError("data_unknown_block", 400, `${id}: ${String(o.type)} (${BLOCK_TYPES.join(", ")})`);
    const defSpan = type === "stat" ? 3 : type === "text" || type === "table" ? 12 : 6;
    const span = o.span === undefined ? defSpan : Number(o.span);
    if (!Number.isInteger(span) || span < 1 || span > 12) throw bad(`block ${id}: span is 1 to 12`);
    const block: Block = { id, type, title: str(o.title, 160) ?? "", span, y: [] };
    const note = str(o.note, 500);
    if (note) block.note = note;
    if (type === "text") {
      if (typeof o.text !== "string") throw bad(`block ${id}: a text block needs text`);
      block.text = o.text.slice(0, 20_000);
      blocks.push(block);
      continue;
    }
    const source = typeof o.source === "string" ? o.source : sources.length === 1 ? sources[0]!.id : "";
    block.source = source;
    if (o.x !== undefined) block.x = names(o.x, `block ${id}: x`)[0];
    block.y = names(o.y, `block ${id}: y`);
    if (o.group !== undefined) block.group = names(o.group, `block ${id}: group`);
    if (o.agg !== undefined) {
      if (!AGGS.includes(o.agg as Agg)) throw bad(`block ${id}: agg ${String(o.agg)} (${AGGS.join(", ")})`);
      block.agg = o.agg as Agg;
    }
    if (o.per !== undefined) block.per = names(o.per, `block ${id}: per`)[0];
    if (o.interval !== undefined) {
      if (!INTERVALS.includes(o.interval as Interval)) throw bad(`block ${id}: interval ${String(o.interval)} (${INTERVALS.join(", ")})`);
      block.interval = o.interval as Interval;
    }
    const sort = str(o.sort, 80);
    if (sort) block.sort = sort;
    if (o.limit !== undefined) {
      const n = Number(o.limit);
      if (!Number.isInteger(n) || n < 1 || n > 10_000) throw bad(`block ${id}: limit is 1 to 10000`);
      block.limit = n;
    }
    if (o.where !== undefined) {
      const w: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(obj(o.where))) w[k] = (Array.isArray(v) ? v : [v]).map((x) => String(x));
      block.where = w;
    }
    for (const flag of ["stacked", "horizontal", "donut", "totals"] as const) if (o[flag] !== undefined) block[flag] = o[flag] === true;
    const format = str(o.format, 40);
    if (format) block.format = format;
    const unit = str(o.unit, 20);
    if (unit) block.unit = unit;
    if (o.height !== undefined) {
      const h = Number(o.height);
      if (!Number.isFinite(h) || h < 120 || h > 900) throw bad(`block ${id}: height is 120 to 900`);
      block.height = Math.round(h);
    }
    if (o.target !== undefined) {
      if (typeof o.target !== "number" || !Number.isFinite(o.target)) throw bad(`block ${id}: target is a number`);
      block.target = o.target;
    }
    if (o.good !== undefined) {
      if (o.good !== "up" && o.good !== "down") throw bad(`block ${id}: good is "up" or "down"`);
      block.good = o.good;
    }
    if (o.label !== undefined) block.label = names(o.label, `block ${id}: label`)[0];
    if (o.columns !== undefined) {
      if (!Array.isArray(o.columns) || !o.columns.length || o.columns.length > 40) throw bad(`block ${id}: columns is a list of 1 to 40`);
      block.columns = (o.columns as unknown[]).map((c) => {
        if (typeof c === "string") return { column: c };
        const co = obj(c);
        const name = str(co.column, 120);
        if (!name) throw bad(`block ${id}: a table column needs column`);
        const tc: TableColumn = { column: name };
        const label = str(co.label, 80);
        if (label) tc.label = label;
        const f = str(co.format, 40);
        if (f) tc.format = f;
        if (co.agg !== undefined) {
          if (!AGGS.includes(co.agg as Agg)) throw bad(`block ${id}: column ${name}: agg ${String(co.agg)}`);
          tc.agg = co.agg as Agg;
        }
        if (co.bar === true) tc.bar = true;
        if (co.total === false) tc.total = false;
        return tc;
      });
    }
    blocks.push(block);
  }
  const dash: Dash = { title: str(r.title, 200) ?? "", sources, filters, blocks };
  const description = str(r.description, 2000);
  if (description) dash.description = description;
  const asOf = str(r.asOf, 40);
  if (asOf) dash.asOf = asOf;
  return dash;
}
