/**
 * What the 30-second refresh keeps of a Space (the Mac's `SpaceLive`): the inbox's open and unread
 * counts and the agents running now, and the badge they make (the Dock or taskbar count and the
 * tray). Pure; src/main/live.ts does the requests.
 */
import { decodeInbox, type InboxItem } from "../../../linux/src/core/desktop.ts";

export const LIVE_EVERY_MS = 30_000;

/** A turn running now: its agent (`<app>/<agent>`), what it was asked and its session (the tray opens its conversation). */
export type RunningRun = { id: string; agent: string; peer?: string; message?: string; session?: string };

export type LiveView = {
  unread: number;
  open: number;
  running: RunningRun[];
  /** The unread open threads, newest first (the tray lists some, notifications look at all). */
  inbox?: InboxItem[];
  /** When it was last read; absent until the first answer. */
  at?: number;
  /** Why the last look failed, when it did. */
  error?: string;
};

export const EMPTY_LIVE: LiveView = { unread: 0, open: 0, running: [] };

/** `GET /api/agents/runs`: the runs still running, read leniently. */
export function decodeRuns(body: unknown): RunningRun[] {
  const runs = (body as { runs?: unknown } | undefined)?.runs;
  if (!Array.isArray(runs)) return [];
  const out: RunningRun[] = [];
  for (const r of runs) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (o.status !== "running" || typeof o.agent !== "string") continue;
    const id = typeof o.id === "string" ? o.id : typeof o.id === "number" ? String(o.id) : "";
    const session = typeof o.sid === "string" && o.sid ? o.sid : typeof o.sessionId === "string" && o.sessionId ? o.sessionId : undefined;
    out.push({ id, agent: o.agent, ...(typeof o.peer === "string" ? { peer: o.peer } : {}), ...(typeof o.message === "string" && o.message ? { message: o.message.slice(0, 200) } : {}), ...(session ? { session } : {}) });
  }
  return out;
}

/** `GET /api/inbox?filter=open`: the counts, and the unread threads (for the tray and notifications). */
export function decodeLiveInbox(body: unknown): { unread: number; open: number; items: InboxItem[] } {
  const { items, summary } = decodeInbox(body);
  return { unread: summary.unread, open: summary.open, items: items.filter((i) => i.unread && !i.done) };
}

/** The Dock / taskbar badge: the unread count of the Space on show, nothing at 0. */
export const badgeCount = (live: LiveView | undefined) => Math.max(0, live?.unread ?? 0);
export const badgeText = (n: number) => (n <= 0 ? "" : n > 99 ? "99+" : String(n));

/**
 * The panel's writes that change what the client counts (unread and open inbox threads, agents
 * running, the catalogue): after one succeeds the client looks again at once rather than within
 * LIVE_EVERY_MS (src/main/proxy.ts `onWrite`). Marking read, starting or stopping a run, installing
 * or removing an app, signing in or out.
 */
const LIVE_WRITES = ["/api/inbox", "/api/agents", "/api/chat", "/api/orders", "/api/delegations", "/api/apps", "/api/app-catalog", "/api/store", "/api/studio/apps", "/api/panel/packages", "/api/auth/"];
export function writeChangesLive(path: string): boolean {
  return LIVE_WRITES.some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`));
}
