import { useSyncExternalStore } from "react";
import { PICK_MAX, type PickedElement } from "../../space/develop/preview-protocol.ts";
import { samePick } from "../../space/develop/preview-rules.ts";

/**
 * The elements picked in the Preview tab and waiting for the next message, per session
 * (docs/develop.md#preview): the tab adds, the composer shows them as chips and sends them with the
 * message, then empties the list. Kept while the page is open, not across a reload.
 */

const lists = new Map<number, readonly PickedElement[]>();
const listeners = new Set<() => void>();
const EMPTY: readonly PickedElement[] = [];

const tell = () => {
  for (const l of listeners) l();
};

export function picksOf(session: number): readonly PickedElement[] {
  return lists.get(session) ?? EMPTY;
}

/** Add one; the same element of the same page is not added twice. False when five are waiting already. */
export function addPick(session: number, p: PickedElement): boolean {
  const now = picksOf(session);
  if (now.some((x) => samePick(x, p))) return true;
  if (now.length >= PICK_MAX) return false;
  lists.set(session, [...now, p]);
  tell();
  return true;
}

export function setPicks(session: number, next: readonly PickedElement[]): void {
  if (next.length) lists.set(session, next.slice(0, PICK_MAX));
  else lists.delete(session);
  tell();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The session's waiting elements, kept current. */
export function usePicks(session: number): readonly PickedElement[] {
  return useSyncExternalStore(
    subscribe,
    () => picksOf(session),
    () => EMPTY,
  );
}
