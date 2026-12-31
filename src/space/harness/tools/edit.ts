import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { clip } from "../../text.ts";
import { alone, asSeen, missingFile, oddOne, pathIn, quotes, unseen, writeWhole } from "../files.ts";
import type { ToolContext, ToolOutcome } from "../types.ts";
import { defineTool, failed } from "./define.ts";

/** A text file taken apart, so that it is written back the way it was. */
export type TextFile = { bom: boolean; /** The text with `\n` line ends only. */ text: string; /** Where in `text` a `\r` stood before the `\n`. */ returns: Set<number>; crlf: boolean };

export function readText(bytes: Uint8Array): TextFile | null {
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  if (raw.includes("\0")) return null;
  const bom = raw.startsWith("\uFEFF");
  if (bom) raw = raw.slice(1);
  if (!raw.includes("\r\n")) return { bom, text: raw, returns: new Set(), crlf: false };
  const parts = raw.split("\r\n"), returns = new Set<number>();
  let at = 0, bare = 0;
  for (const [i, part] of parts.entries()) {
    at += part.length;
    if (i < parts.length - 1) returns.add(at++);
    for (let n = part.indexOf("\n"); n >= 0; n = part.indexOf("\n", n + 1)) bare++;
  }
  return { bom, text: parts.join("\n"), returns, crlf: returns.size > bare };
}

const withReturns = (text: string, crlf: boolean) => (crlf ? text.replace(/\r?\n/g, "\r\n") : text);

/** The file with `next` in place of each `[from, to)` of its text; every line that is not touched keeps its own ending. */
function spliced(file: TextFile, spots: number[], length: number, next: string): string {
  const original = (from: number, to: number) => {
    if (!file.returns.size) return file.text.slice(from, to);
    let out = "", start = from;
    for (let n = file.text.indexOf("\n", from); n >= 0 && n < to; n = file.text.indexOf("\n", n + 1)) {
      out += file.text.slice(start, n) + (file.returns.has(n) ? "\r\n" : "\n");
      start = n + 1;
    }
    return out + file.text.slice(start, to);
  };
  const put = withReturns(next, file.crlf);
  let out = file.bom ? "\uFEFF" : "", at = 0;
  for (const spot of spots) {
    out += original(at, spot) + put;
    at = spot + length;
  }
  return out + original(at, file.text.length);
}

function spotsOf(text: string, wanted: string): number[] {
  const spots: number[] = [];
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + wanted.length)) spots.push(at);
  return spots;
}
const lineAt = (text: string, at: number) => {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < at; i = text.indexOf("\n", i + 1)) n++;
  return n;
};

// ---------------------------------------------------------------- when nothing matches

const NUMBERED = /^\s*\d+(?:\t|→)/;
/** The text without the line numbers of Read, when every line has one. */
export function withoutNumbers(s: string): string | null {
  const lines = s.split("\n");
  const full = lines.filter((l) => l !== "");
  return full.length && full.every((l) => NUMBERED.test(l)) ? lines.map((l) => l.replace(NUMBERED, "")).join("\n") : null;
}

