import type { Database } from "bun:sqlite";

/**
 * The desktop's audit trail in space.db: one row per session, when it ran, from where (user agent),
 * over which path, in which mode, how much was sent, how it ended. Never a picture or a keystroke.
 */

export type DesktopRecord = {
  id: string;
  startedAt: number;
  endedAt?: number;
  /** Why it ended: closed (viewer left), idle, killed, shutdown, helper, lost (ai-space restarted), or the helper's reason. */
  reason?: string;
  path: string;
  mode: string;
  agent: string;
  frames: number;
  bytes: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS desktop_sessions (
  id         TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  reason     TEXT,
  path       TEXT NOT NULL DEFAULT 'local',
  mode       TEXT NOT NULL DEFAULT '',
  agent      TEXT NOT NULL DEFAULT '',
  frames     INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS desktop_sessions_started ON desktop_sessions (started_at DESC);
`;

type Row = { id: string; started_at: number; ended_at: number | null; reason: string | null; path: string; mode: string; agent: string; frames: number; bytes: number };

export class DesktopStore {
  constructor(
    private readonly db: Database,
    private readonly keep = 200,
  ) {
    db.exec(SCHEMA);
    db.query("UPDATE desktop_sessions SET ended_at = started_at, reason = 'lost' WHERE ended_at IS NULL").run();
  }

  open(s: { id: string; startedAt: number; path: string; mode: string; agent: string }): void {
    this.db.query("INSERT INTO desktop_sessions (id, started_at, path, mode, agent) VALUES (?, ?, ?, ?, ?)").run(s.id, s.startedAt, s.path, s.mode, s.agent.slice(0, 200));
    this.db.query("DELETE FROM desktop_sessions WHERE id NOT IN (SELECT id FROM desktop_sessions ORDER BY started_at DESC LIMIT ?)").run(this.keep);
  }

  close(s: { id: string; endedAt: number; reason: string; mode: string; frames: number; bytes: number }): void {
    this.db.query("UPDATE desktop_sessions SET ended_at = ?, reason = ?, mode = ?, frames = ?, bytes = ? WHERE id = ?").run(s.endedAt, s.reason.slice(0, 200), s.mode, s.frames, s.bytes, s.id);
  }

  recent(limit = 20): DesktopRecord[] {
    return this.db
      .query<Row, [number]>("SELECT * FROM desktop_sessions ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(limit)
      .map((r) => ({
        id: r.id,
        startedAt: r.started_at,
        ...(r.ended_at !== null ? { endedAt: r.ended_at } : {}),
        ...(r.reason ? { reason: r.reason } : {}),
        path: r.path,
        mode: r.mode,
        agent: r.agent,
        frames: r.frames,
        bytes: r.bytes,
      }));
  }
}
