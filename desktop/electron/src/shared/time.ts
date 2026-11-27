/**
 * Times as the screens say them, in the machine's local zone (docs/time.md: the API gives
 * instants as UTC ISO strings; the client only displays them). Pure: `now` is passed in.
 */
import { type Lang, t } from "./i18n.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** An API instant (UTC ISO string) as milliseconds; NaN for anything that is not one. */
export function instant(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  return Date.parse(iso);
}

/** Local midnight of the day `ms` falls on. */
export function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Calendar days from the day of `ms` to the day of `now` (0 = same day), DST-safe. */
export function daysBetween(ms: number, now: number): number {
  const a = new Date(ms);
  const b = new Date(now);
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((ub - ua) / DAY);
}

/** Monday 00:00 local of the week `ms` falls in. */
export function startOfWeek(ms: number): number {
  const d = new Date(startOfDay(ms));
  const back = (d.getDay() + 6) % 7; // Monday = 0
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime();
}

const pad = (n: number) => String(n).padStart(2, "0");
export const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const ZH_WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const EN_WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const EN_MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const weekday = (ms: number, lang: Lang) => (lang === "zh" ? ZH_WEEKDAY : EN_WEEKDAY)[new Date(ms).getDay()]!;

/** A calendar date: "11 月 3 日" / "Nov 3", with the year when it is not this year. */
export function dateLabel(ms: number, now: number, lang: Lang): string {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  if (lang === "zh") return `${sameYear ? "" : `${d.getFullYear()} 年 `}${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  return `${EN_MONTH[d.getMonth()]} ${d.getDate()}${sameYear ? "" : `, ${d.getFullYear()}`}`;
}

/** How long ago, for a card: 刚刚 · 10 分钟前 · 3 小时前 · 昨天 · 4 天前 · 11 月 3 日. */
export function relativeTime(ms: number, now: number, lang: Lang): string {
  if (!Number.isFinite(ms)) return "";
  const ago = now - ms;
  if (ago < MIN) return t(lang, "time.justNow");
  if (ago < HOUR) return t(lang, "time.minutes", { n: Math.floor(ago / MIN) });
  const days = daysBetween(ms, now);
  if (days === 0) return t(lang, "time.hours", { n: Math.floor(ago / HOUR) });
  if (days === 1) return t(lang, "time.yesterday");
  if (days < 7) return t(lang, "time.days", { n: days });
  return dateLabel(ms, now, lang);
}

/** The day group of the home list: today, yesterday, earlier this week, last week, else its month. */
export type DayGroup = { key: string; kind: "today" | "yesterday" | "thisWeek" | "lastWeek" | "month"; year: number; month: number };

export function dayGroup(ms: number, now: number): DayGroup {
  const d = new Date(ms);
  const base = { year: d.getFullYear(), month: d.getMonth() };
  const days = daysBetween(ms, now);
  if (days <= 0) return { key: "today", kind: "today", ...base };
  if (days === 1) return { key: "yesterday", kind: "yesterday", ...base };
  const week = startOfWeek(now);
  if (ms >= week) return { key: "thisWeek", kind: "thisWeek", ...base };
  if (ms >= week - 7 * DAY) return { key: "lastWeek", kind: "lastWeek", ...base };
  return { key: `${base.year}-${pad(base.month + 1)}`, kind: "month", ...base };
}

export function dayGroupLabel(g: DayGroup, now: number, lang: Lang): string {
  if (g.kind === "today") return t(lang, "day.today");
  if (g.kind === "yesterday") return t(lang, "day.yesterday");
  if (g.kind === "thisWeek") return t(lang, "day.thisWeek");
  if (g.kind === "lastWeek") return t(lang, "day.lastWeek");
  const sameYear = g.year === new Date(now).getFullYear();
  if (lang === "zh") return `${sameYear ? "" : `${g.year} 年 `}${g.month + 1} 月`;
  return `${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][g.month]}${sameYear ? "" : ` ${g.year}`}`;
}

/** The time column of an All row: 14:32 today and yesterday, 周五 18:20 within two weeks, else the date. */
export function rowTime(ms: number, now: number, lang: Lang): string {
  if (!Number.isFinite(ms)) return "";
  const g = dayGroup(ms, now);
  if (g.kind === "today" && now - ms < 60_000 && now >= ms) return relativeTime(ms, now, lang);
  if (g.kind === "today" || g.kind === "yesterday") return clock(ms);
  if (g.kind === "thisWeek" || g.kind === "lastWeek") return `${weekday(ms, lang)} ${clock(ms)}`;
  return dateLabel(ms, now, lang);
}

/** The detail page's line: 今天 21:40 · 昨天 09:12 · 11 月 3 日 09:12. */
export function whenLabel(ms: number, now: number, lang: Lang): string {
  if (!Number.isFinite(ms)) return "";
  const days = daysBetween(ms, now);
  if (days === 0) return `${t(lang, "day.today")} ${clock(ms)}`;
  if (days === 1) return `${t(lang, "day.yesterday")} ${clock(ms)}`;
  return `${dateLabel(ms, now, lang)} ${clock(ms)}`;
}
