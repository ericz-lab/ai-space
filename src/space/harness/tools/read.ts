import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname } from "node:path";
import { sniffImage } from "../../model/images.ts";
import { cutText } from "../../text.ts";
import { missingFile, pathIn, roomFor, sawLines, tokensOf } from "../files.ts";
import type { ToolContext, ToolOutcome } from "../types.ts";
import { defineTool, failed, lines } from "./define.ts";

const MAX_LINES = 2000;
const MAX_LINE = 2000;
/** Tokens of one answer: 80,000 characters of English, 30,000 of Chinese. */
const MAX_TOKENS = 24_000;
/** The API refuses a larger picture. */
const MAX_IMAGE_BYTES = 3_750_000;
/** And one with a longer side; a refusal would end the sight of every other picture too. */
const MAX_IMAGE_SIDE = 8000;
/** Past this the lines after the ones asked for are not counted. */
const COUNT_BYTES = 200 * 1024 * 1024;

type Lines = { shown: string[]; from: number; to: number; total: number; ended: boolean; cutLines: number };

/** Lines `offset` to `offset + limit - 1`, read as a stream: a log may be larger than the memory. */
async function linesOf(path: string, encoding: "utf-8" | "utf-16le" | "utf-16be", offset: number, limit: number, room: number, size: number): Promise<Lines> {
  const out: Lines = { shown: [], from: offset, to: offset - 1, total: 0, ended: true, cutLines: 0 };
  const decoder = new TextDecoder(encoding);
  let rest = "", restLength = 0, full = false, tokens = 0;
  const line = (text: string, length: number) => {
    const n = ++out.total;
    if (n < offset || full) return;
    if (out.shown.length >= limit || tokens >= room) return void (full = true);
    const whole = text.endsWith("\r") ? text.slice(0, -1) : text;
    const long = length > MAX_LINE;
    if (long) out.cutLines++;
    const row = `${n}\t${long ? `${cutText(whole, MAX_LINE)}… [cut: the line has ${length.toLocaleString("en-US")} characters]` : whole}`;
    out.shown.push(row);
    tokens += tokensOf(`${row}\n`);
    out.to = n;
  };
  const take = (text: string) => {
    let at = 0;
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", at)) {
      const part = text.slice(at, end);
      line(rest + part, restLength + part.length);
      rest = "";
      restLength = 0;
      at = end + 1;
    }
    const left = text.slice(at);
    restLength += left.length;
    // Of a line without an end only what can be shown is kept.
    if (rest.length <= MAX_LINE) rest += left.slice(0, MAX_LINE + 100);
  };
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    take(decoder.decode(chunk as Uint8Array, { stream: true }));
    if (full && size > COUNT_BYTES) {
      out.ended = false;
      return out;
    }
  }
  take(decoder.decode());
  if (restLength) line(rest, restLength);
  return out;
}

/** Width and height as the picture's header has them; null when there is none, or the file breaks off. */
function sizeOf(type: string, bytes: Uint8Array): [width: number, height: number] | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (type === "image/png") return b.includes("IEND") ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null;
    if (type === "image/gif") return [b.readUInt16LE(6), b.readUInt16LE(8)];
    if (type === "image/webp") {
      const kind = b.toString("latin1", 12, 16);
      if (kind === "VP8X") return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
      if (kind === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
      const bits = b.readUInt32LE(21);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    // JPEG: one segment after the other, up to the one that begins the frame.
    for (let at = 2; ; ) {
      if (b.readUInt8(at) !== 0xff) return null;
      const mark = b.readUInt8(at + 1);
      if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) return [b.readUInt16BE(at + 7), b.readUInt16BE(at + 5)];
      at += mark === 0xff ? 1 : 2 + b.readUInt16BE(at + 2);
    }
  } catch {
    // Read past the end.
    return null;
  }
}

const EXAMPLES: Record<string, string> = {
  ".pdf": "With Bash, `pdftotext file.pdf -` prints its text when that program is installed.",
  ".zip": "With Bash, `unzip -l` lists what is in it.",
  ".gz": "With Bash, `gzip -dc` prints what is in it.",
  ".tar": "With Bash, `tar -tf` lists what is in it.",
  ".sqlite": "With Bash, `sqlite3 file .schema` shows its tables.",
  ".db": "With Bash, `sqlite3 file .schema` shows its tables when it is an SQLite database.",
};

