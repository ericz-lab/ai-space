/**
 * What a cell holds once read or worked out: a number, a text, TRUE/FALSE, nothing (blank), or an
 * error value. Dates are numbers, days since 1899-12-30, as spreadsheets count them. Pure.
 */

export const ERRORS = ["#REF!", "#DIV/0!", "#NAME?", "#VALUE!", "#N/A", "#NUM!", "#CYCLE!", "#ERROR!"] as const;
export type ErrCode = (typeof ERRORS)[number];
export type Err = { e: ErrCode };
export type Scalar = number | string | boolean | null | Err;

export const err = (e: ErrCode): Err => ({ e });
export const isErr = (v: unknown): v is Err => typeof v === "object" && v !== null && "e" in v;

/** What a hint says about a number: a date, or a percent (from how it was written or what it came from). */
export type Hint = "d" | "p" | undefined;

const DAY = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);

/** The serial number of a day (month 1-12; out-of-range months and days roll over, as DATE does). */
export function dateSerial(y: number, m: number, d: number): number {
  return Math.round((Date.UTC(y, m - 1, d) - EPOCH) / DAY);
}

/** A serial number's year, month (1-12) and day; the time of day is dropped. */
export function serialParts(n: number): { y: number; m: number; d: number; wd: number } {
  const t = new Date(EPOCH + Math.floor(n) * DAY);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), wd: t.getUTCDay() };
}

/** "2026-03-02" (or 2026/3/2) → its serial; null for anything else. */
export function isoSerial(s: string): number | null {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const n = dateSerial(y, mo, d);
  const back = serialParts(n);
  return back.m === mo && back.d === d ? n : null;
}

export function serialIso(n: number): string {
  const p = serialParts(n);
  return `${String(p.y).padStart(4, "0")}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** Today's serial in this machine's time zone. */
export function todaySerial(now = new Date()): number {
  return dateSerial(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/** A plain number written as text ("12", "-3.5", "1e3", " 7 "); null when it is not one. */
export function numberText(s: string): number | null {
  const t = s.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/**
 * A CSV field as a value: blank, a formula (starts with `=`), a number, a percent ("12%"), a date
 * (2026-03-02), TRUE/FALSE, or text. A leading `'` keeps the rest as text.
 */
export function readLiteral(raw: string): { v: Scalar; hint?: Hint; formula?: string } {
  if (raw === "") return { v: null };
  if (raw.startsWith("'")) return { v: raw.slice(1) };
  if (raw.startsWith("=") && raw.length > 1) return { v: null, formula: raw };
  const n = numberText(raw);
  if (n !== null) return { v: n };
  const t = raw.trim();
  if (/^[+-]?(\d+\.?\d*|\.\d+)%$/.test(t)) return { v: Number(t.slice(0, -1)) / 100, hint: "p" };
  const d = isoSerial(t);
  if (d !== null) return { v: d, hint: "d" };
  const up = t.toUpperCase();
  if (up === "TRUE" || up === "FALSE") return { v: up === "TRUE" };
  return { v: raw };
}
