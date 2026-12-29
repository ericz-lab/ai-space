import { followRun, SseParser } from "../../run-follow.ts";
import { LiveTurn, type DevTurn } from "../develop-turns.ts";

/**
 * A run as far as this page has read it: its turn, and the last seq that is in it. The page keeps the
 * copy when the conversation is left, so opened again it is there at once and goes on after that seq;
 * a phone's network would take minutes to bring a long turn a second time.
 */
export type RunCopy = {
  turn: LiveTurn;
  read: SseParser;
  message: string | null;
  startedAt: number | null;
  /** The turn began before what was read of it: the events up to seq `to` were left out, and `since` is what is here, to put after them. */
  earlier?: { to: number; since: { ev: Record<string, unknown>; seq: number | null; at: number }[] };
};

/** How much of a turn the page has not followed is read at first, in characters: some seconds of a poor network. */
export const TAIL = 64_000;

/** The newest last. A turn can be some megabytes. */
const kept = new Map<string, RunCopy & { inUse: boolean }>();
const KEPT_MAX = 5;
const keyOf = (base: string, runId: string) => `${base} ${runId}`;

export const newCopy = (message: string | null, startedAt: number | null): RunCopy => ({ turn: new LiveTurn(message, startedAt ?? undefined), read: new SseParser(), message, startedAt });

/** The copy the page has of a run, to draw. */
export const copyOf = (base: string, runId: string): RunCopy | undefined => kept.get(keyOf(base, runId));

/** The copy to go on with, for one reader at a time: a second one reads the run for itself. */
export function takeCopy(base: string, runId: string): RunCopy | undefined {
  const copy = kept.get(keyOf(base, runId));
  if (!copy || copy.inUse) return undefined;
  copy.inUse = true;
  return copy;
}

/** Keep a copy that is being read, unless another reader's is kept already. */
export function keepCopy(base: string, runId: string, copy: RunCopy): void {
  const key = keyOf(base, runId);
  if (kept.has(key)) return;
  kept.set(key, Object.assign(copy, { inUse: true }));
  for (const [old, c] of kept) {
    if (kept.size <= KEPT_MAX) break;
    if (!c.inUse) kept.delete(old);
  }
}

/** Its reader leaves it; `over`: the run ended, and the conversation has its turn. */
export function leaveCopy(base: string, runId: string, copy: RunCopy, over = false): void {
  const key = keyOf(base, runId);
  const held = kept.get(key);
  if (held !== copy) return;
  held.inUse = false;
  if (over) kept.delete(key);
}

/**
 * Read a run on from where `copy` stands, to its end. `draw` is given the turn after each read of the
 * stream that brought something, but not before the events up to `until` are in: what happened before
 * the page came is drawn once, not played again. Of a long turn nothing was read of yet that is its newest
 * part (`TAIL`), and `copy.earlier` is set; an older Space sends all of it. `whole`: all of it is
 * wanted, for a page that shows more of the turn already.
 */
export async function playRun(base: string, runId: string, copy: RunCopy, on: { until: number; whole?: boolean; draw: (turn: DevTurn) => void; event: (ev: Record<string, unknown>) => void; signal?: AbortSignal; onResponse?: () => void; onRetry?: () => void }): Promise<void> {
  let due = false;
  const draw = () => {
    due = false;
    if (!on.signal?.aborted) on.draw(copy.turn.turn());
  };
  await followRun(base, runId, (ev, seq) => {
    if (ev.type === "earlier" && typeof ev.to === "number") return void (copy.earlier = { to: ev.to, since: [] });
    const at = Date.now();
    copy.earlier?.since.push({ ev, seq, at });
    copy.turn.apply(ev, at);
    on.event(ev);
    if (due || (copy.read.lastSeq < on.until && ev.type !== "done")) return;
    due = true;
    queueMicrotask(draw);
  }, { signal: on.signal, read: copy.read, query: () => (copy.read.lastSeq === 0 && on.until > 0 && !on.whole ? `&tail=${TAIL}` : ""), onResponse: on.onResponse, onRetry: on.onRetry });
}

/** Read what was left out of a copy's turn, while it goes on, and put it before what is there. */
export async function readEarlier(base: string, runId: string, copy: RunCopy, signal: AbortSignal): Promise<void> {
  const to = copy.earlier?.to;
  if (to === undefined) return;
  const older: Record<string, unknown>[] = [];
  await followRun(base, runId, (ev) => older.push(ev), { signal, query: () => `&to=${to}` });
  const since = copy.earlier?.since ?? [];
  const play = (count: number): LiveTurn => {
    const turn = new LiveTurn(copy.message, copy.startedAt ?? undefined, count);
    for (const ev of older) turn.apply(ev, since[0]?.at ?? Date.now());
    for (const { ev, seq, at } of since) if (seq === null || seq > to) turn.apply(ev, at);
    return turn;
  };
  // Counted so that the newest step has the number it had: what is on the page keeps its ids, and its elements.
  copy.turn = play(copy.turn.count - play(0).count);
  delete copy.earlier;
}
