import { boolean, decode, object, string } from "../decode.ts";
import { git } from "../worktrees/git.ts";
import type { GhRunner } from "../worktrees/pr.ts";
import { DevelopError } from "./service.ts";

/**
 * Start points for a new worktree session (docs/develop.md#taken-from-orca, Orca's "create from"):
 * the project's branches for the dialog to offer, and a pull request's branch for `#<n>`.
 */

/** At most this many branches are offered. */
export const BRANCHES_SHOWN = 100;

/** The branches of `repo`: local ones, then remote-tracking ones (not `<remote>/HEAD`), each group most recent commit first. */
export async function recentBranches(repo: string): Promise<string[]> {
  const r = await git(repo, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/remotes"]);
  if (r.code !== 0) return [];
  const refs = r.out.split("\n").map((l) => l.trim()).filter(Boolean);
  const local = refs.filter((x) => x.startsWith("refs/heads/")).map((x) => x.slice("refs/heads/".length));
  const remote = refs.filter((x) => x.startsWith("refs/remotes/") && !x.endsWith("/HEAD")).map((x) => x.slice("refs/remotes/".length));
  return [...local, ...remote].slice(0, BRANCHES_SHOWN);
}

const PR_VIEW = object({ headRefName: string, isCrossRepository: boolean });

/**
 * The start point of pull request `n`: its branch on `origin` (the worktree service fetches it
 * first). A pull request from a fork has no branch here to start from, and is refused.
 */
export async function pullRequestBase(gh: GhRunner, repo: string, n: number): Promise<string> {
  const r = await gh(repo, ["pr", "view", String(n), "--json", "headRefName,isCrossRepository"]);
  if (r.code === 127) throw new DevelopError(400, "gh is not installed: a pull request cannot be a start point");
  if (r.code !== 0) throw new DevelopError(400, `pull request #${n}: ${r.err.split("\n")[0] || "gh failed"}`);
  const pr = decode(r.out, PR_VIEW, "gh pr view");
  if (pr.isCrossRepository) throw new DevelopError(400, `pull request #${n} comes from a fork: start from a branch of this repository`);
  return `origin/${pr.headRefName}`;
}
