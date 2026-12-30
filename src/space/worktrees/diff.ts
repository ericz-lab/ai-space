import { lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import { cleanEnv } from "../deploy/deploy.ts";
import { newerBase } from "./base.ts";
import { git, gitError } from "./git.ts";
import { WorktreeError } from "./service.ts";
import type { Worktree } from "./store.ts";

/**
 * A worktree's changes against the commit its branch was cut from, or the newer one of its base branch it
 * has taken in since (docs/worktrees.md#changes):
 * what was committed on the branch and what is not committed yet (staged, unstaged and untracked
 * files), as files with their status and counts and the hunks of each, line by line with both line
 * numbers. A worktree whose directory is gone (removed, or deleted by hand) shows its branch's
 * committed changes while the branch exists.
 *
 * Nothing unbounded is read: a binary file is named and counted, not shown; a file with more
 * changed lines or patch text than `DIFF_LIMITS` allows is named with its counts and no hunks; the
 * patch text read in all, untracked files' lines included, stops at `totalBytes`, and the files after that are named only; past
 * `files` files the rest are counted in `more`.
 */

export const DIFF_LIMITS = {
  /** Files listed; the rest are counted in `more`. */
  files: 500,
  /** Changed lines (added and removed) of one file whose hunks are shown. */
  fileLines: 3_000,
  /** Patch text of one file, and the size of an untracked file read. */
  fileBytes: 256 * 1024,
  /** Patch text read in all. */
  totalBytes: 2 * 1024 * 1024,
} as const;

export type DiffSide = "old" | "new";

/** One line of a hunk: `old` is its number before, `new` after; a removed line has no `new`, an added one no `old`. */
export type DiffLine = { kind: "context" | "add" | "del"; old: number | null; new: number | null; text: string; noEol?: true };

export type DiffHunk = { header: string; oldStart: number; oldLines: number; newStart: number; newLines: number; lines: DiffLine[] };

export type FileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type-changed";

/** Why a file has no hunks: a binary file, one past the per-file limits, or one after the total ran out. */
export type DiffOmitted = "binary" | "large" | "budget";

export type DiffFile = {
  /** The path now (for a deleted file, the path it had). */
  path: string;
  /** A rename's or copy's former path. */
  oldPath?: string;
  status: FileStatus;
  /** Not known to git yet (not committed, not staged). */
  untracked: boolean;
  binary: boolean;
  /** Null for a binary file, or an untracked file too large to read. */
  additions: number | null;
  deletions: number | null;
  omitted?: DiffOmitted;
  hunks: DiffHunk[];
};

export type WorktreeDiff = {
  worktree: number;
  /** `worktree`: the directory, committed and not; `branch`: its directory is gone, the branch's commits only. */
  source: "worktree" | "branch";
  base: { ref: string; sha: string };
  /** The commit the changes sit on: the worktree's HEAD, or the branch's tip. */
  head: string | null;
  files: DiffFile[];
  totals: { files: number; additions: number; deletions: number };
  /** Files past `limits.files`, not listed. */
  more: number;
  limits: typeof DIFF_LIMITS;
};

const DIFF_OPTS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--find-renames"];
const STATUS: Record<string, FileStatus> = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type-changed", U: "modified" };
/** As git decides it: a NUL in the first 8000 bytes makes a file binary. */
const BINARY_PROBE = 8000;

type Place = Pick<Worktree, "id" | "repo" | "path" | "branch" | "baseRef" | "baseSha" | "removedAt">;

/**
 * Where the worktree's work is read: its directory, or the main checkout once that is gone, with the
 * commit it sits on and the one it starts at (base.ts). 409 `gone` when the directory and the branch are both gone.
 */
export async function placeOf(w: Place): Promise<{ present: boolean; cwd: string; head: string | null; base: string }> {
  const present = w.removedAt === null && (await isDir(w.path)) && (await git(w.path, ["rev-parse", "--is-inside-work-tree"])).out === "true";
  const cwd = present ? w.path : w.repo;
  const h = await git(cwd, ["rev-parse", "--verify", "--quiet", present ? "HEAD^{commit}" : `refs/heads/${w.branch}^{commit}`]);
  const head = h.code === 0 && h.out ? h.out : null;
  if (!present && !head) throw new WorktreeError(409, `worktree #${w.id}'s directory and its branch ${w.branch} are both gone: there is no diff to show`, "gone");
  return { present, cwd, head, base: (head && (await newerBase(cwd, w.baseRef, w.baseSha, head))) ?? w.baseSha };
}

/**
 * Read the worktree's diff. `only` limits it to these paths (a comment's file and its former path);
 * `counts` leaves every file's hunks out and reads no patch text.
 * 409 `gone` when the directory and the branch are both gone.
 */
export async function readDiff(w: Place, opts: { only?: string[]; counts?: boolean } = {}): Promise<WorktreeDiff> {
  const { present, cwd, head, base } = await placeOf(w);
  const read = await readRange(cwd, present || !head ? [base] : [base, head], { untracked: present, ...opts });
  return { worktree: w.id, source: present ? "worktree" : "branch", base: { ref: w.baseRef, sha: base }, head, ...read };
}

/** The files of a diff with their counts and hunks, as `readDiff` and the Develop page read them. */
export type RangeDiff = Pick<WorktreeDiff, "files" | "totals" | "more" | "limits">;

/**
 * The diff of `range` in the repository at `cwd`, under `DIFF_LIMITS`: one commit or tree (against
 * the working tree, index included) or two (against each other). `untracked` adds the files git
 * does not know yet as added ones; it is meant for a range that ends at the working tree. `only`
 * limits it to these paths, `counts` leaves the hunks out.
 */
export async function readRange(cwd: string, range: string[], opts: { untracked: boolean; only?: string[]; counts?: boolean }): Promise<RangeDiff> {
  const spec = opts.only?.length ? ["--", ...opts.only.map(literal)] : ["--"];
  const [names, counts] = await Promise.all([git(cwd, ["diff", ...DIFF_OPTS, "--name-status", "-z", ...range, ...spec]), git(cwd, ["diff", ...DIFF_OPTS, "--numstat", "-z", ...range, ...spec])]);
  if (names.code !== 0) throw new WorktreeError(500, `git diff failed: ${gitError(names)}`, "git");
  const tracked = parseNameStatus(names.out);
  const numbers = parseNumstat(counts.code === 0 ? counts.out : "");
  for (const f of tracked) {
    const n = numbers.get(f.path);
    if (n) Object.assign(f, n);
    if (f.binary) f.omitted = "binary";
    else if (f.additions !== null && f.deletions !== null && f.additions + f.deletions > DIFF_LIMITS.fileLines) f.omitted = "large";
  }
  const untracked: DiffFile[] = [];
  if (opts.untracked) {
    const r = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", ...spec]);
    // A path ending in "/" is a repository nested in the tree: not a file to show.
    for (const p of r.out.split("\0").filter((p) => p && !p.endsWith("/"))) untracked.push({ path: p, status: "added", untracked: true, binary: false, additions: null, deletions: 0, hunks: [] });
  }
  const all = [...tracked, ...untracked].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = all.slice(0, DIFF_LIMITS.files);
  const listed = new Set(files);
  let left = opts.counts ? 0 : DIFF_LIMITS.totalBytes - (await readPatches(cwd, range, tracked.filter((f) => listed.has(f) && !f.omitted)));
  for (const f of untracked) if (listed.has(f)) left -= await readUntracked(cwd, f, left);
  const totals = { files: files.length, additions: 0, deletions: 0 };
  for (const f of files) {
    totals.additions += f.additions ?? 0;
    totals.deletions += f.deletions ?? 0;
  }
  return { files, totals, more: all.length - files.length, limits: DIFF_LIMITS };
}

/** The hunks of these files, from one `git diff -p`, each by its section's header; what the total cut off is `budget`. Returns the bytes of patch text read. */
async function readPatches(cwd: string, range: string[], files: DiffFile[]): Promise<number> {
  if (!files.length) return 0;
  const spec = files.flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])).map(literal);
  const r = await readCapped(cwd, ["-c", "core.quotePath=false", "diff", ...DIFF_OPTS, "--patch", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/", ...range, "--", ...spec], DIFF_LIMITS.totalBytes);
  const sections = splitSections(r.text);
  // A section the cap cut through is not whole: its file is left out.
  const cut = r.cut ? sections.at(-1)?.header : undefined;
  const byHeader = Map.groupBy(sections, (s) => s.header);
  for (const f of files) {
    const header = `diff --git ${quoted(`a/${f.oldPath ?? f.path}`)} ${quoted(`b/${f.path}`)}`;
    // Two for a file that became a symbolic link, or stopped being one: its removal, then its addition.
    const own = byHeader.get(header);
    if (!own || header === cut) {
      f.omitted = "budget";
      continue;
    }
    if (own.reduce((n, s) => n + s.bytes, 0) > DIFF_LIMITS.fileBytes) {
      f.omitted = "large";
      continue;
    }
    const parts = own.map((s) => parseSection(s.lines));
    if (parts.some((p) => p.binary)) {
      f.binary = true;
      f.omitted = "binary";
      f.additions = f.deletions = null;
      continue;
    }
    f.hunks = parts.flatMap((p) => p.hunks);
  }
  return r.bytes;
}

/**
 * An untracked file as an added one: its lines, unless it is binary, too large, or past the `left`
 * bytes of the total (then counted only). Returns the bytes of the lines it shows.
 */
async function readUntracked(cwd: string, f: DiffFile, left: number): Promise<number> {
  const full = join(cwd, f.path);
  const st = await lstat(full).catch(() => null);
  if (!st) return 0;
  let text: string;
  if (st.isSymbolicLink()) text = await readlink(full).catch(() => "");
  else {
    if (!st.isFile()) return 0;
    if (st.size > DIFF_LIMITS.fileBytes) {
      f.omitted = "large";
      return 0;
    }
    const bytes = new Uint8Array(await Bun.file(full).arrayBuffer());
    if (bytes.subarray(0, BINARY_PROBE).includes(0)) {
      f.binary = true;
      f.omitted = "binary";
      f.deletions = null;
      return 0;
    }
    text = new TextDecoder().decode(bytes);
  }
  if (text === "") {
    f.additions = 0;
    return 0;
  }
  const noEol = !text.endsWith("\n");
  const lines = (noEol ? text : text.slice(0, -1)).split("\n");
  f.additions = lines.length;
  if (lines.length > DIFF_LIMITS.fileLines) {
    f.omitted = "large";
    return 0;
  }
  const size = Buffer.byteLength(text);
  if (size > left) {
    f.omitted = "budget";
    return 0;
  }
  const out: DiffLine[] = lines.map((l, i) => ({ kind: "add", old: null, new: i + 1, text: l.replace(/\r$/, "") }));
  if (noEol) out[out.length - 1]!.noEol = true;
  f.hunks = [{ header: `@@ -0,0 +1,${lines.length} @@`, oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: out }];
  return size;
}

/** `--name-status -z`: `M\0path\0`, `R100\0old\0new\0`. */
export function parseNameStatus(out: string): DiffFile[] {
  const t = out.split("\0");
  const files: DiffFile[] = [];
  for (let i = 0; i < t.length; ) {
    const code = t[i] ?? "";
    if (!code) {
      i++;
      continue;
    }
    const status = STATUS[code[0]!] ?? "modified";
    if (code[0] === "R" || code[0] === "C") {
      files.push({ path: t[i + 2] ?? "", oldPath: t[i + 1] ?? "", status, untracked: false, binary: false, additions: null, deletions: null, hunks: [] });
      i += 3;
    } else {
      files.push({ path: t[i + 1] ?? "", status, untracked: false, binary: false, additions: null, deletions: null, hunks: [] });
      i += 2;
    }
  }
  return files.filter((f) => f.path);
}

/** `--numstat -z`: `adds\tdels\tpath\0`, or `adds\tdels\t\0old\0new\0` for a rename; `-` for a binary file. By the path now. */
export function parseNumstat(out: string): Map<string, Pick<DiffFile, "additions" | "deletions" | "binary">> {
  const t = out.split("\0");
  const m = new Map<string, Pick<DiffFile, "additions" | "deletions" | "binary">>();
  for (let i = 0; i < t.length; ) {
    const r = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(t[i] ?? "");
    if (!r) {
      i++;
      continue;
    }
    let path = r[3]!;
    if (path === "") {
      path = t[i + 2] ?? "";
      i += 3;
    } else i++;
    const binary = r[1] === "-";
    m.set(path, { binary, additions: binary ? null : Number(r[1]), deletions: binary ? null : Number(r[2]) });
  }
  return m;
}

const ESCAPES: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\" };
/** A path as git writes it in a header with `core.quotePath=false`: in quotes and escaped when it holds a quote, a backslash or a control character. */
function quoted(path: string): string {
  const escaped = path.replace(/["\\\x00-\x1f\x7f]/g, (c) => ESCAPES[c] ?? `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`);
  return escaped === path ? path : `"${escaped}"`;
}

type Section = { header: string; lines: string[]; bytes: number };

/** A patch split at its `diff --git` lines (no content line starts so: content lines start with " ", "+", "-" or "\"). */
function splitSections(text: string): Section[] {
  const out: Section[] = [];
  let cur: Section | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ") || line.startsWith("diff --cc ")) {
      cur = { header: line, lines: [], bytes: 0 };
      out.push(cur);
    } else if (cur) {
      cur.lines.push(line);
      cur.bytes += line.length + 1;
    }
  }
  return out;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** One file's section of a unified patch: its hunks, or that it is binary. */
export function parseSection(lines: string[]): { binary: boolean; hunks: DiffHunk[] } {
  const hunks: DiffHunk[] = [];
  let h: DiffHunk | undefined;
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    const m = HUNK_RE.exec(line);
    if (m) {
      h = { header: line, oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), lines: [] };
      hunks.push(h);
      oldNo = h.oldStart;
      newNo = h.newStart;
      continue;
    }
    if (!h) {
      if (line.startsWith("Binary files ") || line === "GIT binary patch") return { binary: true, hunks: [] };
      continue;
    }
    const c = line[0];
    if (c === " ") h.lines.push({ kind: "context", old: oldNo++, new: newNo++, text: line.slice(1) });
    else if (c === "+") h.lines.push({ kind: "add", old: null, new: newNo++, text: line.slice(1) });
    else if (c === "-") h.lines.push({ kind: "del", old: oldNo++, new: null, text: line.slice(1) });
    else if (c === "\\") {
      const last = h.lines[h.lines.length - 1];
      if (last) last.noEol = true;
    }
  }
  return { binary: false, hunks };
}

