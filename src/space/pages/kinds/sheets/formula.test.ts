import { describe, expect, test } from "bun:test";
import { boxName, colIndex, colName, MAX_ROW, parseBox, parseCell } from "./a1.ts";
import { parseCsv, toCsvText } from "./csv.ts";
import { buildWorkbook, cellValue, parseSpec, type Workbook } from "./format.ts";
import { applyPattern, displayValue, formatPattern, general } from "./numfmt.ts";
import { dateSerial, isoSerial, readLiteral, serialIso } from "./values.ts";

const TODAY = dateSerial(2026, 11, 25);

/** A workbook from CSV texts by sheet title; values of the first sheet by address. */
function book(sheets: Record<string, string>): Workbook {
  const titles = Object.keys(sheets);
  const spec = parseSpec(JSON.stringify({ sheets: titles.map((t, i) => ({ id: `s${i}`, title: t, file: `s${i}.csv` })) }), () => true);
  return buildWorkbook(spec, (f) => sheets[titles[Number(/\d+/.exec(f)![0])]!]!, TODAY).book;
}
function at(b: Workbook, addr: string, sheet = 0) {
  const p = parseCell(addr)!;
  return cellValue(b.sheets[sheet]!.cells[p.r]?.[p.c]).v;
}
/** One formula's value over a small table. */
function calc(formula: string, table = "") {
  const b = book({ Main: `${table}${table ? "\n" : ""}"${formula.replace(/"/g, '""')}"` });
  const rows = b.sheets[0]!.rows;
  return cellValue(b.sheets[0]!.cells[rows - 1]![0]).v;
}

describe("addresses", () => {
  test("columns and cells", () => {
    expect([colName(0), colName(25), colName(26), colName(701), colName(702)]).toEqual(["A", "Z", "AA", "ZZ", "AAA"]);
    expect([colIndex("A"), colIndex("z"), colIndex("AA"), colIndex("A1")]).toEqual([0, 25, 26, -1]);
    expect(parseCell("$B$4")).toEqual({ r: 3, c: 1 });
    expect(parseCell("B0")).toBeNull();
  });
  test("ranges of every shape", () => {
    expect(parseBox("D9:B2")).toEqual({ r1: 1, c1: 1, r2: 8, c2: 3 });
    expect(parseBox("B")).toEqual({ r1: 0, c1: 1, r2: MAX_ROW, c2: 1 });
    expect(parseBox("B2:B")).toEqual({ r1: 1, c1: 1, r2: MAX_ROW, c2: 1 });
    expect(parseBox("3:5")!.r2).toBe(4);
    expect(parseBox("nope")).toBeNull();
    expect(boxName({ r1: 1, c1: 1, r2: 1, c2: 1 })).toBe("B2");
    expect(boxName({ r1: 1, c1: 1, r2: 4, c2: 3 })).toBe("B2:D5");
  });
});

describe("csv", () => {
  test("RFC 4180: quotes, doubled quotes, line breaks in fields, CRLF, BOM", () => {
    expect(parseCsv('﻿a,"b,c","say ""hi"""\r\n"two\nlines",,x\r\n')).toEqual([["a", "b,c", 'say "hi"'], ["two\nlines", "", "x"]]);
    expect(parseCsv("a,b\nc")).toEqual([["a", "b"], ["c"]]);
    expect(() => parseCsv('a,"open')).toThrow("never closed");
    const rows = [["x", "a,b", 'q"q', " pad", "line\nbreak"]];
    expect(parseCsv(toCsvText(rows))).toEqual(rows);
  });
  test("literals: numbers, percents, dates, booleans, text, formulas, a quote keeps text", () => {
    expect(readLiteral("12.5")).toEqual({ v: 12.5 });
    expect(readLiteral("12%")).toEqual({ v: 0.12, hint: "p" });
    expect(readLiteral("2026-03-02")).toEqual({ v: isoSerial("2026-03-02")!, hint: "d" });
    expect(readLiteral("true")).toEqual({ v: true });
    expect(readLiteral("=A1")).toEqual({ v: null, formula: "=A1" });
    expect(readLiteral("'=A1")).toEqual({ v: "=A1" });
    expect(readLiteral("007x")).toEqual({ v: "007x" });
    expect(readLiteral("2026-02-30")).toEqual({ v: "2026-02-30" });
  });
});

