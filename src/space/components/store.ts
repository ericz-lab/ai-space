import type { Database } from "bun:sqlite";
import type { ComponentView } from "./types.ts";

/** Components in `space.db` (docs/dashboards.md#components): the record with its state, and the last versions of its HTML. */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS components (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  version          INTEGER NOT NULL,
  agent            TEXT,
  conversation_id  TEXT,
  state            TEXT NOT NULL DEFAULT 'null',
  state_rev        INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS component_versions (
  component_id  TEXT NOT NULL REFERENCES components(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  html          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (component_id, version)
);
`;

export const KEPT_VERSIONS = 20;

type Row = { id: string; title: string; version: number; agent: string | null; conversation_id: string | null; created_at: number; updated_at: number };
const COLUMNS = "id, title, version, agent, conversation_id, created_at, updated_at";
const view = (r: Row): ComponentView => ({ id: r.id, title: r.title, version: r.version, agent: r.agent, conversationId: r.conversation_id, createdAt: r.created_at, updatedAt: r.updated_at });

export class ComponentStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  /** Newest change first. */
  list(): ComponentView[] {
    return this.db.query<Row, []>(`SELECT ${COLUMNS} FROM components ORDER BY updated_at DESC, rowid DESC`).all().map(view);
  }

  get(id: string): ComponentView | null {
    const row = this.db.query<Row, [string]>(`SELECT ${COLUMNS} FROM components WHERE id = ?`).get(id);
    return row ? view(row) : null;
  }

  create(c: ComponentView, html: string): void {
    this.db.transaction(() => {
      this.db.query("INSERT INTO components (id, title, version, agent, conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(c.id, c.title, c.version, c.agent, c.conversationId, c.createdAt, c.updatedAt);
      this.db.query("INSERT INTO component_versions (component_id, version, html, created_at) VALUES (?, ?, ?, ?)").run(c.id, c.version, html, c.createdAt);
    })();
  }

  /** The record as changed; with `html`, its new version too, the oldest past `KEPT_VERSIONS` dropped. */
  update(c: ComponentView, html?: string): void {
    this.db.transaction(() => {
      this.db.query("UPDATE components SET title = ?, version = ?, updated_at = ? WHERE id = ?").run(c.title, c.version, c.updatedAt, c.id);
      if (html === undefined) return;
      this.db.query("INSERT INTO component_versions (component_id, version, html, created_at) VALUES (?, ?, ?, ?)").run(c.id, c.version, html, c.updatedAt);
      this.db.query("DELETE FROM component_versions WHERE component_id = ? AND version <= ?").run(c.id, c.version - KEPT_VERSIONS);
    })();
  }

  remove(id: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM component_versions WHERE component_id = ?").run(id);
      this.db.query("DELETE FROM components WHERE id = ?").run(id);
    })();
  }

  html(id: string, version: number): string | null {
    return this.db.query<{ html: string }, [string, number]>("SELECT html FROM component_versions WHERE component_id = ? AND version = ?").get(id, version)?.html ?? null;
  }

  versions(id: string): { version: number; createdAt: number }[] {
    return this.db.query<{ version: number; createdAt: number }, [string]>("SELECT version, created_at AS createdAt FROM component_versions WHERE component_id = ? ORDER BY version DESC").all(id);
  }

  /** The state as the JSON text it was stored as. */
  state(id: string): { json: string; rev: number } | null {
    return this.db.query<{ json: string; rev: number }, [string]>("SELECT state AS json, state_rev AS rev FROM components WHERE id = ?").get(id);
  }

  setState(id: string, json: string): number {
    return this.db.query<{ rev: number }, [string, string]>("UPDATE components SET state = ?, state_rev = state_rev + 1 WHERE id = ? RETURNING state_rev AS rev").get(json, id)?.rev ?? 0;
  }
}
