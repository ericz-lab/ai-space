import type { Database } from "bun:sqlite";

/**
 * The person's pick for each app agent (docs/assistant.md#choices-and-options): which machine its
 * chat runs on and with which model, one row per `(app, agent)` in `assistant_choices` (space.db).
 * The pick is per app agent, not per conversation, so it follows the person across devices and is
 * shared by the panel's agent chat and the assistant widget on the app's page. `machine` "" is this
 * machine, `model` "" the agent's default there; a pick of both "" is no pick, and no row is kept.
 * The model picked on each machine is kept beside it (`assistant_models`): a pick on one machine
 * does not forget another's, so a new conversation begins with what was picked where it runs.
 * Same migration rule as the other stores: nullable columns are added, tables never rewritten.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS assistant_choices (
  app         TEXT NOT NULL,
  agent       TEXT NOT NULL,
  machine     TEXT NOT NULL DEFAULT '',
  model       TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (app, agent)
);
CREATE TABLE IF NOT EXISTS assistant_models (
  app         TEXT NOT NULL,
  agent       TEXT NOT NULL,
  machine     TEXT NOT NULL,
  model       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (app, agent, machine)
);
INSERT OR IGNORE INTO assistant_models (app, agent, machine, model, updated_at)
  SELECT app, agent, machine, model, updated_at FROM assistant_choices WHERE model <> '';
`;

export type AssistantChoice = { machine: string; model: string; updatedAt: number };

export class AssistantChoices {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  get(app: string, agent: string): AssistantChoice | undefined {
    const r = this.db.query<{ machine: string; model: string; updated_at: number }, [string, string]>("SELECT machine, model, updated_at FROM assistant_choices WHERE app = ? AND agent = ?").get(app, agent);
    return r ? { machine: r.machine, model: r.model, updatedAt: r.updated_at } : undefined;
  }

  /** The models picked for the agent, by machine; a machine left at its default has none. */
  models(app: string, agent: string): Record<string, string> {
    const rows = this.db.query<{ machine: string; model: string }, [string, string]>("SELECT machine, model FROM assistant_models WHERE app = ? AND agent = ?").all(app, agent);
    return Object.fromEntries(rows.map((r) => [r.machine, r.model]));
  }

  /** Keep a pick; this machine with its default model (both "") removes the row. */
  set(app: string, agent: string, pick: { machine: string; model: string }, at = Date.now()): AssistantChoice | undefined {
    return this.db.transaction(() => {
      if (pick.model) {
        this.db
          .query("INSERT INTO assistant_models (app, agent, machine, model, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(app, agent, machine) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at")
          .run(app, agent, pick.machine, pick.model, at);
      } else this.db.query("DELETE FROM assistant_models WHERE app = ? AND agent = ? AND machine = ?").run(app, agent, pick.machine);
      return this.setChoice(app, agent, pick, at);
    })();
  }

  private setChoice(app: string, agent: string, pick: { machine: string; model: string }, at: number): AssistantChoice | undefined {
    if (!pick.machine && !pick.model) {
      this.db.query("DELETE FROM assistant_choices WHERE app = ? AND agent = ?").run(app, agent);
      return undefined;
    }
    this.db
      .query("INSERT INTO assistant_choices (app, agent, machine, model, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(app, agent) DO UPDATE SET machine = excluded.machine, model = excluded.model, updated_at = excluded.updated_at")
      .run(app, agent, pick.machine, pick.model, at);
    return { machine: pick.machine, model: pick.model, updatedAt: at };
  }
}
