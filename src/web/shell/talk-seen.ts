import type { DevTurn } from "../develop/develop-turns.ts";
import type { SeenTurn } from "./talk-state.ts";

const wordsOf = (t: DevTurn): string[] => t.steps.flatMap((s) => (s.kind === "text" && s.text.trim() ? [s.text.trim().replace(/\s+/g, " ")] : []));
/** Whether the transcript's turn has what is on the page: its last words, of which either end may be missing here, or as many steps where it says nothing. */
function tells(t: DevTurn, seen: DevTurn): boolean {
  const last = wordsOf(seen).at(-1);
  return last === undefined ? t.steps.length >= seen.steps.length : wordsOf(t).some((w) => w.includes(last));
}

/**
 * The turns seen here as they stand in a transcript just read. One whose end nobody here saw (`partial`: the Space no
 * longer had its run, or only its newest part was read) stays on the page as far as it came, until the transcript tells
 * it: one read while the turn began has the person's message alone, and the answer on the page must
 * not go for that. From then on it is the transcript's, under the id it was drawn with.
 */
export function seenIn(history: DevTurn[], ended: SeenTurn[]): SeenTurn[] {
  if (!ended.some((e) => e.partial)) return ended;
  return ended.map((e) => {
    if (!e.partial) return e;
    const own = e.person?.trim();
    const is = (t: DevTurn | undefined) => !!t && (own ? !!t.person?.includes(own) : t.person === null);
    const at = e.at !== undefined && is(history[e.at]) ? e.at : history.findLastIndex((t, i) => i >= (e.at ?? 0) && is(t));
    if (at < 0) return e;
    return tells(history[at]!, e) ? { ...e, at, steps: [] } : { ...e, at };
  });
}
