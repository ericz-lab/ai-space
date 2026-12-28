import { followRun, SseParser } from "../../run-follow.ts";
import { LiveTurn, type DevTurn } from "../develop-turns.ts";

/**
 * A run as far as this page has read it: its turn, and the last seq that is in it. The page keeps the
 * copy when the conversation is left, so opened again it is there at once and goes on after that seq;
 * a phone's network would take minutes to bring a long turn a second time.
 */
export type RunCopy = { turn: LiveTurn; read: SseParser; message: string | null; startedAt: number | null };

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
 * the page came is drawn once, not played again.
 */
export async function playRun(base: string, runId: string, copy: RunCopy, on: { until: number; draw: (turn: DevTurn) => void; event: (ev: Record<string, unknown>) => void; signal?: AbortSignal; onResponse?: () => void; onRetry?: () => void }): Promise<void> {
  let due = false;
  const draw = () => {
    due = false;
    if (!on.signal?.aborted) on.draw(copy.turn.turn());
  };
  await followRun(base, runId, (ev) => {
    copy.turn.apply(ev, Date.now());
    on.event(ev);
    if (due || (copy.read.lastSeq < on.until && ev.type !== "done")) return;
    due = true;
    queueMicrotask(draw);
  }, { signal: on.signal, read: copy.read, onResponse: on.onResponse, onRetry: on.onRetry });
}
