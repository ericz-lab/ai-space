/**
 * Time and number text for the panel, without React: the one place each is written. The helpers
 * take the panel language (docs/i18n.md) and read their words from messages.ts; English is the
 * default so scripts and tests need not pass one.
 */
import type { Schedule } from "../space/scheduler/types.ts";
import { LOCALE, type Lang, translate } from "./messages.ts";

// ---------------------------------------------------------------- zone

/**
 * This browser's IANA zone, or UTC when it gives none (docs/time.md: the person's detected zone).
 * Sent with every shortcut run so relative dates resolve in it, given to a new budget and a new
 * schedule.
 */
export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// ---------------------------------------------------------------- times

/** "just now", "5 min ago", "2 h ago", "3 d ago": a time in a sentence or a list's meta line. */
export const relTime = (iso: string | number, lang: Lang = "en") => {
  const ms = typeof iso === "number" ? iso : new Date(iso).getTime();
  const m = Math.round((Date.now() - ms) / 60000);
  if (Number.isNaN(m)) return "";
  if (m < 1) return translate(lang, "time.justNow");
  if (m < 60) return translate(lang, "time.minAgo", { n: m });
  const h = Math.round(m / 60);
  return h < 24 ? translate(lang, "time.hAgo", { n: h }) : translate(lang, "time.dAgo", { n: Math.round(h / 24) });
};

const isoMs = (iso: string) => (iso ? Date.parse(iso) || 0 : 0);

/**
 * "now", "5m", "3h", "2d", then the date: the narrower relative time of a row's corner (the Orders
 * list and board). Whole units counted down, where relTime rounds; the iPhone and Android clients
 * port it.
 */
export function shortAgo(iso: string, lang: Lang, now = Date.now()): string {
  const ms = now - isoMs(iso);
  if (!Number.isFinite(ms) || !isoMs(iso)) return "";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return translate(lang, "orders.ago.now");
  if (m < 60) return translate(lang, "orders.ago.m", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return translate(lang, "orders.ago.h", { n: h });
  const d = Math.floor(h / 24);
  if (d < 7) return translate(lang, "orders.ago.d", { n: d });
  return new Date(isoMs(iso)).toLocaleDateString(LOCALE[lang], { month: "short", day: "numeric" });
}

/** Forward-looking counterpart of relTime. */
export const untilTime = (iso: string, lang: Lang = "en") => {
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return "";
  if (ms < 30_000) return translate(lang, "time.now");
  const m = Math.round(ms / 60000);
  if (m < 1) return translate(lang, "time.inLessMin");
  if (m < 60) return translate(lang, "time.inMin", { n: m });
  const h = Math.round(m / 60);
  return h < 24 ? translate(lang, "time.inH", { n: h }) : translate(lang, "time.inD", { n: Math.round(h / 24) });
};

/** The time of a moment, with its day when that is not today: "15:00", "Dec 28, 15:00". */
export const localTime = (at: number, lang: Lang = "en", now = Date.now()) =>
  new Date(at).toLocaleString(LOCALE[lang], { hour: "numeric", minute: "2-digit", ...(new Date(at).toDateString() === new Date(now).toDateString() ? {} : { month: "short", day: "numeric" }) });

/** A date and time in the language's locale. */
export const dateTime = (iso: string | number, lang: Lang = "en") => new Date(iso).toLocaleString(LOCALE[lang]);

/** "500 ms", "42s", "3m 5s", "1h 2m", "1d 1h"; in Chinese "42 秒", "3 分 5 秒", "1 小时 2 分". */
export const fmtDuration = (ms: number, lang: Lang = "en") => {
  const t = (key: Parameters<typeof translate>[1], vars: Record<string, number>) => translate(lang, key, vars);
  if (ms < 1000) return t("time.ms", { n: Math.max(0, Math.round(ms)) });
  const s = Math.round(ms / 1000);
  if (s < 60) return t("time.s", { s });
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? t("time.ms_", { m, s: s % 60 }) : t("time.m", { m });
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? t("time.hm", { h, m: m % 60 }) : t("time.h", { h });
  const d = Math.floor(h / 24);
  return h % 24 ? t("time.dh", { d, h: h % 24 }) : t("time.d", { d });
};

/** A task's schedule in words: "every 30m", "once at …", a cron with its zone, "no schedule". */
export const scheduleText = (s: Schedule, lang: Lang = "en") => {
  if (s.kind === "manual") return translate(lang, "time.manual");
  if (s.kind === "every") return translate(lang, "time.every", { duration: fmtDuration(s.everyMs, lang) });
  if (s.kind === "cron") return s.tz ? `${s.expr} (${s.tz})` : s.expr;
  return translate(lang, "time.onceAt", { date: dateTime(s.at, lang) });
};

// ---------------------------------------------------------------- token counts
// Two formats on purpose: a usage table lines its figures up with a capital unit and more digits,
// a transcript's footer keeps the count short.

// The unit and its digits are chosen by the rounded figure, so 999,950 is 1.00M, not 1000K.

/** A usage figure: 1234 → 1.2K, 1234567 → 1.23M, 2689400000 → 2.69B; a missing figure is a dash. */
export const fmtTokens = (n: number | undefined): string => {
  if (n === undefined) return "–";
  if (n >= 999_950_000) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 999_500) return `${(n / 1e6).toFixed(n >= 9_995_000 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 9_950 ? 0 : 1)}K`;
  return String(n);
};

/** A count in a transcript (Develop): 950, 12.3k, 42k, 1.2M. */
export function fmtTokensShort(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_500) return `${(n / 1000).toFixed(n < 9_950 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
