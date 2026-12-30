import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { previewHandler, PREVIEW_CSP } from "../../api.ts";
import { cleanChips } from "../../chat.ts";
import type { PageError } from "../../errors.ts";
import { describeChips, editorMessage } from "../../prompt.ts";
import { siteHandler } from "../../sites.ts";
import { normalize } from "../../store.ts";
import { enc, memoryStore as setup } from "../../testing.ts";
import { kindOf } from "../index.ts";
import { parseSpec, readWorkbook } from "./format.ts";
import { sheets } from "./index.ts";
import { todaySerial } from "./values.ts";

const EXAMPLE = new URL("../../../../../skills/publish-page/examples/sheets/", import.meta.url);
const example = () => readdirSync(EXAMPLE).map((f) => ({ path: f, bytes: new Uint8Array(readFileSync(new URL(f, EXAMPLE))) }));

describe("sheet.json", () => {
  const has = (...files: string[]) => (p: string) => files.includes(p);
  const code = (o: unknown, files = has("a.csv", "b.csv")) => {
    try {
      parseSpec(typeof o === "string" ? o : JSON.stringify(o), files);
      return "ok";
    } catch (e) {
      return (e as PageError).code;
    }
  };

  test("defaults: one header row, frozen to it, no footer", () => {
    const s = parseSpec(JSON.stringify({ sheets: [{ id: "a", file: "a.csv" }] }), has("a.csv"));
    expect(s.currency).toBe("$");
    expect(s.sheets[0]).toMatchObject({ id: "a", title: "a", file: "a.csv", header: 1, footer: 0, freeze: { rows: 1, cols: 0 } });
  });

  test("settings are read: widths, formats, alignment, styles, rules", () => {
    const s = parseSpec(JSON.stringify({ currency: "€", sheets: [{
      id: "a", file: "./a.csv", header: 2, footer: 1, freeze: { rows: 2, cols: 1 }, widths: { A: 200, "C:D": 90 },
      formats: { "B:D": "currency:0", E2: "0.0%" }, align: { F: "center" },
      styles: [{ range: "A9:F9", bold: true, fill: "gray" }],
      rules: [{ range: "D2:D8", if: "<0", color: "red" }, { range: "A2:F8", column: "F", if: "Done", strike: true }, { range: "E2:E8", scale: "green" }],
    }] }), has("a.csv"));
    const sh = s.sheets[0]!;
    expect(s.currency).toBe("€");
    expect(sh.widths).toEqual({ 0: 200, 2: 90, 3: 90 });
    expect(sh.formats.map((f) => f.fmt)).toEqual(["¤#,##0", "0.0%"]);
    expect(sh.rules[1]).toMatchObject({ col: 5, if: "Done", strike: true });
    expect(sh.rules[2]!.scale).toBe("green");
  });

  test("every mistake has its code", () => {
    expect(code("{nope")).toBe("sheets_invalid");
    expect(code({ sheets: [] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a b", file: "a.csv" }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "c.csv" }] })).toBe("sheets_file_missing");
    expect(code({ sheets: [{ id: "a", file: "a.txt" }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "../a.csv" }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "a.csv" }, { id: "a", file: "b.csv" }] })).toBe("sheets_duplicate_sheet");
    expect(code({ sheets: [{ id: "a", title: "X", file: "a.csv" }, { id: "b", title: "x", file: "b.csv" }] })).toBe("sheets_duplicate_sheet");
    expect(code({ sheets: [{ id: "a", file: "a.csv", formats: { B: "money" } }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "a.csv", formats: { "B2:": "integer" } }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "a.csv", widths: { B2: 100 } }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "a.csv", styles: [{ range: "A1", fill: "pink" }] }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "a.csv", rules: [{ range: "A1:A9", if: ">1" }] }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "a.csv", rules: [{ range: "A1:A9", if: ">1", scale: "red", color: "red" }] }] })).toBe("sheets_invalid");
    expect(code({ sheets: [{ id: "a", file: "a.csv", freeze: { rows: 99 } }] })).toBe("sheets_invalid");
  });

  test("the CSVs and formulas are checked too", () => {
    const spec = JSON.stringify({ sheets: [{ id: "a", file: "a.csv" }] });
    const read = (csv: string) => {
      try {
        readWorkbook(spec, () => true, () => csv, todaySerial(), true);
        return "ok";
      } catch (e) {
        return `${(e as PageError).code} ${(e as PageError).detail ?? ""}`;
      }
    };
    expect(read("a,b\n1,=A2+1")).toBe("ok");
    expect(read('a,"b\n1')).toStartWith("sheets_csv a.csv: a quote opened on line 1");
    expect(read("x\n=FOO(1)")).toBe("sheets_formula a.csv A2: unknown function FOO");
    expect(read("x\n=Other!A1")).toBe('sheets_formula a.csv A2: no sheet named "Other"');
    expect(read(`x,${"y,".repeat(600)}`)).toStartWith("sheets_too_large");
  });
});

