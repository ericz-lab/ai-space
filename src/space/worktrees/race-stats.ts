import { basename } from "node:path";
import type { RaceWorktree } from "../agents/race-view.ts";
import { readDiff } from "./diff.ts";
import type { Worktree } from "./store.ts";

/**
 * A racer's worktrees as a race shows them (docs/orders.md#race): each with its diff against the
 * base counted, file by file, read with `readDiff` (the directory's work, or the branch's commits once
 * the directory is gone). A worktree whose directory and branch are both gone has no counts, and why.
 */
export async function raceWorktrees(list: Worktree[]): Promise<RaceWorktree[]> {
  return Promise.all(
    list.map(async (w) => {
      const base = { id: w.id, repoName: basename(w.repo), path: w.path, branch: w.branch, baseRef: w.baseRef, removed: w.removedAt !== null };
      try {
        const d = await readDiff(w, { counts: true });
        return { ...base, stat: { files: d.totals.files, additions: d.totals.additions, deletions: d.totals.deletions, more: d.more, paths: d.files.map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions })) } };
      } catch (e) {
        return { ...base, stat: null, error: (e as Error).message };
      }
    }),
  );
}
