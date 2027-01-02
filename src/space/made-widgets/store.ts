import type { Database } from "bun:sqlite";
import type { MadeWidget } from "./types.ts";

/** Made widgets in `space.db` (docs/dashboards.md#made-widgets): the record, its content and which checks are ticked. */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS made_widgets (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  icon             TEXT NOT NULL,
  size             TEXT NOT NULL,
  payload          TEXT NOT NULL,
  payload_at       INTEGER NOT NULL,
  done             TEXT NOT NULL DEFAULT '[]',
  agent            TEXT,
  conversation_id  TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
`;

type Row = { id: string; title: string; icon: string; size: string; payload: string; payload_at: number; done: string; agent: string | null; conversation_id: string | null; created_at: number; updated_at: number };

/** The content as JSON text, when it was written, and the ids of the ticked checks. */
export type Kept = { json: string; at: number; done: string[] };
export type MadeRow = { widget: MadeWidget; kept: Kept };

function row(r: Row): MadeRow {
  const done: unknown = JSON.parse(r.done);
  return {
    widget: { id: r.id, title: r.title, icon: r.icon, size: r.size, agent: r.agent, conversationId: r.conversation_id, createdAt: r.created_at, updatedAt: r.updated_at },
    kept: { json: r.payload, at: r.payload_at, done: Array.isArray(done) ? done.filter((id) => typeof id === "string") : [] },
  };
}

export class MadeWidgetStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  /** Newest change first. */
  list(): MadeRow[] {
    return this.db.query<Row, []>("SELECT * FROM made_widgets ORDER BY updated_at DESC, rowid DESC").all().map(row);
  }

  get(id: string): MadeRow | null {
    const r = this.db.query<Row, [string]>("SELECT * FROM made_widgets WHERE id = ?").get(id);
    return r ? row(r) : null;
  }

  count(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM made_widgets").get()!.n;
  }

  /** A new row, or the one with its id as it is now; who made it, and where, never changes. */
  put({ widget: w, kept }: MadeRow): void {
    this.db
      .query("INSERT INTO made_widgets (id, title, icon, size, payload, payload_at, done, agent, conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET title = excluded.title, icon = excluded.icon, size = excluded.size, payload = excluded.payload, payload_at = excluded.payload_at, done = excluded.done, updated_at = excluded.updated_at")
      .run(w.id, w.title, w.icon, w.size, kept.json, kept.at, JSON.stringify(kept.done), w.agent, w.conversationId, w.createdAt, w.updatedAt);
  }

  setDone(id: string, done: string[]): void {
    this.db.query("UPDATE made_widgets SET done = ? WHERE id = ?").run(JSON.stringify(done), id);
  }

  remove(id: string): void {
    this.db.query("DELETE FROM made_widgets WHERE id = ?").run(id);
  }
}
