/**
 * What an open app shows, for the conversation beside it (docs/talks.md#on-the-page): AppView.tsx keeps what
 * the app's page says, the start and an open conversation read it. The page is not trusted: its word is
 * cleaned here as the Server cleans it again.
 */
import { useSyncExternalStore } from "react";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type Anchor, type AnchorItem, parseAnchor } from "../../space/agents/anchor.ts";
import { awayOf } from "../../space/agents/away.ts";
import type { AppInfo } from "../api.ts";

const fronts = new Map<string, Anchor>();
const asks = new Map<string, { text: string }>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());
const listen = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

/** What an app's page says it shows; null for nothing in particular, and for what does not read. */
export function cleanShown(raw: unknown): Anchor | null {
  try {
    return parseAnchor(raw) ?? null;
  } catch {
    return null;
  }
}

export function setFront(app: string, shown: Anchor | null): void {
  if (shown) fronts.set(app, shown);
  else if (!fronts.delete(app)) return;
  changed();
}
/** What the app of this id shows now; null when it is not on screen or said nothing. */
export const useFront = (app: string | null | undefined): Anchor | null => useSyncExternalStore(listen, () => (app && fronts.get(app)) || null, () => null);

/** Words an app's page brought for the box of the new conversation beside it. */
export function bringWords(app: string, text: string): void {
  asks.set(app, { text });
  changed();
}
export const useBrought = (app: string | undefined): { text: string } | null => useSyncExternalStore(listen, () => (app && asks.get(app)) || null, () => null);
/** They are in the box. */
export const tookWords = (app: string): void => void asks.delete(app);

const pages = new Map<string, { page: string }>();
/** The page an app is to open at, asked for by a link on a card (app-links.ts); each time is a new one. */
export function askPage(app: string, page: string): void {
  pages.set(app, { page });
  changed();
}
export const useAskedPage = (app: string | undefined): { page: string } | null => useSyncExternalStore(listen, () => (app && pages.get(app)) || null, () => null);
/** It is open there. */
export const tookPage = (app: string): void => void pages.delete(app);

/** The one thing that is open in the app, which a later message of the conversation carries; null in a list. */
export const openItem = (a: Anchor | null): AnchorItem | null => a?.items?.find((i) => i.open === true) ?? null;
export const itemKey = (i: AnchorItem): string => `${i.kind}:${i.id}`;

/** The app a conversation with one of its agents is about, among those the shell lists. */
export function appOfTalk(apps: AppInfo[], c: Pick<ConversationView, "app" | "machine">): AppInfo | undefined {
  if (!c.app) return undefined;
  // One that runs here for an app elsewhere is about that app.
  const away = c.machine === null ? awayOf(c.app) : undefined, name = away?.app ?? c.app, machine = away?.peer ?? c.machine;
  return apps.find((a) => a.name === name && (a.peer ?? null) === machine && (!a.connection || a.peer !== undefined));
}

/** Where each conversation of an app stands, so the next look tells which one has answered since. */
export type Stands = Map<string, { working: boolean; at: string | number }>;
export const standsOf = (talks: Pick<ConversationView, "id" | "state" | "lastActiveAt">[]): Stands => new Map(talks.map((c) => [c.id, { working: c.state === "working", at: c.lastActiveAt }]));
export const answeredSince = (before: Stands, now: Stands): boolean =>
  [...now].some(([id, n]) => {
    const was = before.get(id);
    return !n.working && (!was || was.working || was.at !== n.at);
  });
