import { fieldsOrNull } from "../../space/decode.ts";
import type { HistoryMessage, PartQuery } from "../develop/develop-api.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type DevTurn, buildTurns, messagesToEvents } from "../develop/develop-turns.ts";

/**
 * The part of a transcript this page has (docs/panel.md#a-transcript-in-parts): the newest turns when a
 * conversation opens, older ones in front of them as the person goes up, what was said since behind
 * them. Pure; talk-live.ts reads.
 */

/** The turns a conversation opens with, and each older part has; index.html asks for the first of them too. */
export const TURNS = 20;

/** `items` are entries `from` on of the whole: an agent's messages, or Claude Code's own lines (`lines`). */
export type Part = {
  from: number;
  /** Only the words are left of the conversation (`archivedText`). */
  kept: boolean;
  /** Its runtime archived the conversation, and refuses to go on with it. */
  archived?: boolean;
} & ({ lines: true; items: unknown[] } | { lines: false; items: HistoryMessage[]; marks?: Record<string, unknown>; cutAfter?: string });

const endOf = (p: Part) => p.from + p.items.length;

/** What to ask for to be up to date again: from the last entry this page has, which says whether it is still the same conversation. */
export const newerThan = (have: Part | undefined): PartQuery => ({ turns: TURNS, ...(have?.items.length ? { since: endOf(have) - 1 } : {}) });
/** The part before this one, with this one's first entry, for the same reason; as far as entry `to`, where that is given. */
export const olderThan = (have: Part, to?: number): PartQuery => ({ before: have.from + 1, ...(to === undefined ? { turns: TURNS } : { since: to }) });

/** A line has an id; what the Space notes beside it (a snapshot, a run's figures) comes and goes. */
const same = (a: unknown, b: unknown) => {
  const id = fieldsOrNull(a)?.uuid;
  return typeof id === "string" ? id === fieldsOrNull(b)?.uuid : JSON.stringify(a) === JSON.stringify(b);
};

/** Two parts of one transcript as one; null when they do not meet, or say different things where they do (it was gone back in, or compacted). */
function joined(older: Part, newer: Part): Part | null {
  if (older.lines !== newer.lines || older.kept !== newer.kept) return null;
  const meets = older.items[newer.from - older.from];
  if (meets === undefined || !same(meets, newer.items[0])) return null;
  const items = [...older.items.slice(0, newer.from - older.from), ...newer.items];
  // The kind is the same in both: checked above.
  return { ...newer, from: older.from, items } as Part;
}

/** `got`, read just now, with what this page has before it. */
export const withNewer = (have: Part | undefined, got: Part): Part => (have && have.from < got.from ? joined(have, got) : null) ?? got;
/** `have` with the older part `got` before it; null when that is not of the same conversation any more. */
export const withOlder = (have: Part, got: Part): Part | null => (got.from < have.from ? joined(got, have) : null);

export const turnsOf = (p: Part): DevTurn[] => buildTurns(p.lines ? p.items : messagesToEvents(p.items, p.marks, p.cutAfter, p.from));

/**
 * Where a turn counted from `first`, the first turn there was then, stands in `turns`: older ones may have
 * come before it. Undefined when that one is not among them.
 */
export function placeIn(turns: DevTurn[], first: string | undefined, at: number): number | undefined {
  if (first === undefined) return at;
  const start = turns.findIndex((t) => t.id === first);
  return start < 0 ? undefined : start + at;
}

/** Something noted at `at` belongs to `turns`, the newest of the conversation, or to one before them that is not here. */
export const isSince = (turns: DevTurn[], at: number): boolean => turns.some((t) => t.startedAt !== undefined && t.startedAt <= at);
/** Whether a child no turn here names can belong to these: it began since, or it waits or works now and must be seen. */
export const bornHere = (child: Pick<ConversationView, "state" | "createdAt">, turns: DevTurn[]): boolean => child.state === "working" || child.state === "needs-you" || isSince(turns, child.createdAt);
