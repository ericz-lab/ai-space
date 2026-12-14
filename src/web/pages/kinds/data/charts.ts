/**
 * The data kind's SVG charts, drawn as markup at a given size: line and area (stacked or not),
 * bars (grouped, stacked, horizontal), pie and donut, scatter, and the sparkline of a stat. Every
 * mark a person can point at carries `data-key` (what a comment pins to), `data-name` and
 * `data-val` (what the pin and the agent are told) and `data-tip` (the tooltip, lines split by \n).
 * Colors are the kind's palette variables (--dk-c0..7, light and dark in data.css).
 */
import { formatDate, isoDate, OTHER, type Grid, type Lang, type Points, type Value } from "../../../../space/pages/kinds/data/engine.ts";
import type { Block, Interval } from "../../../../space/pages/kinds/data/format.ts";
import { fit, niceTicks, textWidth, timeTicks, type TimeUnit } from "./scale.ts";

export const PALETTE_SIZE = 8;
export const color = (i: number) => `var(--dk-c${i % PALETTE_SIZE})`;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const r1 = (n: number) => Math.round(n * 10) / 10;

export type ChartText = {
  lang: Lang;
  other: string;
  /** A y value for tooltips and labels, and for tick labels (shorter). */
  y(v: number | null): string;
  yTick(v: number): string;
  /** A scatter's x values. */
  x?(v: number): string;
  xTick?(v: number): string;
};

/** The key of an x value in mark keys (dates as ISO). */
export function xKey(v: Value, dateX: boolean, interval?: Interval): string {
  if (v === OTHER) return "other";
  if (v === null) return "";
  return dateX && typeof v === "number" ? isoDate(v, interval) : String(v);
}

/** An x value for people. */
export function xLabel(v: Value, dateX: boolean, interval: Interval | undefined, text: ChartText): string {
  if (v === OTHER) return text.other;
  if (v === null) return "—";
  return dateX && typeof v === "number" ? formatDate(v, interval, text.lang) : String(v);
}

/** A date tick, short: "Sep 3", "Sep", "2026", "Q3". */
export function dateTick(ms: number, unit: TimeUnit, lang: Lang, first: boolean): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const zh = lang === "zh";
  if (unit === "year") return zh ? `${y}年` : String(y);
  if (unit === "quarter") return m === 0 || first ? (zh ? `${y} Q${m / 3 + 1}` : `Q${m / 3 + 1} ${y}`) : `Q${Math.floor(m / 3) + 1}`;
  const month = new Intl.DateTimeFormat(zh ? "zh-CN" : "en-US", { month: "short", timeZone: "UTC" }).format(d);
  if (unit === "month") return m === 0 && !first ? (zh ? `${y}年` : String(y)) : first ? (zh ? `${y}年${month}` : `${month} ${y}`) : month;
  return zh ? `${m + 1}月${d.getUTCDate()}日` : `${month} ${d.getUTCDate()}`;
}

type Mark = { key: string; name: string; val: string; tip: string };
const markAttrs = (m: Mark) => ` data-key="${esc(m.key)}" data-name="${esc(m.name)}" data-val="${esc(m.val)}" data-tip="${esc(m.tip)}"`;

function svgOpen(w: number, h: number, label: string): string {
  return `<svg class="dk-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">`;
}

/** Horizontal grid lines and y tick labels. */
function yAxis(ticks: number[], y: (v: number) => number, left: number, right: number, label: (v: number) => string): string {
  return ticks
    .map((v) => {
      const yy = r1(y(v));
      return `<line class="dk-gl${v === 0 ? " dk-zero" : ""}" x1="${left}" x2="${right}" y1="${yy}" y2="${yy}"/><text class="dk-tick" x="${left - 8}" y="${yy}" text-anchor="end" dominant-baseline="middle">${esc(label(v))}</text>`;
    })
    .join("");
}

/** Labels along the bottom, dropping every other one until they do not meet. */
function xLabels(items: { x: number; text: string }[], y: number, minX: number, maxX: number): string {
  if (!items.length) return "";
  let step = 1;
  const widths = items.map((i) => textWidth(i.text) + 10);
  const fits = (s: number) => {
    for (let i = s; i < items.length; i += s) if (items[i]!.x - items[i - s]!.x < (widths[i]! + widths[i - s]!) / 2) return false;
    return true;
  };
  while (step < items.length && !fits(step)) step++;
  let out = "";
  for (let i = 0; i < items.length; i += step) {
    const it = items[i]!;
    const half = widths[i]! / 2 - 5;
    const anchor = it.x - half < minX - 4 ? "start" : it.x + half > maxX + 4 ? "end" : "middle";
    const x = anchor === "start" ? Math.max(it.x - 4, minX - 4) : anchor === "end" ? Math.min(it.x + 4, maxX + 4) : it.x;
    out += `<text class="dk-tick" x="${r1(x)}" y="${y}" text-anchor="${anchor}">${esc(it.text)}</text>`;
  }
  return out;
}

