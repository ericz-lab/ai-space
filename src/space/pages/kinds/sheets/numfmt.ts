/**
 * Number formats: the named ones a sheet.json uses ("integer", "decimal:1", "percent", "currency",
 * "date", "text") and the small spreadsheet pattern language they stand for (`#,##0.00`, `0.0%`,
 * `yyyy-mm-dd`, `"$"#,##0;[Red]-"$"#,##0`), which TEXT() reads too. Pure.
 */
import { type Hint, isErr, type Scalar, serialIso, serialParts } from "./values.ts";

/** The currency symbol stands in a pattern as ¤. */
export const CURRENCY_MARK = "¤";

/** A named format → its pattern; a pattern is checked and kept; null when it is neither. */
export function formatPattern(spec: string): string | null {
  const s = spec.trim();
  const m = /^(integer|decimal|percent|currency|date|text)(?::(\d{1,2}))?$/.exec(s);
  if (m) {
    const n = m[2] === undefined ? undefined : Number(m[2]);
    if (n !== undefined && n > 10) return null;
    const dec = (k: number) => (k > 0 ? `.${"0".repeat(k)}` : "");
    switch (m[1]) {
      case "integer": return "#,##0";
      case "decimal": return `#,##0${dec(n ?? 2)}`;
      case "percent": return `0${dec(n ?? 0)}%`;
      case "currency": return `${CURRENCY_MARK}#,##0${dec(n ?? 2)}`;
      case "date": return "yyyy-mm-dd";
      default: return "@";
    }
  }
  if (!s || s.length > 60 || /[\u0000-\u001f]/.test(s)) return null;
  // A pattern: something that shows a number or a date.
  const bare = s.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "");
  if (/[0#?@]/.test(bare)) return s;
  // A date pattern: only y, m, d and separators.
  return /[ymd]/i.test(bare) && /^[ymd\s\-/.,:]+$/i.test(bare) ? s : null;
}

/** A number the way a spreadsheet shows it before any format: no float noise, no grouping. */
export function general(v: number): string {
  if (Object.is(v, -0)) return "0";
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return String(v);
  const a = Math.abs(v);
  if (a >= 1e15 || a < 1e-9) return v.toExponential(5).replace(/\.?0+e/, "e");
  return String(Number(v.toPrecision(11)));
}

/** Rounds half away from zero to `d` places, past float noise (1.005 → 1.01). */
export function roundTo(x: number, d: number): number {
  const f = 10 ** d;
  const y = Math.abs(x) * f;
  const r = Math.round(Number(y.toPrecision(15)));
  return (Math.sign(x) || 1) * (r / f);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

type Piece = { lit: string } | { tok: string };

/** A section of a pattern as literal pieces and tokens; quotes and backslashes make literals. */
function pieces(section: string): Piece[] {
  const out: Piece[] = [];
  let i = 0;
  while (i < section.length) {
    const ch = section[i]!;
    if (ch === '"') {
      const j = section.indexOf('"', i + 1);
      out.push({ lit: section.slice(i + 1, j < 0 ? undefined : j) });
      i = j < 0 ? section.length : j + 1;
    } else if (ch === "\\" && i + 1 < section.length) {
      out.push({ lit: section[i + 1]! });
      i += 2;
    } else if (ch === "[") {
      // [Red], [$-409] and the like: colors and locales are not drawn.
      const j = section.indexOf("]", i);
      i = j < 0 ? section.length : j + 1;
    } else if (ch === "_" || ch === "*") {
      i += 2;
    } else {
      out.push({ tok: ch });
      i++;
    }
  }
  return out;
}

function isDate(ps: Piece[]): boolean {
  const toks = ps.map((p) => ("tok" in p ? p.tok : "")).join("");
  return /[ydDY]/.test(toks) || (/[mM]/.test(toks) && !/[0#?]/.test(toks));
}

function formatDate(v: number, ps: Piece[]): string {
  const p = serialParts(v);
  const toks = ps.map((x) => ("tok" in x ? x.tok : `\u0000${x.lit}\u0000`)).join("");
  let out = "";
  let i = 0;
  while (i < toks.length) {
    const ch = toks[i]!;
    if (ch === "\u0000") {
      const j = toks.indexOf("\u0000", i + 1);
      out += toks.slice(i + 1, j);
      i = j + 1;
      continue;
    }
    const lower = ch.toLowerCase();
    if (lower === "y" || lower === "m" || lower === "d") {
      let k = i;
      while (k < toks.length && toks[k]!.toLowerCase() === lower) k++;
      const n = k - i;
      if (lower === "y") out += n <= 2 ? String(p.y % 100).padStart(2, "0") : String(p.y);
      else if (lower === "m") out += n === 1 ? String(p.m) : n === 2 ? String(p.m).padStart(2, "0") : n === 3 ? MONTHS[p.m - 1]!.slice(0, 3) : MONTHS[p.m - 1]!;
      else out += n === 1 ? String(p.d) : n === 2 ? String(p.d).padStart(2, "0") : n === 3 ? DAYS[p.wd]!.slice(0, 3) : DAYS[p.wd]!;
      i = k;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function group(int: string): string {
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatNumber(v: number, ps: Piece[], currency: string): string {
  // The number's body: from the first 0/#/? to the last, with the , and . between.
  const isBody = (p: Piece) => "tok" in p && /[0#?,.]/.test(p.tok);
  const first = ps.findIndex((p) => "tok" in p && /[0#?]/.test(p.tok));
  if (first < 0) return ps.map((p) => ("lit" in p ? p.lit : p.tok === CURRENCY_MARK ? currency : p.tok === "@" ? general(v) : p.tok)).join("");
  let last = first;
  while (last + 1 < ps.length && isBody(ps[last + 1]!)) last++;
  const body = ps.slice(first, last + 1).map((p) => (p as { tok: string }).tok).join("");
  const lit = (list: Piece[]) => list.map((p) => ("lit" in p ? p.lit : p.tok === CURRENCY_MARK ? currency : p.tok)).join("");
  const before = ps.slice(0, first);
  const after = ps.slice(last + 1);
  const pct = [...before, ...after].filter((p) => "tok" in p && p.tok === "%").length;
  const [intPat, decPat = ""] = body.split(".");
  const grouped = intPat!.includes(",");
  const minInt = (intPat!.match(/0/g) ?? []).length;
  const maxDec = (decPat.match(/[0#?]/g) ?? []).length;
  const minDec = (decPat.match(/0/g) ?? []).length;
  const x = Math.abs(v) * 100 ** pct;
  let [i, d = ""] = roundTo(x, maxDec).toFixed(maxDec).split(".");
  while (d.length > minDec && d.endsWith("0")) d = d.slice(0, -1);
  if (i === "0" && minInt === 0) i = "";
  i = i!.padStart(minInt, "0");
  const num = (grouped ? group(i) : i) + (d ? `.${d}` : body.includes(".") && minDec > 0 ? "." : "");
  return lit(before) + num + lit(after);
}

/** A number through a pattern; `currency` is put where the pattern has ¤. */
export function applyPattern(v: number, pattern: string, currency = "$"): string {
  const sections = pattern.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  let section = sections[0]!;
  let sign = "";
  if (v < 0) {
    if (sections[1] !== undefined) section = sections[1];
    else sign = "-";
  } else if (v === 0 && sections[2] !== undefined) section = sections[2];
  const ps = pieces(section);
  if (ps.some((p) => "tok" in p && p.tok === "@") && !ps.some((p) => "tok" in p && /[0#?]/.test(p.tok))) return general(v);
  if (isDate(ps)) return formatDate(v, ps);
  const out = formatNumber(v, ps, currency);
  // -0.00 is shown as 0.00.
  return sign && /[1-9]/.test(out) ? sign + out : out;
}

/** What a cell shows: its value through its format, or the format its value came with. */
export function displayValue(v: Scalar, pattern: string | undefined, hint: Hint, currency = "$"): string {
  if (v === null) return "";
  if (isErr(v)) return v.e;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return v;
  if (pattern && pattern !== "@") return applyPattern(v, pattern, currency);
  if (hint === "d") return serialIso(v);
  if (hint === "p") return `${general(Number((v * 100).toPrecision(12)))}%`;
  return general(v);
}

/** The value as a CSV of computed values writes it: plain numbers, dates as yyyy-mm-dd. */
export function rawText(v: Scalar, hint: Hint, pattern?: string): string {
  if (v === null) return "";
  if (isErr(v)) return v.e;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return v;
  const date = hint === "d" || (pattern !== undefined && pattern !== "@" && isDate(pieces(pattern.split(";")[0]!)));
  return date ? serialIso(v) : general(v);
}
