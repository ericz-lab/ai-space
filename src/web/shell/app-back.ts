/**
 * The way back in the bar over an app (docs/app-spec.md#the-system-bar). An app knows only its own pages, so
 * its way back ends at its front page; from there, and from a page of the app that the person came straight
 * to, the same button leads to the place of the shell they came from.
 */
import type { BarItem } from "../../space/app-bar.ts";

/** What a page may still fill in by itself after it first said what is open. */
const SETTLE_MS = 3000;

/** The page the person came to. `open`: what it had open, "" for nothing, null until it has said so. */
export type Arrival = { open: string | null; at: number; moved: boolean };

export const backOf = (items: BarItem[]): BarItem | undefined => items.find((i) => i.role === "back");

/** What is open, by the way out of it and the words beside that. Another view has controls of its own, so their ids count. */
const openIn = (items: BarItem[]): string => {
  const back = backOf(items);
  return back ? JSON.stringify([back.id, back.label, ...items.filter((i) => i.kind === "note").map((i) => i.label)]) : "";
};

/** `items`: what a page that stayed loaded shows already; none for one that is loading. */
export const arrive = (items: BarItem[], now: number): Arrival => ({ open: items.length ? openIn(items) : null, at: now, moved: false });

/** The page says what it shows now. `touched`: the person is in the page, so a change is theirs. Once they went on, its own way back leads. */
export function heard(a: Arrival, items: BarItem[], now: number, touched: boolean): Arrival {
  if (a.moved) return a;
  if (a.open === null) return arrive(items, now);
  const open = openIn(items);
  if (open === a.open) return a;
  return open && a.open && !touched && now - a.at < SETTLE_MS ? { ...a, open } : { ...a, moved: true };
}

/** Whether Back leaves the app: nothing is open in it, or only what the person came to. */
export const leaves = (a: Arrival, items: BarItem[]): boolean => !backOf(items) || (!a.moved && a.open === openIn(items));

type Entry = { url: string | null; key: string; index: number };
/** The part of the browser's Navigation API used here. */
export type Places = { currentEntry: Entry | null; entries(): Entry[]; traverseTo(key: string): { committed: Promise<unknown>; finished: Promise<unknown> } };

/**
 * Goes to the place of the shell before this one; undefined when there is none. Not `history.back()`: a frame's
 * steps are in that list too, so it may only move the app's page. A browser without the API keeps the app's own way back.
 */
export function placeBefore(places = (globalThis as { navigation?: Places }).navigation): (() => void) | undefined {
  const now = places?.currentEntry;
  if (!places || !now?.url) return undefined;
  const here = now.url, { pathname } = new URL(here);
  // Not a sign-in page or the old panel, and not this same place once more.
  const to = places.entries().slice(0, now.index).findLast((e) => e.url !== null && e.url !== here && new URL(e.url).pathname === pathname);
  if (!to) return undefined;
  return () => {
    const going = places.traverseTo(to.key);
    // Another move of the person's ends this one.
    for (const step of [going.committed, going.finished]) step.catch(() => {});
  };
}
