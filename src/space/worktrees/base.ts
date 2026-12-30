import { git } from "./git.ts";

/** Where a branch's own work starts (docs/worktrees.md#the-diff), for the Orders window's diff and the Develop page's. */

/**
 * The newest commit of the branch `ref` that `head` holds, or null. Only the first parents of `ref`
 * count: once the branch is merged there with a merge commit, its own commits stay its own, where the merge-base would be `head`.
 */
export async function forkOf(cwd: string, ref: string, head = "HEAD"): Promise<string | null> {
  const lacks = await git(cwd, ["rev-list", "--first-parent", "--parents", "--end-of-options", ref, `^${head}`, "--"]);
  if (lacks.code !== 0) return null;
  // The oldest one `head` lacks sits on it; when it lacks none, it is the tip.
  if (lacks.out) return lacks.out.slice(lacks.out.lastIndexOf("\n") + 1).split(" ")[1] ?? null;
  const tip = await git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return tip.code === 0 && tip.out ? tip.out : null;
}

/** Where the work of a branch cut from `sha` starts now, when that is later: a branch that was rebased on a newer `ref`, or merged it, has not made what that brought. */
export async function newerBase(cwd: string, ref: string, sha: string, head = "HEAD"): Promise<string | null> {
  const at = await forkOf(cwd, ref, head);
  if (!at || at === sha) return null;
  return (await git(cwd, ["merge-base", "--is-ancestor", sha, at])).code === 0 ? at : null;
}
