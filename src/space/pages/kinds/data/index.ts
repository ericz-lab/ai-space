/**
 * Data pages: dash.json at the root declares sources (CSV, TSV or JSON files of the folder),
 * filters and blocks; the viewer computes and draws every block from the rows (format.ts, engine.ts,
 * src/web/pages/kinds/data). Under `_k/`: `source/<id>` (the file as published), `block/<id>.csv` (a block's
 * computed numbers, with the filters given in the query) and `check` (blocks that cannot be drawn).
 */
import type { Kind, Warning } from "../types.ts";
import { applyQuery, blockRows, checkBlocks, compute, dataView, defaultFilters, hydrate, loadData, problemOf, problemText, readSource, toCsv, type DashData } from "./engine.ts";
import { DASH_FILE, MAX_SOURCE_BYTES, parseDash } from "./format.ts";
import { PageError } from "../../errors.ts";

const cache = new Map<string, DashData>();

/** dash.json and its sources read, cached by the files' content. */
async function read(files: Record<string, { sha: string }>, readFile: (p: string) => Promise<Uint8Array | null>): Promise<DashData | null> {
  const entry = files[DASH_FILE];
  if (!entry) return null;
  const bytes = await readFile(DASH_FILE);
  if (!bytes) return null;
  const dash = parseDash(new TextDecoder().decode(bytes), (p) => p in files);
  const k = [entry.sha, ...dash.sources.map((s) => files[s.file]?.sha ?? "")].join(":");
  const hit = cache.get(k);
  if (hit) return hit;
  const data = await loadData(dash, readFile);
  if (cache.size > 50) cache.clear();
  cache.set(k, data);
  return data;
}

const safeName = (s: string) => s.replace(/[^\w.-]+/g, "_").slice(0, 80) || "data";

export const data: Kind = {
  id: "data",
  name: "data dashboard",
  marker: DASH_FILE,
  precedence: 50,
  rootFiles: "dash.json and the data files it names",
  partNoun: "dashboard",
  errors: {
    data_invalid: "dash.json is not valid",
    data_source_missing: "a source in dash.json names a file the page does not have",
    data_source_invalid: "a source file cannot be read as rows (CSV with a header line, or a JSON list of objects)",
    data_unknown_source: "a filter in dash.json names a source that is not in sources",
    data_unknown_column: "dash.json names a column the source's data does not have",
    data_unknown_block: "a block in dash.json has an unknown type",
    data_duplicate_id: "two sources, filters or blocks in dash.json have the same id",
    data_too_large: "the data files are too large for a dashboard",
    data_block_problem: "a block in dash.json cannot be drawn (a warning: the page still publishes)",
  },
  validate(files) {
    const dash = parseDash(new TextDecoder().decode(files.get(DASH_FILE)!), (p) => files.has(p));
    let bytes = 0;
    let rows = 0;
    for (const s of dash.sources) {
      const b = files.get(s.file)!;
      bytes += b.byteLength;
      if (bytes > MAX_SOURCE_BYTES) throw new PageError("data_too_large", 400, `more than ${MAX_SOURCE_BYTES} bytes of data`);
      rows += readSource(s, new TextDecoder().decode(b)).rows.length;
    }
    if (rows > 60_000) throw new PageError("data_too_large", 400, `${rows} rows across sources`);
    for (const f of dash.filters) {
      const src = dash.sources.find((s) => s.id === f.source)!;
      const cols = readSource(src, new TextDecoder().decode(files.get(src.file)!)).columns;
      for (const c of f.columns) if (!cols.some((x) => x.name === c)) throw new PageError("data_unknown_column", 400, `filter ${f.id}: ${c} is not in ${src.id}`);
    }
    // A block that cannot be drawn still publishes (its box says why); say so now.
    const columns = new Map(dash.sources.map((s) => [s.id, readSource(s, new TextDecoder().decode(files.get(s.file)!)).columns]));
    const warnings: Warning[] = [];
    for (const b of dash.blocks) {
      const p = problemOf(b, dash, (id) => columns.get(id));
      if (p) warnings.push({ code: "data_block_problem", text: `block ${b.id}: ${problemText(p)}` });
    }
    return warnings;
  },
  async serveRoot(ctx) {
    let d: DashData | null = null;
    try {
      d = await read(ctx.files, ctx.readFile);
    } catch (e) {
      console.error(`[pages] dashboard of ${ctx.site.name}`, e);
    }
    if (!d) return ctx.notice(502, "This dashboard cannot be shown right now", "这个看板暂时显示不了");
    return ctx.page({ title: d.dash.title || ctx.site.name, entry: new URL("../../../../web/pages/kinds/data/public.ts", import.meta.url), data: d });
  },
  viewData: (ctx) => read(ctx.files, ctx.readFile),
  async serveExtra(ctx) {
    const d = await read(ctx.files, ctx.readFile).catch(() => null);
    if (!d) return null;
    if (ctx.path === "check") return ctx.send(JSON.stringify({ blocks: checkBlocks(d) }, null, 2), "application/json; charset=utf-8");
    const src = /^source\/([A-Za-z0-9_-]{1,40})$/.exec(ctx.path)?.[1];
    if (src) {
      const s = d.dash.sources.find((x) => x.id === src);
      const bytes = s ? await ctx.readFile(s.file) : null;
      if (!s || !bytes) return null;
      const ext = s.file.split(".").pop()!.toLowerCase();
      const type = ext === "json" ? "application/json; charset=utf-8" : ext === "tsv" ? "text/tab-separated-values; charset=utf-8" : "text/csv; charset=utf-8";
      return ctx.send(bytes, type, { "content-disposition": `attachment; filename="${safeName(s.file.split("/").pop()!)}"` });
    }
    const id = /^block\/([A-Za-z0-9_-]{1,40})\.csv$/.exec(ctx.path)?.[1];
    const b = id ? d.dash.blocks.find((x) => x.id === id) : undefined;
    if (!b || b.type === "text") return null;
    if (problemOf(b, d.dash, (s) => d.sources[s]?.columns)) return null;
    const t = hydrate(d.sources[b.source!]!);
    const state = applyQuery(d.dash, defaultFilters(d.dash), new URL(ctx.req.url).searchParams);
    const view = dataView(b, compute(b, t, blockRows(b, d.dash, t, state)));
    return ctx.send(`﻿${toCsv(view)}`, "text/csv; charset=utf-8", { "content-disposition": `attachment; filename="${safeName(b.id)}.csv"` });
  },
  agentNote:
    "This page is a data dashboard: dash.json at its root declares the sources (CSV, TSV or JSON files in the folder, each with a note on where its numbers come from), the filters and the blocks (stat, line, area, bar, pie, scatter, table, text) in a 12-column grid; the viewer computes every number and chart from the source rows, so there is no chart code. Change numbers by editing or replacing the data files (and their source note and updated date), change what a block shows in its dash.json entry, and keep block ids (comments are pinned to them). After publishing, fetch the page's address followed by _k/check: it lists blocks that cannot be drawn (a column the source does not have). The publish-page skill's kinds/data.md has the format.",
};
