import type { CheckView } from "../../../space/worktrees/pr.ts";

/**
 * The Pull request tab's pure rules (docs/develop.md#panels): which check is which, when the list is
 * read again, what Send sends. No React, no fetch: pr-rules.test.ts.
 */

/** How long a list of checks read by the tab is shown before opening the tab reads it again. */
export const CHECKS_FRESH_MS = 60_000;

/** A check's key among the pull request's: its workflow and its name. */
export const checkKey = (c: Pick<CheckView, "name" | "workflow">) => `${c.workflow}\u0000${c.name}`;

/** Whether opening the tab should look the pull request up: never looked up, no list yet, or a list older than a minute. */
export function wantsLookup(v: { branch: string | null; pr: unknown; checkList?: { at: string } }, now = Date.now()): boolean {
  if (!v.branch) return false;
  if (!v.pr || !v.checkList) return true;
  const at = Date.parse(v.checkList.at);
  return !Number.isFinite(at) || now - at > CHECKS_FRESH_MS;
}

/** The ticked keys still failing in `checks`: a check that passed since drops out. */
export function stillTicked(ticked: ReadonlySet<string>, checks: Pick<CheckView, "name" | "workflow" | "state">[]): Set<string> {
  const failing = new Set(checks.filter((c) => c.state === "failing").map(checkKey));
  return new Set([...ticked].filter((k) => failing.has(k)));
}

/** What Send names: the ticked failing checks, or none (every failing one) when nothing is ticked. */
export function picksOf(ticked: ReadonlySet<string>, checks: Pick<CheckView, "name" | "workflow" | "state">[]): { name: string; workflow: string }[] | undefined {
  const picks = checks.filter((c) => c.state === "failing" && ticked.has(checkKey(c))).map((c) => ({ name: c.name, workflow: c.workflow }));
  return picks.length ? picks : undefined;
}