const squeezed = (s: string) => s.replace(/\s+/g, " ").trim();
const unescaped = (s: string) => s.replace(/\\(n|t|"|'|\\)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));

/** Where the lines of `wanted` stand in `lines` when both are seen through `as`; -1 for nowhere. */
function windowOf(lines: string[], wanted: string[], as: (s: string) => string): number {
  const seen = lines.map(as), goal = wanted.map(as);
  outer: for (let i = 0; i + goal.length <= seen.length; i++) {
    for (let j = 0; j < goal.length; j++) if (seen[i + j] !== goal[j]) continue outer;
    return i;
  }
  return -1;
}

function pairs(s: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i + 1 < s.length; i++) out.set(s.slice(i, i + 2), (out.get(s.slice(i, i + 2)) ?? 0) + 1);
  return out;
}
/** How alike two lines are, 0 to 1 (the share of letter pairs they have in common). */
function alike(a: Map<string, number>, an: number, b: string): number {
  if (an < 2 || b.length < 2) return 0;
  let common = 0;
  for (const [k, n] of pairs(b)) common += Math.min(n, a.get(k) ?? 0);
  return (2 * common) / (an - 1 + b.length - 1);
}

/** The place that looks most like `wanted`, by its lines; null when nothing does. */
function nearest(lines: string[], wanted: string[]): number | null {
  const goals = wanted.map(squeezed).map((s) => ({ s, p: pairs(s) })).slice(0, 40);
  // The longest line says most; the places where it is nearly there are compared whole.
  const anchor = goals.reduce((best, g, i) => (g.s.length > goals[best]!.s.length ? i : best), 0);
  const seen = lines.slice(0, 50_000).map((l) => squeezed(l.slice(0, 500)));
  const score = (g: (typeof goals)[number], line: string | undefined) => (line === undefined ? 0 : line === g.s ? 1 : alike(g.p, g.s.length, line));
  const places = seen.map((line, i) => ({ at: i - anchor, near: score(goals[anchor]!, line) })).filter((p) => p.near > 0.5).sort((a, b) => b.near - a.near).slice(0, 20);
  let best: { at: number; score: number } | null = null;
  for (const { at } of places) {
    let sum = 0, weight = 0;
    for (const [j, g] of goals.entries()) {
      sum += score(g, seen[at + j]) * (g.s.length + 1);
      weight += g.s.length + 1;
    }
    if (!best || sum / weight > best.score) best = { at: Math.max(0, at), score: sum / weight };
  }
  return best && best.score > 0.5 ? best.at : null;
}

const excerpt = (lines: string[], from: number, n: number) => lines.slice(from, from + Math.min(n, 30)).map((l) => (l.length > 400 ? `${l.slice(0, 400)}…` : l)).join("\n") + (n > 30 ? "\n…" : "");

/** The character by which the file's line is not the one that was given, when that cannot be seen in it. */
function oddLine(lines: string[], goal: string[], at: number): string {
  const plain = (s: string) => s.replace(/[ \t]+/g, " ").replace(/^ | $/g, "");
  for (const [j, line] of lines.entries()) {
    let from = 0;
    // One line may have been given in part.
    if (goal.length === 1 && line.length <= 2000 && asSeen(line).includes(asSeen(goal[0]!))) while (from < line.length && !asSeen(line.slice(from)).startsWith(asSeen(goal[0]!))) from++;
    const odd = oddOne(plain(line.slice(from)), plain(goal[j]!), "old_string has");
    if (odd) return `Line ${at + j + 1} ${odd}.`;
  }
  return "";
}

/** Why `wanted` is not in the file and what stands there instead: the model's next call should be the right one. */
export function explainMiss(text: string, wanted: string, next: string, path: string): string {
  const said = `old_string is not in ${path}, so nothing was changed.`;
  const lines = text.split("\n"), goal = wanted.replace(/^\n+|\n+$/g, "").split("\n");
  const range = (at: number) => (goal.length === 1 ? `line ${at + 1}` : `lines ${at + 1} to ${Math.min(lines.length, at + goal.length)}`);
  const there = (at: number, why: string, look = true) => {
    const odd = look ? oddLine(lines.slice(at, at + goal.length), goal, at) : "";
    return `${said} ${why}${odd && ` ${odd}`} The file has at ${range(at)}:\n${excerpt(lines, at, goal.length)}\n\nCopy that text exactly into old_string and try again.${odd && " If you cannot write that character, choose an old_string without it."}`;
  };
  const at = windowOf(lines, goal, squeezed);
  if (at >= 0) return there(at, "Only spaces, tabs or indentation differ.");
  const quoted = windowOf(lines, goal, (s) => squeezed(quotes(s)));
  if (quoted >= 0) return there(quoted, "Only quotation marks, dashes or special spaces differ (“ is not \").");
  if (wanted.includes("\\") && text.includes(unescaped(wanted))) return `${said} It is there without the extra backslashes: write line breaks and quotes in old_string as they are in the file, not as \\n or \\".`;
  if (next.length > 10 && text.includes(next)) return `${said} new_string is in the file already (line ${lineAt(text, text.indexOf(next))}): the change may have been made before. Read the file to check.`;
  const seen = (s: string) => squeezed(asSeen(s.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))));
  const sought = goal.length === 1 && seen(wanted);
  let same = windowOf(lines, goal, seen);
  if (same < 0 && sought) same = lines.findIndex((l) => l.length <= 2000 && seen(l).includes(sought));
  if (same >= 0) return there(same, "Only spaces differ, or characters that look alike.");
  const near = nearest(lines, goal);
  if (near === null) return `${said} Nothing in the file looks like it. Read the file again, or Grep for a word of it.`;
  const j = goal.findIndex((g, i) => g !== lines[near + i]);
  const first = goal.length > 1 && j >= 0 ? ` The first line that differs is line ${near + j + 1}.` : "";
  return there(near, `The nearest text is different.${first}`, false);
}

// ---------------------------------------------------------------- the answer

