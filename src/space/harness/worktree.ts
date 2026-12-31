/**
 * A git worktree for one agent or session (docs/harness.md#files, `worktrees/`): it works on a branch of its own
 * beside the person's checkout, and nothing it does there touches theirs. Removed again when it changed nothing.
 */
import { mkdirSync } from "node:fs";
import { join, relative } from "node:path";
import { CHECKOUT_TIMEOUT_MS, git, gitError } from "../worktrees/git.ts";
import { realTarget } from "./real-path.ts";

export type Worktree = {
  path: string;
  /** Where in it the work starts: the same folder of the repository as the one it was made from. */
  cwd: string;
  /** The folder it was made from. */
  from: string;
  branch: string;
  repo: string;
  base: string;
  /** Files changed but not committed in the person's checkout: they are not in the worktree. */
  missing: number;
};

// A hook of the repository would run outside the sandbox and without a permission.
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** `label` ends up in the branch's name. Throws an `Error` whose message the model can act on. */
export async function addWorktree(opts: { home: string; cwd: string; label: string; id: string }): Promise<Worktree> {
  const top = await git(opts.cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw new Error(`${opts.cwd} is not in a git repository, so there can be no worktree. Call again without it.`);
  const repo = top.out;
  const head = await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head.code !== 0) throw new Error(`The repository ${repo} has no commit yet, so there can be no worktree. Call again without it.`);
  const label = opts.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "agent";
  const root = join(opts.home, "worktrees");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(realTarget(root), `${label}-${opts.id}`);
  const branch = `space/${label}-${opts.id}`;
  const added = await git(repo, [...NO_HOOKS, "worktree", "add", "-b", branch, path, head.out], CHECKOUT_TIMEOUT_MS);
  if (added.code !== 0) throw new Error(`The worktree could not be made: ${gitError(added)}`);
  const inside = relative(realTarget(repo), realTarget(opts.cwd));
  const changed = await git(repo, ["status", "--porcelain"]);
  const cwd = inside && !inside.startsWith("..") && (await git(repo, ["cat-file", "-e", `${head.out}:${inside.replaceAll("\\", "/")}`])).code === 0 ? join(path, inside) : path;
  return { path, cwd, from: opts.cwd, branch, repo, base: head.out, missing: changed.out ? changed.out.split("\n").length : 0 };
}

/** What was changed in it, or null for nothing. One git cannot read counts as changed: it is kept. */
export async function worktreeChanges(w: Worktree): Promise<string | null> {
  const [status, commits] = await Promise.all([git(w.path, ["status", "--porcelain"]), git(w.path, ["rev-list", "--count", `${w.base}..HEAD`])]);
  if (status.code !== 0 || commits.code !== 0) return "its changes could not be read";
  const files = status.out ? status.out.split("\n") : [];
  const made = Number(commits.out);
  if (!files.length && !made) return null;
  const list = files.slice(0, 20).map((l) => l.slice(3));
  return [made ? `${made} commit${made === 1 ? "" : "s"}` : "", files.length ? `not committed: ${list.join(", ")}${files.length > list.length ? ` and ${files.length - list.length} more` : ""}` : ""].filter(Boolean).join("; ");
}

/** Takes an unchanged worktree and its branch away. */
export async function dropWorktree(w: Worktree): Promise<void> {
  // Without --force: git itself refuses when there is something in it after all.
  if ((await git(w.repo, [...NO_HOOKS, "worktree", "remove", w.path], CHECKOUT_TIMEOUT_MS)).code === 0) await git(w.repo, ["update-ref", "-d", `refs/heads/${w.branch}`, w.base]);
}
