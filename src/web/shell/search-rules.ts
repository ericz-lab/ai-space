/** What Search lists (docs/unified-shell.md), without React: names first, then what was said, then the question itself. */
import { type SessionHit } from "../api.ts";
import { matches } from "../screens.ts";
import { OPEN_SCORE, score } from "../../space/shortcuts/ranking.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import type { Entry } from "./entries.tsx";

export type SearchRow = { kind: "entry"; entry: Entry } | { kind: "hit"; entry: Entry; snippet: string } | { kind: "ask"; text: string };

/** Named entries, best first, at most this many; then the messages. */
const MAX_NAMED = 12;
const MAX_HITS = 8;

/**
 * The rows for `q`. Entries whose name fits come first; where nothing's name does, the question for
 * the assistant is first, so Enter asks it. With no words: the conversations that wait, then the
 * list as given (the newest conversations and the pinned entries).
 */
export function searchRows(q: string, all: Entry[], opts: { idle: Entry[]; hits: { entry: Entry; snippet: string }[]; ask: boolean }): SearchRow[] {
  const words = q.trim();
  if (!words) return opts.idle.map((entry) => ({ kind: "entry", entry }));
  const scored = all
    .map((entry, i) => ({ entry, i, s: score(words, entry) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, MAX_NAMED);
  const named: SearchRow[] = scored.map(({ entry }) => ({ kind: "entry", entry }));
  const have = new Set(scored.map((x) => x.entry.ref));
  const hits: SearchRow[] = opts.hits.filter((h) => !have.has(h.entry.ref)).slice(0, MAX_HITS).map((h) => ({ kind: "hit", ...h }));
  const ask: SearchRow[] = opts.ask ? [{ kind: "ask", text: words }] : [];
  return (scored[0]?.s ?? 0) >= OPEN_SCORE ? [...named, ...hits, ...ask] : [...ask, ...named, ...hits];
}

/** The conversations whose messages hold the words, one row each, the first hit's text; a hit whose conversation is not in the list is left out. */
export function hitRows(hits: SessionHit[], conversations: ConversationView[], entry: (c: ConversationView) => Entry): { entry: Entry; snippet: string }[] {
  const out = new Map<string, { entry: Entry; snippet: string }>();
  for (const h of hits) {
    const c = conversations.find((x) => !x.machine && x.sid === h.sid && x.agent === h.agent);
    if (c && !out.has(c.id)) out.set(c.id, { entry: entry(c), snippet: h.snippet });
  }
  return [...out.values()];
}

/** All's filter: every word in the entry's names, text or machine. */
export const entryMatches = (q: string, e: Entry) => matches(q, e.text, ...e.names, e.peer);