export type ChartInput = { b: Block; w: number; h: number; text: ChartText; title: string; /** Palette slot of each series (pie: of each slice), so a category keeps its color across charts. */ colors?: number[] };

/** The x positions of a grid's values: time or numbers on a linear scale, text evenly spaced. */
function xPlacement(g: Grid, left: number, right: number, b: Block, text: ChartText) {
  const dateX = g.xCol.type === "date";
  const numeric = g.xCol.type !== "string" && g.xs.every((x) => typeof x === "number");
  if (numeric && g.xs.length > 1) {
    const vals = g.xs as number[];
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const x = (v: number) => left + ((v - lo) / (hi - lo || 1)) * (right - left);
    let ticks: { x: number; text: string }[];
    if (dateX && b.interval && g.xs.length <= 14) {
      const unit: TimeUnit = b.interval;
      ticks = vals.map((v, i) => ({ x: x(v), text: dateTick(v, unit, text.lang, i === 0) }));
    } else if (dateX) {
      const tt = timeTicks(lo, hi, Math.max(2, Math.floor((right - left) / 80)));
      ticks = tt.ticks.map((v, i) => ({ x: x(v), text: dateTick(v, tt.unit, text.lang, i === 0) }));
    } else {
      const nt = niceTicks(lo, hi, Math.max(2, Math.floor((right - left) / 70)));
      ticks = nt.ticks.filter((v) => v >= lo && v <= hi).map((v) => ({ x: x(v), text: text.xTick?.(v) ?? String(v) }));
    }
    return { pos: (i: number) => x(vals[i]!), ticks, dateX };
  }
  const n = g.xs.length;
  const pos = (i: number) => (n === 1 ? (left + right) / 2 : left + (i / (n - 1)) * (right - left));
  return { pos, ticks: g.xs.map((v, i) => ({ x: pos(i), text: xLabel(v, dateX, b.interval, text) })), dateX };
}

/** Line and area charts (an area may be stacked). */
export function lineChart(g: Grid, { b, w, h, text, title, colors }: ChartInput): string {
  const area = b.type === "area";
  const stacked = area && !!b.stacked && g.series.length > 1;
  const n = g.xs.length;
  const tops = g.series.map(() => new Array<number | null>(n).fill(null));
  const bottoms = g.series.map(() => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    let acc = 0;
    g.series.forEach((s, k) => {
      const v = s.values[i] ?? null;
      if (stacked) {
        bottoms[k]![i] = acc;
        acc += v ?? 0;
        tops[k]![i] = acc;
      } else tops[k]![i] = v;
    });
  }
  const all = tops.flat().filter((v): v is number => v !== null);
  const min = all.length ? Math.min(...all) : 0;
  const max = all.length ? Math.max(...all) : 1;
  const zero = area || (min >= 0 && min < max * 0.4);
  const yt = niceTicks(min, max, Math.max(3, Math.min(6, Math.floor(h / 50))), zero);
  const left = Math.ceil(Math.max(...yt.ticks.map((v) => textWidth(text.yTick(v))))) + 14;
  const top = 10;
  const bottom = h - 26;
  const right = w - 14;
  const y = (v: number) => bottom - ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (bottom - top);
  const xp = xPlacement(g, left, right, b, text);
  let svg = svgOpen(w, h, title) + yAxis(yt.ticks, y, left, right, text.yTick);
  svg += xLabels(xp.ticks, h - 8, left, right);
  const marks: string[] = [];
  const dots = n <= 60;
  g.series.forEach((s, k) => {
    const pts: [number, number][] = [];
    const base: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      const v = tops[k]![i];
      if (v === null || v === undefined) continue;
      pts.push([r1(xp.pos(i)), r1(y(v))]);
      base.push([r1(xp.pos(i)), r1(y(stacked ? bottoms[k]![i]! : Math.max(yt.lo, Math.min(0, yt.hi))))]);
    }
    if (!pts.length) return;
    const line = pts.map(([px, py], i) => `${i ? "L" : "M"}${px},${py}`).join("");
    if (area) {
      const poly = `${line}${[...base].reverse().map(([px, py]) => `L${px},${py}`).join("")}Z`;
      svg += `<path class="dk-area${stacked ? " stacked" : ""}" d="${poly}" style="fill:${color(colors?.[k] ?? k)}"/>`;
    }
    svg += `<path class="dk-line" d="${line}" style="stroke:${color(colors?.[k] ?? k)}"/>`;
    for (let i = 0; i < n; i++) {
      const v = s.values[i];
      if (v === null || v === undefined) continue;
      const cx = r1(xp.pos(i));
      const cy = r1(y(tops[k]![i]!));
      const xl = xLabel(g.xs[i]!, xp.dateX, b.interval, text);
      const name = g.series.length > 1 ? `${xl} · ${s.name}` : xl;
      const m = { key: `${b.id}|${s.key}|${xKey(g.xs[i]!, xp.dateX, b.interval)}`, name, val: text.y(v), tip: `${xl}\n${g.series.length > 1 ? `${s.name}: ` : ""}${text.y(v)}` };
      if (dots) svg += `<circle class="dk-dot" cx="${cx}" cy="${cy}" r="${n <= 24 ? 3 : 2}" style="fill:${color(colors?.[k] ?? k)}"/>`;
      marks.push(`<circle class="dk-hit"${markAttrs(m)} cx="${cx}" cy="${cy}" r="9"/>`);
    }
  });
  return `${svg}${marks.join("")}</svg>`;
}

