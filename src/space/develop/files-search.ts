import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { inside } from "./paths.ts";

/**
 * `@` file search for the Develop page's composer (docs/develop.md#composer): the files and
 * directories of a session's directory, matched by name and path and ranked. In a git repository
 * the list is `git ls-files` (tracked, plus untracked files that are not ignored); elsewhere a
 * bounded walk that skips the usual heavy directories. The list of a directory is kept for a few
 * seconds, so a query per keystroke does not list it again. Every path answered is resolved
 * through `inside()`: a symlink that leads out of the session's roots is dropped.
 */

/** The bounds, stated once (docs/develop.md#composer). */
export const SEARCH_LIMITS = {
  /** Paths answered per query. */
  results: 50,
  /** Files read from `git ls-files`; a larger repository is searched in its first ones. */
  gitFiles: 200_000,
  /** Entries a walk visits, its depth and its time. */
  walkEntries: 20_000,
  walkDepth: 12,
  walkMs: 2_000,
  /** How long `git ls-files` may take. */
  gitMs: 5_000,
  /** How long a directory's list is kept, and how many directories are kept. */
  cacheMs: 10_000,
  cacheDirs: 8,
  /** The longest query. */
  query: 200,
} as const;

/** Directories a walk (not a git repository) does not enter. */
export const WALK_SKIP = new Set([".git", ".hg", ".svn", "node_modules", "bower_components", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".cache", ".next", ".nuxt", ".turbo", "dist", "build", "out", "target", "coverage", ".gradle", ".idea", "Pods", "DerivedData"]);

export type Entry = { path: string; dir: boolean };
export type FileHit = Entry;
export type FileList = { entries: Entry[]; source: "git" | "walk"; truncated: boolean };
export type FileSearch = { files: FileHit[]; source: "git" | "walk"; truncated: boolean };

// ---------------------------------------------------------------- ranking (pure)

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Whether `q` (lower case) starts at a word of `name`: after `-`, `_`, `.`, a space, a digit run, or a camelCase hump. */
export function wordPrefix(name: string, q: string): boolean {
  const lower = name.toLowerCase();
  for (let i = 1; i < name.length; i++) {
    const prev = name[i - 1]!;
    const cur = name[i]!;
    const boundary = "-_. ".includes(prev) || (prev >= "a" && prev <= "z" && cur >= "A" && cur <= "Z") || (/\d/.test(cur) && !/\d/.test(prev));
    if (boundary && lower.startsWith(q, i)) return true;
  }
  return false;
}

/** Whether every character of `q` appears in `s` in order. */
export function subsequence(s: string, q: string): boolean {
  let j = 0;
  for (let i = 0; i < s.length && j < q.length; i++) if (s[i] === q[j]) j++;
  return j === q.length;
}

/**
 * The tier of one path for a query (lower is better), or -1 when it does not match. A query
 * without `/` is matched against the name first: exact name 0, name prefix 1, word prefix 2, in the
 * name 3, in the path 4, a subsequence of the name 5, of the path 6. A query with `/` is matched
 * against the whole path: exact 0, prefix 1, at a segment 2, in the path 3, a subsequence 6.
 */
export function tier(path: string, q: string): number {
  const p = path.toLowerCase();
  if (q.includes("/")) {
    const qq = q.replace(/\/+$/, "") || q;
    if (p === qq) return 0;
    if (p.startsWith(qq)) return 1;
    if (p.includes(`/${qq}`)) return 2;
    if (p.includes(qq)) return 3;
    return subsequence(p, q) ? 6 : -1;
  }
  const name = base(path);
  const n = name.toLowerCase();
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  if (wordPrefix(name, q)) return 2;
  if (n.includes(q)) return 3;
  if (p.includes(q)) return 4;
  if (subsequence(n, q)) return 5;
  return subsequence(p, q) ? 6 : -1;
}

const depth = (path: string) => path.split("/").length;

/**
 * The best `limit` entries for `query`: by tier, then the shallower, the shorter, then by name. An
 * empty query lists the top of the directory: its directories, then its files, then deeper ones.
 */
