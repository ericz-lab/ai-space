import { lstat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { type RangeDiff, readRange } from "../worktrees/diff.ts";
import { git, gitError } from "../worktrees/git.ts";
import { type Snapshot, headOf, list, topOf, treeNow } from "./snapshots.ts";

/**
 * A Develop session's changes (docs/develop.md#changes), for its directory whether that is a
 * registered worktree or a plain checkout, in three scopes:
 *
 * - `uncommitted`: the working tree and the index against HEAD, untracked files included;
 * - `base`: everything (committed and not) against where the work started: a worktree's base commit,
 *   or the newer one of its base branch that the work has taken in since; else the merge-base of HEAD
 *   with the repository's default branch;
 * - `turn`: what one turn changed: its snapshot (snapshots.ts) against the next turn's, or against
 *   the files now for the newest turn.
 *
 * The diff is read by the worktrees' `readRange`, with its caps.
 */

export type Scope = "uncommitted" | "base" | "turn";
export const SCOPES: readonly Scope[] = ["uncommitted", "base", "turn"];

export class ChangesError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}

/** Where the `base` scope starts: the worktree's base, or the merge-base with the default branch. */
export type Base = { ref: string; sha: string; how: "worktree" | "merge-base" };

/** What the Changes tab's header shows, and the badges. */
export type GitFacts =
  | { git: false }
  | {
      git: true;
      /** The repository's top directory, and the session's directory relative to it ("" at the top, `/`-separated). */
      top: string;
      prefix: string;
      /** The branch checked out; null when HEAD is detached. */
      branch: string | null;
      head: string | null;
      /** The branch's upstream (`origin/main`) and how far HEAD is ahead and behind it; null without one. */
      upstream: string | null;
      ahead: number | null;
      behind: number | null;
      base: Base | null;
      /** Why there is no base, or why it is HEAD itself. */
      baseNote: string | null;
      /** Files changed and not committed (untracked included), by their paths from the top; `changed` is null when git could not say, and `changedError` why. */
      changed: number | null;
      changedError: string | null;
      changedPaths: string[];
      /** Another value whenever one of these files was written again: the diff shown is old then, also when the list is the same. */
      changedStamp: string;
      turns: Snapshot[];
    };

/** The session as this module needs it: its directory, and its worktree's base when it has one. */
export type ChangesTarget = { id: number; cwd: string; worktree?: { baseRef: string; baseSha: string } | undefined };

const MAX_PATHS = 2_000;

