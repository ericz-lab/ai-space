import { useSyncExternalStore } from "react";
import { PICK_MAX, type PickedElement } from "../../../space/develop/preview-protocol.ts";
import { samePick } from "../../../space/develop/preview-rules.ts";
import type { SessionKey } from "../develop-api.ts";

/**
 * The elements picked in the Preview tab and waiting for the next message, per session
 * (docs/develop.md#preview): the tab adds, the composer shows them as chips and sends them with the
 * message, then empties the list. Kept while the page is open, not across a reload.
 */

const lists = new Map<SessionKey, readonly PickedElement[]>();
const listeners = new Set<() => void>();
const EMPTY: readonly PickedElement[] = [];

const tell = () => {
  for (const l of listeners) l();
};

export function picksOf(session: SessionKey): readonly PickedElement[] {
  return lists.get(session) ?? EMPTY;
}

/** Add one; the same element of the same page is not added twice. False when five are waiting already. */
export function addPick(session: SessionKey, p: PickedElement): boolean {
  const now = picksOf(session);
  if (now.some((x) => samePick(x, p))) return true;
  if (now.length >= PICK_MAX) return false;
  lists.set(session, [...now, p]);
  tell();
  return true;
}

export function setPicks(session: SessionKey, next: readonly PickedElement[]): void {
  if (next.length) lists.set(session, next.slice(0, PICK_MAX));
  else lists.delete(session);
  tell();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The session's waiting elements, kept current. */
export function usePicks(session: SessionKey): readonly PickedElement[] {
  return useSyncExternalStore(
    subscribe,
    () => picksOf(session),
    () => EMPTY,
  );
}

// ------------------------------------------------------------------ the desktop client's Preview: pictures and the console

/**
 * What the Preview tab inside the desktop client hands the composer besides elements
 * (docs/develop.md#preview): pictures it took of the page (`offerImages`; the composer takes them as
 * attached files, with its own limits and checks) and the page's console as one block
 * (`setConsoleNote`; sent after the words and the elements, then emptied). Per session, kept while
 * the page is open.
 */
const offered = new Map<SessionKey, readonly File[]>();
const notes = new Map<SessionKey, { label: string; block: string }>();
const NO_FILES: readonly File[] = [];

export function offerImages(session: SessionKey, files: readonly File[]): void {
  offered.set(session, [...(offered.get(session) ?? []), ...files]);
  tell();
}

/** The pictures waiting, taken: the composer attaches them. */
export function takeOffered(session: SessionKey): File[] {
  const list = [...(offered.get(session) ?? [])];
  offered.delete(session);
  if (list.length) tell();
  return list;
}

export function useOffered(session: SessionKey): readonly File[] {
  return useSyncExternalStore(
    subscribe,
    () => offered.get(session) ?? NO_FILES,
    () => NO_FILES,
  );
}

export function setConsoleNote(session: SessionKey, note: { label: string; block: string } | null): void {
  if (note?.block) notes.set(session, note);
  else notes.delete(session);
  tell();
}

export const consoleNoteOf = (session: SessionKey): { label: string; block: string } | null => notes.get(session) ?? null;

export function useConsoleNote(session: SessionKey): { label: string; block: string } | null {
  return useSyncExternalStore(
    subscribe,
    () => consoleNoteOf(session),
    () => null,
  );
}