describe("number formats", () => {
  test("named formats and patterns", () => {
    expect(formatPattern("currency:0")).toBe("¤#,##0");
    expect(formatPattern("percent:1")).toBe("0.0%");
    expect(formatPattern("decimal")).toBe("#,##0.00");
    expect(formatPattern("bogus")).toBeNull();
    expect(applyPattern(1234567.891, "#,##0.00")).toBe("1,234,567.89");
    expect(applyPattern(-1234.5, formatPattern("currency")!, "€")).toBe("-€1,234.50");
    expect(applyPattern(0.1234, "0.0%")).toBe("12.3%");
    expect(applyPattern(1.005, "0.00")).toBe("1.01");
    expect(applyPattern(-0.001, "0.00")).toBe("0.00");
    expect(applyPattern(-5, '#,##0;"("#,##0")"')).toBe("(5)");
    expect(applyPattern(dateSerial(2026, 3, 2), "yyyy-mm-dd")).toBe("2026-03-02");
    expect(applyPattern(dateSerial(2026, 3, 2), "mmm d, yyyy")).toBe("Mar 2, 2026");
    expect(applyPattern(dateSerial(2026, 3, 2), "ddd")).toBe("Mon");
    expect(applyPattern(3.5, '0.0" kg"')).toBe("3.5 kg");
  });
  test("general numbers have no float noise; hints show dates and percents", () => {
    expect(general(0.1 + 0.2)).toBe("0.3");
    expect(general(1e20)).toBe("1e+20");
    expect(displayValue(46000, undefined, "d")).toBe(serialIso(46000));
    expect(displayValue(0.125, undefined, "p")).toBe("12.5%");
    expect(displayValue({ e: "#N/A" }, "0.00", undefined)).toBe("#N/A");
    expect(displayValue(true, undefined, undefined)).toBe("TRUE");
  });
});

