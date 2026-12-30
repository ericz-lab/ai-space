import type { DiffLine, DiffSide } from "./diff.ts";

/**
 * The lines a comment is written on as the person sees them, two more on either side with them: the
 * page sends this with the comment, and the Server saves it only when its own diff says the same
 * (docs/worktrees.md#comments, docs/develop.md#comments). Both sides use this one function; it imports nothing, for the page's bundle.
 */

/** Lines on either side that tell two equal lines apart. */
export const AROUND = 2;
const SIGN = { context: " ", add: "+", del: "-" } as const;

/** `lines` from index `from` to `to` with those around them, as a patch writes them. */
export const linesText = (lines: Pick<DiffLine, "kind" | "text">[], from: number, to: number): string => lines.slice(Math.max(0, from - AROUND), to + AROUND + 1).map((l) => SIGN[l.kind] + l.text).join("\n");

/** What a comment on lines `start`..`end` of `side` in this hunk was written on; undefined when they are not all in it. */
export function seenText(lines: DiffLine[], side: DiffSide, start: number, end: number): string | undefined {
  const at = (n: number) => lines.findIndex((l) => (side === "old" ? l.old : l.new) === n);
  const [from, to] = [at(start), at(end)];
  return from < 0 || to < from ? undefined : linesText(lines, from, to);
}