type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };
/** Characters of a line and of all lines together that a client gets to draw: live chat ends a conversation whose event is over 8 MB. */
const DRAWN_LINE = 2000;
const DRAWN = 400_000;
/** The hunks as a client gets them: long lines cut, and none from the one on that makes them too many. */
export function drawn(hunks: Hunk[]): Hunk[] {
  let left = DRAWN;
  const out: Hunk[] = [];
  for (const h of hunks) {
    const lines: string[] = [];
    for (const l of h.lines) {
      if ((left -= Math.min(l.length, DRAWN_LINE)) < 0) return out;
      lines.push(clip(l, DRAWN_LINE));
    }
    out.push({ ...h, lines });
  }
  return out;
}

/** Each change as a hunk with three lines around it, for the clients that draw it; what stands on one line is one change. */
function patchOf(text: string, spots: number[], wanted: string, next: string): Hunk[] {
  const lines = text.split("\n"), hunks: Hunk[] = [];
  let moved = 0;
  for (let i = 0; i < spots.length && hunks.length < 50; ) {
    const spot = spots[i]!, start = spot === 0 ? 0 : text.lastIndexOf("\n", spot - 1) + 1;
    let after = "", at = start, stop = 0;
    do {
      after += text.slice(at, spots[i]) + next;
      at = spots[i++]! + wanted.length;
      stop = text.indexOf("\n", at);
      if (stop < 0) stop = text.length;
    } while (i < spots.length && spots[i]! <= stop);
    const first = lineAt(text, spot) - 1, last = lineAt(text, at) - 1;
    let gone = lines.slice(first, last + 1), come = `${after}${text.slice(at, stop)}`.split("\n");
    let from = first;
    while (gone.length && come.length && gone[0] === come[0]) (gone = gone.slice(1)), (come = come.slice(1)), from++;
    while (gone.length && come.length && gone.at(-1) === come.at(-1)) (gone = gone.slice(0, -1)), (come = come.slice(0, -1));
    const top = lines.slice(Math.max(0, from - 3), from), bottom = lines.slice(from + gone.length, from + gone.length + 3);
    hunks.push({ oldStart: from - top.length + 1, oldLines: top.length + gone.length + bottom.length, newStart: from - top.length + 1 + moved, newLines: top.length + come.length + bottom.length, lines: [...top.map((l) => ` ${l}`), ...gone.map((l) => `-${l}`), ...come.map((l) => `+${l}`), ...bottom.map((l) => ` ${l}`)] });
    moved += come.length - gone.length;
  }
  return drawn(hunks);
}

/** Lines `first` to `last`, numbered as Read numbers them. */
function numbered(lines: string[], first: number, last: number): string[] {
  const rows = lines.slice(first - 1, last).map((l, i) => `${first + i}\t${l.length > 300 ? `${l.slice(0, 300)}…` : l}`);
  return rows.length > 16 ? [...rows.slice(0, 7), `[${rows.length - 14} more lines]`, ...rows.slice(-7)] : rows;
}

/** The changed lines as they are now. */
function nowAt(text: string, spot: number, length: number): string {
  const lines = text.split("\n");
  return numbered(lines, Math.max(1, lineAt(text, spot) - 2), Math.min(lines.length, lineAt(text, spot + length) + 2)).join("\n");
}

/** Rows that the places of one replace_all may take together. */
const PLACES_ROWS = 40;
/** The changed lines of several places as they are now, a line around each; places that touch are one. `spots` are those in the old text, `grown` what each change added to its length. */
function nowAtAll(text: string, spots: number[], length: number, grown: number): string {
  const lines = text.split("\n"), rows: string[] = [];
  const range = (i: number) => {
    const at = spots[i]! + i * grown;
    return { first: Math.max(1, lineAt(text, at) - 1), last: Math.min(lines.length, lineAt(text, at + length) + 1) };
  };
  for (let i = 0; i < spots.length; ) {
    if (rows.length >= PLACES_ROWS) return [...rows, `[${spots.length - i} more places, not shown]`].join("\n");
    const { first, last } = range(i++);
    let end = last;
    for (; i < spots.length && end - first < 16; i++) {
      const next = range(i);
      if (next.first > end + 1) break;
      end = Math.max(end, next.last);
    }
    rows.push(...(rows.length ? ["[…]"] : []), ...numbered(lines, first, end));
  }
  return rows.join("\n");
}