describe("formulas", () => {
  test("arithmetic, precedence, comparison, concatenation", () => {
    expect(calc("=1+2*3")).toBe(7);
    expect(calc("=(1+2)*3")).toBe(9);
    expect(calc("=-2^2")).toBe(4);
    expect(calc("=2^3^2")).toBe(64);
    expect(calc("=50%*10")).toBe(5);
    expect(calc('="a"&1&TRUE')).toBe("a1TRUE");
    expect(calc('="ABC"="abc"')).toBe(true);
    expect(calc('=2<"a"')).toBe(true);
    expect(calc("=1/0")).toEqual({ e: "#DIV/0!" });
    expect(calc('="x"+1')).toEqual({ e: "#VALUE!" });
    expect(calc('="3"+1')).toBe(4);
  });

  test("references: cells, ranges, open ranges, whole columns, other sheets", () => {
    const b = book({
      Data: "Item,Qty,Price\nApple,3,1.5\nPear,2,2\nFig,,4",
      "Q3 plan": `x,"=SUM(Data!B:B)","=SUM(Data!B2:B)","=Data!C2*2","=SUM('Q3 plan'!B1:C1)","=SUM(Data!2:3)",=data!B2`,
    });
    expect([at(b, "A1", 1), at(b, "B1", 1), at(b, "C1", 1), at(b, "D1", 1), at(b, "E1", 1), at(b, "F1", 1), at(b, "G1", 1)]).toEqual(["x", 5, 5, 3, 10, 8.5, 3]);
  });

  test("aggregates and conditions", () => {
    const t = "Item,Qty,Price,Status\nApple,3,1.5,Done\nPear,2,2,open\nFig,,4,Done\nKiwi,x,5,";
    expect(calc("=SUM(B2:B5)", t)).toBe(5);
    expect(calc("=AVERAGE(C2:C5)", t)).toBe(3.125);
    expect(calc("=MIN(C2:C5)", t)).toBe(1.5);
    expect(calc("=MAX(C2:C5,9)", t)).toBe(9);
    expect(calc("=COUNT(B2:B5)", t)).toBe(2);
    expect(calc("=COUNTA(B2:B5)", t)).toBe(3);
    expect(calc("=COUNTBLANK(D2:D5)", t)).toBe(1);
    expect(calc('=SUMIF(D2:D5,"done",C2:C5)', t)).toBe(5.5);
    expect(calc('=SUMIF(C2:C5,">=2")', t)).toBe(11);
    expect(calc('=COUNTIF(A2:A5,"?i*")', t)).toBe(2);
    expect(calc('=COUNTIF(D2:D5,"<>Done")', t)).toBe(2);
    expect(calc('=COUNTIF(D2:D5,"")', t)).toBe(1);
    expect(calc('=SUMIFS(C2:C5,D2:D5,"Done",C2:C5,">2")', t)).toBe(4);
    expect(calc('=COUNTIFS(D2:D5,"Done",B2:B5,">0")', t)).toBe(1);
    expect(calc('=AVERAGEIF(D2:D5,"Done",C2:C5)', t)).toBe(2.75);
    expect(calc("=SUMPRODUCT(B2:B3,C2:C3)", t)).toBe(8.5);
    expect(calc("=PRODUCT(B2:B3)", t)).toBe(6);
    expect(calc("=MEDIAN(C2:C5)", t)).toBe(3);
    expect(calc("=LARGE(C2:C5,2)", t)).toBe(4);
    expect(calc("=SMALL(C2:C5,1)", t)).toBe(1.5);
    expect(calc("=AVERAGE(E2:E5)", t)).toEqual({ e: "#DIV/0!" });
  });
  test("whole columns of two sheets are equally long; the shorter one is blank past its end", () => {
    const cell = (f: string) => {
      const q = (x: string) => `"${x.replace(/"/g, '""')}"`;
      return at(book({ Out: q(f), Short: "Tea,1\nMilk,2", Long: "x,10\ny,20\nx,30\n,40" }), "A1");
    };
    expect(cell('=COUNTIFS(Short!A:A,"Tea",Long!A:A,"x")')).toBe(1);
    expect(cell('=COUNTIFS(Long!A:A,"x",Short!A:A,"Tea")')).toBe(1);
    // Rows only the longer sheet has: blank in the other, whichever comes first.
    expect(cell('=COUNTIFS(Short!A:A,"",Long!A:A,"x")')).toBe(1);
    expect(cell('=SUMIFS(Long!B:B,Short!A:A,"")')).toBe(70);
    expect(cell('=SUMIFS(Short!B:B,Short!A:A,"Milk",Long!A:A,"y")')).toBe(2);
    expect(cell("=SUMPRODUCT(Short!B:B,Long!B:B)")).toBe(50);
    expect(cell("=SUMPRODUCT(Long!B2:B,Short!B2:B)")).toBe(40);
    // An open column beside a closed one as long as its data still goes; different shapes do not.
    expect(cell("=SUMPRODUCT(Short!B:B,Long!B1:B2)")).toBe(50);
    expect(cell("=SUMPRODUCT(Short!B:B,Long!B2:B)")).toMatchObject({ e: "#VALUE!" });
    expect(cell('=COUNTIFS(Short!A:B,"Tea",Long!A:A,"x")')).toMatchObject({ e: "#VALUE!" });
  });

  test("logic and rounding", () => {
    expect(calc('=IF(1>2,"a","b")')).toBe("b");
    expect(calc("=IF(FALSE,1)")).toBe(false);
    expect(calc('=IFS(1>2,"a",2>1,"b")')).toBe("b");
    expect(calc("=IFERROR(1/0,-1)")).toBe(-1);
    expect(calc("=IFNA(NA(),0)")).toBe(0);
    expect(calc("=AND(TRUE,1,2>1)")).toBe(true);
    expect(calc("=OR(FALSE,0)")).toBe(false);
    expect(calc("=NOT(0)")).toBe(true);
    expect(calc("=ROUND(2.345,2)")).toBe(2.35);
    expect(calc("=ROUND(-2.5,0)")).toBe(-3);
    expect(calc("=ROUND(1234,-2)")).toBe(1200);
    expect(calc("=ROUNDUP(2.341,2)")).toBe(2.35);
    expect(calc("=ROUNDDOWN(-2.349,2)")).toBe(-2.34);
    expect(calc("=ABS(-3)+INT(-1.5)+MOD(-7,3)+SQRT(16)+POWER(2,10)")).toBe(3 - 2 + 2 + 4 + 1024);
  });

  test("lookups", () => {
    const t = "Code,Name,Rate\nA,Alpha,0.1\nB,Beta,0.2\nC,Gamma,0.3";
    expect(calc('=VLOOKUP("b",A2:C4,2,FALSE)', t)).toBe("Beta");
    expect(calc('=VLOOKUP("Z",A2:C4,2,FALSE)', t)).toEqual({ e: "#N/A" });
    expect(calc('=VLOOKUP("B",A2:C4,9,FALSE)', t)).toEqual({ e: "#REF!" });
    expect(calc("=VLOOKUP(0.25,C2:C4,1)", t)).toBe(0.2);
    expect(calc('=HLOOKUP("Rate",A1:C4,3,FALSE)', t)).toBe(0.2);
    expect(calc('=MATCH("Gamma",B2:B4,0)', t)).toBe(3);
    expect(calc("=MATCH(0.25,C2:C4)", t)).toBe(2);
    expect(calc('=INDEX(A2:C4,MATCH("Beta",B2:B4,0),3)', t)).toBe(0.2);
    expect(calc("=INDEX(A1:C1,2)", t)).toBe("Name");
    expect(calc("=INDEX(A2:C4,9,1)", t)).toEqual({ e: "#REF!" });
    expect(calc('=XLOOKUP("C",A2:A4,B2:B4)', t)).toBe("Gamma");
    expect(calc('=XLOOKUP("Q",A2:A4,B2:B4,"none")', t)).toBe("none");
    expect(calc('=VLOOKUP("G*",B2:C4,2,FALSE)', t)).toBe(0.3);
  });

  test("text and dates", () => {
    expect(calc('=TEXT(1234.5,"#,##0.00")')).toBe("1,234.50");
    expect(calc('=TEXT(0.256,"0%")')).toBe("26%");
    expect(calc('=TEXT(DATE(2026,3,2),"yyyy/mm/dd")')).toBe("2026/03/02");
    expect(calc('=CONCAT("a",1,"b")')).toBe("a1b");
    expect(calc('=CONCATENATE("x","y")')).toBe("xy");
    expect(calc('=TEXTJOIN(", ",TRUE,A1:C1)', "a,,c")).toBe("a, c");
    expect(calc('=LEN("héllo")&LEFT("abc",2)&RIGHT("abc")&MID("abcdef",2,3)')).toBe("5abcbcd");
    expect(calc('=UPPER("a")&LOWER("B")&TRIM("  x   y ")')).toBe("aBx y".replace("aB", "Ab"));
    expect(calc('=SUBSTITUTE("a-b-c","-","+")&SUBSTITUTE("a-b-c","-","+",2)')).toBe("a+b+ca-b+c");
    expect(calc('=SUBSTITUTE("hello","l","X",0)')).toEqual({ e: "#VALUE!" });
    expect(calc('=VALUE("12")+1')).toBe(13);
    expect(calc("=TODAY()")).toBe(TODAY);
    expect(calc("=DATE(2026,13,1)")).toBe(dateSerial(2027, 1, 1));
    expect(calc('=YEAR("2026-03-02")*10000+MONTH("2026-03-02")*100+DAY("2026-03-02")')).toBe(20260302);
    expect(calc('=EDATE("2026-01-31",1)')).toBe(dateSerial(2026, 2, 28));
    expect(calc('=EOMONTH("2026-01-15",1)')).toBe(dateSerial(2026, 2, 28));
    expect(calc('=WEEKDAY("2026-03-02")')).toBe(2);
    expect(calc('=DAYS("2026-03-02","2026-02-01")')).toBe(29);
    expect(calc("=ISBLANK(A1)+ISNUMBER(1)+ISTEXT(\"x\")+ISERROR(1/0)", ",")).toBe(4);
  });

  test("dependency order, cycles and errors", () => {
    // D1 depends on cells below it that depend on each other in reverse order.
    const b = book({ Main: "=A2+1,=A1,=D1,=C1+SUM(A3:A4)\n=A3*2\n=A4+1\n5\n=B4\n" + "x,=C6,=B6,=A6" });
    expect(at(b, "A4")).toBe(5);
    expect(at(b, "A3")).toBe(6);
    expect(at(b, "A2")).toBe(12);
    expect(at(b, "A1")).toBe(13);
    expect(at(b, "B1")).toBe(13);
    expect(at(b, "C1")).toEqual({ e: "#CYCLE!" });
    expect(at(b, "D1")).toEqual({ e: "#CYCLE!" });
    expect(at(b, "B6")).toEqual({ e: "#CYCLE!" });
    expect(at(b, "D6")).toBe("x");
    expect(at(b, "A5")).toBe(null);
    // A long chain does not overflow the stack.
    const chain = ["1", ...Array.from({ length: 20000 }, (_, i) => `=A${i + 1}+1`)].join("\n");
    const c = book({ Main: chain });
    expect(at(c, "A20001")).toBe(20001);
  });

  test("dates and percents carry into formulas", () => {
    const b = book({ Main: "2026-03-02,=A1+7,=A1-A1,10%,=D1,=MAX(A1:A1),=TODAY()" });
    expect(b.sheets[0]!.cells[0]!.map((c) => (c && typeof c === "object" ? c.t ?? "" : ""))).toEqual(["d", "d", "", "p", "p", "d", "d"]);
  });

  test("a range open to a column past the last one is a problem of its cell", () => {
    const spec = parseSpec(JSON.stringify({ sheets: [{ id: "a", file: "a.csv" }] }), () => true);
    const { book: b, problems } = buildWorkbook(spec, () => "1,=SUM(A1:ZZZ),=SUM(A1:A)", TODAY);
    expect(problems.map((p) => `${p.cell} ${p.message}`)).toEqual(["B1 ZZZ is not a column"]);
    expect(cellValue(b.sheets[0]!.cells[0]![1]).v).toEqual({ e: "#ERROR!" });
    expect(cellValue(b.sheets[0]!.cells[0]![2]).v).toBe(1);
  });

  test("problems: unreadable formulas, unknown functions, names and sheets, wrong argument counts", () => {
    const spec = parseSpec(JSON.stringify({ sheets: [{ id: "a", file: "a.csv" }] }), () => true);
    const { book: b, problems } = buildWorkbook(spec, () => `=SUM(1,,"=FOO(1)",=Nope!A1,=1+,=foo,=ROUND(),"=IF(1,2,3,4)"\n=SUM(A1,B1),x`, TODAY);
    expect(problems.map((p) => `${p.cell} ${p.message}`)).toEqual([
      expect.stringContaining("A1 a , or ) is missing in SUM( at the end (a formula with commas"),
      "C1 unknown function FOO",
      'D1 no sheet named "Nope"',
      expect.stringContaining("E1 a value is missing"),
      "F1 unknown name foo",
      "G1 ROUND takes 1 to 2 arguments, not 0",
      "H1 IF takes 2 to 3 arguments, not 4",
      expect.stringContaining("A2 a , or ) is missing in SUM("),
    ]);
    expect(cellValue(b.sheets[0]!.cells[0]![2]).v).toEqual({ e: "#NAME?" });
    expect(cellValue(b.sheets[0]!.cells[0]![3]).v).toEqual({ e: "#REF!" });
    expect(cellValue(b.sheets[0]!.cells[0]![4]).v).toEqual({ e: "#ERROR!" });
  });
});
