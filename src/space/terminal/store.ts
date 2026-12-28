import type { Database } from "bun:sqlite";
import { addMissingColumns } from "../sqlite.ts";

/**
 * The terminal's audit trail in space.db: one row per session with when it
 * ran, from where (user agent), how much went through, when its connection was
 * lost and taken up again, and how it ended.
 * Keystrokes and output are never stored, matching the chat's rule.
 */

export type SessionRecord = {
  id: string;
  startedAt: number;
  endedAt?: number;
  /** Exit code; null when the shell was killed; undefined while it runs. */
  exitCode?: number | null;
  /** Why it ended: exit, closed (its page ended it, or left), idle, killed, dropped (its connection was lost and nobody came back in time), lost (ai-space restarted). */
  reason?: string;
  /** Lost connections the shell outlived at first: how many, and when the last was; `resumes` of them it was taken up again after. */
  drops: number;
  droppedAt?: number;
  resumes: number;
  resumedAt?: number;
  agent: string;
  bytesIn: number;
  bytesOut: number;
  cols: number;
  rows: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS terminal_sessions (
  id         TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  exit_code  INTEGER,
  reason     TEXT,
  agent      TEXT NOT NULL DEFAULT '',
  bytes_in   INTEGER NOT NULL DEFAULT 0,
  bytes_out  INTEGER NOT NULL DEFAULT 0,
  cols       INTEGER NOT NULL DEFAULT 80,
  rows       INTEGER NOT NULL DEFAULT 24
);
CREATE INDEX IF NOT EXISTS terminal_sessions_started ON terminal_sessions (started_at DESC);
`;

type Row = { id: string; started_at: number; ended_at: number | null; exit_code: number | null; reason: string | null; agent: string; bytes_in: number; bytes_out: number; cols: number; rows: number; drops: number; dropped_at: number | null; resumes: number; resumed_at: number | null };

export class TerminalStore {
  constructor(
    private readonly db: Database,
    private readonly keep = 200,
  ) {
    db.exec(SCHEMA);
    addMissingColumns(db, "terminal_sessions", { drops: "INTEGER NOT NULL DEFAULT 0", dropped_at: "INTEGER", resumes: "INTEGER NOT NULL DEFAULT 0", resumed_at: "INTEGER" });
    // A session still open in the table was cut by a restart of ai-space.
    db.query("UPDATE terminal_sessions SET ended_at = started_at, reason = 'lost' WHERE ended_at IS NULL").run();
  }

  open(s: { id: string; startedAt: number; agent: string; cols: number; rows: number }): void {
    this.db.query("INSERT INTO terminal_sessions (id, started_at, agent, cols, rows) VALUES (?, ?, ?, ?, ?)").run(s.id, s.startedAt, s.agent.slice(0, 200), s.cols, s.rows);
    this.db.query("DELETE FROM terminal_sessions WHERE id NOT IN (SELECT id FROM terminal_sessions ORDER BY started_at DESC LIMIT ?)").run(this.keep);
  }

  /** The connection was lost and the shell is kept. */
  dropped(id: string, at: number): void {
    this.db.query("UPDATE terminal_sessions SET drops = drops + 1, dropped_at = ? WHERE id = ?").run(at, id);
  }

  /** The session has a connection again: after a lost one, or in place of one that only seemed open. */
  resumed(id: string, at: number): void {
    this.db.query("UPDATE terminal_sessions SET resumes = resumes + 1, resumed_at = ? WHERE id = ?").run(at, id);
  }

  close(s: { id: string; endedAt: number; exitCode: number | null; reason: string; bytesIn: number; bytesOut: number }): void {
    this.db.query("UPDATE terminal_sessions SET ended_at = ?, exit_code = ?, reason = ?, bytes_in = ?, bytes_out = ? WHERE id = ?").run(s.endedAt, s.exitCode, s.reason, s.bytesIn, s.bytesOut, s.id);
  }

  recent(limit = 20): SessionRecord[] {
    return this.db
      .query<Row, [number]>("SELECT * FROM terminal_sessions ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(limit)
      .map((r) => ({
        id: r.id,
        startedAt: r.started_at,
        ...(r.ended_at !== null ? { endedAt: r.ended_at } : {}),
        ...(r.ended_at !== null ? { exitCode: r.exit_code } : {}),
        ...(r.reason ? { reason: r.reason } : {}),
        drops: r.drops,
        ...(r.dropped_at !== null ? { droppedAt: r.dropped_at } : {}),
        resumes: r.resumes,
        ...(r.resumed_at !== null ? { resumedAt: r.resumed_at } : {}),
        agent: r.agent,
        bytesIn: r.bytes_in,
        bytesOut: r.bytes_out,
        cols: r.cols,
        rows: r.rows,
      }));
  }
}
