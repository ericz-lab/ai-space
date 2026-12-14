/**
 * Scales for the data kind's charts, pure: nice linear ticks, calendar ticks for dates, and a text
 * width estimate for margins (a canvas measures when there is one).
 */
import { DAY } from "../../../../space/pages/kinds/data/engine.ts";

/** A step of 1, 2, 2.5 or 5 times a power of ten near `span / count`. */
export function niceStep(span: number, count: number): number {
  if (!(span > 0) || !Number.isFinite(span)) return 1;
  const raw = span / Math.max(1, count);
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

/** The domain widened to whole steps and the ticks in it. Zero is kept in when `zero` (bars, areas). */
export function niceTicks(min: number, max: number, count = 5, zero = false): { lo: number; hi: number; ticks: number[] } {
  if (zero) {
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { lo: 0, hi: 1, ticks: [0, 1] };
  if (min === max) {
    const pad = min === 0 ? 1 : Math.abs(min) * 0.1;
    min -= zero && min >= 0 ? 0 : pad;
    max += pad;
    if (zero && min > 0) min = 0;
  }
  const step = niceStep(max - min, count);
  const lo = Math.floor(min / step + 1e-9) * step;
  const hi = Math.ceil(max / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.abs(v) < step / 1e6 ? 0 : Number(v.toPrecision(12)));
  return { lo, hi, ticks };
}

export type TimeUnit = "day" | "week" | "month" | "quarter" | "year";

/** Calendar ticks inside [min, max] (UTC ms): days, weeks, months, quarters or years, about `count` of them. */
export function timeTicks(min: number, max: number, count = 6): { ticks: number[]; unit: TimeUnit } {
  const span = Math.max(max - min, DAY);
  const steps: [TimeUnit, number, number][] = [
    ["day", 1, DAY], ["day", 2, 2 * DAY], ["week", 1, 7 * DAY], ["week", 2, 14 * DAY],
    ["month", 1, 30 * DAY], ["quarter", 1, 91 * DAY], ["month", 6, 182 * DAY], ["year", 1, 365 * DAY], ["year", 2, 730 * DAY], ["year", 5, 1826 * DAY], ["year", 10, 3652 * DAY],
  ];
  let at = steps.findIndex(([, , ms]) => span / ms <= count);
  if (at < 0) at = steps.length - 1;
  // A coarse step may leave one tick or none inside the range: take finer ones until there are two.
  for (; at > 0; at--) if (calendarTicks(min, max, steps[at]![0], steps[at]![1]).length >= 2) break;
  const [unit, n] = steps[at]!;
  return { ticks: calendarTicks(min, max, unit, n), unit };
}

function calendarTicks(min: number, max: number, unit: TimeUnit, n: number): number[] {
  const ticks: number[] = [];
  const d = new Date(min);
  let t: number;
  if (unit === "day") t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  else if (unit === "week") {
    const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    t = day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
  } else if (unit === "month") t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (d.getUTCMonth() % n), 1);
  else if (unit === "quarter") t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (d.getUTCMonth() % 3), 1);
  else t = Date.UTC(d.getUTCFullYear() - (d.getUTCFullYear() % n), 0, 1);
  const next = (x: number) => {
    const e = new Date(x);
    if (unit === "day") return x + n * DAY;
    if (unit === "week") return x + n * 7 * DAY;
    if (unit === "month") return Date.UTC(e.getUTCFullYear(), e.getUTCMonth() + n, 1);
    if (unit === "quarter") return Date.UTC(e.getUTCFullYear(), e.getUTCMonth() + 3, 1);
    return Date.UTC(e.getUTCFullYear() + n, 0, 1);
  };
  for (let i = 0; t <= max && i < 400; i++, t = next(t)) if (t >= min) ticks.push(t);
  return ticks;
}

let ctx2d: CanvasRenderingContext2D | null | undefined;
/** How wide a label is in px at the charts' font (a canvas when there is one, else an estimate). */
export function textWidth(s: string, size = 11): number {
  if (ctx2d === undefined) {
    try {
      ctx2d = typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
    } catch {
      ctx2d = null;
    }
  }
  if (ctx2d) {
    ctx2d.font = `${size}px -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif`;
    return ctx2d.measureText(s).width;
  }
  let w = 0;
  for (const ch of s) w += /[⺀-￿]/.test(ch) ? size : /[0-9]/.test(ch) ? size * 0.58 : size * 0.55;
  return w;
}

/** A label cut to a width, with an ellipsis. */
export function fit(s: string, width: number, size = 11): string {
  if (textWidth(s, size) <= width) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (textWidth(`${s.slice(0, mid)}…`, size) <= width) lo = mid;
    else hi = mid - 1;
  }
  return lo ? `${s.slice(0, lo)}…` : "…";
}
