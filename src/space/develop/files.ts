import { lstat, readdir, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { cleanEnv } from "../deploy/deploy.ts";
import { quiet } from "../runtimes/process.ts";
import { fileDownload } from "../file-download.ts";
import { json } from "../http.ts";
import { git } from "../worktrees/git.ts";
import { PathError, inside } from "./paths.ts";

/**
 * A session's files for the Files tab (docs/develop.md#files), read-only: one directory level at a
 * time, and one file's text (or picture). Every path is relative to the session's directory and
 * resolved through `inside`: `..`, NUL, a path that does not exist and a symlink that leads out of
 * the directory are refused alike (404), so a refusal says nothing about what lies outside. `.git`
 * is never listed nor read.
 */

/** One entry of a directory: a symlink is listed as what it points to, marked `link`; one that leads out is `outside`. */
export type TreeEntry = { name: string; path: string; kind: "dir" | "file" | "other"; link: boolean; outside: boolean; ignored: boolean; size: number | null };
export type TreeListing = { path: string; entries: TreeEntry[]; truncated: boolean };

export type FileView = {
  path: string;
  size: number;
  binary: boolean;
  /** The picture's type when the file is one the viewer shows (read through `?raw=1`). */
  image: string | null;
  /** The text, up to `limit` bytes; null for a binary file or a picture. */
  text: string | null;
  truncated: boolean;
  limit: number;
};

export const FILE_LIMITS = {
  /** Entries listed per directory. */
  entries: 2_000,
  /** Text read of one file. */
  textBytes: 512 * 1024,
  /** A picture served. */
  imageBytes: 10 * 1024 * 1024,
} as const;

/** Pictures the viewer shows. SVG is left out: served from this origin it could run script; it shows as text. */
const IMAGES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".ico": "image/x-icon" };
const BINARY_PROBE = 8000;

/** Any case: macOS and Windows find `.git` under `.GIT` too. */
const isGitName = (name: string) => name.toLowerCase() === ".git";
const isGitDir = (rel: string) => rel.split(/[\\/]/).some(isGitName);

/** A path from the browser, relative to the session's directory, resolved and checked; the error never says why. */
async function resolveIn(root: string, rel: string): Promise<string> {
  const clean = rel.replace(/^[\\/]+/, "");
  if (isGitDir(clean)) throw new PathError(404, `no such path in the session's directory: ${rel}`);
  const real = await inside([root], clean || ".");
  // The path it leads to as well: a symlink of another name may point into `.git`.
  if (!real || isGitDir(relative((await inside([root], "."))!, real))) throw new PathError(404, `no such path in the session's directory: ${rel}`);
  return real;
}

const slash = (p: string) => p.split(sep).join("/");

/** Which of `names` (in the directory `dir`) git ignores; none outside a repository. */
async function ignoredOf(dir: string, names: string[]): Promise<Set<string>> {
  if (!names.length) return new Set();
  const proc = Bun.spawn(["git", "check-ignore", "-z", "--stdin"], { cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } });
  quiet(proc.stdin.write(names.map((n) => `${n}\0`).join(""))); // a failure shows in the awaited end()
  await proc.stdin.end();
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return new Set(out.split("\0").filter(Boolean));
}

/** One level of the directory at `rel` (the session's directory itself for ""): directories first, then by name. */
export async function listTree(root: string, rel: string): Promise<TreeListing> {
  const dir = await resolveIn(root, rel);
  const realRoot = (await inside([root], "."))!;
  if (!(await stat(dir)).isDirectory()) throw new PathError(400, `not a directory: ${rel}`);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => !isGitName(n));
  } catch (e) {
    throw new PathError(403, `cannot read ${rel || "."}: ${(e as Error).message}`);
  }
  const truncated = names.length > FILE_LIMITS.entries;
  names = names.sort((a, b) => a.localeCompare(b)).slice(0, FILE_LIMITS.entries);
  const base = slash(relative(realRoot, dir));
  const ignored = (await git(dir, ["rev-parse", "--is-inside-work-tree"])).out === "true" ? await ignoredOf(dir, names) : new Set<string>();
  const entries: TreeEntry[] = [];
  for (const name of names) {
    const full = join(dir, name);
    const l = await lstat(full).catch(() => null);
    if (!l) continue;
    const link = l.isSymbolicLink();
    let s = link ? await stat(full).catch(() => null) : l;
    const outside = link && (await inside([root], join(base, name))) === null;
    if (outside) s = null;
    entries.push({ name, path: base ? `${base}/${name}` : name, kind: s?.isDirectory() ? "dir" : s?.isFile() ? "file" : "other", link, outside, ignored: ignored.has(name), size: s?.isFile() ? s.size : null });
  }
  entries.sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name));
  return { path: base, entries, truncated };
}