/** Bars: one series, grouped series side by side, or stacked; vertical or horizontal. */
export function barChart(g: Grid, { b, w, h, text, title, colors }: ChartInput): string {
  const horizontal = !!b.horizontal;
  const stacked = !!b.stacked && g.series.length > 1;
  const n = g.xs.length;
  const dateX = g.xCol.type === "date";
  let min = 0;
  let max = 0;
  for (let i = 0; i < n; i++) {
    let pos = 0;
    let neg = 0;
    for (const s of g.series) {
      const v = s.values[i] ?? 0;
      if (stacked) {
        if (v >= 0) pos += v;
        else neg += v;
      } else {
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
    }
    if (stacked) {
      max = Math.max(max, pos);
      min = Math.min(min, neg);
    }
  }
  const labels = g.xs.map((x) => xLabel(x, dateX, b.interval, text));
  const groupN = stacked ? 1 : g.series.length;
  let svg = svgOpen(w, h, title);
  const marks: string[] = [];
  const bar = (i: number, k: number, x: number, y: number, bw: number, bh: number) => {
    const v = g.series[k]!.values[i] ?? null;
    if (v === null) return;
    const s = g.series[k]!;
    const name = g.series.length > 1 ? `${labels[i]} · ${s.name}` : labels[i]!;
    const m = { key: `${b.id}|${s.key}|${xKey(g.xs[i]!, dateX, b.interval)}`, name, val: text.y(v), tip: `${labels[i]}\n${g.series.length > 1 ? `${s.name}: ` : ""}${text.y(v)}` };
    const rx = Math.min(3, bw / 3, bh / 3);
    marks.push(`<rect class="dk-bar"${markAttrs(m)} x="${r1(x)}" y="${r1(y)}" width="${r1(Math.max(bw, 0.5))}" height="${r1(Math.max(bh, 0.5))}" rx="${r1(rx)}" style="fill:${color(colors?.[k] ?? k)}"/>`);
  };
  if (horizontal) {
    const yt = niceTicks(min, max, Math.max(2, Math.min(6, Math.floor(w / 110))), true);
    const labelW = Math.min(Math.max(...labels.map((l) => textWidth(l)), 20) + 4, Math.max(70, w * 0.34));
    const left = Math.ceil(labelW) + 12;
    const right = w - 16;
    const top = 6;
    const bottom = h - 24;
    const x = (v: number) => left + ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (right - left);
    const band = (bottom - top) / Math.max(1, n);
    // Bars stay a readable thickness however few there are.
    const pad = Math.max(Math.min(band * 0.28, 10), (band - 30 * groupN) / 2);
    svg += yt.ticks.map((v) => `<line class="dk-gl${v === 0 ? " dk-zero" : ""}" x1="${r1(x(v))}" x2="${r1(x(v))}" y1="${top}" y2="${bottom}"/>`).join("");
    svg += xLabels(yt.ticks.map((v) => ({ x: x(v), text: text.yTick(v) })), h - 8, left, right);
    for (let i = 0; i < n; i++) {
      const y0 = top + i * band + pad;
      const inner = (band - pad * 2) / groupN;
      svg += `<text class="dk-tick dk-cat" x="${left - 8}" y="${r1(top + i * band + band / 2)}" text-anchor="end" dominant-baseline="middle">${esc(fit(labels[i]!, labelW))}</text>`;
      let pos = 0;
      let neg = 0;
      g.series.forEach((s, k) => {
        const v = s.values[i] ?? null;
        if (v === null) return;
        if (stacked) {
          const from = v >= 0 ? pos : neg;
          const to = from + v;
          if (v >= 0) pos = to;
          else neg = to;
          bar(i, k, x(Math.min(from, to)), y0, Math.abs(x(to) - x(from)), band - pad * 2);
        } else bar(i, k, x(Math.min(0, v)), y0 + k * inner, Math.abs(x(v) - x(0)), inner - (groupN > 1 ? 1 : 0));
      });
    }
  } else {
    const yt = niceTicks(min, max, Math.max(3, Math.min(6, Math.floor(h / 50))), true);
    const left = Math.ceil(Math.max(...yt.ticks.map((v) => textWidth(text.yTick(v))))) + 14;
    const right = w - 10;
    const top = 10;
    const bottom = h - 26;
    const y = (v: number) => bottom - ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (bottom - top);
    const band = (right - left) / Math.max(1, n);
    const pad = Math.max(Math.min(band * 0.2, 14), (band - 72 * groupN) / 2);
    svg += yAxis(yt.ticks, y, left, right, text.yTick);
    const shortLabels = g.xs.map((x, i) => (dateX && b.interval && typeof x === "number" ? dateTick(x, b.interval, text.lang, i === 0) : fit(labels[i]!, Math.max(band * 2, 60))));
    svg += xLabels(shortLabels.map((t, i) => ({ x: left + i * band + band / 2, text: t })), h - 8, left, right);
    for (let i = 0; i < n; i++) {
      const x0 = left + i * band + pad;
      const inner = (band - pad * 2) / groupN;
      let pos = 0;
      let neg = 0;
      g.series.forEach((s, k) => {
        const v = s.values[i] ?? null;
        if (v === null) return;
        if (stacked) {
          const from = v >= 0 ? pos : neg;
          const to = from + v;
          if (v >= 0) pos = to;
          else neg = to;
          bar(i, k, x0, y(Math.max(from, to)), band - pad * 2, Math.abs(y(from) - y(to)));
        } else bar(i, k, x0 + k * inner, y(Math.max(0, v)), inner - (groupN > 1 ? 1 : 0), Math.abs(y(v) - y(0)));
      });
    }
  }
  return `${svg}${marks.join("")}</svg>`;
}

/** A pie or donut of the first series; the legend beside it is the dashboard's. */
export function pieChart(g: Grid, { b, w, h, text, title, colors }: ChartInput): { svg: string; total: number } {
  const s = g.series[0];
  const dateX = g.xCol.type === "date";
  const vals = (s?.values ?? []).map((v) => (v !== null && v > 0 ? v : 0));
  const total = vals.reduce((a, v) => a + v, 0);
  const size = Math.max(60, Math.min(w, h));
  const r = size / 2 - 4;
  const inner = b.donut === false ? 0 : r * 0.62;
  const cx = size / 2;
  const cy = size / 2;
  let svg = svgOpen(size, size, title);
  let a = -Math.PI / 2;
  const pt = (rad: number, ang: number) => `${r1(cx + rad * Math.cos(ang))},${r1(cy + rad * Math.sin(ang))}`;
  g.xs.forEach((x, i) => {
    const v = vals[i]!;
    if (!v || !total) return;
    const da = (v / total) * Math.PI * 2;
    const a2 = a + da;
    const large = da > Math.PI ? 1 : 0;
    const full = da >= Math.PI * 2 - 1e-6;
    const label = xLabel(x, dateX, b.interval, text);
    const pct = new Intl.NumberFormat(text.lang === "zh" ? "zh-CN" : "en-US", { style: "percent", maximumFractionDigits: 1 }).format(v / total);
    const m = { key: `${b.id}|${s!.key}|${xKey(x, dateX, b.interval)}`, name: label, val: `${text.y(s!.values[i] ?? null)} (${pct})`, tip: `${label}\n${text.y(s!.values[i] ?? null)} · ${pct}` };
    let d: string;
    if (full) d = inner ? `M${pt(r, 0)}A${r},${r} 0 1 1 ${pt(r, Math.PI)}A${r},${r} 0 1 1 ${pt(r, 0)}M${pt(inner, 0)}A${inner},${inner} 0 1 0 ${pt(inner, Math.PI)}A${inner},${inner} 0 1 0 ${pt(inner, 0)}Z` : `M${pt(r, 0)}A${r},${r} 0 1 1 ${pt(r, Math.PI)}A${r},${r} 0 1 1 ${pt(r, 0)}Z`;
    else if (inner) d = `M${pt(r, a)}A${r},${r} 0 ${large} 1 ${pt(r, a2)}L${pt(inner, a2)}A${inner},${inner} 0 ${large} 0 ${pt(inner, a)}Z`;
    else d = `M${cx},${cy}L${pt(r, a)}A${r},${r} 0 ${large} 1 ${pt(r, a2)}Z`;
    svg += `<path class="dk-slice"${markAttrs(m)} d="${d}" style="fill:${x === OTHER ? "var(--dk-other)" : color(colors?.[i] ?? i)}"/>`;
    a = a2;
  });
  if (inner && total) svg += `<text class="dk-pie-total" x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="middle">${esc(text.yTick(total))}</text>`;
  return { svg: `${svg}</svg>`, total };
}

/** A scatter plot, one color per group. */
export function scatterChart(p: Points, { b, w, h, text, title, colors }: ChartInput): string {
  const xs = p.points.map((d) => d.x);
  const ys = p.points.map((d) => d.y);
  const yt = niceTicks(ys.length ? Math.min(...ys) : 0, ys.length ? Math.max(...ys) : 1, Math.max(3, Math.min(6, Math.floor(h / 50))));
  const left = Math.ceil(Math.max(...yt.ticks.map((v) => textWidth(text.yTick(v))))) + 14;
  const right = w - 14;
  const top = 10;
  const bottom = h - 26;
  const dateX = p.xCol.type === "date";
  let xTicks: { x: number; text: string }[];
  let xlo: number;
  let xhi: number;
  const xFor = (v: number) => left + ((v - xlo) / (xhi - xlo || 1)) * (right - left);
  if (dateX) {
    xlo = xs.length ? Math.min(...xs) : 0;
    xhi = xs.length ? Math.max(...xs) : 1;
    const tt = timeTicks(xlo, xhi, Math.max(2, Math.floor((right - left) / 80)));
    xTicks = tt.ticks.map((v, i) => ({ x: xFor(v), text: dateTick(v, tt.unit, text.lang, i === 0) }));
  } else {
    const xt = niceTicks(xs.length ? Math.min(...xs) : 0, xs.length ? Math.max(...xs) : 1, Math.max(2, Math.floor((right - left) / 70)));
    xlo = xt.lo;
    xhi = xt.hi;
    xTicks = xt.ticks.map((v) => ({ x: xFor(v), text: text.xTick?.(v) ?? String(v) }));
  }
  const y = (v: number) => bottom - ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (bottom - top);
  let svg = svgOpen(w, h, title) + yAxis(yt.ticks, y, left, right, text.yTick);
  svg += xLabels(xTicks, h - 8, left, right);
  const xText = (v: number) => (dateX ? formatDate(v, undefined, text.lang) : (text.x?.(v) ?? String(v)));
  for (const d of p.points) {
    const k = Math.max(0, p.groups.indexOf(d.group));
    const who = d.label || `${xText(d.x)}, ${text.y(d.y)}`;
    const m = {
      key: `${b.id}|${d.group}|${d.label || `${d.x},${d.y}`}`,
      name: d.label ? `${d.label}${d.group ? ` (${d.group})` : ""}` : who,
      val: `${xText(d.x)}, ${text.y(d.y)}`,
      tip: `${who}${d.group ? `\n${d.group}` : ""}\n${xText(d.x)} · ${text.y(d.y)}`,
    };
    svg += `<circle class="dk-point"${markAttrs(m)} cx="${r1(xFor(d.x))}" cy="${r1(y(d.y))}" r="5" style="fill:${color(colors?.[k] ?? k)}"/>`;
  }
  return `${svg}</svg>`;
}

/** The small line under a stat: its periods, the last one marked. */
export function sparkline(values: (number | null)[], w: number, h: number): string {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
  if (pts.length < 2) return "";
  const lo = Math.min(...pts.map((p) => p[1]));
  const hi = Math.max(...pts.map((p) => p[1]));
  const x = (i: number) => 2 + (i / (values.length - 1)) * (w - 4);
  const y = (v: number) => h - 3 - ((v - lo) / (hi - lo || 1)) * (h - 6);
  const d = pts.map(([i, v], k) => `${k ? "L" : "M"}${r1(x(i))},${r1(y(v))}`).join("");
  const [li, lv] = pts.at(-1)!;
  return `<svg class="dk-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${d}"/><circle cx="${r1(x(li))}" cy="${r1(y(lv))}" r="2.5"/></svg>`;
}
