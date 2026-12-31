import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { slashed } from "./shell-path.ts";

/**
 * The files of a directory as a person working in it means them: what `.gitignore` leaves out is left out, `.git` and
 * `node_modules` always (unless the search starts in one). Glob uses it, and Grep where there is no ripgrep.
 */

type Rule = { no: boolean; dirOnly: boolean; match: RegExp };
/** The rules of one `.gitignore`, for paths below `dir`. */
type Rules = { dir: string; rules: Rule[] };

/** A line of a `.gitignore` as an expression over the path below its directory; null for a line without a pattern. */
export function ignoreRule(line: string): Rule | null {
  let s = line.replace(/\r$/, "").replace(/(?<!\\) +$/, "");
  if (!s || s.startsWith("#")) return null;
  const no = s.startsWith("!");
  if (no) s = s.slice(1);
  const dirOnly = s.endsWith("/");
  if (dirOnly) s = s.slice(0, -1);
  if (!s) return null;
  const anchored = s.includes("/");
  if (s.startsWith("/")) s = s.slice(1);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "*" && s[i + 1] === "*" && (i === 0 || s[i - 1] === "/") && (i + 2 === s.length || s[i + 2] === "/")) {
      if (i + 2 === s.length) out += ".*";
      else out += "(?:.*/)?";
      i += 2;
    } else if (c === "*") {
      while (s[i + 1] === "*") i++;
      out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "[" && s.indexOf("]", i + 2) > 0) {
      const end = s.indexOf("]", i + 2);
      out += `[${s.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\").replace(/\[/g, "\\[")}]`;
      i = end;
    } else {
      const plain = c === "\\" && i + 1 < s.length ? s[++i]! : c;
      out += plain.replace(/[\\^$.*+?()[\]{}|/]/, "\\$&");
    }
  }
  try {
    return { no, dirOnly, match: new RegExp(`^${anchored ? "" : "(?:.*/)?"}${out}$`) };
  } catch {
    return null;
  }
}

async function rulesOf(dir: string, file = ".gitignore"): Promise<Rules | null> {
  const text = await readFile(join(dir, file), "utf8").catch(() => "");
  const rules = text.split("\n").map(ignoreRule).filter((r) => r !== null);
  return rules.length ? { dir, rules } : null;
}

function ignored(chain: Rules[], path: string, isDir: boolean): boolean {
  // The nearest file's last matching line decides.
  for (let i = chain.length - 1; i >= 0; i--) {
    const { dir, rules } = chain[i]!;
    const rel = slashed(path.slice(dir.length + (dir.endsWith(sep) ? 0 : 1)));
    for (let j = rules.length - 1; j >= 0; j--) {
      const rule = rules[j]!;
      if ((isDir || !rule.dirOnly) && rule.match.test(rel)) return !rule.no;
    }
  }
  return false;
}

/** The rules that already hold at `root`: those of the repository's directories above it. */
async function rulesAbove(root: string): Promise<{ chain: Rules[]; /** `root` itself is left out by them. */ out: boolean }> {
  const dirs: string[] = [];
  let top = root;
  while (!existsSync(join(top, ".git"))) {
    const up = dirname(top);
    if (up === top) return { chain: [], out: /(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(root) };
    dirs.unshift(top);
    top = up;
  }
  const chain = [await rulesOf(top, join(".git", "info", "exclude")).catch(() => null), root === top ? null : await rulesOf(top)].filter((r) => r !== null);
  let out = false;
  for (const dir of dirs) {
    out ||= ignored(chain, dir, true) || /[\\/](node_modules|\.git)$/.test(dir);
    if (dir === root) break;
    const own = await rulesOf(dir);
    if (own) chain.push(own);
  }
  return { chain, out };
}

export type Found = { path: string; kind: "file" | "dir" | "link" };
export type Walk = { found: Found[]; /** Stopped early: too many files or too much time. */ cut: boolean; /** Directories the system did not let us into. */ closed: string[] };
export type WalkOptions = { signal?: AbortSignal; /** Also what is ignored. */ all?: boolean; maxFiles?: number; maxMs?: number };

const ALWAYS_OUT = new Set([".git", "node_modules"]);

/** Whether a search that starts at `root` has to look at ignored files to find any. */
export const startsIgnored = async (root: string): Promise<boolean> => (await rulesAbove(root)).out;

/** Everything below `root`, by absolute path, in the order of their names. */
export async function walk(root: string, { signal, all = false, maxFiles = 200_000, maxMs = 15_000 }: WalkOptions = {}): Promise<Walk> {
  const until = Date.now() + maxMs;
  const above = await rulesAbove(root);
  all ||= above.out;
  const found: Found[] = [], closed: string[] = [];
  let level: { dir: string; chain: Rules[] }[] = [{ dir: root, chain: all ? [] : above.chain }];
  let cut = false;
  while (level.length && !cut) {
    const next: typeof level = [];
    for (let i = 0; i < level.length && !cut; i += 64) {
      signal?.throwIfAborted();
      await Promise.all(
        level.slice(i, i + 64).map(async ({ dir, chain }) => {
          const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
            if (e.code === "EACCES" || e.code === "EPERM") closed.push(dir);
            return [];
          });
          const own = !all && entries.some((e) => e.name === ".gitignore") ? await rulesOf(dir) : null;
          const rules = own ? [...chain, own] : chain;
          for (const e of entries) {
            const path = join(dir, e.name), isDir = e.isDirectory();
            if (e.name === ".git" || (!all && (ALWAYS_OUT.has(e.name) || ignored(rules, path, isDir)))) continue;
            if (isDir) next.push({ dir: path, chain: rules });
            if (isDir || e.isFile() || e.isSymbolicLink()) found.push({ path, kind: isDir ? "dir" : e.isFile() ? "file" : "link" });
          }
        }),
      );
      cut = found.length > maxFiles || Date.now() > until;
    }
    level = next;
  }
  found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { found, cut, closed };
}

/** The pattern with its brackets as letters of a name: `app/[slug]/page.tsx` is a file in a Next.js project. */
export const plainBrackets = (pattern: string): string => pattern.replace(/[[\]]/g, "[$&]");

/**
 * A file pattern as models write it, tested against the path below `root`: `*.ts` fits a file in any directory when
 * `deep`. One that begins with `/` may be meant from `root` or from the top.
 */
export function pathMatcher(root: string, pattern: string, deep = false): (path: string) => boolean {
  // macOS may keep a letter and its accent apart, which nobody types.
  const clean = slashed(pattern).normalize("NFC").replace(/^\.\//, "").replace(/\/$/, "/**");
  const globs = (p: string) => (p.includes("[") ? [p, plainBrackets(p)] : [p]).map((g) => new Bun.Glob(g));
  const below = globs(clean.replace(/^\//, "")), whole = isAbsolute(clean) ? globs(clean) : [];
  if (deep && !clean.includes("/")) below.push(...globs(`**/${clean}`));
  return (path) => {
    const rel = slashed(relative(root, path)).normalize("NFC");
    return below.some((g) => g.match(rel)) || whole.some((g) => g.match(slashed(path).normalize("NFC")));
  };
}
