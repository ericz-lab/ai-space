import { mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git, gitError } from "../worktrees/git.ts";

/**
 * The files of a Develop session before each of its turns (docs/develop.md#the-turn-snapshots): the
 * record the Changes tab's "this turn" scope reads, and what a later rewind restores from.
 *
 * A snapshot is the whole working tree as git would commit it (tracked files with their changes,
 * untracked files, not the ignored ones nor a repository inside the tree), written as a tree through a temporary index, then kept as
 * a commit that is on no branch under a hidden ref:
 *
 *   refs/space/develop/<session>/<n>   n = 1, 2, … per session, in the order the turns started
 *     commit  tree   = the files when turn n started
 *             parent = HEAD at that moment (none on a repository without a commit)
 *             subject "space develop: session <session>, turn <n>, run <run id>"
 *
 * Nothing the person works with is touched: the index used is a copy in a temporary folder, the
 * working tree is only read, no stash entry is made and no branch moves. The refs keep the objects
 * from git's garbage collection; `git for-each-ref refs/space/develop/` lists them and
 * `git update-ref -d` drops one.
 */

export const SNAPSHOT_REFS = "refs/space/develop";

/** A snapshot as the routes answer it. */
export type Snapshot = { n: number; ref: string; commit: string; tree: string; head: string | null; runId: string | null; at: string };

/** A tree written and the HEAD it sat on, waiting for its turn's run id. */
export type Prepared = { top: string; tree: string; head: string | null; at: number; /** Rewind: the branch HEAD named (`refs/heads/…`), null when detached; undefined when not read. */ branch?: string | null };

const SNAPSHOT_TIMEOUT_MS = 120_000;
/** Who the snapshot commits are by: a name of the Space's own, so no git identity is needed. */
export const IDENTITY = { GIT_AUTHOR_NAME: "ai-space", GIT_AUTHOR_EMAIL: "develop@ai-space.invalid", GIT_COMMITTER_NAME: "ai-space", GIT_COMMITTER_EMAIL: "develop@ai-space.invalid" };

/**
 * Git without its line-ending conversion, for writing a snapshot and for writing its files back: a
 * snapshot holds each file's bytes, so a rewind puts back what was there. With `core.autocrlf` (on by
 * default in Git for Windows) a file written as "\n" would come back as "\r\n".
 */
export const RAW_FILES = ["-c", "core.autocrlf=false"];

/** Whether the repository's own settings convert line endings: its index then holds files as converted, not as they are. */
async function convertsLineEndings(top: string): Promise<boolean> {
  const r = await git(top, ["config", "--get", "core.autocrlf"]);
  return r.code === 0 && !["", "false", "no", "off", "0"].includes(r.out.trim().toLowerCase());
}

/** The repository's top directory, or null when `cwd` is not in a git working tree. */
export async function topOf(cwd: string): Promise<string | null> {
  const r = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return r.code === 0 && r.out ? r.out : null;
}