/** The hunk lines as a patch writes them. */
export function hunkText(h: Pick<DiffHunk, "header">, lines: DiffLine[]): string {
  const sign = { context: " ", add: "+", del: "-" } as const;
  return [h.header, ...lines.flatMap((l) => [`${sign[l.kind]}${l.text}`, ...(l.noEol ? ["\\ No newline at end of file"] : [])])].join("\n");
}

/**
 * The lines `start`..`end` of `side` in one of the file's hunks, with `context` lines around them,
 * as patch text under the hunk's header; longer than `maxLines`, its middle is left out. Undefined
 * when the range is not in one hunk of the diff (a removed line is on the old side only, an added
 * one on the new side only, a context line on both).
 */
export function excerptOf(file: Pick<DiffFile, "hunks">, side: DiffSide, start: number, end: number, opts: { context?: number; maxLines?: number } = {}): { hunk: DiffHunk; from: number; to: number; text: string } | undefined {
  const context = opts.context ?? 2;
  const maxLines = opts.maxLines ?? 40;
  for (const hunk of file.hunks) {
    const no = (l: DiffLine) => (side === "old" ? l.old : l.new);
    const from = hunk.lines.findIndex((l) => no(l) === start);
    const to = hunk.lines.findIndex((l) => no(l) === end);
    if (from < 0 || to < 0 || to < from) continue;
    let lines = hunk.lines.slice(Math.max(0, from - context), to + context + 1);
    if (lines.length > maxLines) {
      const half = Math.floor((maxLines - 1) / 2);
      const gap = lines.length - 2 * half;
      lines = [...lines.slice(0, half), { kind: "context", old: null, new: null, text: `… ${gap} lines left out …` }, ...lines.slice(-half)];
    }
    return { hunk, from, to, text: hunkText(hunk, lines) };
  }
  return undefined;
}

