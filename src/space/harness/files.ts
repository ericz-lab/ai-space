import { existsSync, type Stats } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { expandHome, writeFileAtomic } from "../host-fs.ts";
import { estimateTokens } from "./model.ts";
import { realTarget, within } from "./real-path.ts";
import { slashed } from "./shell-path.ts";
import type { FileMemory, ToolContext } from "./types.ts";

/**
 * What the file tools share: which file a path of the model's means, what the agent has seen of it, one writer at a
 * time per file, and a write that leaves the old file or the new one, with the mode it had.
 */

export type SeenFile = { mtimeMs: number; partial: boolean };

/** An agent's `FileMemory`; `all` is for whoever watches the files it knows. */
export function createFileMemory(): FileMemory & { all(): [path: string, seen: SeenFile][] } {
  const known = new Map<string, SeenFile>();
  return {
    saw(path, mtimeMs, partial = false) {
      const key = realTarget(path), before = known.get(key);
      // Part of a file that was read whole and has not changed since: still known whole.
      known.set(key, { mtimeMs, partial: partial && !(before?.mtimeMs === mtimeMs && !before.partial) });
    },
    seen: (path) => known.get(realTarget(path)),
    all: () => [...known],
  };
}

type Ranges = { mtimeMs: number; lines: [from: number, to: number][] };
const rangesOf = new WeakMap<FileMemory, Map<string, Ranges>>();

/** Lines `from` to `to` of `total` were shown: the file is known whole once every line has been, in whatever pieces. */
export function sawLines(files: FileMemory, path: string, mtimeMs: number, from: number, to: number, total: number): void {
  let all = rangesOf.get(files);
  if (!all) rangesOf.set(files, (all = new Map()));
  const key = realTarget(path);
  let seen = all.get(key);
  if (seen?.mtimeMs !== mtimeMs) all.set(key, (seen = { mtimeMs, lines: [] }));
  seen.lines.push([from, to]);
  seen.lines.sort((a, b) => a[0] - b[0]);
  let next = 1;
  for (const [a, b] of seen.lines) if (a <= next) next = Math.max(next, b + 1);
  files.saw(path, mtimeMs, next <= total);
}

/** Why a change of the file is refused, or undefined when the agent knows what is in it. `whole`: it is about to be replaced. */
export function unseen(files: FileMemory, path: string, mtimeMs: number, whole = false): string | undefined {
  const seen = files.seen(path);
  if (!seen) return `You have not read ${path} yet. Read it first, then make the change.`;
  if (seen.mtimeMs !== mtimeMs) return `${path} has changed since you last read it (the person, a command or another agent changed it). Read it again, then make the change.`;
  if (whole && seen.partial) return `You have read only a part of ${path}, and Write would replace all of it. Use Edit to change a part, or read the rest first. If all of it is meant to go, delete the file first, then Write it.`;
  return undefined;
}

/** What `text` takes of the model's context: a Chinese character costs about as much as three of English. */
export const tokensOf = (text: string): number => estimateTokens([], [text]);
/** Tokens one answer may take: `most`, and less where a small window would have to be emptied again before the model has read it. */
export const roomFor = (ctx: Pick<ToolContext, "window">, most: number): number => Math.min(most, Math.floor((ctx.window?.() ?? Number.POSITIVE_INFINITY) * 0.15));

const writers = new Map<string, Promise<unknown>>();

/** Runs `work` when every earlier change of the same file is done: two edits in one answer would else lose one. */
export async function alone<T>(path: string, work: () => Promise<T>): Promise<T> {
  const key = realTarget(path);
  const mine = (writers.get(key) ?? Promise.resolve()).then(work, work);
  const settled = mine.catch(() => {});
  writers.set(key, settled);
  try {
    return await mine;
  } finally {
    if (writers.get(key) === settled) writers.delete(key);
  }
}

/**
 * Writes the whole file, through its link when it is one, and returns its new time. The file keeps its mode and its
 * group. One that its owner made read-only is left alone: a rename would not ask.
 */
export async function writeWhole(path: string, data: string | Uint8Array): Promise<number> {
  const target = realTarget(path);
  const before = await stat(target).catch(() => null);
  const mine = before !== null && (process.getuid === undefined || before.uid === process.getuid());
  if (mine && !(before.mode & 0o200)) throw new Error(`${path} is read-only, so nothing was changed. If the person wants it changed, run \`chmod u+w\` on it first.`);
  // A rename would cut a hard link, take the file from its owner, and cannot be done in a closed directory.
  const inPlace = before !== null && (before.nlink > 1 || !mine);
  if (inPlace) await Bun.write(target, data);
  else {
    try {
      await writeFileAtomic(target, data, before ? { mode: before.mode & 0o7777, gid: before.gid } : {});
    } catch (e) {
      if (!before || !isDenied(e)) throw e;
      await Bun.write(target, data);
    }
  }
  return (await stat(target)).mtimeMs;
}

// ---------------------------------------------------------------- paths