export function rankPaths(entries: Entry[], query: string, limit: number = SEARCH_LIMITS.results): FileHit[] {
  const q = query.trim().normalize("NFC").toLowerCase().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!q) {
    return [...entries].sort((a, b) => depth(a.path) - depth(b.path) || Number(b.dir) - Number(a.dir) || a.path.localeCompare(b.path)).slice(0, limit);
  }
  const scored: { e: Entry; t: number }[] = [];
  for (const e of entries) {
    // A name may be stored decomposed ("é" as two characters), and is typed composed; the path answered is the stored one.
    const t = tier(e.path.normalize("NFC"), q);
    if (t >= 0) scored.push({ e, t });
  }
  scored.sort((a, b) => a.t - b.t || depth(a.e.path) - depth(b.e.path) || a.e.path.length - b.e.path.length || a.e.path.localeCompare(b.e.path));
  return scored.slice(0, limit).map((s) => s.e);
}

/** The directories above each file, once each, after the files. */
export function withDirs(files: string[]): Entry[] {
  const dirs = new Set<string>();
  for (const f of files) {
    for (let i = f.indexOf("/"); i > 0; i = f.indexOf("/", i + 1)) dirs.add(f.slice(0, i));
  }
  // Git names an untracked repository inside this one as `nested/`: a directory, not a file.
  return [...files.filter((f) => !f.endsWith("/")).map((path) => ({ path, dir: false })), ...[...dirs].map((path) => ({ path, dir: true }))];
}

// ---------------------------------------------------------------- listing

async function gitFiles(cwd: string): Promise<{ files: string[]; truncated: boolean } | null> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = Bun.spawn(["git", "-c", "core.quotepath=off", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_OPTIONAL_LOCKS: "0" } });
  } catch {
    return null;
  }
  const timer = setTimeout(() => proc.kill(), SEARCH_LIMITS.gitMs);
  try {
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) return null;
    // `--cached --others` names a file twice when it is tracked and changed in a merge; once is enough.
    const all = [...new Set(out.split("\0").filter(Boolean))];
    return { files: all.slice(0, SEARCH_LIMITS.gitFiles), truncated: all.length > SEARCH_LIMITS.gitFiles };
  } finally {
    clearTimeout(timer);
  }
}

/** A breadth-first walk of `cwd`, without following links into directories, within the bounds. */
export async function walkFiles(cwd: string, limits: { entries: number; depth: number; ms: number } = { entries: SEARCH_LIMITS.walkEntries, depth: SEARCH_LIMITS.walkDepth, ms: SEARCH_LIMITS.walkMs }): Promise<{ entries: Entry[]; truncated: boolean }> {
  const out: Entry[] = [];
  const until = Date.now() + limits.ms;
  let level: string[] = [""];
  for (let d = 0; d < limits.depth && level.length; d++) {
    const next: string[] = [];
    for (const rel of level) {
      if (out.length >= limits.entries || Date.now() > until) return { entries: out, truncated: true };
      const names = await readdir(rel ? join(cwd, rel) : cwd, { withFileTypes: true }).catch(() => []);
      names.sort((a, b) => a.name.localeCompare(b.name));
      for (const n of names) {
        const path = rel ? `${rel}/${n.name}` : n.name;
        if (n.isDirectory()) {
          if (WALK_SKIP.has(n.name)) continue;
          out.push({ path, dir: true });
          next.push(path);
        } else out.push({ path, dir: false });
        if (out.length >= limits.entries) return { entries: out, truncated: true };
      }
    }
    level = next;
  }
  return { entries: out, truncated: level.length > 0 };
}

/** Every file and directory of `cwd` the search looks at. */
export async function listFiles(cwd: string): Promise<FileList> {
  const git = await gitFiles(cwd);
  if (git) return { entries: withDirs(git.files), source: "git", truncated: git.truncated };
  const walk = await walkFiles(cwd);
  return { entries: walk.entries, source: "walk", truncated: walk.truncated };
}

/** The lists of the directories searched lately, each kept `cacheMs`. */
export class FileIndex {
  private readonly lists = new Map<string, { at: number; list: Promise<FileList> }>();
  constructor(private readonly now: () => number = Date.now) {}

  list(cwd: string): Promise<FileList> {
    const hit = this.lists.get(cwd);
    if (hit && this.now() - hit.at < SEARCH_LIMITS.cacheMs) return hit.list;
    const list = listFiles(cwd);
    this.lists.delete(cwd);
    this.lists.set(cwd, { at: this.now(), list });
    while (this.lists.size > SEARCH_LIMITS.cacheDirs) this.lists.delete(this.lists.keys().next().value!);
    list.catch(() => this.lists.delete(cwd));
    return list;
  }