/** Whether most characters beyond ASCII are pairs as GB2312 has them: a text in a one-byte Western encoding has its accented letters alone. */
function looksChinese(bytes: Uint8Array): boolean {
  let pairs = 0;
  let others = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! < 0x80) continue;
    if (bytes[i]! >= 0xa1 && bytes[i + 1]! >= 0xa1) (pairs++, i++);
    else others++;
  }
  return pairs > others;
}

/** A file's bytes as text: UTF-8, else GBK (GB18030, which holds GBK and GB2312) when they are that. */
function textOf(bytes: Uint8Array, truncated: boolean): string {
  // `stream`: a cut through a character drops its first bytes rather than failing on them.
  const strict = (encoding: "utf-8" | "gb18030") => {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: truncated });
    } catch {
      return null;
    }
  };
  const text = strict("utf-8") ?? (looksChinese(bytes) ? strict("gb18030") : null);
  if (text !== null) return text;
  const lossy = new TextDecoder().decode(bytes);
  return truncated ? lossy.replace(/�+$/, "") : lossy;
}

/** One file: its size, whether it is binary, its text up to the limit, or that it is a picture. */
export async function readFile(root: string, rel: string): Promise<FileView> {
  const real = await resolveIn(root, rel);
  const s = await stat(real);
  if (!s.isFile()) throw new PathError(400, `not a file: ${rel}`);
  const realRoot = (await inside([root], "."))!;
  const path = slash(relative(realRoot, real));
  const image = IMAGES[extname(real).toLowerCase()] ?? null;
  if (image) return { path, size: s.size, binary: true, image, text: null, truncated: false, limit: FILE_LIMITS.textBytes };
  const bytes = new Uint8Array(await Bun.file(real).slice(0, FILE_LIMITS.textBytes).arrayBuffer());
  if (bytes.subarray(0, BINARY_PROBE).includes(0)) return { path, size: s.size, binary: true, image: null, text: null, truncated: false, limit: FILE_LIMITS.textBytes };
  const truncated = s.size > FILE_LIMITS.textBytes;
  const text = textOf(bytes, truncated);
  return { path, size: s.size, binary: false, image: null, text, truncated, limit: FILE_LIMITS.textBytes };
}

/** A picture's bytes, for the viewer's `<img>`: only the types above, only up to the cap, never anything a browser would run. */
export async function rawImage(root: string, rel: string): Promise<Response> {
  const real = await resolveIn(root, rel);
  const type = IMAGES[extname(real).toLowerCase()];
  if (!type) throw new PathError(415, "only pictures are served raw");
  const s = await stat(real);
  if (!s.isFile()) throw new PathError(400, `not a file: ${rel}`);
  if (s.size > FILE_LIMITS.imageBytes) throw new PathError(413, `the picture is ${s.size} bytes; the viewer shows up to ${FILE_LIMITS.imageBytes}`);
  return new Response(Bun.file(real), { headers: { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" } });
}

/** A file to save, whatever it is: a PDF, a recording, a film the viewer does not show. */
export async function downloadFile(req: Request, root: string, rel: string): Promise<Response> {
  const real = await resolveIn(root, rel).catch((e: unknown) => {
    if (e instanceof PathError && e.status === 404) return null;
    throw e;
  });
  return (real && (await fileDownload(req, real, rel.split(/[\\/]/).at(-1)))) || json({ ok: false, error: `no such file in the session's directory: ${rel}`, reason: "gone" }, 404);
}
