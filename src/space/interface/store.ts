import type { Database } from "bun:sqlite";
import { array, decode, object, oneOf, string } from "../decode.ts";
import { readInterface } from "./check.ts";
import { CHANGED, type Change, DEFAULT_INTERFACE, type Interface } from "./types.ts";

/** The interface and its last changes in `space.db` (docs/interface.md#data). */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS interface (
  id   INTEGER PRIMARY KEY CHECK (id = 1),
  doc  TEXT NOT NULL,
  rev  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS interface_changes (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  agent  TEXT,
  run    TEXT,
  what   TEXT NOT NULL,
  doc    TEXT NOT NULL,
  rail   TEXT
);
`;

const KEPT = 20;

type Row = { at: number; agent: string | null; run: string | null; what: string; doc: string; rail: string | null };
/** What takes a change back: the interface before it, and the rail around it when it was changed too. `run`: the turn that made it. */
export type Undoable = Change & { run: string | null; before: Interface; rail: { before: string[]; after: string[] } | null };

const whats = array(oneOf(CHANGED));
const rails = object({ before: array(string), after: array(string) });

export class InterfaceStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  read(): { doc: Interface; rev: number } {
    const row = this.db.query<{ doc: string; rev: number }, []>("SELECT doc, rev FROM interface WHERE id = 1").get();
    return row ? { doc: readInterface(row.doc), rev: row.rev } : { doc: DEFAULT_INTERFACE, rev: 0 };
  }

  put(doc: Interface, rev: number): void {
    this.db.query("INSERT INTO interface (id, doc, rev) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc, rev = excluded.rev").run(JSON.stringify(doc), rev);
  }

  /** Newest first. */
  changes(): Change[] {
    return this.db.query<Pick<Row, "at" | "agent" | "what">, []>("SELECT at, agent, what FROM interface_changes ORDER BY seq DESC").all().map(change);
  }

  push(u: Undoable): void {
    this.db.query("INSERT INTO interface_changes (at, agent, run, what, doc, rail) VALUES (?, ?, ?, ?, ?, ?)").run(u.at, u.by, u.run, JSON.stringify(u.what), JSON.stringify(u.before), u.rail && JSON.stringify(u.rail));
    this.db.query("DELETE FROM interface_changes WHERE seq NOT IN (SELECT seq FROM interface_changes ORDER BY seq DESC LIMIT ?)").run(KEPT);
  }

  /** The turn that made the newest change; null when that was the person, or there is none. */
  lastRun(): string | null {
    return this.db.query<{ run: string | null }, []>("SELECT run FROM interface_changes ORDER BY seq DESC LIMIT 1").get()?.run ?? null;
  }

  /** Takes the newest change off the list. */
  pop(): Undoable | null {
    const row = this.db.query<Row, []>("DELETE FROM interface_changes WHERE seq = (SELECT MAX(seq) FROM interface_changes) RETURNING *").get();
    return row && { ...change(row), run: row.run, before: readInterface(row.doc), rail: row.rail === null ? null : decode(row.rail, rails, "interface_changes.rail") };
  }

  /** `fn` in one transaction: all of its writes, or none. */
  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}

const change = (r: Pick<Row, "at" | "agent" | "what">): Change => ({ at: r.at, by: r.agent, what: decode(r.what, whats, "interface_changes.what") });