/** The commit HEAD names, or null on a repository without a commit yet. */
export async function headOf(top: string): Promise<string | null> {
  const r = await git(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  return r.code === 0 && r.out ? r.out : null;
}

/**
 * Repositories inside the working tree that `top`'s own does not track (a folder with a `git init` of
 * its own, a worktree under `.claude/worktrees`), by their paths from the top. A tree could hold only the commit such
 * a one is at, not its files, and one without a commit makes `git add` fail for everything.
 */
export async function nestedRepos(top: string): Promise<string[]> {
  const r = await git(top, ["ls-files", "--others", "--exclude-standard", "-z"], SNAPSHOT_TIMEOUT_MS);
  if (r.code !== 0) throw new Error(`git ls-files failed: ${gitError(r)}`);
  return r.out.split("\0").filter((p) => p.endsWith("/")).map((p) => p.slice(0, -1));
}

/**
 * The working tree as a tree object, now: a copy of the index (so unchanged files are not hashed
 * again) takes every change and untracked file (`git add -A`; nested repositories left out), and `write-tree` writes it. The
 * person's own index is never opened for writing.
 */
export async function treeNow(top: string): Promise<string> {
  const p = await git(top, ["rev-parse", "--git-path", "index"]);
  if (p.code !== 0) throw new Error(`git could not name the index: ${gitError(p)}`);
  const index = resolve(top, p.out);
  const dir = await mkdtemp(join(tmpdir(), "space-develop-"));
  try {
    const copy = join(dir, "index");
    const st = await stat(index).catch(() => null);
    if (st?.isFile()) {
      await Bun.write(copy, Bun.file(index));
      // Git reads a file again when its index entry is not older than the index itself: it may have changed
      // in the same tick, at the same size. A copy dated now would hide that, so it keeps the index's time,
      // to the second below (utimes rounds finer ones).
      const at = Math.floor(st.mtimeMs / 1000);
      await utimes(copy, at, at);
    }
    const env = { GIT_INDEX_FILE: copy };
    const nested = await nestedRepos(top);
    const add = await git(top, [...RAW_FILES, "add", "--all", "--", ".", ...nested.map((p) => `:(exclude,literal)${p}`)], SNAPSHOT_TIMEOUT_MS, env);
    if (add.code !== 0) throw new Error(`git add failed: ${gitError(add)}`);
    // The copy's entries were written with the repository's conversion, and an unchanged file keeps its
    // entry: every tracked file is read again as it is.
    if (await convertsLineEndings(top)) {
      const again = await git(top, [...RAW_FILES, "add", "--renormalize", "--", "."], SNAPSHOT_TIMEOUT_MS, env);
      if (again.code !== 0) throw new Error(`git add failed: ${gitError(again)}`);
    }
    const tree = await git(top, ["write-tree"], SNAPSHOT_TIMEOUT_MS, env);
    if (tree.code !== 0 || !tree.out) throw new Error(`git write-tree failed: ${gitError(tree)}`);
    return tree.out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The tree of `cwd`'s repository now with the HEAD it sits on; null for a directory git does not know. */
export async function prepare(cwd: string, now = Date.now): Promise<Prepared | null> {
  const top = await topOf(cwd);
  if (!top) return null;
  const at = now();
  const [tree, head, branch] = await Promise.all([treeNow(top), headOf(top), branchOf(top)]);
  return { top, tree, head, at, branch };
}

/** Rewind (docs/develop.md#checkpoints-and-rewind): the branch HEAD names, or null when it is detached. */
export async function branchOf(top: string): Promise<string | null> {
  const r = await git(top, ["symbolic-ref", "--quiet", "HEAD"]);
  return r.code === 0 && r.out ? r.out : null;
}

/**
 * Rewind: what a snapshot's message body carries for a rewind, as git trailers: the instant to the
 * millisecond (the commit's date has seconds only; it places a snapshot among the transcript's turns)
 * and the branch HEAD named then (a rewind is refused on another branch).
 */
export function snapshotTrailers(p: Pick<Prepared, "at" | "branch">, extra: Record<string, string> = {}): string {
  const lines = [`Space-At-Ms: ${p.at}`, ...(p.branch !== undefined ? [`Space-Branch: ${p.branch ?? "(detached)"}`] : []), ...Object.entries(extra).map(([k, v]) => `${k}: ${v.replace(/[\r\n]+/g, " ")}`)];
  return lines.join("\n");
}

/** Keep a prepared tree as session `session`'s next snapshot, for run `runId`. */
export async function record(p: Prepared, session: number, runId: string): Promise<Snapshot> {
  const n = ((await list(p.top, session)).at(-1)?.n ?? 0) + 1;
  const ref = `${SNAPSHOT_REFS}/${session}/${n}`;
  const date = `${Math.floor(p.at / 1000)} +0000`;
  const c = await git(p.top, ["commit-tree", "--no-gpg-sign", ...(p.head ? ["-p", p.head] : []), "-m", `space develop: session ${session}, turn ${n}, run ${runId}`, "-m", snapshotTrailers(p), p.tree], 30_000, { ...IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  if (c.code !== 0 || !c.out) throw new Error(`git commit-tree failed: ${gitError(c)}`);
  // The empty old value: the ref must not exist yet, so two records never overwrite each other.
  const u = await git(p.top, ["update-ref", "-m", "space develop snapshot", ref, c.out, ""]);
  if (u.code !== 0) throw new Error(`git update-ref failed: ${gitError(u)}`);
  return { n, ref, commit: c.out, tree: p.tree, head: p.head, runId, at: new Date(p.at).toISOString() };
}

/** Session `session`'s snapshots in `top`'s repository, by turn. */
export async function list(top: string, session: number): Promise<Snapshot[]> {
  const r = await git(top, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(tree)%09%(parent)%09%(creatordate:unix)%09%(contents:subject)", `${SNAPSHOT_REFS}/${session}/`]);
  if (r.code !== 0) return [];
  const out: Snapshot[] = [];
  for (const line of r.out.split("\n")) {
    const [ref = "", commit = "", tree = "", parent = "", unix = "", subject = ""] = line.split("\t");
    const n = Number(ref.slice(`${SNAPSHOT_REFS}/${session}/`.length));
    if (!Number.isSafeInteger(n) || n <= 0 || !tree) continue;
    out.push({ n, ref, commit, tree, head: parent.split(" ")[0] || null, runId: / run (\S+)$/.exec(subject)?.[1] ?? null, at: new Date(Number(unix) * 1000).toISOString() });
  }
  return out.sort((a, b) => a.n - b.n);
}
