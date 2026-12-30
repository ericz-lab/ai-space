import type { Database } from "bun:sqlite";
import { type NotifyAction, type ReplyTarget, readActions, readTarget } from "./reply.ts";
import { type Level, isLevel } from "./types.ts";

/**
 * The inbox: every app's notifications in one list, for the panel (docs/notify.md#inbox).
 *
 * It reads the notifications notify already stores and adds only what a person does with them:
 * read and done. Notifications with the same `app` and `key` are one thread, so a task that
 * failed 300 times is one entry with a count; a notification without a key is a thread of its
 * own. State is kept per thread with the time it was set, and a newer notification in the thread
 * makes it unread and open again: "done" means done up to that point.
 *
 * `alert` and `warn` are the levels that ask for something to be done; the rest are results.
 *
 * An app set quiet ("alerts only", `inbox_quiet`) keeps only its threads at an action level in the
 * inbox: the others are left out of the list, the summary and the mood, but stay stored and are
 * listed when the list is asked for that app. The latest notification of a thread decides, so a
 * quiet app's thread that turns `alert` comes back. An app set off (`mode = 'off'` in the same table)
 * keeps none of its threads there, alerts included: they are listed only when that app is asked for.
 */

export const ACTION_LEVELS: readonly Level[] = ["alert", "warn"];
export const INBOX_FILTERS = ["all", "unread", "open", "done", "focus"] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

export type InboxItem = {
  thread: string;
  app: string;
  level: Level;
  title?: string;
  text: string;
  url?: string;
  key?: string;
  /** The latest notification of the thread. */
  notificationId: string;
  count: number;
  firstAt: number;
  lastAt: number;
  action: boolean;
  unread: boolean;
  done: boolean;
  readAt?: number;
  doneAt?: number;
  /** The latest notification's reply target and actions (docs/notify.md#replying-from-the-inbox). */
  reply?: ReplyTarget;
  actions?: NotifyAction[];
};

/** What the person did from a thread, and how it went: kept so the thread shows the result. */
export type InboxReply = {
  id: number;
  thread: string;
  notificationId: string;
  /** `text`: typed; `action`: a declared action; `answer`: an approval or a question answered. */
  kind: "text" | "action" | "answer";
  /** The words sent, the action's id, or the decision (`allow`, `deny`, the answers joined). */
  text: string;
  ok: boolean;
  /** What it became (`order #12`), or the error. */
  result: string;
  /** How it went on, for the panel's words: an order, added to a running turn, a new turn, an event for the sender. */
  how?: ReplyHow;
  order?: number;
  url?: string;
  at: number;
};

export const REPLY_HOWS = ["order", "steer", "turn", "event", "answer"] as const;
export type ReplyHow = (typeof REPLY_HOWS)[number];

export type InboxSummary = { unread: number; open: number };

/** What of an app's notifications the inbox shows: everything (no row), its alerts and warnings only, or none. */
export const APP_MODES = ["all", "alerts", "off"] as const;
export type AppMode = (typeof APP_MODES)[number];
export const isAppMode = (v: unknown): v is AppMode => (APP_MODES as readonly unknown[]).includes(v);

