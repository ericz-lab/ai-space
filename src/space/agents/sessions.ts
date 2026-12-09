import type { Database } from "bun:sqlite";

/**
 * Recent chat sessions per agent, so the panel can list and resume them.
 * Each turn of a resumed session gets a new session id from the runtime; the
 * previous id is replaced in place so a conversation stays one row.
 *
 * Each agent keeps its newest `keep` sessions; a session something else still points at (an
 * order topic's, docs/orders.md#data) is exempt, named by the `exempt` hook, and so is the session a
 * kept fork was copied from (`parent`, docs/sessions.md#fork).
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

export class SessionStore {
  private exemptOf: ((agent: string) => string[]) | null = null;

  constructor(
    private readonly db: Database,
    private readonly keep = 10,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(chat_sessions)").all();
    // `cwd`: the directory a session runs in when it is not its agent's own (a Develop session, docs/develop.md).
    for (const name of ["runtime", "model", "intent_id", "intent_timezone", "parent_sid", "cwd"]) {
      if (!columns.some((c) => c.name === name)) db.exec(`ALTER TABLE chat_sessions ADD COLUMN ${name} TEXT`);
    }
  }

  /** Sessions of an agent the retention never deletes, whatever their age (set once the owner of the pointers exists). */
  exempt(fn: ((agent: string) => string[]) | null): void {
    this.exemptOf = fn;
  }

  /** The sessions retention keeps whatever their age: the hook's, and every kept session's parent. */
  private exemptSids(agent: string): string[] {
    const parents = this.db.query<{ parent_sid: string }, [string]>("SELECT DISTINCT parent_sid FROM chat_sessions WHERE agent = ? AND parent_sid IS NOT NULL").all(agent).map((r) => r.parent_sid);
    return [...new Set([...(this.exemptOf?.(agent) ?? []), ...parents])];
  }

  /** The newest `keep` sessions, and the exempt ones older than those (at most 50 in all), newest first. */
  list(agent: string): ChatSession[] {
    const newest = this.db.query<ChatSession, [string, number]>(`SELECT ${COLUMNS} FROM chat_sessions WHERE agent = ? ORDER BY ts DESC LIMIT ?`).all(agent, this.keep);
    const exempt = this.exemptSids(agent).filter((sid) => !newest.some((s) => s.sid === sid));
    if (!exempt.length) return newest;
    const older = this.db.query<ChatSession, (string | number)[]>(`SELECT ${COLUMNS} FROM chat_sessions WHERE agent = ? AND sid IN (${exempt.map(() => "?").join(", ")}) ORDER BY ts DESC LIMIT ?`).all(agent, ...exempt, 50 - newest.length);
    return [...newest, ...older];
  }

  get(agent: string, sid: string): ChatSession | null {
    return this.db.query<ChatSession, [string, string]>(`SELECT ${COLUMNS} FROM chat_sessions WHERE agent = ? AND sid = ?`).get(agent, sid);
  }

  /** The directory the session runs in when it is not its agent's own (docs/develop.md); null for every other session. */
  cwdOf(agent: string, sid: string): string | null {
    return this.db.query<{ cwd: string | null }, [string, string]>("SELECT cwd FROM chat_sessions WHERE agent = ? AND sid = ?").get(agent, sid)?.cwd ?? null;
  }

  intentContext(agent: string, sid: string): { id: string; timezone: string } | null {
    const row = this.db.query<{ intent_id: string | null; intent_timezone: string | null }, [string, string]>("SELECT intent_id, intent_timezone FROM chat_sessions WHERE agent = ? AND sid = ?").get(agent, sid);
    return row?.intent_id && row.intent_timezone ? { id: row.intent_id, timezone: row.intent_timezone } : null;
  }

  /**
   * Record `sid` for `agent`; when `prevSid` is known, that row is renamed instead of adding one. `parent`
   * names the session a fork was copied from: a new row, never a rename of the parent's. `cwd` is the
   * session's own directory (a Develop session's); a rename or a later turn without one keeps the row's.
   */
  record(agent: string, sid: string, prevSid: string | undefined, title: string, runtime?: string, model?: string, intent?: { id: string; timezone: string }, parent?: string, cwd?: string): void {
    const now = this.now();
    const tx = this.db.transaction(() => {
      const from = parent ?? prevSid;
      const context = intent ?? (from ? this.intentContext(agent, from) : null);
      const prev = prevSid && !parent ? this.db.query<{ title: string; parent_sid: string | null; cwd: string | null }, [string, string]>("SELECT title, parent_sid, cwd FROM chat_sessions WHERE agent = ? AND sid = ?").get(agent, prevSid) : null;
      if (prev && prevSid && prevSid !== sid) {
        this.db.query("DELETE FROM chat_sessions WHERE agent = ? AND sid = ?").run(agent, prevSid);
        // Its forks follow it to its new id.
        this.db.query("UPDATE chat_sessions SET parent_sid = ? WHERE agent = ? AND parent_sid = ?").run(sid, agent, prevSid);
      }
      this.db
        .query("INSERT INTO chat_sessions (agent, sid, title, ts, runtime, model, intent_id, intent_timezone, parent_sid, cwd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(agent, sid) DO UPDATE SET ts = excluded.ts, runtime = excluded.runtime, model = excluded.model, intent_id = excluded.intent_id, intent_timezone = excluded.intent_timezone, parent_sid = COALESCE(excluded.parent_sid, parent_sid), cwd = COALESCE(excluded.cwd, cwd)")
        .run(agent, sid, prev?.title || title.slice(0, 80), now, runtime ?? null, model ?? null, context?.id ?? null, context?.timezone ?? null, (parent && parent !== sid ? parent : prev?.parent_sid) ?? null, cwd ?? prev?.cwd ?? null);
      const exempt = this.exemptSids(agent);
      const keepAlso = exempt.length ? ` AND sid NOT IN (${exempt.map(() => "?").join(", ")})` : "";
      this.db.query(`DELETE FROM chat_sessions WHERE agent = ? AND sid NOT IN (SELECT sid FROM chat_sessions WHERE agent = ? ORDER BY ts DESC LIMIT ?)${keepAlso}`).run(agent, agent, this.keep, ...exempt);
    });
    tx();
  }

  /** Every recorded session, of every agent, for the search index's backfill (agents/search.ts). */
  all(): { agent: string; sid: string; runtime: string | null }[] {
    return this.db.query<{ agent: string; sid: string; runtime: string | null }, []>("SELECT agent, sid, runtime FROM chat_sessions ORDER BY ts DESC").all();
  }
}
