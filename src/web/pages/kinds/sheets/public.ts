/**
 * A spreadsheet on the pages port: the workbook alone, in any browser (served by src/kinds/sheets
 * through src/shell.ts). `#<sheet>` opens a sheet and `#<sheet>!B4` (or `!B2:D9`) selects cells;
 * the address follows the selection, so a copied address points at what is selected.
 */
import { type Box, boxName, parseBox } from "../../../../space/pages/kinds/sheets/a1.ts";
import type { Workbook } from "../../../../space/pages/kinds/sheets/format.ts";
import { publicLang, readData, setHead, toast } from "../../shared/public.ts";
import { Grid } from "./grid.ts";
import { STRINGS } from "./strings.ts";

const book = readData<Workbook>();
const s = STRINGS[publicLang()];
const t = (key: string, vars?: Record<string, string | number>) => (s[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(vars?.[k] ?? ""));

/** `#budget!B4` → the sheet and the cells. */
function fromHash(): { sheet?: string; box?: Box } {
  let h = "";
  try {
    h = decodeURIComponent(location.hash.slice(1));
  } catch {
    return {};
  }
  const m = /^([A-Za-z0-9_-]{1,40})(?:!([A-Za-z0-9:$]{2,30}))?$/.exec(h);
  if (!m || !book.sheets.some((x) => x.id === m[1])) return {};
  const box = m[2] ? parseBox(m[2]) : null;
  return { sheet: m[1]!, ...(box ? { box } : {}) };
}

const setHash = (hash: string) => {
  try {
    history.replaceState(null, "", hash);
  } catch {
    /* a sandboxed preview may refuse it */
  }
};

setHead(book.title || document.title, book.sheets.length === 1 ? t("sheets.sheets.one") : t("sheets.sheets", { n: book.sheets.length }));
const first = fromHash();
const grid = new Grid({
  host: document.getElementById("app")!,
  book,
  t,
  ...(first.sheet ? { sheet: first.sheet } : {}),
  ...(first.box ? { select: first.box } : {}),
  csvHref: (id) => `_k/csv/${encodeURIComponent(id)}.csv`,
  linkFor: (id, b) => `${location.href.split("#")[0]}#${id}${b ? `!${boxName(b)}` : ""}`,
  toast,
  onSheet: (id) => setHash(`#${id}`),
  onSelect: (id, b) => setHash(`#${id}!${boxName(b)}`),
});
window.addEventListener("hashchange", () => {
  const h = fromHash();
  if (h.sheet) grid.show(h.sheet, h.box);
});
