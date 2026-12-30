import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { expandHome } from "../host-fs.ts";

/**
 * Paths for the Develop page (docs/develop.md#paths). Two rules:
 *
 * - Inside a project: every path a route takes for a session's files is resolved to its real path
 *   and must lie in one of the session's roots (its directory, its project's checkout); `..` and NUL
 *   are refused before anything is resolved. `inside` is that check, for the parts that read files.
 * - Choosing a project: `listDirs` lists the sub-directories of any directory, names only, so the
 *   owner can find the one to add. It is the one place this page looks outside its projects.
 */

export class PathError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A path as typed: absolute, without NUL; `~` is the home directory. */
export function typedPath(raw: string): string {
  if (raw.includes("\0")) throw new PathError(400, "a path cannot hold a NUL character");
  const expanded = expandHome(raw, homedir());
  if (!isAbsolute(expanded)) throw new PathError(400, "the path must be absolute");
  return resolve(expanded);
}

/** The real path of an existing directory, or a PathError (404 missing, 400 not a directory). */
export async function realDirectory(path: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new PathError(404, `no such directory: ${path}`);
  }
  const s = await stat(real).catch(() => null);
  if (!s?.isDirectory()) throw new PathError(400, `not a directory: ${path}`);
  return real;
}

/**
 * Make the new folder `name` in the existing directory `parent` and return its real path. Whatever has that
 * name already stays as it is (409): `mkdir` without `recursive` refuses it in the same step.
 */
export async function newDirectory(parent: string, name: string): Promise<string> {
  if (!name || name === "." || name === ".." || /[\\/\x00-\x1f\x7f]/.test(name)) throw new PathError(400, "a folder's name cannot be empty, or hold a slash or a control character");
  const path = join(await realDirectory(parent), name);
  try {
    await mkdir(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new PathError(409, `${path} is there already`);
    throw new PathError(code === "EACCES" || code === "EPERM" || code === "EROFS" ? 403 : 400, `cannot make ${path}: ${(e as Error).message}`);
  }
  return realDirectory(path);
}

/** Whether `path` (already real) is `root` or below it. A name may start with two dots (`..notes`); only `..` itself leads out. */
export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && !rel.split(sep).includes(".."));
}

/**
 * `rel` (relative to the first root, or absolute) resolved to its real path when it lies inside one
 * of `roots`; null when it does not, when it holds `..` or NUL, or when it does not exist. The roots
 * are resolved too, so a project reached through a symlink still matches.
 */
export async function inside(roots: string[], rel: string): Promise<string | null> {
  if (!roots.length || rel.includes("\0") || rel.split(/[\\/]/).includes("..")) return null;
  const real = await realpath(isAbsolute(rel) ? rel : join(roots[0]!, rel)).catch(() => null);
  if (!real) return null;
  for (const root of roots) {
    const r = await realpath(root).catch(() => null);
    if (r && within(r, real)) return real;
  }
  return null;
}

/** One sub-directory as the picker lists it. */
export type DirEntry = { name: string; hidden: boolean; git: boolean };
export type DirListing = { path: string; parent: string | null; git: boolean; entries: DirEntry[]; truncated: boolean };

const MAX_ENTRIES = 2000;

async function isRepo(dir: string): Promise<boolean> {
  return (await stat(join(dir, ".git")).catch(() => null)) !== null;
}

/**
 * The sub-directories of `path` (the home directory when absent), names only, sorted with the
 * hidden ones last; each says whether it is a git repository. A symlink to a directory counts as
 * one; files are never listed.
 */
export async function listDirs(raw: string | null): Promise<DirListing> {
  const path = await realDirectory(raw ? typedPath(raw) : homedir());
  let names: { name: string; dir: boolean; link: boolean }[];
  try {
    names = (await readdir(path, { withFileTypes: true })).map((d) => ({ name: d.name, dir: d.isDirectory(), link: d.isSymbolicLink() }));
  } catch (e) {
    throw new PathError(403, `cannot read ${path}: ${(e as Error).message}`);
  }
  const entries: DirEntry[] = [];
  for (const d of names) {
    const full = join(path, d.name);
    if (!d.dir && !(d.link && (await stat(full).catch(() => null))?.isDirectory())) continue;
    entries.push({ name: d.name, hidden: d.name.startsWith("."), git: await isRepo(full) });
    if (entries.length >= MAX_ENTRIES) break;
  }
  entries.sort((a, b) => Number(a.hidden) - Number(b.hidden) || a.name.localeCompare(b.name));
  const parent = dirname(path);
  return { path, parent: parent === path ? null : parent, git: await isRepo(path), entries, truncated: entries.length >= MAX_ENTRIES };
}
