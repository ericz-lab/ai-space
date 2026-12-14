import { useEffect, useState } from "react";
import { getJson, type InboxSummary, type UsageRow, type WidgetInfo } from "./api.ts";
import { loadSummary } from "./develop/develop-api.ts";
import { pollWhileVisible } from "./poll.ts";
import { entryKey } from "./screens.ts";

/**
 * What the launcher reads in the background (App.tsx): the widget cards, the Inbox, Develop and App
 * Store tiles' badges, and the last 30 days of use. Each is read once on load, then every period
 * while the page is visible (poll.ts: a hidden tab stops asking, and is read at once when shown
 * again); the Inbox and Develop counts also when the window gets the focus back, since threads read
 * or sessions answered in another window of the same screen change no visibility.
 */

/** The periods: widgets (the server caches per widget refresh), store updates and use every 5 minutes, the two counts every minute. */
export const LAUNCHER_MS = { widgets: 300_000, inbox: 60_000, develop: 60_000, storeUpdates: 300_000, usage: 300_000 } as const;

export type LauncherRead = { tick: () => unknown; ms: number; focus?: boolean };

/** Starts the reads: each at once while the page is visible, then on its period. Returns the cleanup. */
export function startReads(reads: LauncherRead[], doc: Document = document, win: EventTarget = window): () => void {
  const stops = reads.map((r) => {
    if (!doc.hidden) void r.tick();
    return pollWhileVisible(r.tick, r.ms, doc, r.focus ? win : undefined);
  });
  return () => {
    for (const stop of stops) stop();
  };
}

/**
 * The launcher's background reads and what they answered. `developOpen` is whether the Develop
 * window is open: its count is read again when it opens and when it closes. The `pull` functions
 * read one again at once (after a change in the store, a library opened, widgets shown again).
 */
export function useLauncherBadges({ developOpen }: { developOpen: boolean }) {
  const [widgets, setWidgets] = useState<WidgetInfo[]>([]);
  // Ids of the widgets removed from the panel; the settings can show them again.
  const [hiddenWidgets, setHiddenWidgets] = useState<string[]>([]);
  const [widgetsTried, setWidgetsTried] = useState(false);
  const pullWidgets = () =>
    getJson<{ widgets: WidgetInfo[]; hidden?: string[] }>("/api/widgets")
      .then((d) => {
        setWidgets(d.widgets || []);
        setHiddenWidgets(d.hidden || []);
      })
      .catch(() => {})
      .finally(() => setWidgetsTried(true));
  // The inbox tile's badge: unread threads; the inbox window reports every change it makes (`setInbox`).
  const [inbox, setInbox] = useState<InboxSummary | null>(null);
  const pullInbox = () =>
    getJson<{ summary: InboxSummary }>("/api/inbox?filter=unread&limit=1")
      .then((d) => setInbox(d.summary))
      .catch(() => {});
  // Usage and status (docs/develop.md#usage-and-status): the Develop tile's badge, the sessions that need the person.
  const [developWaiting, setDevelopWaiting] = useState(0);
  const pullDevelop = () => loadSummary().then((d) => setDevelopWaiting(d.summary.needsYou), () => {});
  // The App Store tile's badge: installed apps with a newer release, counted by the server from the
  // catalogs it has cached (it never waits for the network).
  const [storeUpdates, setStoreUpdates] = useState(0);
  const pullStoreUpdates = () =>
    getJson<{ count: number }>("/api/app-catalog/updates")
      .then((d) => setStoreUpdates(d.count))
      .catch(() => {});
  // The last 30 days of use (docs/usage.md), for the hover line and the library's "Most used" order.
  const [usage, setUsage] = useState<Map<string, UsageRow>>(new Map());
  const pullUsage = () =>
    getJson<{ usage: UsageRow[] }>("/api/usage?window=30d")
      .then((d) => setUsage(new Map(d.usage.map((r) => [entryKey(r.kind, r.key), r]))))
      .catch(() => {});

  useEffect(() => startReads([{ tick: pullWidgets, ms: LAUNCHER_MS.widgets }]), []);
  useEffect(() => startReads([{ tick: pullDevelop, ms: LAUNCHER_MS.develop, focus: true }]), [developOpen]);
  useEffect(
    () =>
      startReads([
        { tick: pullInbox, ms: LAUNCHER_MS.inbox, focus: true },
        { tick: pullStoreUpdates, ms: LAUNCHER_MS.storeUpdates },
        { tick: pullUsage, ms: LAUNCHER_MS.usage },
      ]),
    [],
  );

  return { widgets, setWidgets, hiddenWidgets, setHiddenWidgets, widgetsTried, pullWidgets, inbox, setInbox, developWaiting, storeUpdates, pullStoreUpdates, usage, pullUsage };
}
