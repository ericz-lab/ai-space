/**
 * A1 addresses: columns as letters (A, B, …, Z, AA), rows from 1. Inside, rows and columns are
 * 0-based indexes. A box is inclusive; an open end (`B2:B`, `C:D`, `3:5`) reaches to MAX_ROW /
 * MAX_COL and is clamped to the sheet's size where it is read. Pure: server and viewer share it.
 */

/** The last row and column an address can name (as large spreadsheets have). */
export const MAX_ROW = 1_048_575;
export const MAX_COL = 16_383;

export type Box = { r1: number; c1: number; r2: number; c2: number };

export function colName(c: number): string {
  let s = "";
  let n = c + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** "A" → 0, "AA" → 26; -1 for anything else. */
export function colIndex(s: string): number {
  if (!/^[A-Za-z]{1,3}$/.test(s)) return -1;
  let n = 0;
  for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1 <= MAX_COL ? n - 1 : -1;
}

export function cellName(r: number, c: number): string {
  return `${colName(c)}${r + 1}`;
}

/** "B4" (or "$B$4") → { r: 3, c: 1 }; null when it is not a cell address. */
export function parseCell(s: string): { r: number; c: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(s.trim());
  if (!m) return null;
  const c = colIndex(m[1]!);
  const r = Number(m[2]) - 1;
  if (c < 0 || r < 0 || r > MAX_ROW) return null;
  return { r, c };
}

/**
 * A range in settings or formulas: a cell ("B4"), cells ("B2:D9"), columns ("B", "B:D"), rows
 * ("3", "3:5") or an open column from a cell ("B2:B"). Null when it is none of these.
 */
export function parseBox(s: string): Box | null {
  const t = s.trim().replace(/\$/g, "");
  let m: RegExpExecArray | null;
  const order = (b: Box): Box => ({ r1: Math.min(b.r1, b.r2), c1: Math.min(b.c1, b.c2), r2: Math.max(b.r1, b.r2), c2: Math.max(b.c1, b.c2) });
  if ((m = /^([A-Za-z]{1,3}\d{1,7})(?::([A-Za-z]{1,3}\d{1,7}))?$/.exec(t))) {
    const a = parseCell(m[1]!);
    const b = m[2] ? parseCell(m[2]) : a;
    return a && b ? order({ r1: a.r, c1: a.c, r2: b.r, c2: b.c }) : null;
  }
  if ((m = /^([A-Za-z]{1,3}\d{1,7}):([A-Za-z]{1,3})$/.exec(t))) {
    const a = parseCell(m[1]!);
    const c = colIndex(m[2]!);
    return a && c >= 0 ? { r1: a.r, c1: Math.min(a.c, c), r2: MAX_ROW, c2: Math.max(a.c, c) } : null;
  }
  if ((m = /^([A-Za-z]{1,3})(?::([A-Za-z]{1,3}))?$/.exec(t))) {
    const a = colIndex(m[1]!);
    const b = m[2] ? colIndex(m[2]) : a;
    return a >= 0 && b >= 0 ? { r1: 0, c1: Math.min(a, b), r2: MAX_ROW, c2: Math.max(a, b) } : null;
  }
  if ((m = /^(\d{1,7})(?::(\d{1,7}))?$/.exec(t))) {
    const a = Number(m[1]) - 1;
    const b = m[2] ? Number(m[2]) - 1 : a;
    if (a < 0 || b < 0 || a > MAX_ROW || b > MAX_ROW) return null;
    return { r1: Math.min(a, b), c1: 0, r2: Math.max(a, b), c2: MAX_COL };
  }
  return null;
}

/** "B4" for one cell, "B2:D9" for more. */
export function boxName(b: Box): string {
  const a = cellName(b.r1, b.c1);
  return b.r1 === b.r2 && b.c1 === b.c2 ? a : `${a}:${cellName(b.r2, b.c2)}`;
}

export function inBox(b: Box, r: number, c: number): boolean {
  return r >= b.r1 && r <= b.r2 && c >= b.c1 && c <= b.c2;
}
