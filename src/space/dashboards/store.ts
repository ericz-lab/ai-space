import type { Database } from "bun:sqlite";
import { array, decode, integer, object, string } from "../decode.ts";
import type { DashboardItem, DashboardView } from "./types.ts";

/** The dashboards and the rail in `space.db` (docs/dashboards.md#data). */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dashboards (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  items       TEXT NOT NULL,
  agent       TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dashboard_rail (
  pos  INTEGER PRIMARY KEY,
  ref  TEXT NOT NULL UNIQUE
);
`;

type Row = { id: string; title: string; items: string; agent: string | null; created_at: number; updated_at: number };
/** `agent`: whose turn made it; null when the person did. */
export type Dashboard = DashboardView & { agent: string | null };

const items = array(object({ id: string, ref: string, w: (v, p) => integer(v, p, 1), h: (v, p) => integer(v, p, 1) }));

export class DashboardStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  /** Oldest first: Home, then in the order they were made. */
  list(): Dashboard[] {
    return this.db.query<Row, []>("SELECT * FROM dashboards ORDER BY created_at, rowid").all().map(view);
  }

  get(id: string): Dashboard | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM dashboards WHERE id = ?").get(id);
    return row ? view(row) : null;
  }

  put(d: Dashboard): void {
    this.db
      .query("INSERT INTO dashboards (id, title, items, agent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, items = excluded.items, updated_at = excluded.updated_at")
      .run(d.id, d.title, JSON.stringify(d.items), d.agent, d.createdAt, d.updatedAt);
  }

  remove(id: string): void {
    this.db.query("DELETE FROM dashboards WHERE id = ?").run(id);
  }

  rail(): string[] {
    return this.db.query<{ ref: string }, []>("SELECT ref FROM dashboard_rail ORDER BY pos").all().map((r) => r.ref);
  }

  setRail(refs: string[]): void {
    this.db.query("DELETE FROM dashboard_rail").run();
    refs.forEach((ref, i) => this.db.query("INSERT INTO dashboard_rail (pos, ref) VALUES (?, ?)").run(i, ref));
  }

  /** `fn` in one transaction: all of its writes, or none. */
  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}

const view = (r: Row): Dashboard => ({ id: r.id, title: r.title, items: decode(r.items, items, "dashboards.items") satisfies DashboardItem[], agent: r.agent, createdAt: r.created_at, updatedAt: r.updated_at });
