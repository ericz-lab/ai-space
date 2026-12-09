# Spreadsheet pages: tables with live formulas

Use when: tabular data with totals, lookups or calculations that people should read, sort, filter and download (a budget, a tracker, a price list, a plan with numbers), possibly over several sheets.
Words: spreadsheet, sheet, table, workbook, budget, tracker, CSV, formulas, totals; 表格, 电子表格, 工作表, 预算表, 数据表, 公式, 汇总.

When the work is a table of numbers people will read, check and download, publish a
**spreadsheet page** instead of an HTML table. Its folder has `sheet.json` at the root (no
index.html needed) and one plain CSV file per sheet. Cells starting with `=` are formulas,
computed when the page is published and again each day (for `TODAY()`). W-Pages shows a grid with
frozen headers, sheet tabs, a formula bar, a sum of the selection, sort and filter (a view only),
copy, a link to any cell and a download of each sheet as CSV with computed values. Comments pin to
a cell or a range. It is read only: nobody edits on the page; you change the CSV and publish again.

```
budget/
  sheet.json
  costs.csv
  rates.csv
```

```json
{
  "title": "Offsite budget",
  "currency": "€",
  "sheets": [
    {
      "id": "costs", "title": "Costs", "file": "costs.csv", "footer": 1,
      "freeze": { "rows": 1, "cols": 1 }, "widths": { "A": 180 },
      "formats": { "C:D": "currency:0" },
      "rules": [{ "range": "D2:D4", "if": ">1000", "color": "red", "bold": true }]
    },
    { "id": "rates", "title": "Rates", "file": "rates.csv", "formats": { "B": "currency" } }
  ]
}
```

costs.csv:

```
Item,People,Rate,Cost
Hotel,12,"=VLOOKUP(A2,Rates!A:B,2,FALSE)",=B2*C2
Dinner,12,"=VLOOKUP(A3,Rates!A:B,2,FALSE)",=B3*C3
Bus,1,450,=B4*C4
Total,,,=SUM(D2:D4)
```

rates.csv:

```
Item,Rate
Hotel,140
Dinner,55
```

- `sheets` is the only required list; each sheet needs `id` (letters, digits, `-`, `_`; stable:
  comments and links use it) and `file` (a `.csv` of the folder). `title` is the tab's name and
  the name formulas use (`Rates!A:B`, `'By month'!B2`).
- CSV: comma separated, UTF-8, quote a field with `"` when it holds a comma, a quote or a line
  break. **A formula with a comma must be quoted** (`"=SUM(A1,B1)"`), or the comma splits it.
  Numbers are plain (`1200.5`, no thousands separators or currency symbols: use `formats`);
  `12%` is 0.12; `2026-11-30` is a date; `TRUE`/`FALSE`; a leading `'` keeps text as text.
- Per sheet: `header` (heading rows, default 1; they stay on top when sorting), `footer` (total
  rows at the bottom that stay there), `freeze` `{rows, cols}` (default: the header rows),
  `widths` (`{"A": 200}` in px, else measured), `formats` (by range: `integer`, `decimal:1`,
  `percent`, `percent:1`, `currency`, `currency:0`, `date`, `text`, or a pattern like
  `#,##0.0` or `yyyy-mm`), `align` (`left`, `center`, `right`), `styles` (`{range, bold,
  italic, strike, fill, color}`) and `rules` (`{range, if, …look}` where `if` is a value or a
  comparison like `">0.15"`, `"<0"`, `"<>Done"`; `column: "F"` tests that column of the same row;
  or `{range, scale: "green"}` for a color scale). Colors: gray, red, orange, yellow, green, teal,
  blue, purple. Ranges are `B2`, `B2:D9`, `B`, `B:D`, `3:5` or open `B2:B`.
- Functions: SUM, AVERAGE, MIN, MAX, COUNT, COUNTA, COUNTBLANK, PRODUCT, MEDIAN, LARGE, SMALL,
  SUMPRODUCT, ROUND, ROUNDUP, ROUNDDOWN, INT, ABS, MOD, POWER, SQRT, SUMIF(S), COUNTIF(S),
  AVERAGEIF(S), IF, IFS, IFERROR, IFNA, AND, OR, NOT, VLOOKUP, HLOOKUP, INDEX, MATCH, XLOOKUP,
  TEXT, CONCAT, CONCATENATE, TEXTJOIN, LEN, LEFT, RIGHT, MID, UPPER, LOWER, TRIM, SUBSTITUTE,
  VALUE, TODAY, DATE, YEAR, MONTH, DAY, WEEKDAY, EDATE, EOMONTH, DAYS, ISBLANK, ISNUMBER, ISTEXT,
  ISERROR, NA. Operators `+ - * / ^ & % = <> < > <= >=`. Errors show as `#DIV/0!`, `#N/A`,
  `#REF!`, `#CYCLE!` and so on in the cell.
- Not supported: merged cells, charts, XLSX, on-page editing. For charts use a dashboard page.
- Publish the folder like any page: `space pages publish ./budget --name offsite-budget`. Errors
  name the problem and the cell (`sheets_formula costs.csv D2: unknown function SUMM`,
  `sheets_file_missing`, `sheets_csv`, `sheets_duplicate_sheet`, `sheets_too_large`).
- To change a number or formula, edit the CSV and publish again under the same name. Keep the
  first column's values and the header row stable where you can: comments find their cell again
  by column header and first-column value when rows move.