async function readFile(path: string, offset: number, limit: number, ctx: ToolContext): Promise<ToolOutcome> {
  const info = await stat(path).catch((e: NodeJS.ErrnoException) => e);
  if (info instanceof Error) return failed(info.code === "ENOENT" || info.code === "ENOTDIR" ? await missingFile(ctx, path) : `${path} cannot be read: ${info.message}`);
  if (info.isDirectory()) {
    const names = (await readdir(path, { withFileTypes: true })).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
    return failed(`${path} is a directory, and Read reads files. Use Glob with path "${path}" to find files in it. It has: ${names.slice(0, 40).join(", ") || "nothing"}${names.length > 40 ? `, and ${names.length - 40} more` : ""}.`);
  }
  if (!info.isFile()) return failed(`${path} is not a regular file (a device, a pipe or a socket), so Read does not open it.`);
  const file = Bun.file(path);
  const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
  const image = sniffImage(head);
  if (image) {
    const smaller = "Make a smaller copy with Bash first (macOS: `sips -Z 1600 in.png --out small.png`; ImageMagick: `magick in.png -resize 1600x1600 small.png`) and Read that.";
    if (info.size > MAX_IMAGE_BYTES) return failed(`${path} is a picture of ${(info.size / 1e6).toFixed(1)} MB; at most ${MAX_IMAGE_BYTES / 1e6} MB can be shown. ${smaller}`);
    const bytes = await file.bytes(), size = sizeOf(image, bytes);
    if (!size?.[0] || !size[1]) return failed(`${path} begins like a picture (${image}), but it is damaged or not complete, so it cannot be shown. Make or fetch it again.`);
    if (Math.max(...size) > MAX_IMAGE_SIDE) return failed(`${path} is a picture of ${size[0]} x ${size[1]} pixels; at most ${MAX_IMAGE_SIDE} a side can be shown. ${smaller} To keep a long page legible, cut it into parts instead (\`magick in.png -crop x2000 +repage part-%d.png\`).`);
    const data = Buffer.from(bytes).toString("base64");
    ctx.files.saw(path, info.mtimeMs);
    return {
      content: [{ type: "text", text: `The picture ${path} (${image}, ${info.size.toLocaleString("en-US")} bytes):` }, { type: "image", source: { type: "base64", media_type: image, data } }],
      detail: { type: "image", filePath: path },
    };
  }
  const encoding = head[0] === 0xff && head[1] === 0xfe ? "utf-16le" : head[0] === 0xfe && head[1] === 0xff ? "utf-16be" : "utf-8";
  if (encoding === "utf-8" && head.includes(0)) {
    const how = EXAMPLES[extname(path).toLowerCase()] ?? "With Bash, `file` says what it is and `strings` shows the text in it.";
    return failed(`${path} is a binary file (${info.size.toLocaleString("en-US")} bytes), and Read shows text and pictures. ${how}`);
  }
  if (info.size === 0) {
    ctx.files.saw(path, info.mtimeMs);
    return { content: `${path} is there, but it is empty.`, detail: { type: "text", filePath: path, file: { numLines: 0, startLine: 1, totalLines: 0 } } };
  }
  const got = await linesOf(path, encoding, offset, limit, roomFor(ctx, MAX_TOKENS), info.size);
  if (!got.shown.length) return failed(`${path} has only ${got.total} lines; there is no line ${offset}. Read it with a smaller offset.`);
  // A line that was cut was not seen, whatever is read after it.
  if (got.cutLines) ctx.files.saw(path, info.mtimeMs, true);
  else sawLines(ctx.files, path, info.mtimeMs, got.from, got.to, got.ended ? got.total : Number.MAX_SAFE_INTEGER);
  const more = !got.ended || got.to < got.total;
  const notes = [
    more ? `Lines ${got.from} to ${got.to} of ${got.ended ? got.total : "many more"}. To go on, Read with offset ${got.to + 1}. To find something, use Grep.` : "",
    got.cutLines ? "Long lines were cut; change this file with Edit, not Write." : "",
    encoding !== "utf-8" ? `The file is ${encoding.toUpperCase()}, which Edit cannot change.` : "",
    got.shown.some((l) => l.includes("\uFFFD")) ? "Some bytes are not UTF-8 and show as \uFFFD." : "",
  ].filter(Boolean);
  return {
    content: `${got.shown.join("\n")}${notes.length ? `\n\n[${notes.join(" ")}]` : ""}`,
    detail: { type: "text", filePath: path, file: { numLines: got.shown.length, startLine: got.from, ...(got.ended ? { totalLines: got.total } : {}) } },
  };
}

export const readTool = defineTool({
  name: "Read",
  description: (has) => lines(
    "Reads a file: text, or a picture (PNG, JPEG, GIF, WebP).",
    `- Text comes as numbered lines: the number, a tab, then the line. The number and the tab are not in the file${has("Edit") ? "; leave them out of Edit" : ""}.`,
    `- One call shows up to ${MAX_LINES} lines. When a file is longer, the end of the result says which offset to go on with.`,
    has("Edit") && has("Write") && "- Read a file before you Edit it or Write over it.",
    "- To read several files, call Read for all of them in one answer.",
    `- It does not list directories${has("Glob") ? ": use Glob" : ""}.${has("Grep") ? " To find where something is, use Grep." : ""}`,
  ),
  params: {
    file_path: { type: "string", required: true, about: "The file's path. An absolute path is safest.", also: ["path", "filePath", "file", "filename"] },
    offset: { type: "integer", min: 1, about: "The line to start from, counted from 1. Leave it out to start at the beginning." },
    limit: { type: "integer", min: 1, max: MAX_LINES, about: "How many lines to read. Leave it out unless the file is very long." },
  },
  parallel: true,
  access: (input, ctx) => ({ kind: "read", paths: [pathIn(ctx, input.file_path)] }),
  run: (input, ctx) => readFile(pathIn(ctx, input.file_path), input.offset ?? 1, input.limit ?? MAX_LINES, ctx),
});
