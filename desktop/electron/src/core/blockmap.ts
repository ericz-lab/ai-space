/**
 * What of a release's file is new since another one (docs/electron-desktop.md#updates): electron-builder
 * cuts an archive into blocks by their content and writes their sizes and sums beside it
 * (`<file>.blockmap`, gzipped JSON), so what two archives share is found by comparing the two lists.
 * A wrong list costs a download and nothing else: the whole file's SHA-256 is asked at the end.
 */
import { gunzipSync } from "node:zlib";
import { isFields } from "../../../../src/space/decode.ts";

export type Blocks = { sums: string[]; sizes: number[] };
/** A part of the new file, in its order: `from` where it stands in the old one, or else to be fetched. */
export type Piece = { at: number; size: number; from?: number };

const MAX_JSON = 32 * 1024 * 1024;
/** A shared stretch shorter than this between two new ones is fetched with them: a request costs more. */
const GAP = 64 * 1024;

export const bytesOf = (b: Blocks): number => b.sizes.reduce((n, s) => n + s, 0);
/** What of a plan has to be fetched. */
export const fetched = (pieces: Piece[]): number => pieces.reduce((n, p) => n + (p.from === undefined ? p.size : 0), 0);

/** A `.blockmap` of one archive; null for anything else. */
export function readBlocks(raw: Uint8Array): Blocks | null {
  let o: unknown;
  try {
    o = JSON.parse(gunzipSync(raw, { maxOutputLength: MAX_JSON }).toString("utf8"));
  } catch {
    return null;
  }
  const f = isFields(o) && Array.isArray(o.files) && o.files.length === 1 ? (o.files[0] as unknown) : null;
  if (!isFields(f) || f.offset !== 0 || !Array.isArray(f.checksums) || !Array.isArray(f.sizes)) return null;
  const sums = (f.checksums as unknown[]).filter((s) => typeof s === "string");
  const sizes = (f.sizes as unknown[]).filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0);
  return sums.length === f.checksums.length && sizes.length === f.sizes.length && sums.length === sizes.length ? { sums, sizes } : null;
}

/** How the new file is put together from the old one and what is fetched. */
export function plan(old: Blocks, next: Blocks): Piece[] {
  const where = new Map<string, number>();
  let at = 0;
  old.sums.forEach((s, i) => {
    where.set(`${s}:${old.sizes[i]}`, at);
    at += old.sizes[i]!;
  });
  const pieces: Piece[] = [];
  const add = (p: Piece) => {
    const last = pieces.at(-1);
    if (last && (p.from === undefined ? last.from === undefined : last.from !== undefined && last.from + last.size === p.from)) last.size += p.size;
    else pieces.push(p);
  };
  at = 0;
  next.sums.forEach((s, i) => {
    const size = next.sizes[i]!;
    const from = where.get(`${s}:${size}`);
    add({ at, size, ...(from === undefined ? {} : { from }) });
    at += size;
  });
  const cut = pieces.splice(0);
  const fresh = (p: Piece | undefined) => p !== undefined && p.from === undefined;
  cut.forEach((p, i) => add(p.size < GAP && fresh(cut[i - 1]) && fresh(cut[i + 1]) ? { at: p.at, size: p.size } : { ...p }));
  return pieces;
}
