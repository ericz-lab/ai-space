/**
 * A topic's goal on the Orders page (docs/orders.md#goals), without React: the shape the routes give,
 * the round's message read back so the conversation draws it as the goal check rather than the
 * person's words, and the line that says where the goal stands.
 */

export type GoalStatus = "active" | "checking" | "met" | "stalled" | "paused" | "unchecked";
export type GoalCheckView = { round: number; at: string; verdict: "met" | "not-met" | "error"; reason: string };
export type GoalView = { text: string; doneWhen: string; maxRounds: number; rounds: number; status: GoalStatus; setAt: string; checks: GoalCheckView[] };
/** What the person types: the body of `PUT /api/orders/topics/:id/goal`, or `goal` of a new order. */
export type GoalDraft = { text: string; doneWhen: string; maxRounds: number };

export const DEFAULT_ROUNDS = 3;
export const MAX_ROUNDS = 10;
export const MAX_GOAL_TEXT = 500;

/**
 * A round's message (`〔Goal check · round 2 of 3〕` then why the goal is not met yet), read back from
 * the transcript or an order's text, after an order label the Director's turns carry; undefined for
 * anything else.
 */
export function parseGoalCheck(text: string): { round: number; max: number; reason: string } | undefined {
  const m = /(?:^|\n)〔Goal check · round (\d+) of (\d+)〕[ \t]*\n(?:The goal is not met yet: ([^\n]*))?/.exec(text);
  if (!m) return undefined;
  return { round: Number(m[1]), max: Number(m[2]), reason: (m[3] ?? "").trim() };
}

/** Whether a draft can be sent: both words given, within their length, rounds 1 to 10. */
export function draftOk(d: GoalDraft): boolean {
  const text = d.text.trim();
  const done = d.doneWhen.trim();
  return !!text && !!done && text.length <= MAX_GOAL_TEXT && done.length <= MAX_GOAL_TEXT && Number.isInteger(d.maxRounds) && d.maxRounds >= 1 && d.maxRounds <= MAX_ROUNDS;
}

/** The draft as the routes take it. */
export const draftBody = (d: GoalDraft) => ({ text: d.text.trim(), doneWhen: d.doneWhen.trim(), maxRounds: d.maxRounds });

/** The newest verdict, if any. */
export const lastCheck = (g: GoalView): GoalCheckView | undefined => g.checks.at(-1);

/** A goal the loop still works on: its round line shows ("round 2 of 3"). */
export const goalLive = (g: GoalView) => g.status === "active" || g.status === "checking";
