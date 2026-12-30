import type { Database } from "bun:sqlite";
import { addMissingColumns } from "../sqlite.ts";
import { SWITCH_VALUES, type Level, type SwitchValue } from "../permissions/types.ts";

/**
 * The conversations apps started and what the person lets each app do (docs/talks.md#data), in space.db.
 * The conversation itself is an ordinary one, in its own store; a row here says whose it is.
 */

/** `asking`: the person has not said yet; `refused`: they said no; `failed`: they said yes and the turn could not start. */
export type TalkStatus = "asking" | "started" | "refused" | "failed";

export type TalkRow = {
  /** The conversation's id. */
  id: string;
  app: string;
  ref: string;
  title: string;
  /** The first message. */
  text: string;
  agent: string;
  /** The Develop project whose folder it works in, and its session there. */
  projectId: number | null;
  session: number | null;
  model: string | null;
  /** The level the app asked for; null: the person's for that place. */
  level: Level | null;
  status: TalkStatus;
  error: string | null;
  summary: string;
  createdAt: number;
  /** 1: the app that started it was removed; the conversation is the person's alone, and no later app's of that name. */
  removed: number;
};

const SELECT = "SELECT id, app, ref, title, text, agent, project_id AS projectId, session, model, level, status, error, summary, created_at AS createdAt, removed FROM app_talks";

export class TalkStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_talks (
        id         TEXT PRIMARY KEY,
        app        TEXT NOT NULL,
        ref        TEXT NOT NULL,
        title      TEXT NOT NULL,
        text       TEXT NOT NULL,
        agent      TEXT NOT NULL,
        project_id INTEGER,
        session    INTEGER,
        model      TEXT,
        level      TEXT,
        status     TEXT NOT NULL,
        error      TEXT,
        summary    TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS app_talks_app ON app_talks(app, created_at DESC);
      CREATE TABLE IF NOT EXISTS app_talk_grants (
        app        TEXT NOT NULL,
        project_id INTEGER NOT NULL DEFAULT 0,
        value      TEXT NOT NULL,
        changed_at INTEGER NOT NULL,
        PRIMARY KEY (app, project_id)
      )`);
    addMissingColumns(db, "app_talks", { removed: "INTEGER NOT NULL DEFAULT 0" });
  }

  add(t: Omit<TalkRow, "removed">): void {
    this.db
      .query("INSERT INTO app_talks (id, app, ref, title, text, agent, project_id, session, model, level, status, error, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(t.id, t.app, t.ref, t.title, t.text, t.agent, t.projectId, t.session, t.model, t.level, t.status, t.error, t.summary, t.createdAt);
  }

  get(id: string): TalkRow | undefined {
    return this.db.query<TalkRow, [string]>(`${SELECT} WHERE id = ?`).get(id) ?? undefined;
  }

  /** An app's, newest first. */
  of(app: string, ref: string | null, limit: number): TalkRow[] {
    return this.db.query<TalkRow, [string, string | null, number]>(`${SELECT} WHERE app = ?1 AND removed = 0 AND (?2 IS NULL OR ref = ?2) ORDER BY created_at DESC, rowid DESC LIMIT ?3`).all(app, ref, limit);
  }

  /** What waits for the person's yes: everyone's, or an app's. */
  asking(app?: string): TalkRow[] {
    return this.db.query<TalkRow, [string | null]>(`${SELECT} WHERE status = 'asking' AND (?1 IS NULL OR (app = ?1 AND removed = 0)) ORDER BY created_at`).all(app ?? null);
  }

  startedSince(app: string, since: number): number {
    return this.db.query<{ n: number }, [string, number]>("SELECT count(*) AS n FROM app_talks WHERE app = ? AND removed = 0 AND created_at > ?").get(app, since)?.n ?? 0;
  }

  setStatus(id: string, status: TalkStatus, error: string | null = null): void {
    this.db.query("UPDATE app_talks SET status = ?, error = ? WHERE id = ?").run(status, error, id);
  }

  setSummary(id: string, summary: string): void {
    this.db.query("UPDATE app_talks SET summary = ? WHERE id = ?").run(summary, id);
  }

  remove(id: string): void {
    this.db.query("DELETE FROM app_talks WHERE id = ?").run(id);
  }

  /** Whose each conversation is, for the list (conversations/service.ts `origins`). */
  origins(): Map<string, { app: string; ref: string; title: string }> {
    return new Map(this.db.query<{ id: string; app: string; ref: string; title: string }, []>("SELECT id, app, ref, title FROM app_talks").all().map(({ id, ...from }) => [id, from]));
  }

  // ------------------------------------------------------------------ what the person lets an app do

  /** The person's word for an app, in a project's folder or (null) anywhere else; undefined when they never gave one. */
  grant(app: string, project: number | null): SwitchValue | undefined {
    const value = this.db.query<{ value: string }, [string, number]>("SELECT value FROM app_talk_grants WHERE app = ? AND project_id = ?").get(app, project ?? 0)?.value;
    return SWITCH_VALUES.find((v) => v === value);
  }

  setGrant(app: string, project: number | null, value: SwitchValue, at: number): void {
    this.db.query("INSERT INTO app_talk_grants (app, project_id, value, changed_at) VALUES (?, ?, ?, ?) ON CONFLICT (app, project_id) DO UPDATE SET value = excluded.value, changed_at = excluded.changed_at").run(app, project ?? 0, value, at);
  }

  /** The app is gone: its word, and its way into the conversations it started; one of the same name later begins its own. */
  forget(app: string): void {
    this.db.query("DELETE FROM app_talk_grants WHERE app = ?").run(app);
    this.db.query("UPDATE app_talks SET removed = 1 WHERE app = ?").run(app);
  }

  /** Every place an app asked for or has a word for: `project` null is anywhere but a project's folder. */
  places(): { app: string; project: number | null }[] {
    return this.db
      .query<{ app: string; project: number }, []>("SELECT app, project_id AS project FROM app_talk_grants UNION SELECT app, COALESCE(project_id, 0) AS project FROM app_talks WHERE removed = 0 ORDER BY app, project")
      .all()
      .map((p) => ({ app: p.app, project: p.project || null }));
  }
}