/** Where an agent's shell is after a `cd`; keyed by its file memory, the one thing each agent has of its own. */
const shells = new WeakMap<FileMemory, string>();
export function shellDir(ctx: Pick<ToolContext, "files" | "cwd" | "dirs">): string {
  const dir = shells.get(ctx.files);
  return dir && existsSync(dir) && allowedDir(ctx, dir) ? dir : ctx.cwd;
}
export const setShellDir = (ctx: Pick<ToolContext, "files">, dir: string): void => void shells.set(ctx.files, dir);
export function allowedDir(ctx: Pick<ToolContext, "cwd" | "dirs">, dir: string): boolean {
  const real = realTarget(dir);
  return [ctx.cwd, ...ctx.dirs].some((d) => within(realTarget(d), real));
}

/**
 * The absolute path a model's path means. A relative one starts where the shell is, or at the session's directory when
 * only that has it. Links are not resolved: permissions do that (`permissions.ts`).
 */
export function pathIn(ctx: ToolContext, path: string): string {
  const typed = expandHome(path.trim().replace(/^file:\/\//, ""), ctx.env.HOME || homedir());
  if (isAbsolute(typed)) return resolve(typed);
  const here = resolve(shellDir(ctx), typed), root = resolve(ctx.cwd, typed);
  if (here === root || existsSync(here)) return here;
  return existsSync(root) || (!existsSync(dirname(here)) && existsSync(dirname(root))) ? root : here;
}

/** The path as results show it: short inside the session's directory. */
export function shownPath(ctx: Pick<ToolContext, "cwd">, path: string): string {
  return path !== ctx.cwd && within(ctx.cwd, path) ? slashed(relative(ctx.cwd, path)) : path;
}

/** Typographic quotes, dashes and spaces as the plain ones people type. */
export const quotes = (s: string) => s.replace(/[\u2018\u2019\u201A\u2032]/g, "'").replace(/[\u201C\u201D\u201E\u2033]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-").replace(/[\u00A0\u2002-\u200A\u202F\u3000]/g, " ");
/** Text as the eye takes it: also without invisible characters, and full-width or taken-apart letters as the usual ones. */
export const asSeen = (s: string): string => quotes(s).replace(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|[\uFE00-\uFE0F]/g, "").normalize("NFKC");

/** The first character that differs, by its code, when one of the two is none that is on every keyboard. */
export function oddOne(there: string, yours: string, whose: string): string {
  const a = [...there], b = [...yours], at = a.findIndex((c, i) => c !== b[i]);
  const named = (c: string | undefined) => (c ? `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}${asSeen(c).trim() ? ` (${c})` : ""}` : "nothing");
  const [c, d] = at < 0 ? [undefined, b[a.length]] : [a[at], b[at]];
  // More text behind the end is no odd character.
  if (c && d === undefined && asSeen(c).trim()) return "";
  return /[^\x00-\x7e]/.test(`${c ?? ""}${d ?? ""}`) ? `has ${named(c)} where ${whose} ${named(d)}` : "";
}

/** The system says no: by the mode, or on macOS because the person did not let the app in. */
export const isDenied = (e: unknown): boolean => ["EACCES", "EPERM"].includes((e as NodeJS.ErrnoException | null)?.code ?? "");

/** What is at `path`, or why a search cannot start there. */
export async function lookAt(ctx: ToolContext, path: string): Promise<Stats | string> {
  try {
    const info = await stat(path);
    if (info.isDirectory()) await readdir(path);
    else if (info.isFile()) await (await open(path)).close();
    return info;
  } catch (e) {
    const { code, message } = e as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? missingFile(ctx, path) : `${path} cannot be read: ${message}`;
  }
}

/** A search went past these; without a word it would look as if nothing were there. */
export function closedNote(ctx: Pick<ToolContext, "cwd">, closed: string[]): string {
  if (!closed.length) return "";
  const names = closed.sort().slice(0, 3).map((path) => shownPath(ctx, path));
  return `${closed.length} place${closed.length === 1 ? "" : "s"} could not be opened (permission denied): ${names.join(", ")}${closed.length > 3 ? ` and ${closed.length - 3} more` : ""}.`;
}

/** What to say of a file that is not there: where it was looked for, and names that are close. */
export async function missingFile(ctx: ToolContext, path: string): Promise<string> {
  const said = `${path} does not exist.`;
  let dir = dirname(path);
  if (!existsSync(dir)) {
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    return `${said} The directory ${dirname(path)} is not there either; ${dir} is the last part that exists. The working directory is ${shellDir(ctx)}. Use Glob to find the file.`;
  }
  const name = basename(path).toLowerCase(), stem = basename(name, extname(name));
  const names = await readdir(dir).catch(() => []);
  const twin = names.find((n) => asSeen(n) === asSeen(basename(path)));
  const odd = twin && oddOne(twin, basename(path), "you wrote");
  if (odd) return `${said} Did you mean ${join(dir, twin)}? It ${odd}. Write the name with that character; in Bash, a ? in its place fits it.`;
  const near = names.filter((n) => n.toLowerCase() === name || basename(n, extname(n)).toLowerCase() === stem || (stem.length > 3 && n.toLowerCase().includes(stem))).slice(0, 5);
  return near.length ? `${said} Did you mean ${near.map((n) => join(dir, n)).join(" or ")}?` : `${said} The working directory is ${shellDir(ctx)}. Use Glob to find the file.`;
}