/** A pathspec that matches this path and nothing else (no glob, no magic). */
const literal = (p: string) => `:(literal)${p}`;

async function isDir(path: string): Promise<boolean> {
  return lstat(path).then((s) => s.isDirectory(), () => false);
}

/**
 * Git's output up to `maxBytes`; past that the process is stopped and `cut` is set, as it is when git
 * ran out of time or failed before the end. The same
 * environment as `git()`: no prompt, no hook's repository variables, the C locale, a time limit.
 */
async function readCapped(cwd: string, args: string[], maxBytes: number, timeoutMs = 30_000): Promise<{ text: string; bytes: number; cut: boolean }> {
  let proc;
  try {
    proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", LC_ALL: "C" } });
  } catch (e) {
    throw new WorktreeError(500, `git could not start: ${(e as Error).message}`, "git");
  }
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let cut = false;
  const reader = proc.stdout.getReader();
  try {
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        text += decoder.decode(chunk.subarray(0, chunk.byteLength - (bytes - maxBytes)), { stream: true });
        cut = true;
        proc.kill();
        await reader.cancel().catch(() => {});
        break;
      }
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    // Stopped by the time limit, or failed on the way: what it wrote ends anywhere.
    if ((await proc.exited) !== 0) cut = true;
  } finally {
    clearTimeout(timer);
  }
  return { text, bytes: Math.min(bytes, maxBytes), cut };
}
