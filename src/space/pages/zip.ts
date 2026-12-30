/** A small zip reader: the central directory, stored and deflated entries. No zip64, no encryption. */
import { inflateRawSync } from "node:zlib";
import { gbkText, strictText } from "../encoding.ts";

export type ZipEntry = { path: string; bytes: Uint8Array };

export class ZipError extends Error {}

/** The flag of an entry whose name is UTF-8. */
const UTF8_NAME = 0x800;

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/**
 * How to read the archive's names. An entry says when its name is UTF-8; many tools write UTF-8 without saying so
 * (macOS), and Windows writes Chinese names as GBK. The names together tell which, as one alone may be too short to.
 */
function nameReader(unsaid: Uint8Array[]): (name: Uint8Array) => string {
  const gbk = gbkText(Buffer.concat(unsaid.flatMap((name) => [name, new Uint8Array([10])]))) !== null;
  return (name) => {
    const utf8 = strictText(name, "utf-8");
    if (utf8 !== null && (!gbk || /[^\0-\u07ff]/.test(utf8))) return utf8;
    return (gbk ? strictText(name, "gb18030") : null) ?? new TextDecoder().decode(name);
  };
}

export function readZip(bytes: Uint8Array, limits: { maxBytes: number; maxFiles: number }): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: the last 0x06054b50 within the final 64 KiB + 22 bytes.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError("not a zip file");
  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  if (count > limits.maxFiles) throw new ZipError(`too many files (${count} > ${limits.maxFiles})`);
  const out: ZipEntry[] = [];
  let total = 0;
  const unsaid: Uint8Array[] = [];
  for (let n = 0, p = at; n < count && p + 46 <= bytes.length; n++) {
    const nameLen = view.getUint16(p + 28, true);
    if (!(view.getUint16(p + 8, true) & UTF8_NAME)) unsaid.push(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  const nameOf = nameReader(unsaid);
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) throw new ZipError("broken central directory");
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const csize = view.getUint32(at + 20, true);
    const usize = view.getUint32(at + 24, true);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = bytes.subarray(at + 46, at + 46 + nameLen);
    const path = flags & UTF8_NAME ? new TextDecoder().decode(name) : nameOf(name);
    at += 46 + nameLen + extraLen + commentLen;
    if (path.endsWith("/")) continue; // a directory
    if (flags & 1) throw new ZipError(`encrypted entry: ${path}`);
    if (csize === 0xffffffff || usize === 0xffffffff) throw new ZipError("zip64 is not supported");
    total += usize;
    if (total > limits.maxBytes) throw new ZipError("the archive is larger than the limit");
    if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) throw new ZipError(`broken entry: ${path}`);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = bytes.subarray(start, start + csize);
    let data: Uint8Array;
    if (method === 0) data = raw;
    else if (method === 8) {
      try {
        data = new Uint8Array(inflateRawSync(raw, { maxOutputLength: Math.max(usize, 1) }));
      } catch {
        throw new ZipError(`broken entry: ${path}`); // damaged data, or more of it than the directory says
      }
    }
    else throw new ZipError(`unsupported compression method ${method}: ${path}`);
    if (data.length !== usize) throw new ZipError(`size mismatch: ${path}`);
    out.push({ path, bytes: data });
  }
  return out;
}
