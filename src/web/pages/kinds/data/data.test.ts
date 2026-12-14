import { expect, test } from "bun:test";
import { compute, hydrate, readSource, type Grid, type Points } from "../../../../space/pages/kinds/data/engine.ts";
import { parseDash } from "../../../../space/pages/kinds/data/format.ts";
import { barChart, dateTick, lineChart, pieChart, scatterChart, sparkline, type ChartText } from "./charts.ts";
import { describeBlock } from "./index.ts";
import { markdown } from "./markdown.ts";
import { fit, niceTicks, timeTicks } from "./scale.ts";

test("nice ticks: whole steps, zero kept for bars, a flat series still has a range", () => {
  expect(niceTicks(3, 97, 5)).toEqual({ lo: 0, hi: 100, ticks: [0, 20, 40, 60, 80, 100] });
  expect(niceTicks(120, 180, 4, true).ticks[0]).toBe(0);
  expect(niceTicks(0.012, 0.047, 4).ticks).toEqual([0.01, 0.02, 0.03, 0.04, 0.05]);
  expect(niceTicks(5, 5, 4, true).ticks.length).toBeGreaterThan(1);
  expect(niceTicks(-40, 60, 5).ticks).toContain(0);
});

test("calendar ticks for dates", () => {
  const m = timeTicks(Date.UTC(2026, 3, 6), Date.UTC(2026, 8, 28), 6);
  expect(m.unit).toBe("month");
  expect(m.ticks[0]).toBe(Date.UTC(2026, 4, 1));
  const d = timeTicks(Date.UTC(2026, 8, 1), Date.UTC(2026, 8, 5), 6);
  expect(d.unit).toBe("day");
  expect(d.ticks.length).toBe(5);
  expect(dateTick(Date.UTC(2026, 8, 1), "month", "en", true)).toBe("Sep 2026");
  expect(dateTick(Date.UTC(2027, 0, 1), "month", "en", false)).toBe("2027");
  expect(dateTick(Date.UTC(2026, 8, 3), "day", "zh", false)).toBe("9月3日");
});

test("markdown-lite escapes and keeps only safe links", () => {
  expect(markdown("## Head\n\nSome **bold** and *it* and `x<y`.\n\n- one\n- two [a](https://x.y)\n\n<script>alert(1)</script> [b](javascript:alert(1))")).toBe(
    '<h4>Head</h4><p>Some <strong>bold</strong> and <em>it</em> and <code>x&lt;y</code>.</p><ul><li>one</li><li>two <a href="https://x.y" target="_blank" rel="noopener noreferrer">a</a></li></ul><p>&lt;script&gt;alert(1)&lt;/script&gt; [b](javascript:alert(1))</p>',
  );
  expect(markdown("1. a\n2. b")).toBe("<ol><li>a</li><li>b</li></ol>");
  expect(fit("A rather long product name", 60)).toMatch(/…$/);
});

const csv = "month,region,sales,price\n2026-01,North,100,3\n2026-01,South,50,4\n2026-02,North,80,3.5\n2026-02,South,90,4.5\n";
const text: ChartText = { lang: "en", other: "Other", y: (v) => String(v), yTick: (v) => String(v) };
const setup = (block: Record<string, unknown>) => {
  const d = parseDash(JSON.stringify({ sources: [{ id: "s", file: "s.csv" }], blocks: [{ id: "b", ...block }] }), () => true);
  const t = hydrate(readSource(d.sources[0]!, csv));
  return { b: d.blocks[0]!, c: compute(d.blocks[0]!, t, t.rows) };
};

test("every mark carries its key, name, value and tooltip", () => {
  const bar = setup({ type: "bar", x: "region", y: "sales", group: "month", stacked: true });
  const svg = barChart(bar.c as Grid, { b: bar.b, w: 400, h: 240, text, title: "t" });
  expect(svg.match(/class="dk-bar"/g)!.length).toBe(4);
  expect(svg).toContain('data-key="b|2026-01-01|North"');
  const line = setup({ type: "line", x: "month", interval: "month", y: "sales", group: "region" });
  const l = lineChart(line.c as Grid, { b: line.b, w: 400, h: 240, text, title: "t" });
  expect(l).toContain('data-key="b|North|2026-02"');
  expect(l).toContain('data-tip="Feb 2026\nNorth: 80"');
  const pie = setup({ type: "pie", x: "region", y: "sales" });
  const p = pieChart(pie.c as Grid, { b: pie.b, w: 200, h: 200, text, title: "t" });
  expect(p.total).toBe(320);
  expect(p.svg.match(/class="dk-slice"/g)!.length).toBe(2);
  const sc = setup({ type: "scatter", x: "price", y: "sales", group: "region", label: "month" });
  const s = scatterChart(sc.c as Points, { b: sc.b, w: 400, h: 240, text, title: "t" });
  expect(s.match(/class="dk-point"/g)!.length).toBe(4);
  expect(sparkline([1, 2, null, 4], 100, 30)).toContain("<path");
  expect(sparkline([1], 100, 30)).toBe("");
});

test("the agent's description of a block names its source and fields", () => {
  const { b } = setup({ type: "line", title: "Sales", x: "month", interval: "month", y: "sales", group: "region", where: { region: ["North"] } });
  expect(describeBlock(b, "s.csv")).toBe('line chart block "Sales" (id `b` in dash.json) from source `s` (s.csv): x month by month; y sales (sum); grouped by region; where region = North');
});
