import { closeSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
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
const dirOf = (where: Pick<Where, "home" | "sessionId">) => join(where.home, "outputs", safe(where.sessionId));
let swept = false;

/** The directory of the session's output files. */
export function outputDir(where: Pick<Where, "home" | "sessionId">): string {
  const dir = dirOf(where), root = dirname(dir);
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
  const text = Bun.stripANSI(s).replace(/[^\n]\x08/g, "").replace(/(?<!\r)\r+\n/g, "\n");
  // Both patterns begin only where a run or a line does: tried from every character, one long line took seconds.
  return (text.includes("\r") ? text.replace(/(?<![^\n])[^\n]*\r(?=[^\n])/g, "") : text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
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

/** `text` as a result may carry it: cut in the middle when it is long, the whole of it kept in a file, where the disk takes one. */
export async function fitResult(where: Where, text: string, max = RESULT_CHARS): Promise<string> {
  return text.length <= max ? text : cutMiddle(text, max, await keepText(where, text).catch(() => undefined));
}

/** Bytes at the end of an output that are kept in memory where the disk takes no more: all that one result reads. */
const TAIL = RESULT_CHARS * 8;

/**
 * What a command writes, on its way into a file. Where the file cannot be made or written (a full disk), it holds what
 * went in before, and memory the last of what came after: a command that failed to free the disk must still be heard.
 */
export class OutputFile {
  readonly path: string;
  bytes = 0;
  private fd: number | null = null;
  private closed = false;
  /** How many of the bytes the file holds; all of them until a write fails. */
  private kept = 0;
  private failure = "";
  /** The last `held` bytes, once a write has failed. */
  private last = new Uint8Array(0);
  private held = 0;

  constructor(where: Where, name = where.toolUseId) {
    this.path = join(dirOf(where), `${safe(name)}.txt`);
    try {
      outputDir(where);
      this.fd = openSync(this.path, "w+", 0o600);
    } catch (e) {
      this.failure = String(e instanceof Error ? e.message : e);
    }
  }

  write(chunk: Uint8Array): void {
    if (this.closed) return;
    let at = 0;
    if (this.fd !== null && !this.failure) {
      try {
        while (at < chunk.length) at += writeSync(this.fd, chunk, at);
      } catch (e) {
        this.failure = String(e instanceof Error ? e.message : e);
      }
      this.kept += at;
    }
    this.bytes += chunk.length;
    if (at < chunk.length) this.hold(chunk.subarray(at));
  }

  private hold(chunk: Uint8Array): void {
    if (!this.last.length) this.last = new Uint8Array(TAIL * 2);
    if (chunk.length >= TAIL) this.held = 0;
    else if (this.held + chunk.length > this.last.length) {
      this.last.copyWithin(0, this.held - TAIL, this.held);
      this.held = TAIL;
    }
    const end = chunk.subarray(-TAIL);
    this.last.set(end, this.held);
    this.held += end.length;
  }

  /** The path, while the file has all of the output. */
  get whole(): string | undefined {
    return this.failure ? undefined : this.path;
  }

  /** What to say when some of the output is not in the file, else "". */
  get problem(): string {
    return this.held ? `The output could not be kept in a file (${this.failure}); what is not shown of it is lost.` : "";
  }

  /** Bytes `from` to `to` as text; the halves of a character at either end are dropped. Where some are lost, only what comes before them. */
  slice(from: number, to: number): string {
    const end = Math.min(to, this.bytes);
    if (end <= from) return "";
    const parts: Uint8Array[] = [];
    if (from < this.kept) parts.push(this.read(from, Math.min(end, this.kept)));
    const next = Math.max(from, this.kept), held = this.bytes - this.held;
    if (end > next && next >= held) parts.push(this.last.subarray(next - held, end - held));
    const buffer = Buffer.concat(parts);
    let start = 0;
    if (from > 0) while (start < 4 && start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
    return new TextDecoder().decode(buffer.subarray(start)).replace(/\uFFFD{1,3}$/, "");
  }

  private read(from: number, to: number): Uint8Array {
    const buffer = Buffer.alloc(to - from);
    const fd = this.fd ?? openSync(this.path, "r");
    let got = 0;
    try {
      for (let n = -1; got < buffer.length && n !== 0; got += n) n = readSync(fd, buffer, got, buffer.length - got, from + got);
    } finally {
      if (this.fd === null) closeSync(fd);
    }
    return buffer.subarray(0, got);
  }

  /** What came from byte `from` on, in at most `max` characters. */
  text(max = RESULT_CHARS, from = 0): string {
    const size = this.bytes - from;
    // Colours and progress lines go before the length is judged, so more than `max` bytes are read.
    const wide = max * 4;
    if (size <= wide * 2) return cutMiddle(plainText(this.slice(from, this.bytes)), max, this.whole);
    const start = startOf(plainText(this.slice(from, from + wide)), Math.floor(max / 3));
    const end = endOf(plainText(this.slice(this.bytes - wide, this.bytes)), max - Math.floor(max / 3));
    return joined(start, end, `about ${count(Math.max(0, size - start.length - end.length), "byte")}`, this.whole);
  }

  close(): void {
    this.closed = true;
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }

  /** Takes the file away: everything in it was shown. */
  remove(): void {
    this.close();
    try {
      rmSync(this.path, { force: true });
    } catch {
      /* no file was made, or it stays until it is swept: the output was shown all the same */
    }
  }
}
