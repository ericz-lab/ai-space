import type { Database } from "bun:sqlite";
import { array, decode } from "../decode.ts";
import { addMissingColumns } from "../sqlite.ts";
import { type DashboardItem, type DashboardView, dashboardItem } from "./types.ts";

/** The dashboards and the rail in `space.db` (docs/dashboards.md#data). */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dashboards (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  items       TEXT NOT NULL,
  agent       TEXT,
  layout      TEXT,
  filling     TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dashboard_rail (
  pos  INTEGER PRIMARY KEY,
  ref  TEXT NOT NULL UNIQUE
);
`;

type Row = { id: string; title: string; items: string; agent: string | null; layout: string | null; filling: string | null; created_at: number; updated_at: number };
/**
 * A new Space's Home takes the first card of each app that arrives until the person changes its cards:
 * `waiting` while it had none and is not in the rail yet, `filling` once it is; null from then on, and in
 * every Space that has more history than that.
 */
export type Filling = "waiting" | "filling" | null;
/** `agent`: whose turn made it; null when the person did. */
export type Dashboard = DashboardView & { agent: string | null };

const items = array(dashboardItem);

export class DashboardStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    addMissingColumns(db, "dashboards", { layout: "TEXT", filling: "TEXT" });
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
      .query("INSERT INTO dashboards (id, title, items, agent, layout, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, items = excluded.items, layout = excluded.layout, updated_at = excluded.updated_at")
      .run(d.id, d.title, JSON.stringify(d.items), d.agent, d.layout ?? null, d.createdAt, d.updatedAt);
  }

  filling(id: string): Filling {
    const f = this.db.query<{ filling: string | null }, [string]>("SELECT filling FROM dashboards WHERE id = ?").get(id)?.filling;
    return f === "waiting" || f === "filling" ? f : null;
  }

  setFilling(id: string, filling: Filling): void {
    this.db.query("UPDATE dashboards SET filling = ? WHERE id = ?").run(filling, id);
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

const view = (r: Row): Dashboard => ({ id: r.id, title: r.title, items: decode(r.items, items, "dashboards.items") satisfies DashboardItem[], agent: r.agent, layout: r.layout === "canvas" ? "canvas" : "page", ...(r.filling ? { fills: true as const } : {}), createdAt: r.created_at, updatedAt: r.updated_at });
