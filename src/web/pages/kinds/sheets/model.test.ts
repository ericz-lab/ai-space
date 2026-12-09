import { describe, expect, test } from "bun:test";
import { parseBox } from "../../../../space/pages/kinds/sheets/a1.ts";
import { readWorkbook, type SheetData } from "../../../../space/pages/kinds/sheets/format.ts";
import { dateSerial } from "../../../../space/pages/kinds/sheets/values.ts";
import { SheetModel } from "./model.ts";

const TODAY = dateSerial(2026, 11, 25);

function sheet(csv: string, settings: Record<string, unknown> = {}): SheetModel {
  const book = readWorkbook(JSON.stringify({ sheets: [{ id: "t", title: "Tasks", file: "t.csv", ...settings }] }), () => true, () => csv, TODAY, true);
  return new SheetModel(book.sheets[0] as SheetData, book.currency);
}

const TASKS = "Task,Owner,Hours,Status\nBrief,Ana,3,Done\nVenue,Raj,1.5,Open\nInvites,Ana,2,Done\nBudget,Lee,,Open\nTotal,,=SUM(C2:C5),";

describe("the view", () => {
  test("texts follow formats and hints; alignment by value, header by column", () => {
    const m = sheet(TASKS, { footer: 1, formats: { C: "decimal:1" } });
    expect(m.text(1, 2)).toBe("3.0");
    expect(m.text(5, 2)).toBe("6.5");
    expect(m.source(5, 2)).toBe("=SUM(C2:C5)");
    expect(m.align(1, 2)).toBe("right");
    expect(m.align(1, 0)).toBe("left");
    expect(m.align(0, 2)).toBe("right");
    expect(m.colLabel(2)).toBe("Hours");
    expect(m.rowLabel(2)).toBe("Venue");
  });

  test("sort and filter move records only: header and footer rows stay", () => {
    const m = sheet(TASKS, { footer: 1 });
    m.setSort({ col: 2, dir: -1 });
    expect(m.order).toEqual([0, 1, 3, 2, 4, 5]);
    m.setSort({ col: 2, dir: 1 });
    // Blanks last either way.
    expect(m.order).toEqual([0, 2, 3, 1, 4, 5]);
    m.setFilter(3, new Set(["Done"]));
    expect(m.order).toEqual([0, 3, 1, 5]);
    expect(m.displayOf(2)).toBe(-1);
    expect(m.distinct(3)).toEqual([{ text: "Done", n: 2 }, { text: "Open", n: 2 }]);
    expect(m.tsv({ r1: 1, c1: 0, r2: 3, c2: 1 })).toBe("Invites\tAna\nBrief\tAna");
    m.clearView();
    expect(m.order).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("styles and rules: first rule wins a property, rules can test another column, scales go by value", () => {
    const m = sheet(TASKS, {
      footer: 1,
      styles: [{ range: "A6:D6", bold: true, fill: "gray" }],
      rules: [
        { range: "A2:D5", column: "D", if: "Done", color: "gray", strike: true },
        { range: "A2:D5", if: "Ana", color: "blue", bold: true },
        { range: "C2:C5", scale: "green" },
      ],
    });
    expect(m.look(1, 0)).toEqual({ color: "gray", strike: true });
    expect(m.look(1, 1)).toEqual({ color: "gray", strike: true, bold: true });
    expect(m.look(2, 1)).toEqual({});
    expect(m.look(5, 0)).toEqual({ bold: true, fill: "gray" });
    expect(m.look(1, 2).scale).toEqual({ color: "green", t: 1 });
    expect(m.look(2, 2).scale).toEqual({ color: "green", t: 0 });
    expect(m.look(4, 2).scale).toBeUndefined();
  });

  test("stats of a selection: numbers summed and averaged, non-blank cells counted", () => {
    const m = sheet(TASKS, { footer: 1, formats: { C: "decimal:1" } });
    expect(m.stats(parseBox("A2:C5")!)).toEqual({ count: 11, numbers: 3, sum: 6.5, pattern: "#,##0.0" });
  });
});

describe("comments on cells", () => {
  const base = "Item,Q3,Q4\nRent,100,110\nAds,=B2*2,=C2*2\nTravel,30,40\nTotal,=SUM(B2:B4),=SUM(C2:C4)";

  test("an anchor names the cell for the agent and keeps its column and row names", () => {
    const m = sheet(base);
    const a = m.anchor(parseBox("C3")!);
    expect(a.key).toBe("t!C3");
    expect(a.label).toBe("C3 · Q4");
    expect(a.detail).toBe('cell C3 (CSV line 3, field 3), column "Q4", row "Ads": C3 =C2*2 → 220');
    expect(a.data).toEqual({ s: "t", n: 5, m: 3, a: { r: 2, c: 2, col: "Q4", row: "Ads" } });
    const r = m.anchor(parseBox("B2:C3")!);
    expect(r.label).toBe("B2:C3");
    expect(r.detail).toContain('range B2:C3 (2 rows × 2 columns; CSV lines 2–3, fields 2–3), columns "Q3" to "Q4", rows "Rent" to "Ads", sum 630');
    expect(r.detail).toContain("B3 =B2*2 → 200");
    expect(JSON.stringify(r.data).length).toBeLessThan(2000);
  });

  test("found again when rows are inserted above, moved, or the sheet is edited in place", () => {
    const a = sheet(base).anchor(parseBox("C3")!).data;
    const range = sheet(base).anchor(parseBox("B3:C4")!).data;
    const inserted = sheet("Item,Q3,Q4\nPhones,5,5\nRent,100,110\nAds,=B3*2,=C3*2\nTravel,30,40\nTotal,=SUM(B2:B5),=SUM(C2:C5)");
    expect(inserted.locate(a)).toEqual(parseBox("C4"));
    expect(inserted.locate(range)).toEqual(parseBox("B4:C5"));
    const moved = sheet("Item,Q4,Q3\nAds,=B3*2,=C3*2\nRent,110,100\nTravel,40,30\nTotal,=SUM(B2:B4),=SUM(C2:C4)");
    expect(moved.locate(a)).toEqual(parseBox("B2"));
    const renamed = sheet(base.replace("Ads", "Paid ads"));
    expect(renamed.locate(a)).toEqual(parseBox("C3"));
  });

  test("gone when its row or column is removed", () => {
    const a = sheet(base).anchor(parseBox("C3")!).data;
    expect(sheet("Item,Q3,Q4\nRent,100,110\nTravel,30,40\nTotal,=SUM(B2:B3),=SUM(C2:C3)").locate(a)).toBeNull();
    expect(sheet("Item,Q3\nRent,100\nAds,=B2*2\nTravel,30\nTotal,=SUM(B2:B4)").locate(a)).toBeNull();
  });
});
