import { closeSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { cutText } from "../text.ts";
import type { ToolContext } from "./types.ts";

/**
 * Long output. The model gets its start and its end, where a command says what it does and how it went; the whole text
 * stays in a file of the session that the agent can Read or Grep.
 */

/** Characters of one result: some 8,000 tokens. */
export const RESULT_CHARS = 30_000;
/** Days a session's output files are kept. */
const KEEP_DAYS = 7;
/** A command that has written this much is stopped: it is a loop, not output. */
export const MAX_OUTPUT_BYTES = 200 * 1024 * 1024;

type Where = Pick<ToolContext, "home" | "sessionId" | "toolUseId">;

const safe = (s: string) => s.replace(/[^\w.-]+/g, "_").slice(0, 80) || "output";
let swept = false;

/** The directory of the session's output files. */
export function outputDir(where: Pick<Where, "home" | "sessionId">): string {
  const root = join(where.home, "outputs"), dir = join(root, safe(where.sessionId));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!swept) {
    swept = true;
    const old = Date.now() - KEEP_DAYS * 86_400_000;
    for (const name of readdirSync(root)) {
      const path = join(root, name);
      try {
        if (path !== dir && statSync(path).mtimeMs < old) rmSync(path, { recursive: true, force: true });
      } catch {
        /* another process swept it first */
      }
    }
  }
  return dir;
}

/** Terminal output as a person would see it: no colours, and a progress line only in its last state. */
export function plainText(s: string): string {
  // A letter, a backspace and the letter again is how `man` prints bold.
  const text = Bun.stripANSI(s).replace(/[^\n]\x08/g, "").replace(/\r+\n/g, "\n");
  return (text.includes("\r") ? text.replace(/[^\n]*\r(?=[^\n])/g, "") : text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

const count = (n: number, what: string) => `${n.toLocaleString("en-US")} ${what}${n === 1 ? "" : "s"}`;

const whereWhole = (path: string) => `The whole output is in ${path}: Grep it, or Read it with offset and limit.`;

/** The words of a cut result that say where the whole of it is, when they are there. */
export const saidWhereWhole = (text: string): string | undefined => /^\[\.\.\. .* left out here\. (The whole output is in .+)\]$/m.exec(text)?.[1];

/** `start` and `end` with a line between them that says what is missing and where it is. */
function joined(start: string, end: string, missing: string, path: string | undefined): string {
  const where = path ? ` ${whereWhole(path)}` : "";
  return `${start.replace(/\n$/, "")}\n\n[... ${missing} left out here.${where}]\n\n${end.replace(/^\n/, "")}`;
}

/** The first lines that fit `max`, or a cut line when even one does not. */
const startOf = (s: string, max: number) => {
  const cut = cutText(s, max), line = cut.lastIndexOf("\n");
  return line > max / 2 ? cut.slice(0, line) : cut;
};
const endOf = (s: string, max: number) => {
  const cut = s.slice(-max).replace(/^[\uDC00-\uDFFF]/, ""), line = cut.indexOf("\n");
  return line >= 0 && line < max / 2 ? cut.slice(line + 1) : cut;
};

/** `text` in about `max` characters: a third from its start, the rest from its end. */
export function cutMiddle(text: string, max = RESULT_CHARS, path?: string): string {
  if (text.length <= max) return text;
  const start = startOf(text, Math.floor(max / 3)), end = endOf(text, max - Math.floor(max / 3));
  return joined(start, end, count(text.length - start.length - end.length, "character"), path);
}

/** Keeps `text` whole in a file of the session and returns its path. */
export async function keepText(where: Where, text: string, ext = "txt"): Promise<string> {
  const path = join(outputDir(where), `${safe(where.toolUseId)}.${ext}`);
  await Bun.write(path, text, { mode: 0o600 });
  return path;
}

/** `text` as a result may carry it: cut in the middle when it is long, the whole of it kept in a file. */
export async function fitResult(where: Where, text: string, max = RESULT_CHARS): Promise<string> {
  return text.length <= max ? text : cutMiddle(text, max, await keepText(where, text));
}

/** What a command writes, on its way into a file. */
export class OutputFile {
  readonly path: string;
  bytes = 0;
  private fd: number | null;

  constructor(where: Where, name = where.toolUseId) {
    this.path = join(outputDir(where), `${safe(name)}.txt`);
    this.fd = openSync(this.path, "w+", 0o600);
  }

  write(chunk: Uint8Array): void {
    if (this.fd === null) return;
    for (let at = 0; at < chunk.length; ) at += writeSync(this.fd, chunk, at);
    this.bytes += chunk.length;
  }

  /** Bytes `from` to `to` as text; the halves of a character at either end are dropped. */
  slice(from: number, to: number): string {
    const length = Math.max(0, Math.min(to, this.bytes) - from);
    if (!length) return "";
    const buffer = Buffer.alloc(length);
    const fd = this.fd ?? openSync(this.path, "r");
    let got = 0;
    try {
      for (let n = -1; got < length && n !== 0; got += n) n = readSync(fd, buffer, got, length - got, from + got);
    } finally {
      if (this.fd === null) closeSync(fd);
    }
    let start = 0;
    if (from > 0) while (start < 4 && start < got && (buffer[start]! & 0xc0) === 0x80) start++;
    return new TextDecoder().decode(buffer.subarray(start, got)).replace(/\uFFFD{1,3}$/, "");
  }

  /** What came from byte `from` on, in at most `max` characters. */
  text(max = RESULT_CHARS, from = 0): string {
    const size = this.bytes - from;
    // Colours and progress lines go before the length is judged, so more than `max` bytes are read.
    const wide = max * 4;
    if (size <= wide * 2) return cutMiddle(plainText(this.slice(from, this.bytes)), max, this.path);
    const start = startOf(plainText(this.slice(from, from + wide)), Math.floor(max / 3));
    const end = endOf(plainText(this.slice(this.bytes - wide, this.bytes)), max - Math.floor(max / 3));
    return joined(start, end, `about ${count(Math.max(0, size - start.length - end.length), "byte")}`, this.path);
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }

  /** Takes the file away: everything in it was shown. */
  remove(): void {
    this.close();
    rmSync(this.path, { force: true });
  }
}
