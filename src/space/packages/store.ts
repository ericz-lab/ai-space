import type { Database } from "bun:sqlite";
import { type SpaceId, spaceId } from "./contract.ts";
import { RUNTIME_MODES, type RuntimeSetting } from "./runtime.ts";
import { addMissingColumns } from "../sqlite.ts";

export type InstallOperation = {
  id: string;
  app: string;
  version: string;
  digest: string;
  state: "installing" | "installed" | "failed" | "retired" | "removed";
  error: string | null;
  createdAt: string;
  updatedAt: string;
};
type Row = Omit<InstallOperation, "createdAt" | "updatedAt"> & { created_at: number; updated_at: number };

/**
 * Finished operations that nothing needs any more (`failed`, `removed`) are kept as history up to
 * this many; older ones are dropped. Rows a change receipt names, and `installing`, `installed` and
 * `retired` rows (the code a rollback can return to), are always kept.
 */
export const KEEP_FINISHED_OPERATIONS = 200;

export class PackageStore {
  readonly spaceId: SpaceId;
  constructor(readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS space_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS package_operations (
        id TEXT PRIMARY KEY, app TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('installing','installed','failed')), error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS package_active_install ON package_operations(app) WHERE state IN ('installing','installed');
    `);
    const schema = (db.query("SELECT sql FROM sqlite_master WHERE name='package_operations'").get() as { sql: string }).sql;
    if (!schema.includes("'retired'")) db.transaction(() => {
      db.exec(`DROP INDEX package_active_install;
        ALTER TABLE package_operations RENAME TO package_operations_v1;
        CREATE TABLE package_operations (
          id TEXT PRIMARY KEY, app TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('installing','installed','failed','retired','removed')), error TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        INSERT INTO package_operations SELECT * FROM package_operations_v1;
        DROP TABLE package_operations_v1;
        CREATE UNIQUE INDEX package_active_install ON package_operations(app) WHERE state IN ('installing','installed');`);
    }).immediate();
    db.exec(`CREATE TABLE IF NOT EXISTS package_changes (
      id TEXT PRIMARY KEY, app TEXT NOT NULL, kind TEXT NOT NULL, old_id TEXT NOT NULL, new_id TEXT,
      state TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ); CREATE UNIQUE INDEX IF NOT EXISTS package_pending_change ON package_changes(app) WHERE state='pending';`);
    db.exec("CREATE TABLE IF NOT EXISTS package_runtime (app TEXT PRIMARY KEY, mode TEXT, stopped INTEGER NOT NULL DEFAULT 0, port INTEGER, updated_at INTEGER NOT NULL)");
    addMissingColumns(db, "package_runtime", { port: "INTEGER" });
    db.query("INSERT OR IGNORE INTO space_identity(singleton,id) VALUES(1,?)").run(crypto.randomUUID());
    this.spaceId = spaceId((db.query("SELECT id FROM space_identity WHERE singleton=1").get() as { id: string }).id, "space_identity.id");
    this.prune();
  }

  get(id: string): InstallOperation | undefined {
    const row = this.db.query("SELECT * FROM package_operations WHERE id=?").get(id) as Row | null;
    return row ? view(row) : undefined;
  }

  list(): InstallOperation[] {
    return (this.db.query("SELECT * FROM package_operations ORDER BY created_at,id").all() as Row[]).map(view);
  }

  /** The installed operation of each app (at most one per app), or of one app. */
  installed(): InstallOperation[];
  installed(app: string): InstallOperation | undefined;
  installed(app?: string): InstallOperation[] | InstallOperation | undefined {
    if (app !== undefined) {
      const row = this.db.query("SELECT * FROM package_operations WHERE app=? AND state='installed'").get(app) as Row | null;
      return row ? view(row) : undefined;
    }
    return (this.db.query("SELECT * FROM package_operations WHERE state='installed' ORDER BY created_at,id").all() as Row[]).map(view);
  }

  /** Operations an interrupted install left in `installing`. */
  installing(): InstallOperation[] {
    return (this.db.query("SELECT * FROM package_operations WHERE state='installing' ORDER BY created_at,id").all() as Row[]).map(view);
  }

  /** Synchronous transaction also serializes other processes using this workspace database. */
  reserve(id: string, app: string, version: string, digest: string): { operation: InstallOperation; fresh: boolean } {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw new Error("operation ID must be a UUID v4");
    return this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM package_changes WHERE app=? AND state='pending'").get(app)) throw new Error(`${app} has a lifecycle operation in progress`);
      const same = this.get(id);
      if (same) {
        if (same.app !== app || same.digest !== digest) throw new Error("operation ID already belongs to a different package");
        return { operation: same, fresh: false };
      }
      const active = this.db.query("SELECT * FROM package_operations WHERE app=? AND state IN ('installing','installed')").get(app) as Row | null;
      if (active) {
        if (active.digest === digest) return { operation: view(active), fresh: false };
        throw new Error(`${app} already has an installation; use the upgrade workflow`);
      }
      const now = Date.now();
      this.db.query("INSERT INTO package_operations(id,app,version,digest,state,created_at,updated_at) VALUES(?,?,?,?,'installing',?,?)").run(id, app, version, digest, now, now);
      return { operation: this.get(id)!, fresh: true };
    }).immediate();
  }

  finish(id: string, state: "installed" | "failed", error: string | null = null): InstallOperation {
    this.db.query("UPDATE package_operations SET state=?,error=?,updated_at=? WHERE id=? AND state='installing'").run(state, error, Date.now(), id);
    if (state === "failed") this.prune();
    return this.get(id)!;
  }

  retain(operation: InstallOperation): void {
    this.db.query("INSERT INTO package_operations(id,app,version,digest,state,error,created_at,updated_at) VALUES(?,?,?,?,'retired',NULL,?,?)")
      .run(operation.id, operation.app, operation.version, operation.digest, Date.parse(operation.createdAt), Date.now());
  }

  /** A version whose upgrade failed was never kept to go back to: it is not `retired`, which offers it for rollback. */
  rejectFailedUpgrades(): void {
    this.db.query(`UPDATE package_operations SET state='failed', error=(SELECT error FROM package_changes WHERE new_id=package_operations.id)
      WHERE state='retired' AND id IN (SELECT new_id FROM package_changes WHERE kind='upgrade' AND state='failed')`).run();
  }

  switchInstalled(app: string, id?: string): void {
    this.db.transaction(() => {
      if (id && this.get(id)?.app !== app) throw new Error("replacement belongs to a different app");
      this.db.query("UPDATE package_operations SET state=?,updated_at=? WHERE app=? AND state='installed'").run(id ? "retired" : "removed", Date.now(), app);
      if (id) this.db.query("UPDATE package_operations SET state='installed',updated_at=? WHERE id=?").run(Date.now(), id);
    }).immediate();
    if (!id) this.prune();
  }

  /** What the owner chose for an app's process on this Space (see `RuntimeSetting`); empty when nothing. */
  runtimeSetting(app: string): RuntimeSetting {
    const row = this.db.query("SELECT mode,stopped,port FROM package_runtime WHERE app=?").get(app) as { mode: string | null; stopped: number; port: number | null } | null;
    const mode = RUNTIME_MODES.find((m) => m === row?.mode);
    return { ...(mode ? { mode } : {}), ...(row?.stopped ? { stopped: true } : {}), ...(row?.port ? { port: row.port } : {}) };
  }

  /** Keeps the choice; an empty one removes the row. */
  setRuntimeSetting(app: string, setting: RuntimeSetting): void {
    if (!setting.mode && !setting.stopped && !setting.port) { this.db.query("DELETE FROM package_runtime WHERE app=?").run(app); return; }
    this.db.query("INSERT INTO package_runtime(app,mode,stopped,port,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(app) DO UPDATE SET mode=excluded.mode,stopped=excluded.stopped,port=excluded.port,updated_at=excluded.updated_at")
      .run(app, setting.mode ?? null, setting.stopped ? 1 : 0, setting.port ?? null, Date.now());
  }

  /** Drops the finished operations beyond `KEEP_FINISHED_OPERATIONS` (see there for what stays). */
  prune(keep = KEEP_FINISHED_OPERATIONS): number {
    return this.db.query(`DELETE FROM package_operations WHERE state IN ('failed','removed')
      AND id NOT IN (SELECT old_id FROM package_changes) AND id NOT IN (SELECT new_id FROM package_changes WHERE new_id IS NOT NULL)
      AND id NOT IN (SELECT id FROM package_operations WHERE state IN ('failed','removed') ORDER BY updated_at DESC, id DESC LIMIT ?)`).run(keep).changes;
  }
}

function view({ created_at, updated_at, ...row }: Row): InstallOperation {
  return { ...row, createdAt: new Date(created_at).toISOString(), updatedAt: new Date(updated_at).toISOString() };
}
