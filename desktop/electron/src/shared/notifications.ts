/**
 * Inbox threads as system notifications (docs/electron-desktop.md#notifications; the Mac's
 * `Notifier.swift` and `InboxSeen`): which threads deserve one (core's `InboxSeen`: unread ones new
 * or changed since the last look, and nothing on the first look at a Space), what one says, what its
 * click and its buttons do, and the unread count every badge shows. The seen record is kept per
 * Space in a file, so a restart does not post the same threads again. Pure.
 */
import { type InboxItem, InboxSeen } from "../../../linux/src/core/desktop.ts";
import { resolveUrl } from "../../../linux/src/core/url.ts";
import type { LiveView } from "./live.ts";

export type NotifySettings = { enabled: boolean };
export const parseNotifySettings = (v: unknown): NotifySettings => ({ enabled: !(v && typeof v === "object" && (v as { enabled?: unknown }).enabled === false) });

/** At most this many notifications from one look (the Mac posts five). */
export const MAX_PER_LOOK = 5;

/** The seen record of every Space, as kept in `inbox-seen.json`. */
export type SeenFile = Record<string, { lastAt: Record<string, string>; seeded: boolean }>;

export function parseSeenFile(text: string | null | undefined): SeenFile {
  try {
    const raw = JSON.parse(text ?? "{}") as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: SeenFile = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const o = v as { lastAt?: unknown; seeded?: unknown } | null;
      if (!o || typeof o !== "object" || !o.lastAt || typeof o.lastAt !== "object") continue;
      const lastAt: Record<string, string> = {};
      for (const [t, at] of Object.entries(o.lastAt as Record<string, unknown>)) if (typeof at === "string") lastAt[t] = at;
      out[k.toLowerCase()] = { lastAt, seeded: o.seeded === true };
    }
    return out;
  } catch {
    return {};
  }
}

/** Every Space's `InboxSeen`, read from and written back to the file's shape. */
export class SeenRecord {
  private readonly seen = new Map<string, InboxSeen>();
  constructor(file: SeenFile = {}) {
    for (const [k, v] of Object.entries(file)) {
      const s = new InboxSeen();
      s.lastAt = { ...v.lastAt };
      s.seeded = v.seeded;
      this.seen.set(k, s);
    }
  }

  /** The threads of this look that deserve a notification (none on the first look at a Space). */
  fresh(connId: string, items: InboxItem[]): InboxItem[] {
    const k = connId.toLowerCase();
    let s = this.seen.get(k);
    if (!s) this.seen.set(k, (s = new InboxSeen()));
    return s.fresh(items);
  }

  forget(connId: string): void {
    this.seen.delete(connId.toLowerCase());
  }

  /** Only the Spaces still saved are kept. */
  keepOnly(connIds: string[]): void {
    const keep = new Set(connIds.map((c) => c.toLowerCase()));
    for (const k of [...this.seen.keys()]) if (!keep.has(k)) this.seen.delete(k);
  }

  toFile(): SeenFile {
    const out: SeenFile = {};
    for (const [k, s] of this.seen) out[k] = { lastAt: { ...s.lastAt }, seeded: s.seeded };
    return out;
  }
}

export type NoticeContent = { title: string; subtitle: string; body: string; sound: boolean; tag: string };

/** What a notification says: the thread's title (else its app), the app and, with several Spaces, the Space's name. */
export function noticeContent(item: InboxItem, space: { id: string; name: string }, showName: boolean): NoticeContent {
  return {
    title: item.title?.trim() ? item.title : item.app,
    subtitle: showName ? `${item.app} · ${space.name}` : item.app,
    body: item.text.slice(0, 400),
    sound: item.level === "alert" || item.level === "warn",
    tag: `${space.id}/${item.thread}`,
  };
}

/** Where a click on a thread leads: its link (resolved against the Space), else the Inbox. */
export function clickTarget(item: Pick<InboxItem, "url">, spaceUrl: string): { kind: "url"; url: string } | { kind: "inbox" } {
  const url = item.url ? resolveUrl(item.url, spaceUrl) : undefined;
  return url ? { kind: "url", url } : { kind: "inbox" };
}

export type MarkAction = "read" | "done";
/** `POST /api/inbox/mark`'s body for a button: Mark as Read, or Done (which reads it too, as the Mac's). */
export const markBody = (thread: string, action: MarkAction) => (action === "done" ? { threads: [thread], read: true, done: true } : { threads: [thread], read: true });

/** The unread count of every saved Space together: the Dock, taskbar and tray count (the Mac's `setBadge`). */
export const totalUnread = (lives: (LiveView | undefined)[]) => lives.reduce((n, l) => n + Math.max(0, l?.unread ?? 0), 0);