describe("spreadsheet pages", () => {
  test("the example publishes as a spreadsheet and every formula works out", async () => {
    const { store } = setup();
    expect(kindOf((p) => p === "sheet.json" || p === "index.html")?.id).toBe("sheets");
    const files = example();
    const s = await store.publish({ name: "budget", uploads: files });
    expect(s.kind).toBe("sheets");
    expect(store.versions("budget")[0]!.kind).toBe("sheets");
    const book = readWorkbook(new TextDecoder().decode(files.find((f) => f.path === "sheet.json")!.bytes), () => true, (p) => new TextDecoder().decode(files.find((f) => f.path === p)!.bytes), todaySerial(), true);
    for (const sh of book.sheets) for (const row of sh.cells) for (const c of row) expect(c && typeof c === "object" ? c.e : undefined).toBeUndefined();
    const summary = book.sheets.find((x) => x.id === "summary")!;
    // Plan from the Channels sheet, spend summed from Campaigns.
    expect(summary.cells[1]![1]).toMatchObject({ v: 161000 });
    expect(summary.cells[1]![3]).toMatchObject({ v: 114020 });
    expect(summary.cells[7]![10]).toMatchObject({ v: "Over plan" });
  });

  test("a looked-up cell is a date only when the cells it answers from are", () => {
    const spec = JSON.stringify({ sheets: [{ id: "q", file: "q.csv" }, { id: "items", title: "Items", file: "items.csv" }] });
    const csv: Record<string, string> = {
      "items.csv": "Item,Start,Price\nTea,2026-01-05,120\nCup,2026-02-01,80",
      "q.csv": ['=VLOOKUP("Tea",Items!A2:C3,3,FALSE)', "=INDEX(Items!A2:C3,1,3)", "=XLOOKUP(DATE(2026,1,5),Items!B2:B3,Items!C2:C3)", '=VLOOKUP("Tea",Items!A2:C3,2,FALSE)', '=XLOOKUP("Tea",Items!A2:A3,Items!B2:B3)'].map((f) => `x,"${f.replace(/"/g, '""')}"`).join("\n"),
    };
    const book = readWorkbook(spec, () => true, (p) => csv[p]!, todaySerial(), true);
    expect(book.sheets[0]!.cells.map((row) => [(row[1] as { v: unknown }).v, (row[1] as { t?: string }).t])).toEqual([[120, undefined], [120, undefined], [120, undefined], [46027, "d"], [46027, "d"]]);
  });

  test("the pages port shows the workbook at the root and each sheet as CSV under _k", async () => {
    const { store } = setup();
    await store.publish({ name: "budget", uploads: example() });
    const h = siteHandler(store, { domain: "" });
    const root = await h(new Request("http://x/p/budget/"));
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("<title>Q4 2026 marketing budget</title>");
    expect(html).toContain('"id":"campaigns"');
    expect(html).not.toContain("overlay");
    const csv = await h(new Request("http://x/p/budget/_k/csv/summary.csv"));
    expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(csv.headers.get("content-disposition")).toContain('filename="summary.csv"');
    const text = await csv.text();
    expect(text.split("\r\n")[1]).toBe("Plan,161000,Spent,114020,Left,46980,,,,,");
    expect((await (await h(new Request("http://x/p/budget/_k/csv/campaigns"))).text()).split("\r\n")[1]).toStartWith('"Brand keywords, always on",Paid search,Maya Chen,2026-10-01,');
    expect((await h(new Request("http://x/p/budget/_k/csv/nope.csv"))).status).toBe(404);
    // The sources stay reachable as published.
    expect(await (await h(new Request("http://x/p/budget/channels.csv"))).text()).toStartWith("Channel,Owner");
    // The app's preview: the same viewer, sandboxed.
    const pre = await previewHandler(store)(new Request("http://x/pages/preview/budget@1/"));
    expect(pre.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(await pre.text()).toContain('"id":"summary"');
  });

  test("a bad upload is refused with the kind's code", async () => {
    const { store } = setup();
    await expect(store.publish({ name: "b", uploads: [{ path: "sheet.json", bytes: enc(JSON.stringify({ sheets: [{ id: "a", file: "a.csv" }] })) }] })).rejects.toMatchObject({ code: "sheets_file_missing" });
    expect(() => normalize([{ path: "sheet.json", bytes: enc("[]") }])).toThrow();
  });

  test("cell comments: the agent is told the sheet, its file, the address, the formula and the value", () => {
    const [cell] = cleanChips([{
      kind: "item", path: "/summary.csv", selector: "", part: "summary", partTitle: "Summary", key: "summary!E7", label: "E7 · Spent",
      detail: 'cell E7 (CSV line 7, field 5), column "Spent", row "Content": E7 =SUMIF(Campaigns!B:B,A7,Campaigns!H:H) → $12,470',
      data: { s: "summary", n: 11, m: 11, a: { r: 6, c: 4, col: "Spent", row: "Content" } }, x: 0.5, y: 0.5,
    }]);
    const d = describeChips([cell!], sheets.partNoun);
    expect(d).toContain('E7 · Spent on the sheet "Summary" (id `summary`, file summary.csv) (key `summary!E7`)');
    expect(d).toContain("=SUMIF(Campaigns!B:B,A7,Campaigns!H:H) → $12,470");
    const m = editorMessage({ name: "budget", version: 2, url: "u", kind: sheets }, "why so low?", [cell!], { workDir: "/w", publish: "space pages publish", first: true });
    expect(m).toContain("sheet.json and the sheets' CSV files");
    expect(m).toContain("This page is a spreadsheet");
  });
});