async function edit(path: string, wantedRaw: string, nextRaw: string, all: boolean, ctx: ToolContext): Promise<ToolOutcome> {
  const info = await stat(path).catch((e: NodeJS.ErrnoException) => e);
  let wanted = wantedRaw.replace(/\r\n/g, "\n"), next = nextRaw.replace(/\r\n/g, "\n");
  if (info instanceof Error) {
    if (info.code !== "ENOENT") return failed(`${path} cannot be changed: ${info.message}`);
    if (wanted) return failed(await missingFile(ctx, path));
    await mkdir(dirname(path), { recursive: true });
    ctx.files.saw(path, await writeWhole(path, nextRaw));
    return { content: `Created ${path}.`, detail: { type: "create", filePath: path, structuredPatch: [] } };
  }
  if (info.isDirectory()) return failed(`${path} is a directory. Give the path of a file.`);
  if (!info.isFile()) return failed(`${path} is not a regular file, so it cannot be edited.`);
  const refused = info.size > 0 ? unseen(ctx.files, path, info.mtimeMs) : undefined;
  if (refused) return failed(refused);
  const file = readText(await Bun.file(path).bytes());
  if (!file) return failed(`${path} is not UTF-8 text, so Edit cannot change it. Use Bash with a program that knows its format or encoding (for text in another encoding, \`iconv\`).`);
  if (!wanted && file.text) return failed(`old_string is empty, but ${path} has text in it. Give the text to replace. To add something, put a line that is there into old_string, and the same line with the addition into new_string.`);
  let spots = wanted ? spotsOf(file.text, wanted) : [0];
  let note = "";
  if (!spots.length) {
    // The one repair made without asking: Read's line numbers are never in the file, so what was meant is certain.
    const bare = withoutNumbers(wanted);
    const found = bare ? spotsOf(file.text, bare) : [];
    if (!bare || !found.length) return failed(explainMiss(file.text, bare ?? wanted, next, path));
    wanted = bare;
    next = withoutNumbers(next) ?? next;
    spots = found;
    note = " The line numbers of Read were taken out of old_string; leave them out next time.";
  }
  if (spots.length === 1 && !all && wanted) {
    // Between repeated lines a second place may begin inside the first one.
    const second = file.text.indexOf(wanted, spots[0]! + 1);
    if (second >= 0) spots.push(second);
  }
  if (spots.length > 1 && !all) {
    const where = spots.slice(0, 10).map((s) => lineAt(file.text, s)).join(", ");
    return failed(`old_string is in ${path} ${spots.length} times (lines ${where}${spots.length > 10 ? ", …" : ""}), so nothing was changed. Add lines before or after it so that it fits one place only, or set replace_all to true to change all of them.`);
  }
  const text = spliced(file, spots, wanted.length, next);
  // The person's editor may have saved while this was worked out.
  if ((await stat(path)).mtimeMs !== info.mtimeMs) return failed(`${path} changed just now, while it was being edited. Read it again, then make the change.`);
  ctx.files.saw(path, await writeWhole(path, text), ctx.files.seen(path)?.partial);
  const now = readText(new TextEncoder().encode(text))!.text;
  const places = spots.length > 1 ? `Replaced ${spots.length} places in ${path}.${note} They now read:\n${nowAtAll(now, spots, next.length, next.length - wanted.length)}` : `Edited ${path}.${note} It now reads:\n${nowAt(now, spots[0]!, next.length)}`;
  return { content: places, detail: { filePath: path, oldString: clip(wanted, DRAWN), newString: clip(next, DRAWN), replaceAll: all, structuredPatch: patchOf(file.text, spots, wanted, next) } };
}

export const editTool = defineTool({
  name: "Edit",
  description: `Replaces text in a file: old_string goes, new_string takes its place.
- Read the file first. An edit of a file you have not read, or that changed since, is refused.
- Copy old_string exactly from the file, with its spaces and indentation, without the line numbers Read shows.
- old_string must fit one place only. When it fits several, add a line before or after it, or set replace_all to change every one (to rename something, for example).
- Keep old_string short: the lines that change and one or two around them.
- Prefer Edit to Write for a file that exists. For several changes in one file, call Edit several times.`,
  params: {
    file_path: { type: "string", required: true, about: "The file's path. An absolute path is safest.", also: ["path", "filePath", "file", "filename"] },
    old_string: { type: "string", required: true, about: "The text to replace, exactly as it is in the file.", also: ["oldString", "old_str", "old_text", "oldText"] },
    new_string: { type: "string", required: true, about: "The text to put there. Empty removes old_string.", also: ["newString", "new_str", "new_text", "newText"] },
    replace_all: { type: "boolean", about: "Replace every place old_string is in, not just one. Default false.", also: ["replaceAll"] },
  },
  check: (input) => (input.old_string === input.new_string ? "old_string and new_string are the same, so there is nothing to change." : undefined),
  access: (input, ctx) => ({ kind: "write", paths: [pathIn(ctx, input.file_path)] }),
  run(input, ctx) {
    const path = pathIn(ctx, input.file_path);
    return alone(path, () => edit(path, input.old_string, input.new_string, input.replace_all ?? false, ctx));
  },
});