/** The default branch as a ref to compare with: the remote's HEAD, its main or master, else a local main or master. No fetch: a read stays local. */
export async function defaultBranch(top: string): Promise<string | null> {
  const remotes = (await git(top, ["remote"])).out.split("\n").map((l) => l.trim()).filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  const candidates: string[] = [];
  if (remote) {
    const head = await git(top, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
    if (head.code === 0 && head.out) candidates.push(head.out);
    candidates.push(`${remote}/main`, `${remote}/master`);
  }
  candidates.push("main", "master");
  for (const c of candidates) if ((await git(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${c}^{commit}`])).code === 0) return c;
  return null;
}

/**
 * The newest commit of the branch `ref` that HEAD holds, or null. Only the first parents of `ref`
 * count: once HEAD's branch is merged there with a merge commit, its own commits stay its own, where the merge-base would be HEAD.
 */
export async function forkOf(top: string, ref: string): Promise<string | null> {
  const lacks = await git(top, ["rev-list", "--first-parent", "--parents", "--end-of-options", ref, "^HEAD", "--"]);
  if (lacks.code !== 0) return null;
  // The oldest one HEAD lacks sits on it; when HEAD lacks none, it is the tip.
  if (lacks.out) return lacks.out.slice(lacks.out.lastIndexOf("\n") + 1).split(" ")[1] ?? null;
  const tip = await git(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return tip.code === 0 && tip.out ? tip.out : null;
}

/** Where the work of a worktree cut from `sha` starts now: a branch that was rebased on a newer `ref`, or merged it, has not made what that brought. */
async function newerBase(top: string, ref: string, sha: string): Promise<string | null> {
  const at = await forkOf(top, ref);
  if (!at || at === sha) return null;
  return (await git(top, ["merge-base", "--is-ancestor", sha, at])).code === 0 ? at : null;
}

/** Where `base` starts for this session, or why it cannot. */
export async function baseOf(top: string, head: string | null, t: ChangesTarget): Promise<{ base: Base | null; note: string | null }> {
  if (t.worktree) {
    const ok = (await git(top, ["cat-file", "-e", `${t.worktree.baseSha}^{commit}`])).code === 0;
    if (ok) return { base: { ref: t.worktree.baseRef, sha: (await newerBase(top, t.worktree.baseRef, t.worktree.baseSha)) ?? t.worktree.baseSha, how: "worktree" }, note: null };
  }
  if (!head) return { base: null, note: "the repository has no commit yet" };
  const ref = await defaultBranch(top);
  if (!ref) return { base: null, note: "no default branch: no remote with a main or master, and no local main or master" };
  const mb = await git(top, ["merge-base", "HEAD", ref]);
  if (mb.code !== 0 || !mb.out) return { base: null, note: `HEAD has no commit in common with ${ref}` };
  return { base: { ref, sha: mb.out, how: "merge-base" }, note: mb.out === head ? `HEAD is on ${ref}: against the base is the same as uncommitted` : null };
}

/** `git status` as paths from the top: changed, staged, untracked (each file of an untracked folder); or why it could not be read. */
async function changedPaths(top: string): Promise<{ paths: string[]; error: string | null }> {
  // No optional locks: reading the status must not rewrite the person's index while the agent works in it.
  const r = await git(top, ["--no-optional-locks", "-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"]);
  if (r.code !== 0) return { paths: [], error: `git status failed: ${gitError(r)}` };
  const t = r.out.split("\0");
  const out: string[] = [];
  for (let i = 0; i < t.length; i++) {
    const e = t[i] ?? "";
    if (e.length < 4) continue;
    out.push(e.slice(3));
    // A rename or copy is followed by the path it came from.
    if (e[0] === "R" || e[0] === "C") i++;
  }
  return { paths: out, error: null };
}

/** The files' sizes and times as one short value. */
async function stampOf(top: string, paths: string[]): Promise<string> {
  const each = await Promise.all(paths.map((p) => lstat(join(top, p)).then((s) => `${s.size}-${s.mtimeMs}-${s.ctimeMs}`, () => "gone")));
  return Bun.hash(each.join("|")).toString(36);
}

export async function gitFacts(t: ChangesTarget): Promise<GitFacts> {
  const top = await topOf(t.cwd);
  if (!top) return { git: false };
  const [head, branchR, upstreamR, status, turns] = await Promise.all([
    headOf(top),
    git(t.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(t.cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
    changedPaths(top),
    list(top, t.id),
  ]);
  const upstream = upstreamR.code === 0 && upstreamR.out ? upstreamR.out : null;
  let ahead: number | null = null;
  let behind: number | null = null;
  if (upstream && head) {
    const c = await git(t.cwd, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}", "--"]);
    const m = /^(\d+)\s+(\d+)$/.exec(c.out);
    if (m) [ahead, behind] = [Number(m[1]), Number(m[2])];
  }
  const { base, note } = await baseOf(top, head, t);
  const listed = status.paths.slice(0, MAX_PATHS);
  const rel = relative(top, t.cwd);
  return {
    git: true,
    top,
    prefix: rel.split(sep).join("/"),
    branch: branchR.code === 0 && branchR.out ? branchR.out : null,
    head,
    upstream,
    ahead,
    behind,
    base,
    baseNote: note,
    changed: status.error === null ? status.paths.length : null,
    changedError: status.error,
    changedPaths: listed,
    changedStamp: await stampOf(top, listed),
    turns,
  };
}

/** A session's diff in one scope, as the Changes tab reads it. */
export type SessionDiff = RangeDiff & {
  scope: Scope;
  /** What the diff is against, and what it reaches to (`working tree`, or the next turn's snapshot). */
  from: { label: string; sha: string };
  to: { label: string; sha: string | null };
  /** For the turn scope: the turn shown, and every turn there is. */
  turn: number | null;
  turns: Snapshot[];
};

/** The empty tree, the "before" of a repository with no commit (its name differs between SHA-1 and SHA-256 repositories). */
async function emptyTree(top: string): Promise<string> {
  return (await git(top, ["hash-object", "-t", "tree", "--stdin"])).out;
}

/**
 * Read a session's diff. 409 `not-git` for a directory git does not know; `no-base` for the base
 * scope without one; `no-turns` or `no-turn` for the turn scope without the snapshot asked for.
 */
export async function sessionDiff(t: ChangesTarget, scope: Scope, opts: { turn?: number; only?: string[] } = {}): Promise<SessionDiff> {
  const top = await topOf(t.cwd);
  if (!top) throw new ChangesError(409, `${t.cwd} is not in a git repository`, "not-git");
  const only = opts.only ? { only: opts.only } : {};
  const head = await headOf(top);
  if (scope === "uncommitted") {
    const from = head ?? (await emptyTree(top));
    const d = await readRange(top, [from], { untracked: true, ...only });
    return { ...d, scope, from: { label: head ? "HEAD" : "no commit yet", sha: from }, to: { label: "working tree", sha: null }, turn: null, turns: [] };
  }
  if (scope === "base") {
    const { base, note } = await baseOf(top, head, t);
    if (!base) throw new ChangesError(409, `no base to compare with: ${note}`, "no-base");
    const d = await readRange(top, [base.sha], { untracked: true, ...only });
    return { ...d, scope, from: { label: base.ref, sha: base.sha }, to: { label: "working tree", sha: null }, turn: null, turns: [] };
  }
  const turns = await list(top, t.id);
  if (!turns.length) throw new ChangesError(409, "no turn of this session has a snapshot yet: one is taken when a turn starts", "no-turns");
  const at = opts.turn === undefined ? turns.length - 1 : turns.findIndex((s) => s.n === opts.turn);
  if (at < 0) throw new ChangesError(404, `this session has no snapshot of turn ${opts.turn}`, "no-turn");
  const snap = turns[at]!;
  const next = turns[at + 1];
  const to = next ? next.tree : await treeNow(top);
  const d = await readRange(top, [snap.tree, to], { untracked: false, ...only });
  return { ...d, scope, from: { label: `before turn ${snap.n}`, sha: snap.tree }, to: { label: next ? `before turn ${next.n}` : "working tree", sha: next ? next.tree : null }, turn: snap.n, turns };
}
