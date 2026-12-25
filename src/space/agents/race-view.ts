import type { DelegationState } from "./delegation-view.ts";

/**
 * A race as the routes, the command and the panel see it (docs/orders.md#race). Pure: the web page
 * imports it.
 */

/** `starting` while its racers are being started; `running` until every racer ended; then `ended`, or `stopped` when it was stopped. */
export const RACE_STATES = ["starting", "running", "ended", "stopped"] as const;
export type RaceState = (typeof RACE_STATES)[number];

/** Two or three models: one racer each. */
export const MIN_RACERS = 2;
export const MAX_RACERS = 3;

/** One file a racer's worktree changed, for the comparison. */
export type RaceFileStat = { path: string; status: string; additions: number | null; deletions: number | null };

/** A worktree a racer made, with its diff against the base counted (null when it could not be read). */
export type RaceWorktree = {
  id: number;
  repoName: string;
  path: string;
  branch: string;
  baseRef: string;
  removed: boolean;
  stat: { files: number; additions: number; deletions: number; more: number; paths: RaceFileStat[] } | null;
  /** Why the diff could not be read (its directory and branch gone). */
  error?: string;
};

export type RacerView = {
  lane: number;
  model: string;
  delegation: { id: number; label: string; state: DelegationState; runId: string | null; session: string | null; asking: string[]; permission: "plan" | "ask" | "edit" | "full" };
  /** The racer's final reply (its result), once it ended. */
  report: string;
  /** The name its worktree is to have (`race-<race>-<lane>`). */
  worktreeName: string;
  worktrees: RaceWorktree[];
};

export type RaceView = {
  id: number;
  label: string;
  from: { agent: string; session: string | null };
  topicId: number | null;
  to: { agent: string; role: string; title: string };
  models: string[];
  state: RaceState;
  /** The brief every racer got, under its lane. */
  brief: string;
  createdAt: string;
  endedAt: string | null;
  /** Who stopped it, when it was stopped. */
  stoppedBy: "delegator" | "person" | null;
  /** How the one message with every result reached the delegator. */
  delivered: "steered" | "turn" | "held" | null;
  /** The winner: a racer's delegation id, who named it and when. */
  picked: { delegation: number; by: "delegator" | "person"; at: string } | null;
  racers: RacerView[];
};

/** The worktree name the platform gives a racer: `race-<race>-<lane>`. */
export const racerWorktreeName = (race: number, lane: number) => `race-${race}-${lane}`;
