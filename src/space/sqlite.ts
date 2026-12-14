import { Database } from "bun:sqlite";

/**
 * How ai-space opens and migrates its own `bun:sqlite` databases (`space.db` and the stores that share
 * it). Not the apps' database client: that is `storage/db.ts`, over Bun's `SQL`.
 *
 * The defaults are what the stores sharing `space.db` agree on: WAL, and a 5 s busy timeout so one
 * connection waits for another's write instead of failing at once. A caller that differs says so in
 * its options; changing a database's journal mode or timeout is a behaviour change, not a tidy-up.
 */
export type SpaceDbOptions = {
  /** Open read-only (no pragma is set unless asked for). Default false. */
  readonly?: boolean;
  /** Create the file when it is missing. Default true; ignored when read-only. */
  create?: boolean;
  /** `PRAGMA journal_mode`; null leaves the file's own. Default "WAL", null when read-only. */
  journal?: "WAL" | null;
  /** `PRAGMA busy_timeout` in milliseconds; null leaves SQLite's (0). Default 5000, null when read-only. */
  busyTimeoutMs?: number | null;
  /** `PRAGMA foreign_keys = ON`. Default false (SQLite's). */
  foreignKeys?: boolean;
};

/** Opens a SQLite file (or `:memory:`) and applies the pragmas, in this order: journal, busy timeout, foreign keys. */
export function openSpaceDb(path: string, options: SpaceDbOptions = {}): Database {
  const readonly = options.readonly ?? false;
  const db = readonly ? new Database(path, { readonly: true }) : new Database(path, options.create === false ? { readwrite: true, create: false } : { create: true });
  try {
    const journal = options.journal === undefined ? (readonly ? null : "WAL") : options.journal;
    const busy = options.busyTimeoutMs === undefined ? (readonly ? null : 5000) : options.busyTimeoutMs;
    if (journal) db.exec(`PRAGMA journal_mode = ${journal}`);
    if (busy !== null) db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busy))}`);
    if (options.foreignKeys) db.exec("PRAGMA foreign_keys = ON");
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

/**
 * The stores' one migration step: add each column `table` lacks, in the order given, as
 * `ALTER TABLE <table> ADD COLUMN <name> <decl>`. Never rewrites or drops. Returns the names added, so
 * a caller that backfills or indexes a new column does that itself, after.
 */
export function addMissingColumns(db: Database, table: string, columns: Record<string, string>): string[] {
  const have = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  const added: string[] = [];
  for (const [name, decl] of Object.entries(columns)) {
    if (have.has(name)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
    have.add(name);
    added.push(name);
  }
  return added;
}
