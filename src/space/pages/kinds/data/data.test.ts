import { describe, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { previewHandler } from "../../api.ts";
import type { PageError } from "../../errors.ts";
import { editorMessage } from "../../prompt.ts";
import { siteHandler } from "../../sites.ts";
import { enc, memoryStore as setup } from "../../testing.ts";
import {
  aggregate, applyFilters, applyQuery, blockRows, bucket, checkBlocks, compute, dataView, defaultFilters, filterQuery,
  formatDate, formatNumber, hydrate, loadData, OTHER, parseCsv, problemOf, readSource, toCsv, toDate, type DashData, type Grid, type Stat, type TableOut,
} from "./engine.ts";
import { parseDash, type Dash } from "./format.ts";
import { data } from "./index.ts";

const EXAMPLE = new URL("../../../../../skills/publish-page/examples/data/", import.meta.url);

/** The example folder as uploads. */
function exampleUploads(): { path: string; bytes: Uint8Array }[] {
  const root = Bun.fileURLToPath(EXAMPLE);
  const out: { path: string; bytes: Uint8Array }[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(join(root, dir))) {
      const rel = dir ? `${dir}/${f}` : f;
      if (statSync(join(root, rel)).isDirectory()) walk(rel);
      else out.push({ path: rel, bytes: new Uint8Array(require("node:fs").readFileSync(join(root, rel))) });
    }
  };
  walk("");
  return out;
}

const code = (fn: () => unknown) => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return (e as PageError).code;
  }
};

describe("dash.json", () => {
  const has = (...files: string[]) => (p: string) => files.includes(p);
  const base = { sources: [{ id: "s", file: "s.csv" }], blocks: [{ id: "a", type: "bar", x: "k", y: "v" }] };
  const parse = (o: unknown, files = has("s.csv")) => parseDash(typeof o === "string" ? o : JSON.stringify(o), files);

  test("defaults: one source is every block's and filter's, spans by type", () => {
    const d = parse({ ...base, filters: [{ column: "k", type: "multi" }], blocks: [...base.blocks, { id: "t", type: "text", text: "hi" }, { id: "n", type: "stat", y: "v" }] });
    expect(d.blocks[0]).toMatchObject({ id: "a", source: "s", x: "k", y: ["v"], span: 6, title: "" });
    expect(d.blocks[1]).toMatchObject({ type: "text", span: 12, text: "hi" });
    expect(d.blocks[2]!.span).toBe(3);
    expect(d.filters[0]).toMatchObject({ id: "k", source: "s", column: "k", columns: ["k"], type: "multi" });
  });

  test("every mistake has its code", () => {
    expect(code(() => parse("{nope"))).toBe("data_invalid");
    expect(code(() => parse({ sources: [], blocks: [] }))).toBe("data_invalid");
    expect(code(() => parse({ ...base, sources: [{ id: "s", file: "t.csv" }] }))).toBe("data_source_missing");
    expect(code(() => parse({ ...base, sources: [{ id: "s", file: "s.xlsx" }] }, () => true))).toBe("data_invalid");
    expect(code(() => parse({ ...base, sources: [{ id: "s", file: "../s.csv" }] }, () => true))).toBe("data_invalid");
    expect(code(() => parse({ ...base, blocks: [{ id: "a", type: "radar" }] }))).toBe("data_unknown_block");
    expect(code(() => parse({ ...base, blocks: [{ id: "a", type: "text", text: "" }, { id: "a", type: "text", text: "" }] }))).toBe("data_duplicate_id");
    expect(code(() => parse({ ...base, filters: [{ column: "k", source: "zzz" }] }))).toBe("data_unknown_source");
    expect(code(() => parse({ ...base, blocks: [{ id: "a", type: "bar", span: 13 }] }))).toBe("data_invalid");
    expect(code(() => parse({ ...base, blocks: [{ id: "a", type: "bar", agg: "mode" }] }))).toBe("data_invalid");
    expect(code(() => parse({ ...base, sources: [{ id: "s", file: "s.csv", link: "javascript:alert(1)" }] }))).toBe("data_invalid");
  });

  test("a block naming a column the source lacks is not a publish error: it is a problem of that block", () => {
    const d = parse({ ...base, blocks: [{ id: "a", type: "bar", x: "k", y: "nope" }, { id: "b", type: "bar", x: "k", y: "v" }] });
    const w = readSource(d.sources[0]!, "k,v\na,1\n");
    const all: DashData = { dash: d, sources: { s: w } };
    expect(checkBlocks(all)).toEqual([{ id: "a", title: "", problem: 'source "s" has no column "nope"' }]);
    expect(problemOf({ ...d.blocks[1]!, y: ["k"] }, d, () => w.columns)).toMatchObject({ code: "type", column: "k" });
    expect(problemOf({ ...d.blocks[1]!, source: "x" }, d, () => undefined)).toMatchObject({ code: "source" });
  });
});

