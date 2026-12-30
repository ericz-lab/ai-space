import { stat } from "node:fs/promises";
import { basename } from "node:path";

/**
 * A file of this machine as a download: always an attachment of no particular type, so that an HTML or
 * SVG file a browser would run is never a page on the Space's origin. It is read as it is sent, never
 * whole, and a part of it alone where one is asked for (`Range`: a download that goes on).
 */

/** What keeps an answer a file to save, whatever is in it. */
export const DOWNLOAD_HEADERS = {
  "content-type": "application/octet-stream",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cache-control": "private, no-store",
} as const;

/**
 * The part of a file a request asks for (`Range`), its end not included: how a player reads a video, and
 * Safari plays none from a server that does not answer it. Null: the whole file (no range, several at
 * once, not one in bytes, or for another version of the file, `If-Range`); "none": past its end.
 */
export function rangeOf(req: Request, size: number, etag: string): { start: number; end: number } | "none" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range")?.trim() ?? "");
  if (!m || req.method !== "GET" || (!m[1] && !m[2])) return null;
  const only = req.headers.get("if-range");
  if (only !== null && only !== etag) return null;
  if (!m[1]) return Number(m[2]) && size ? { start: Math.max(0, size - Number(m[2])), end: size } : "none";
  const start = Number(m[1]);
  const last = m[2] ? Number(m[2]) : size - 1;
  if (m[2] && last < start) return null;
  return start < size ? { start, end: Math.min(last + 1, size) } : "none";
}

/** `attachment` with the file's name, in the plain form and in the one that holds any character. */
export function attachmentOf(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const whole = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${whole}`;
}

/** The file at `path`, called `name`, to save; null when no file is there. */
export async function fileDownload(req: Request, path: string, name = basename(path)): Promise<Response | null> {
  const s = await stat(path).catch(() => null);
  if (!s?.isFile()) return null;
  const etag = `"${s.size.toString(36)}-${Math.trunc(s.mtimeMs).toString(36)}"`;
  const headers: Record<string, string> = { ...DOWNLOAD_HEADERS, "content-disposition": attachmentOf(name), "accept-ranges": "bytes", etag };
  const range = rangeOf(req, s.size, etag);
  if (range === "none") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${s.size}` } });
  const { start, end } = range ?? { start: 0, end: s.size };
  headers["content-length"] = String(end - start);
  if (range) headers["content-range"] = `bytes ${start}-${end - 1}/${s.size}`;
  return new Response(range ? Bun.file(path).slice(start, end) : Bun.file(path), { status: range ? 206 : 200, headers });
}
