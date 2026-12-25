/** What Search lists (docs/unified-shell.md), without React: names first, then what was said. */
import type { SessionHit } from "../api.ts";
import { matches } from "../screens.ts";
import { score } from "../../space/shortcuts/ranking.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import type { Entry } from "./entries.tsx";

/** `snippet`: the message that holds the words, when no name does; `seq`: its place in the conversation. */
export type SearchRow = { entry: Entry; snippet?: string; seq?: number };

/** Named entries, best first, at most this many; then the messages. */
const MAX_NAMED = 12;
const MAX_HITS = 8;

/** The rows for `q`, the first of which Enter opens; with no words, `idle` as given. */
export function searchRows(q: string, all: Entry[], idle: Entry[], hits: SearchRow[]): SearchRow[] {
  const words = q.trim();
  if (!words) return idle.map((entry) => ({ entry }));
  const named = all
    .map((entry, i) => ({ entry, i, s: score(words, entry) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, MAX_NAMED)
    .map(({ entry }) => ({ entry }));
  const have = new Set(named.map((x) => x.entry.ref));
  return [...named, ...hits.filter((h) => !have.has(h.entry.ref)).slice(0, MAX_HITS)];
}

/** The conversations whose messages hold the words, one row each, the first hit's text; a hit whose conversation is not in the list is left out. */
export function hitRows(hits: SessionHit[], conversations: ConversationView[], entry: (c: ConversationView) => Entry): SearchRow[] {
  const out = new Map<string, SearchRow>();
  for (const h of hits) {
    const c = conversations.find((x) => !x.machine && x.sid === h.sid && x.agent === h.agent);
    if (c && !out.has(c.id)) out.set(c.id, { entry: entry(c), snippet: h.snippet, seq: h.seq });
  }
  return [...out.values()];
}

/** All's filter: every word in the entry's names, text or machine. */
export const entryMatches = (q: string, e: Entry) => matches(q, e.text, ...e.names, e.peer);