describe("sources", () => {
  test("CSV: quotes, CRLF, BOM, types inferred or declared", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","he said ""hi"""\r\n1,\n')).toEqual([["a", "b"], ["x, y", 'he said "hi"'], ["1", ""]]);
    const w = readSource({ id: "s", title: "s", file: "s.csv", columns: [{ name: "code", type: "string" }] }, "day,n,code,label\n2026-09-01,\"1,200\",007,a\n2026-09-02,3.5,008,b\n");
    expect(w.columns.map((c) => c.type)).toEqual(["date", "number", "string", "string"]);
    expect(w.rows[0]).toEqual([Date.UTC(2026, 8, 1), 1200, "007", "a"]);
  });

  test("JSON sources and their errors", () => {
    const s = { id: "j", title: "j", file: "j.json", columns: [] };
    expect(readSource(s, '[{"a":1,"b":"x"},{"a":2,"c":true}]').columns.map((c) => c.name)).toEqual(["a", "b", "c"]);
    expect(readSource(s, '{"rows":[{"a":1}]}').rows).toEqual([[1]]);
    expect(code(() => readSource(s, '{"a":1}'))).toBe("data_source_invalid");
    expect(code(() => readSource({ ...s, file: "s.csv" }, 'a,"b\n1,2'))).toBe("data_source_invalid");
    expect(code(() => readSource({ ...s, file: "s.csv" }, "a,a\n1,2"))).toBe("data_source_invalid");
    expect(code(() => readSource({ ...s, columns: [{ name: "zz", type: "number" }] }, '[{"a":1}]'))).toBe("data_unknown_column");
  });

  test("dates", () => {
    expect(toDate("2026")).toBe(Date.UTC(2026, 0, 1));
    expect(toDate("2026/9/3")).toBe(Date.UTC(2026, 8, 3));
    expect(toDate("2026-09-03T10:00:00Z")).toBe(Date.UTC(2026, 8, 3, 10));
    expect(toDate("Sept 3")).toBeNull();
    // 2026-09-03 is a Thursday: its week starts Monday the 31st of August.
    expect(bucket(Date.UTC(2026, 8, 3), "week")).toBe(Date.UTC(2026, 7, 31));
    expect(bucket(Date.UTC(2026, 8, 3), "quarter")).toBe(Date.UTC(2026, 6, 1));
  });
});

describe("blocks compute from rows", () => {
  const csv = "day,region,product,sales,orders\n2026-01-05,North,A,100,4\n2026-01-20,South,A,50,1\n2026-02-03,North,B,30,3\n2026-02-10,South,B,70,2\n2026-02-11,South,A,,1\n";
  const dash = (blocks: unknown[], filters: unknown[] = []) => parseDash(JSON.stringify({ sources: [{ id: "s", file: "s.csv" }], filters, blocks }), () => true);
  const table = (d: Dash) => hydrate(readSource(d.sources[0]!, csv));
  const run = (block: Record<string, unknown>, filters: unknown[] = [], state?: Record<string, unknown>) => {
    const d = dash([{ id: "b", ...block }], filters);
    const t = table(d);
    const st = { ...defaultFilters(d), ...(state ?? {}) } as ReturnType<typeof defaultFilters>;
    return compute(d.blocks[0]!, t, blockRows(d.blocks[0]!, d, t, st));
  };

  test("aggregations", () => {
    const rows = [{ v: 1 }, { v: 3 }, { v: null }, { v: 10 }];
    expect(aggregate(rows, "v", "sum")).toBe(14);
    expect(aggregate(rows, "v", "avg")).toBeCloseTo(14 / 3);
    expect(aggregate(rows, "v", "count")).toBe(4);
    expect(aggregate(rows, "v", "median")).toBe(3);
    expect(aggregate(rows, "v", "min")).toBe(1);
    expect(aggregate([{ v: 10, n: 4 }, { v: 2, n: 1 }], "v", "sum", "n")).toBe(12 / 5);
  });

  test("a bar by category, grouped into series, sorted by total", () => {
    const g = run({ type: "bar", x: "product", y: "sales", group: "region" }) as Grid;
    expect(g.xs).toEqual(["A", "B"]);
    expect(g.series.map((s) => [s.name, s.values])).toEqual([["North", [100, 30]], ["South", [50, 70]]]);
  });

  test("a line by month, a limit with Other on a pie, a where", () => {
    const g = run({ type: "line", x: "day", interval: "month", y: ["sales", "orders"] }) as Grid;
    expect(g.xs).toEqual([Date.UTC(2026, 0, 1), Date.UTC(2026, 1, 1)]);
    expect(g.series.map((s) => s.values)).toEqual([[150, 100], [5, 6]]);
    const pie = run({ type: "pie", x: "region", y: "sales", limit: 1 }) as Grid;
    expect(pie.xs).toEqual(["North", OTHER]);
    expect(pie.series[0]!.values).toEqual([130, 120]);
    const w = run({ type: "bar", x: "product", y: "sales", where: { region: "South" } }) as Grid;
    expect(w.series[0]!.values).toEqual([70, 50]);
  });

  test("a stat compares its last period with the one before", () => {
    const s = run({ type: "stat", x: "day", interval: "month", y: "sales" }) as Stat;
    expect([s.value, s.prev, s.values]).toEqual([100, 150, [150, 100]]);
    const per = run({ type: "stat", y: "sales", per: "orders" }) as Stat;
    expect(per.value).toBe(250 / 11);
  });

  test("a grouped table with totals and a sort", () => {
    const t = run({ type: "table", group: "region", columns: ["region", "sales", { column: "orders", agg: "max" }], sort: "-sales", totals: true }) as TableOut;
    expect(t.rows).toEqual([["North", 130, 4], ["South", 120, 2]]);
    expect(t.totals).toEqual([null, 250, 4]);
  });

  test("filters: select, multi, date range and search, and in a query string", () => {
    const filters = [
      { id: "r", column: "region", type: "select" },
      { id: "p", column: "product", type: "multi" },
      { id: "d", column: "day", type: "date" },
      { id: "q", column: ["region", "product"], type: "search" },
    ];
    const sum = (state: Record<string, unknown>) => (run({ type: "stat", y: "sales" }, filters, state) as Stat).value;
    expect(sum({})).toBe(250);
    expect(sum({ r: "North" })).toBe(130);
    expect(sum({ p: ["B"] })).toBe(100);
    expect(sum({ p: [] })).toBeNull();
    expect(sum({ d: { from: Date.UTC(2026, 1, 1), to: Date.UTC(2026, 1, 3) } })).toBe(30);
    expect(sum({ q: "sou" })).toBe(120);
    const d = dash([{ id: "b", type: "stat", y: "sales" }], filters);
    const state = { ...defaultFilters(d), p: ["A", "B"], d: { from: Date.UTC(2026, 1, 1), to: null } };
    const q = filterQuery(d, state);
    expect(q.toString()).toBe("p=A&p=B&d=2026-02-01..");
    expect(applyQuery(d, defaultFilters(d), q)).toEqual(state);
    expect(applyFilters(table(d), "s", d, state).length).toBe(3);
  });

  test("the rows behind a block, as CSV", () => {
    const d = dash([{ id: "b", type: "line", x: "day", interval: "month", y: "sales", group: "region" }]);
    const t = table(d);
    const c = compute(d.blocks[0]!, t, t.rows);
    expect(toCsv(dataView(d.blocks[0]!, c))).toBe("day,North,South\r\n2026-01,100,50\r\n2026-02,30,70\r\n");
  });

  test("number and date formats", () => {
    expect(formatNumber(1234.5, "currency:USD", "en")).toBe("$1,235");
    expect(formatNumber(12.345, "currency:USD:2", "en")).toBe("$12.35");
    expect(formatNumber(0.1234, "percent", "en")).toBe("12%");
    expect(formatNumber(0.05, "percent:1", "en")).toBe("5.0%");
    expect(formatNumber(1_234_567, "compact", "en")).toBe("1.2M");
    expect(formatNumber(42, "integer", "en", "kg")).toBe("42 kg");
    expect(formatNumber(null, undefined, "en")).toBe("—");
    expect(formatDate(Date.UTC(2026, 8, 1), "month", "en")).toBe("Sep 2026");
    expect(formatDate(Date.UTC(2026, 8, 1), "quarter", "zh")).toBe("2026 年第 3 季度");
  });
});

describe("the data kind in W-Pages", () => {
  test("the example publishes as a data page, every block can be drawn, and its numbers hold", async () => {
    const { store } = setup();
    const s = await store.publish({ name: "coffee", uploads: exampleUploads() });
    expect(s.kind).toBe("data");
    const files = store.versions("coffee")[0]!;
    expect(files.kind).toBe("data");
    const vfiles = store.files("coffee")!.files;
    const readFile = async (p: string) => (vfiles[p] ? await store.objects.get(vfiles[p]!.sha) : null);
    const d = (await data.viewData!({ store, files: vfiles, readFile })) as DashData;
    expect(checkBlocks(d)).toEqual([]);
    expect(Object.keys(d.sources)).toEqual(["sales", "accounts", "lineup"]);
    const types = new Set(d.dash.blocks.map((b) => b.type));
    for (const t of ["stat", "line", "area", "bar", "pie", "scatter", "table", "text"]) expect(types.has(t as never)).toBe(true);
    // Every block computes without throwing, with the default filters.
    for (const b of d.dash.blocks.filter((x) => x.type !== "text")) {
      const t = hydrate(d.sources[b.source!]!);
      expect(() => compute(b, t, blockRows(b, d.dash, t, defaultFilters(d.dash)))).not.toThrow();
    }
    const accounts = d.dash.blocks.find((b) => b.id === "active-accounts")!;
    const at = hydrate(d.sources.accounts!);
    expect((compute(accounts, at, blockRows(accounts, d.dash, at, {})) as Stat).value).toBe(26);
  });

  test("publish refuses a broken source and a filter on a column the data lacks", async () => {
    const { store } = setup();
    const dash = (o: unknown) => ({ path: "dash.json", bytes: enc(JSON.stringify(o)) });
    const csv = { path: "s.csv", bytes: enc("k,v\na,1\n") };
    const blocks = [{ id: "a", type: "bar", x: "k", y: "v" }];
    await expect(store.publish({ name: "d", uploads: [dash({ sources: [{ id: "s", file: "s.csv" }], blocks }), { path: "s.csv", bytes: enc('k,"v\n') }] })).rejects.toMatchObject({ code: "data_source_invalid" });
    await expect(store.publish({ name: "d", uploads: [dash({ sources: [{ id: "s", file: "s.csv" }], filters: [{ column: "zz" }], blocks }), csv] })).rejects.toMatchObject({ code: "data_unknown_column" });
    await expect(store.publish({ name: "d", uploads: [dash({ sources: [{ id: "s", file: "nope.csv" }], blocks }), csv] })).rejects.toMatchObject({ code: "data_source_missing" });
    // A block with a wrong column still publishes; it is reported by _k/check.
    const ok = await store.publish({ name: "d", uploads: [dash({ sources: [{ id: "s", file: "s.csv" }], blocks: [...blocks, { id: "b", type: "bar", x: "k", y: "zz" }] }), csv] });
    expect(ok.kind).toBe("data");
    const h = siteHandler(store, { domain: "" });
    expect(await (await h(new Request("http://x/p/d/_k/check"))).json()).toEqual({ blocks: [{ id: "b", title: "", problem: 'source "s" has no column "zz"' }] });
  });

  test("the pages port: the dashboard at the root, sources and block CSV under _k/", async () => {
    const { store } = setup();
    await store.publish({ name: "coffee", uploads: exampleUploads() });
    const h = siteHandler(store, { domain: "" });
    const root = await h(new Request("http://x/p/coffee/"));
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("<title>Harbor &amp; Pine Coffee Roasters");
    expect(html).toContain('"weekly-revenue"');
    expect(html).not.toContain("overlay");
    const src = await h(new Request("http://x/p/coffee/_k/source/accounts"));
    expect(src.headers.get("content-type")).toContain("text/csv");
    expect(src.headers.get("content-disposition")).toContain("accounts.csv");
    expect((await src.text()).startsWith("account,segment")).toBe(true);
    const all = await (await h(new Request("http://x/p/coffee/_k/block/channel-share.csv"))).text();
    expect(all.replace("﻿", "").split("\r\n")[0]).toBe("Channel,Revenue");
    const online = await (await h(new Request("http://x/p/coffee/_k/block/channel-share.csv?channel=Online%20shop"))).text();
    expect(online.trim().split("\r\n").length).toBe(2);
    expect((await h(new Request("http://x/p/coffee/_k/block/notes.csv"))).status).toBe(404);
    expect((await h(new Request("http://x/p/coffee/_k/source/nope"))).status).toBe(404);
    // The files stay reachable as published.
    expect((await h(new Request("http://x/p/coffee/sources/products.json"))).status).toBe(200);
    // And in the app's sandboxed preview.
    const pre = await previewHandler(store)(new Request("http://x/pages/preview/coffee@1/_k/source/lineup"));
    expect(pre.status).toBe(200);
  });

  test("the agent is told it is a dashboard", () => {
    const m = editorMessage({ name: "coffee", version: 1, url: "u", kind: data }, "fix", [], { workDir: "/w", publish: "space pages publish", first: true });
    expect(m).toContain("This page is a data dashboard");
    expect(m).toContain("dash.json and the data files it names");
  });

  test("the skill's example is a valid dash.json whose blocks can all be drawn", async () => {
    const md = await Bun.file(new URL("../../../../../skills/publish-page/kinds/data.md", import.meta.url)).text();
    expect(md.startsWith("# Data pages")).toBe(true);
    expect(md).toContain("\nUse when: ");
    expect(md).toContain("\nWords: ");
    const json = /```json\n([\s\S]+?)\n```/.exec(md)![1]!;
    const d = parseDash(json, () => true);
    const csv = "week,channel,product,bags,revenue,orders\n2026-04-06,Cafés,Kenya,10,240,8\n2026-07-06,Online,Guji,12,264,6\n";
    const all = await loadData(d, async () => enc(csv));
    expect(checkBlocks(all)).toEqual([]);
  });

  test("loadData reads every source of a checked dash.json", async () => {
    const d = parseDash(JSON.stringify({ sources: [{ id: "s", file: "s.csv" }], blocks: [{ id: "t", type: "text", text: "x" }] }), () => true);
    const out = await loadData(d, async () => enc("a\n1\n"));
    expect(out.sources.s!.rows).toEqual([[1]]);
  });
});

test("a block naming a column its data lacks publishes, with a warning", async () => {
  const { checkUpload } = await import("../../store.ts");
  const root = new URL("../../../../../skills/publish-page/examples/data/", import.meta.url);
  const dash = JSON.parse(await Bun.file(new URL("dash.json", root)).text());
  dash.blocks.push({ id: "broken", type: "bar", title: "Broken", source: dash.sources[0].id, x: "no_such_column" });
  const uploads = [{ path: "dash.json", bytes: new TextEncoder().encode(JSON.stringify(dash)) }];
  for (const s of dash.sources) uploads.push({ path: s.file, bytes: new Uint8Array(await Bun.file(new URL(s.file, root)).arrayBuffer()) });
  const { warnings } = checkUpload(uploads);
  expect(warnings).toEqual([{ code: "data_block_problem", text: expect.stringContaining("block broken") }]);
});