  /** The lines of the files of `cwd` that hold `query` (Files' search; `grepFiles`). */
  async grep(cwd: string, roots: string[], query: string): Promise<GrepResult> {
    return grepFiles(await this.list(cwd), cwd, roots, query);
  }

  /**
   * The best matches of `query` in `cwd`, each checked to lie inside `roots` (the session's) once
   * resolved; one that does not (a symlink out of the project) is left out.
   */
  async search(cwd: string, roots: string[], query: string): Promise<FileSearch> {
    const list = await this.list(cwd);
    const ranked = rankPaths(list.entries, query.slice(0, SEARCH_LIMITS.query), SEARCH_LIMITS.results * 2);
    const files: FileHit[] = [];
    for (const hit of ranked) {
      if (files.length >= SEARCH_LIMITS.results) break;
      if (await inside(roots, join(cwd, hit.path))) files.push(hit);
    }
    return { files, source: list.source, truncated: list.truncated };
  }
}

// ---- Search in the files' text (docs/develop.md#taken-from-orca: Orca's Explorer search)

/** The bounds of a text search. */
export const GREP_LIMITS = {
  /** Matching lines answered. */
  matches: 200,
  /** Matching lines kept per file. */
  perFile: 20,
  /** A file larger than this is not read. */
  fileBytes: 1_000_000,
  /** How long a search may read. */
  ms: 3_000,
  /** A line is cut to this many characters around the match. */
  line: 240,
  /** The shortest query. */
  minQuery: 2,
} as const;

export type GrepMatch = { path: string; line: number; text: string };
export type GrepResult = { matches: GrepMatch[]; files: number; truncated: boolean };

/** A line cut to `GREP_LIMITS.line` characters, keeping the match in view. */
export function clipLine(text: string, at: number, length: number): string {
  const max = GREP_LIMITS.line;
  const line = text.replace(/\t/g, "  ");
  if (line.length <= max) return line;
  const start = Math.max(0, Math.min(at - Math.floor((max - length) / 2), line.length - max));
  return `${start > 0 ? "…" : ""}${line.slice(start, start + max)}${start + max < line.length ? "…" : ""}`;
}

/** The lines of `text` that hold `query` (case-insensitive), at most `perFile`. */
export function matchLines(text: string, query: string, perFile: number = GREP_LIMITS.perFile): { line: number; text: string }[] {
  const q = query.toLowerCase();
  const out: { line: number; text: string }[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < perFile; i++) {
    const at = lines[i]!.toLowerCase().indexOf(q);
    if (at >= 0) out.push({ line: i + 1, text: clipLine(lines[i]!, at, q.length) });
  }
  return out;
}

async function readText(path: string): Promise<string | null> {
  const st = await stat(path).catch(() => null);
  if (!st?.isFile() || st.size > GREP_LIMITS.fileBytes) return null;
  const f = await open(path, "r");
  try {
    const buf = await f.readFile();
    // A NUL in the first 8 KB: binary, not searched.
    if (buf.subarray(0, 8192).includes(0)) return null;
    return buf.toString("utf8");
  } finally {
    await f.close();
  }
}

/**
 * The files of `cwd` (the same list as `@`: git's, else the walk's) whose text holds `query`, read
 * one by one within the bounds; every file resolved inside `roots` first.
 */
export async function grepFiles(list: FileList, cwd: string, roots: string[], query: string, now: () => number = Date.now): Promise<GrepResult> {
  const q = query.slice(0, SEARCH_LIMITS.query);
  const started = now();
  const matches: GrepMatch[] = [];
  let files = 0;
  let truncated = list.truncated;
  for (const e of list.entries) {
    if (e.dir) continue;
    if (matches.length >= GREP_LIMITS.matches || now() - started > GREP_LIMITS.ms) {
      truncated = true;
      break;
    }
    const full = join(cwd, e.path);
    if (!(await inside(roots, full))) continue;
    const text = await readText(full).catch(() => null);
    if (text === null) continue;
    files++;
    for (const m of matchLines(text, q)) {
      if (matches.length >= GREP_LIMITS.matches) break;
      matches.push({ path: e.path, ...m });
    }
  }
  return { matches, files, truncated };
}
