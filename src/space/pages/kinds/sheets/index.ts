/**
 * Spreadsheet pages: sheet.json at the root lists the sheets, each a CSV file of the page; cells
 * starting with `=` are formulas, worked out here (format.ts). The pages port shows the workbook
 * in its own viewer (src/web/pages/kinds/sheets/public.ts) and `_k/csv/<sheet>.csv` gives a sheet with its
 * computed values.
 */
import type { Kind, RootContext } from "../types.ts";
import { toCsvText } from "./csv.ts";
import { cellValue, patternAt, readWorkbook, SHEET_FILE, type SheetData, type Workbook } from "./format.ts";
import { rawText } from "./numfmt.ts";
import { todaySerial } from "./values.ts";

const cache = new Map<string, Workbook>();

/** The worked-out workbook of a version's files, cached by the files' contents and the day (TODAY()). */
async function read(files: Record<string, { sha: string }>, readFile: (p: string) => Promise<Uint8Array | null>): Promise<Workbook | null> {
  const entry = files[SHEET_FILE];
  if (!entry) return null;
  const today = todaySerial();
  const csvs = Object.keys(files).filter((p) => /\.csv$/i.test(p)).sort();
  const key = [today, entry.sha, ...csvs.map((p) => `${p}:${files[p]!.sha}`)].join("|");
  const hit = cache.get(key);
  if (hit) return hit;
  const bytes = await readFile(SHEET_FILE);
  if (!bytes) return null;
  const texts = new Map<string, string>();
  for (const p of csvs) {
    const b = await readFile(p);
    if (b) texts.set(p, new TextDecoder().decode(b));
  }
  const book = readWorkbook(new TextDecoder().decode(bytes), (p) => texts.has(p), (p) => texts.get(p) ?? "", today, false);
  if (cache.size > 50) cache.clear();
  cache.set(key, book);
  return book;
}

/** A sheet as CSV with its computed values: numbers plain, dates yyyy-mm-dd, errors as their code. */
export function sheetCsv(sh: SheetData): string {
  const rows: string[][] = [];
  for (let r = 0; r < sh.rows; r++) {
    const row: string[] = [];
    for (let c = 0; c < sh.cols; c++) {
      const { v, t } = cellValue(sh.cells[r]?.[c]);
      row.push(rawText(v, t, patternAt(sh, r, c)));
    }
    rows.push(row);
  }
  return toCsvText(rows);
}

async function load(ctx: Pick<RootContext, "files" | "readFile" | "site">): Promise<Workbook | null> {
  try {
    return await read(ctx.files, ctx.readFile);
  } catch (e) {
    console.error(`[pages] sheets of ${ctx.site.name}`, e);
    return null;
  }
}

export const sheets: Kind = {
  id: "sheets",
  name: "spreadsheet",
  marker: SHEET_FILE,
  precedence: 40,
  rootFiles: "sheet.json and the sheets' CSV files",
  partNoun: "sheet",
  errors: {
    sheets_invalid: "sheet.json is not valid",
    sheets_file_missing: "a sheet in sheet.json names a CSV file the page does not have",
    sheets_duplicate_sheet: "two sheets in sheet.json have the same id or title",
    sheets_csv: "a sheet's CSV file cannot be read",
    sheets_too_large: "the spreadsheet is too large",
    sheets_formula: "a formula cannot be worked out",
  },
  validate(files) {
    const text = (p: string) => new TextDecoder().decode(files.get(p) ?? new Uint8Array());
    readWorkbook(text(SHEET_FILE), (p) => files.has(p), text, todaySerial(), true);
  },
  async serveRoot(ctx) {
    const book = await load(ctx);
    if (!book) return ctx.notice(502, "This spreadsheet cannot be shown right now", "这个表格暂时显示不了");
    return ctx.page({ title: book.title || ctx.site.name, entry: new URL("../../../../web/pages/kinds/sheets/public.ts", import.meta.url), data: book });
  },
  viewData: (ctx) => read(ctx.files, ctx.readFile),
  // `/_k/csv/<sheet id>.csv` (or without .csv): the sheet with its computed values, as a download.
  async serveExtra(ctx) {
    const id = /^csv\/([A-Za-z0-9_-]{1,40})(?:\.csv)?$/.exec(ctx.path)?.[1];
    if (!id) return null;
    const book = await load(ctx);
    const sh = book?.sheets.find((s) => s.id === id);
    if (!sh) return null;
    const name = sh.file.split("/").pop()!;
    return ctx.send(`﻿${sheetCsv(sh)}`, "text/csv; charset=utf-8", {
      "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
  },
  agentNote:
    "This page is a spreadsheet: sheet.json at its root lists the sheets (id, title, CSV file) and how each is viewed (header and footer rows, frozen panes, widths, number formats, alignment, styles, conditional rules), and each sheet's cells are its own CSV file (RFC 4180). A cell starting with = is a formula (A1 references; other sheets as Title!A1 or 'Two words'!A1); a leading ' keeps text that starts with =. Addresses count from the CSV: row 1 is its first line, column A its first field. Edit the CSV cells the comment is about (and sheet.json only for settings or sheets); keep sheet ids (comments are pinned to them); after inserting or removing rows, fix every formula and every sheet.json range that pointed past them. Publishing checks every formula. The publish-page skill's kinds/sheets.md has the format and the functions.",
};
