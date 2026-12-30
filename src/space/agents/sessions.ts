import type { Database } from "bun:sqlite";
import { addMissingColumns } from "../sqlite.ts";
import { cutText } from "../text.ts";

/**
 * Recent chat sessions per agent, so the panel can list and resume them.
 * Each turn of a resumed session gets a new session id from the runtime; the
 * previous id is replaced in place so a conversation stays one row.
 *
 * Every session's row is kept: the person archives a conversation (conversations/service.ts), nothing
 * drops one by itself. `list` still names an agent's newest `show` alone, and the older ones something
 * points at: an order topic's (docs/orders.md#data), named by the `exempt` hook, and the session a fork
 * was copied from (`parent`, docs/sessions.md#fork).
 */

/** `parent`: the session this one was forked from, while it is kept; null for one that was not forked. */
export type ChatSession = { sid: string; title: string; ts: number; runtime?: string | null; model?: string | null; parent?: string | null };

const COLUMNS = "sid, title, ts, runtime, model, parent_sid AS parent";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_sessions (
  agent TEXT NOT NULL,
  sid   TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  ts    INTEGER NOT NULL,
  PRIMARY KEY (agent, sid)
);
CREATE INDEX IF NOT EXISTS chat_sessions_agent_ts ON chat_sessions(agent, ts DESC);
`;

/** At most this many sessions in one agent's list, the exempt ones included. */
const MAX_LISTED = 50;

export class SessionStore {
  private exemptOf: ((agent: string) => string[]) | null = null;
  private readonly renamed = new Set<(agent: string, from: string, to: string) => void>();

  constructor(
    private readonly db: Database,
    private readonly show = 10,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
    // `cwd`: the directory a session runs in when it is not its agent's own (a Develop session, docs/develop.md).
    // `context`: the page context the conversation began with (agents/anchor.ts), as JSON; null for most sessions.
    addMissingColumns(db, "chat_sessions", { runtime: "TEXT", model: "TEXT", intent_id: "TEXT", intent_timezone: "TEXT", parent_sid: "TEXT", cwd: "TEXT", context: "TEXT" });
  }

  /** Told, in the same transaction, when the runtime gave a session a new id: what keeps the old one follows it. */
  onRename(fn: (agent: string, from: string, to: string) => void): void {
    this.renamed.add(fn);
  }

  /** Sessions of an agent its list names whatever their age (set once the owner of the pointers exists). */
  exempt(fn: ((agent: string) => string[]) | null): void {
    this.exemptOf = fn;
  }

  /** The newest `show` sessions, then older ones something points at: the `exempt` hook's, and the parents of the forks shown (at most 50 in all), newest first. */
  list(agent: string): ChatSession[] {
    const newest = this.db.query<ChatSession, [string, number]>(`SELECT ${COLUMNS} FROM chat_sessions WHERE agent = ? ORDER BY ts DESC LIMIT ?`).all(agent, this.show);
    const exempt = [...new Set([...(this.exemptOf?.(agent) ?? []), ...newest.flatMap((s) => s.parent ?? [])])].filter((sid) => !newest.some((s) => s.sid === sid));
    // A negative LIMIT is no limit at all in SQLite.
    if (!exempt.length || newest.length >= MAX_LISTED) return newest;
    const older = this.db.query<ChatSession, (string | number)[]>(`SELECT ${COLUMNS} FROM chat_sessions WHERE agent = ? AND sid IN (${exempt.map(() => "?").join(", ")}) ORDER BY ts DESC LIMIT ?`).all(agent, ...exempt, MAX_LISTED - newest.length);
    return [...newest, ...older];
  }

  get(agent: string, sid: string): ChatSession | null {
    return this.db.query<ChatSession, [string, string]>(`SELECT ${COLUMNS} FROM chat_sessions WHERE agent = ? AND sid = ?`).get(agent, sid);
  }

  /** The directory the session runs in when it is not its agent's own (docs/develop.md); null for every other session. */
  cwdOf(agent: string, sid: string): string | null {
    return this.db.query<{ cwd: string | null }, [string, string]>("SELECT cwd FROM chat_sessions WHERE agent = ? AND sid = ?").get(agent, sid)?.cwd ?? null;
  }

  /** The page context the session began with (agents/anchor.ts `Anchor`), as the JSON stored; null for a session without one. */
  contextOf(agent: string, sid: string): string | null {
    return this.db.query<{ context: string | null }, [string, string]>("SELECT context FROM chat_sessions WHERE agent = ? AND sid = ?").get(agent, sid)?.context ?? null;
  }

  intentContext(agent: string, sid: string): { id: string; timezone: string } | null {
    const row = this.db.query<{ intent_id: string | null; intent_timezone: string | null }, [string, string]>("SELECT intent_id, intent_timezone FROM chat_sessions WHERE agent = ? AND sid = ?").get(agent, sid);
    return row?.intent_id && row.intent_timezone ? { id: row.intent_id, timezone: row.intent_timezone } : null;
  }

  /**
   * Record `sid` for `agent`; when `prevSid` is known, that row is renamed instead of adding one. `parent`
   * names the session a fork was copied from: a new row, never a rename of the parent's. `cwd` is the
   * session's own directory (a Develop session's); a rename or a later turn without one keeps the row's.
   * `anchor` is the page context of a new conversation, as JSON: a rename and a fork carry the one of the
   * session they come from, and a later turn never replaces it.
   */
  record(agent: string, sid: string, prevSid: string | undefined, title: string, runtime?: string, model?: string, intent?: { id: string; timezone: string }, parent?: string, cwd?: string, anchor?: string): void {
    const now = this.now();
    const tx = this.db.transaction(() => {
      const from = parent ?? prevSid;
      const context = intent ?? (from ? this.intentContext(agent, from) : null);
      const pageContext = (from ? this.contextOf(agent, from) : null) ?? anchor ?? null;
      const prev = prevSid && !parent ? this.db.query<{ title: string; parent_sid: string | null; cwd: string | null }, [string, string]>("SELECT title, parent_sid, cwd FROM chat_sessions WHERE agent = ? AND sid = ?").get(agent, prevSid) : null;
      if (prev && prevSid && prevSid !== sid) {
        this.db.query("DELETE FROM chat_sessions WHERE agent = ? AND sid = ?").run(agent, prevSid);
        // Its forks follow it to its new id.
        this.db.query("UPDATE chat_sessions SET parent_sid = ? WHERE agent = ? AND parent_sid = ?").run(sid, agent, prevSid);
        for (const fn of this.renamed) fn(agent, prevSid, sid);
      }
      this.db
        .query("INSERT INTO chat_sessions (agent, sid, title, ts, runtime, model, intent_id, intent_timezone, parent_sid, cwd, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(agent, sid) DO UPDATE SET ts = excluded.ts, runtime = excluded.runtime, model = excluded.model, intent_id = excluded.intent_id, intent_timezone = excluded.intent_timezone, parent_sid = COALESCE(excluded.parent_sid, parent_sid), cwd = COALESCE(excluded.cwd, cwd), context = COALESCE(context, excluded.context)")
        .run(agent, sid, prev?.title || cutText(title, 80), now, runtime ?? null, model ?? null, context?.id ?? null, context?.timezone ?? null, (parent && parent !== sid ? parent : prev?.parent_sid) ?? null, cwd ?? prev?.cwd ?? null, pageContext);
    });
    tx();
  }

  /** The person's title for a session; a later turn keeps it. */
  setTitle(agent: string, sid: string, title: string): void {
    this.db.query("UPDATE chat_sessions SET title = ? WHERE agent = ? AND sid = ?").run(title, agent, sid);
  }

  /** Every recorded session, of every agent, for the search index's backfill (agents/search.ts). */
  all(): { agent: string; sid: string; runtime: string | null }[] {
    return this.db.query<{ agent: string; sid: string; runtime: string | null }, []>("SELECT agent, sid, runtime FROM chat_sessions ORDER BY ts DESC").all();
  }
}
