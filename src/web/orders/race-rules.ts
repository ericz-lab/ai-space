import type { DelegationState } from "../../space/agents/delegation-view.ts";
import type { RaceFileStat, RaceView, RacerView } from "../../space/agents/race-view.ts";
import type { Glyphish } from "../orders-rules.ts";

/**
 * The rules of a race's block on a topic (docs/orders.md#race), without React: the glyph of a racer,
 * whether the person may pick, and the comparison of the files the racers touched.
 */

/**
 * A racer's state as a glyph. An ended racer is neutral (grey), not green: a turn that ended does not
 * say its work is good; the comparison and the pick say that.
 */
export function racerGlyph(state: DelegationState): Glyphish {
  if (state === "running") return "working";
  if (state === "waiting") return "needs";
  if (state === "done" || state === "stopped") return "idle";
  return "failed";
}

/** Whether the person may name the winner now: every racer has ended. */
export const canPick = (race: Pick<RaceView, "state" | "racers">) => (race.state === "ended" || race.state === "stopped") && race.racers.every((x) => x.delegation.state !== "running" && x.delegation.state !== "waiting");

/** A racer's diff in one: files and lines over its worktrees; null when it has none, or none could be read. */
export function racerStat(x: Pick<RacerView, "worktrees">): { files: number; additions: number; deletions: number } | null {
  const read = x.worktrees.filter((w) => w.stat);
  if (!read.length) return null;
  return read.reduce((a, w) => ({ files: a.files + w.stat!.files, additions: a.additions + w.stat!.additions, deletions: a.deletions + w.stat!.deletions }), { files: 0, additions: 0, deletions: 0 });
}

export type CompareRow = { path: string; cells: (RaceFileStat | null)[]; all: boolean };

/**
 * The files the racers touched, side by side: one row per path, one cell per racer (its counts, or
 * null when it left the file alone). Files every racer touched come first, then by path.
 */
export function compareFiles(racers: Pick<RacerView, "worktrees">[]): CompareRow[] {
  const byPath = new Map<string, (RaceFileStat | null)[]>();
  racers.forEach((x, i) => {
    for (const w of x.worktrees) {
      for (const f of w.stat?.paths ?? []) {
        const row = byPath.get(f.path) ?? racers.map(() => null);
        row[i] = f;
        byPath.set(f.path, row);
      }
    }
  });
  return [...byPath.entries()]
    .map(([path, cells]) => ({ path, cells, all: cells.every((c) => c !== null) }))
    .sort((a, b) => Number(b.all) - Number(a.all) || a.path.localeCompare(b.path));
}