/** One app that has notifications, for the per-app setting: how many are stored and when the latest came. */
export type InboxApp = { app: string; mode: AppMode; count: number; lastAt: number | null };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox_state (
  thread      TEXT PRIMARY KEY,
  read_at     INTEGER,
  done_at     INTEGER
);
CREATE TABLE IF NOT EXISTS inbox_replies (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  thread           TEXT NOT NULL,
  notification_id  TEXT NOT NULL,
  kind             TEXT NOT NULL,
  text             TEXT NOT NULL,
  ok               INTEGER NOT NULL,
  result           TEXT NOT NULL,
  how              TEXT,
  order_id         INTEGER,
  url              TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_replies_thread ON inbox_replies(thread, id);
CREATE TABLE IF NOT EXISTS inbox_quiet (
  app         TEXT PRIMARY KEY,
  set_at      INTEGER NOT NULL
);
`;

/** Replies kept per thread: the latest ones are what the thread shows. */
const MAX_REPLIES_PER_THREAD = 50;

/**
 * The thread of a notification row, in SQL: `k:<app>:<key>`, or the notification's own id
 * (`n_…`) without a key. An app name has no `:`, so the first one after the prefix ends it.
 */
const THREAD_SQL = "CASE WHEN key IS NULL THEN id ELSE 'k:' || app || ':' || key END";

type ItemRow = {
  thread: string;
  id: string;
  app: string;
  level: string;
  title: string | null;
  text: string;
  url: string | null;
  key: string | null;
  reply_to: string | null;
  actions: string | null;
  cnt: number;
  first_at: number;
  last_at: number;
  read_at: number | null;
  done_at: number | null;
};

export class Inbox {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    // Added in place (additive migration): what a row means, alerts only or off.
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(inbox_quiet)").all();
    if (!cols.some((c) => c.name === "mode")) db.exec("ALTER TABLE inbox_quiet ADD COLUMN mode TEXT NOT NULL DEFAULT 'alerts'");
    this.prune();
  }

  list(opts: InboxQuery = {}): InboxItem[] {
    const { where, args, limit } = listWhere(opts);
    const rows = this.db
      .query<ItemRow, (string | number)[]>(
        `SELECT ${ITEM_COLUMNS} FROM (SELECT * FROM (${THREADS}) WHERE ${where} ORDER BY last_at DESC, thread LIMIT ?) f
         JOIN notifications n ON n.rowid = f.latest ORDER BY f.last_at DESC, f.thread`,
      )
      .all(...args, limit);
    return rows.map(rowToItem);
  }

  /** One thread as the list shows it, or undefined when it has no notification left. */
  item(thread: string): InboxItem | undefined {
    return this.list({ thread, limit: 1 })[0];
  }

  /** Record what the person did from a thread; the oldest beyond the cap are dropped. */
  addReply(r: Omit<InboxReply, "id">): InboxReply {
    const res = this.db
      .query("INSERT INTO inbox_replies (thread, notification_id, kind, text, ok, result, how, order_id, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.thread, r.notificationId, r.kind, r.text, r.ok ? 1 : 0, r.result, r.how ?? null, r.order ?? null, r.url ?? null, r.at);
    this.db
      .query("DELETE FROM inbox_replies WHERE thread = ? AND id NOT IN (SELECT id FROM inbox_replies WHERE thread = ? ORDER BY id DESC LIMIT ?)")
      .run(r.thread, r.thread, MAX_REPLIES_PER_THREAD);
    return { ...r, id: Number(res.lastInsertRowid) };
  }

  /** What the person did from a thread, oldest first. */
  replies(thread: string): InboxReply[] {
    return this.db
      .query<ReplyRow, [string]>("SELECT * FROM inbox_replies WHERE thread = ? ORDER BY id")
      .all(thread)
      .map((r) => ({
        id: r.id,
        thread: r.thread,
        notificationId: r.notification_id,
        kind: r.kind === "action" || r.kind === "answer" ? r.kind : "text",
        text: r.text,
        ok: r.ok === 1,
        result: r.result,
        ...((REPLY_HOWS as readonly (string | null)[]).includes(r.how) ? { how: r.how as ReplyHow } : {}),
        ...(r.order_id !== null ? { order: r.order_id } : {}),
        ...(r.url !== null ? { url: r.url } : {}),
        at: r.created_at,
      }));
  }

  /** Unread threads and threads still asking for something to be done, without the threads quiet apps hide. */
  summary(): InboxSummary {
    const row = this.db
      .query<{ unread: number | null; open: number | null }, string[]>(`SELECT ${SUMMARY_SQL} FROM (${THREADS}) WHERE ${VISIBLE_SQL}`)
      .get(...ACTION_LEVELS);
    return { unread: row?.unread ?? 0, open: row?.open ?? 0 };
  }

  /**
   * Unread threads at an action level (`ACTION_LEVELS`), not done, whose latest notification came at or after `since`.
   * A quiet app hides none of these: it hides only threads below an action level. An app set off hides them too.
   */
  alerts(since: number): number {
    const row = this.db
      .query<{ n: number }, (string | number)[]>(
        `SELECT COUNT(*) AS n FROM (${THREADS}) WHERE level IN (${ACTION_LEVELS.map(() => "?").join(", ")})
           AND (read_at IS NULL OR read_at < last_at) AND (done_at IS NULL OR done_at < last_at) AND last_at >= ?
           AND ${NOT_OFF_SQL}`,
      )
      .get(...ACTION_LEVELS, since);
    return row?.n ?? 0;
  }

  /** `list` and `summary` together, from one pass over the notifications (the panel's poll). */
  page(opts: InboxQuery = {}): { items: InboxItem[]; summary: InboxSummary } {
    const { where, args, limit } = listWhere(opts);
    // The summary row always comes back; a page with no item joins it to one row of nulls.
    const rows = this.db
      .query<ItemRow & { s_unread: number | null; s_open: number | null }, (string | number)[]>(
        `WITH th AS MATERIALIZED (${THREADS}),
              s AS (SELECT ${SUMMARY_SQL} FROM th WHERE ${VISIBLE_SQL})
         SELECT ${ITEM_COLUMNS}, s.unread AS s_unread, s.open AS s_open FROM s
         LEFT JOIN (SELECT * FROM th WHERE ${where} ORDER BY last_at DESC, thread LIMIT ?) f ON 1
         LEFT JOIN notifications n ON n.rowid = f.latest
         ORDER BY f.last_at DESC, f.thread`,
      )
      .all(...ACTION_LEVELS, ...args, limit);
    const first = rows[0];
    return {
      items: rows.filter((r) => r.thread !== null).map(rowToItem),
      summary: { unread: first?.s_unread ?? 0, open: first?.s_open ?? 0 },
    };
  }

  /**
   * Set threads read or done (`true`) or back (`false`). Done implies read. Unknown threads are
   * ignored; returns how many were known.
   */
  mark(threads: string[], patch: { read?: boolean; done?: boolean }, now: number): number {
    const keyed = this.db.query<{ one: number }, [string, string]>("SELECT 1 AS one FROM notifications WHERE app = ? AND key = ? LIMIT 1");
    const single = this.db.query<{ one: number }, [string]>("SELECT 1 AS one FROM notifications WHERE id = ? AND key IS NULL");
    const known = (thread: string) => {
      const k = threadKey(thread);
      return (k ? keyed.get(k.app, k.key) : single.get(thread)) !== null;
    };
    const upsert = this.db.query(
      `INSERT INTO inbox_state (thread, read_at, done_at) VALUES (?, ?, ?)
       ON CONFLICT(thread) DO UPDATE SET read_at = excluded.read_at, done_at = excluded.done_at`,
    );
    const current = this.db.query<{ read_at: number | null; done_at: number | null }, [string]>("SELECT read_at, done_at FROM inbox_state WHERE thread = ?");
    return this.db.transaction(() => {
      let n = 0;
      for (const thread of new Set(threads)) {
        if (!known(thread)) continue;
        n++;
        const cur = current.get(thread);
        let readAt = cur?.read_at ?? null;
        let doneAt = cur?.done_at ?? null;
        if (patch.read === true) readAt = now;
        if (patch.read === false) readAt = null;
        if (patch.done === true) {
          doneAt = now;
          readAt = now;
        }
        if (patch.done === false) doneAt = null;
        upsert.run(thread, readAt, doneAt);
      }
      return n;
    })();
  }

  /** What a keyed notification asked for is dealt with: its thread is done up to now. False when there is none, or it was done already. */
  settle(app: string, key: string, now: number): boolean {
    const last = this.db.query<{ at: number | null }, [string, string]>("SELECT MAX(created_at) AS at FROM notifications WHERE app = ? AND key = ?").get(app, key)?.at ?? null;
    if (last === null) return false;
    const thread = `k:${app}:${key}`;
    const done = this.db.query<{ done_at: number | null }, [string]>("SELECT done_at FROM inbox_state WHERE thread = ?").get(thread)?.done_at ?? null;
    if (done !== null && done >= last) return false;
    return this.mark([thread], { done: true }, now) > 0;
  }

  /** The apps set to alerts only, sorted. */
  quiet(): string[] {
    return this.appsIn("alerts");
  }

  /** The apps set off (none of their notifications in the inbox), sorted. */
  muted(): string[] {
    return this.appsIn("off");
  }

  private appsIn(mode: Exclude<AppMode, "all">): string[] {
    return this.db
      .query<{ app: string }, [string]>("SELECT app FROM inbox_quiet WHERE mode = ? ORDER BY app")
      .all(mode)
      .map((r) => r.app);
  }

  /** One app's mode: `all` unless it was set otherwise. */
  mode(app: string): AppMode {
    const m = this.db.query<{ mode: string }, [string]>("SELECT mode FROM inbox_quiet WHERE app = ?").get(app)?.mode;
    return m === "off" ? "off" : m ? "alerts" : "all";
  }

  /** Set an app to alerts only (`true`) or back to everything (`false`). Returns the quiet apps. */
  setQuiet(app: string, on: boolean, now: number): string[] {
    this.setMode(app, on ? "alerts" : "all", now);
    return this.quiet();
  }

  /** Set what of an app's notifications the inbox shows. */
  setMode(app: string, mode: AppMode, now: number): void {
    if (mode === "all") this.db.query("DELETE FROM inbox_quiet WHERE app = ?").run(app);
    else this.db.query("INSERT INTO inbox_quiet (app, set_at, mode) VALUES (?, ?, ?) ON CONFLICT(app) DO UPDATE SET mode = excluded.mode, set_at = excluded.set_at").run(app, now, mode);
  }

  /** Every app with notifications stored, or set to a mode, most notifications first. */
  apps(): InboxApp[] {
    const rows = this.db
      .query<{ app: string; cnt: number; last_at: number | null; mode: string | null }, []>(
        `SELECT a.app, COALESCE(n.cnt, 0) AS cnt, n.last_at, q.mode FROM
           (SELECT app FROM notifications UNION SELECT app FROM inbox_quiet) a
           LEFT JOIN (SELECT app, COUNT(*) AS cnt, MAX(created_at) AS last_at FROM notifications GROUP BY app) n ON n.app = a.app
           LEFT JOIN inbox_quiet q ON q.app = a.app
         ORDER BY cnt DESC, a.app`,
      )
      .all();
    return rows.map((r) => ({ app: r.app, mode: r.mode === "off" ? "off" : r.mode ? "alerts" : "all", count: r.cnt, lastAt: r.last_at }));
  }

  /** Mark every thread read, optionally of one app. Returns how many changed. */
  readAll(now: number, app?: string): number {
    let total = 0;
    // A page at a time until none is left unread; a page that changes nothing ends it. Without an
    // app the list leaves out what quiet apps hide, so those threads stay as they are.
    for (;;) {
      const threads = this.list({ app, filter: "unread", limit: 500 }).map((i) => i.thread);
      let changed = 0;
      for (let i = 0; i < threads.length; i += 100) changed += this.mark(threads.slice(i, i + 100), { read: true }, now);
      total += changed;
      if (threads.length < 500 || !changed) return total;
    }
  }

  /** Drop state rows whose thread has no notification left (pruned by the per-app cap). */
  prune(): number {
    this.db.query(`DELETE FROM inbox_replies WHERE thread NOT IN (SELECT DISTINCT ${THREAD_SQL} FROM notifications)`).run();
    return this.db.query(`DELETE FROM inbox_state WHERE thread NOT IN (SELECT DISTINCT ${THREAD_SQL} FROM notifications)`).run().changes;
  }
}

type ReplyRow = { id: number; thread: string; notification_id: string; kind: string; text: string; ok: number; result: string; how: string | null; order_id: number | null; url: string | null; created_at: number };

type InboxQuery = { app?: string; thread?: string; filter?: InboxFilter; action?: boolean; limit?: number };

/** The app and key a keyed thread's name holds (`THREAD_SQL`), or undefined for a notification's own id. */
function threadKey(thread: string): { app: string; key: string } | undefined {
  if (!thread.startsWith("k:")) return undefined;
  const at = thread.indexOf(":", 2);
  // Without a second `:` it names no thread; a notification's id never starts like this either.
  return at < 0 ? { app: "", key: "" } : { app: thread.slice(2, at), key: thread.slice(at + 1) };
}

/** The conditions of a list over the threads (`THREADS`), and the clamped limit. */
function listWhere(opts: InboxQuery): { where: string; args: (string | number)[]; limit: number } {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const where: string[] = [];
  const args: (string | number)[] = [];
  // Asked for one app, the list shows all of it, also what being quiet hides elsewhere.
  if (opts.app) {
    where.push("app = ?");
    args.push(opts.app);
  } else if (!opts.thread) where.push(VISIBLE_SQL); // a thread asked for by name is shown whatever its app hides
  if (opts.thread) {
    // By the columns the indexes have, not by the name they make up.
    const k = threadKey(opts.thread);
    where.push(k ? "app = ? AND key = ?" : "key IS NULL AND latest = (SELECT rowid FROM notifications WHERE id = ?)");
    args.push(...(k ? [k.app, k.key] : [opts.thread]));
  }
  if (opts.action) {
    where.push(`level IN (${ACTION_LEVELS.map(() => "?").join(", ")})`);
    args.push(...ACTION_LEVELS);
  }
  if (opts.filter === "unread") where.push("(read_at IS NULL OR read_at < last_at)");
  else if (opts.filter === "open") where.push("(done_at IS NULL OR done_at < last_at)");
  else if (opts.filter === "done") where.push("done_at >= last_at");
  else if (opts.filter === "focus") where.push(`(read_at IS NULL OR read_at < last_at OR (level IN (${ACTION_IN}) AND (done_at IS NULL OR done_at < last_at)))`);
  return { where: where.join(" AND ") || "1", args, limit };
}

/** `ACTION_LEVELS` as SQL literals (constants, so no arguments to thread through a query). */
const ACTION_IN = ACTION_LEVELS.map((l) => `'${l}'`).join(", ");

/** Not a row of an app set off. */
const NOT_OFF_SQL = `app NOT IN (SELECT app FROM inbox_quiet WHERE mode = 'off')`;

/** A latest row the inbox shows outside its app's own list: not a quiet or off app's, or at an action level of an app not off. */
const VISIBLE_SQL = `(app NOT IN (SELECT app FROM inbox_quiet) OR (level IN (${ACTION_IN}) AND ${NOT_OFF_SQL}))`;

/** Unread threads and open action threads over the latest rows; takes `ACTION_LEVELS` as arguments. */
const SUMMARY_SQL = `SUM(read_at IS NULL OR read_at < last_at) AS unread,
  SUM(level IN (${ACTION_LEVELS.map(() => "?").join(", ")}) AND (done_at IS NULL OR done_at < last_at)) AS open`;

/**
 * One row per thread: its count, first and last time, its state, and its latest notification
 * (`latest`, a rowid; the later one stored when two came at once) with that one's level. The keyed
 * ones are counted in the index over (app, key, created_at), so a long history is not read row by
 * row; texts are read only for the page shown (`ITEM_COLUMNS`).
 */
const THREADS = `
  SELECT t.*, l.level, s.read_at, s.done_at FROM (
    SELECT 'k:' || g.app || ':' || g.key AS thread, g.app, g.key, g.cnt, g.first_at, g.last_at,
           (SELECT rowid FROM notifications WHERE app = g.app AND key = g.key ORDER BY created_at DESC, rowid DESC LIMIT 1) AS latest
    FROM (SELECT app, key, COUNT(*) AS cnt, MIN(created_at) AS first_at, MAX(created_at) AS last_at
          FROM notifications WHERE key IS NOT NULL GROUP BY app, key) g
    UNION ALL
    SELECT id, app, NULL, 1, created_at, created_at, rowid FROM notifications WHERE key IS NULL
  ) t JOIN notifications l ON l.rowid = t.latest LEFT JOIN inbox_state s ON s.thread = t.thread`;

/** An `ItemRow` from a thread `f` and its latest notification `n`. */
const ITEM_COLUMNS = "f.thread, f.cnt, f.first_at, f.last_at, f.read_at, f.done_at, n.id, n.app, n.level, n.title, n.text, n.url, n.key, n.reply_to, n.actions";

function rowToItem(r: ItemRow): InboxItem {
  const level = isLevel(r.level) ? r.level : "info";
  const reply = readTarget(r.reply_to);
  const actions = readActions(r.actions);
  return {
    thread: r.thread,
    app: r.app,
    level,
    title: r.title ?? undefined,
    text: r.text,
    url: r.url ?? undefined,
    key: r.key ?? undefined,
    notificationId: r.id,
    count: r.cnt,
    firstAt: r.first_at,
    lastAt: r.last_at,
    action: ACTION_LEVELS.includes(level),
    unread: r.read_at === null || r.read_at < r.last_at,
    done: r.done_at !== null && r.done_at >= r.last_at,
    readAt: r.read_at ?? undefined,
    doneAt: r.done_at ?? undefined,
    ...(reply ? { reply } : {}),
    ...(actions ? { actions } : {}),
  };
}

export function parseInboxFilter(v: string | null): InboxFilter {
  if (v === null || v === "") return "all";
  if ((INBOX_FILTERS as readonly string[]).includes(v)) return v as InboxFilter;
  throw new Error(`filter must be one of ${INBOX_FILTERS.join(", ")}`);
}
