import type { Database } from "bun:sqlite";
import type { HookForm, HookOutcome } from "./types.ts";

/**
 * Hooks, their deliveries and the ids already taken (docs/hooks.md), in space.db. The secret is stored as it is,
 * since checking a signature needs it; it leaves this file for the check and, once, for the answer that made it.
 */

export type HookRow = { id: string; name: string; event: string; form: HookForm; secret: string; createdAt: number; rotatedAt: number | null };
export type DeliveryRow = { id: number; at: number; outcome: HookOutcome; delivery: string | null; bytes: number; event: number | null; tasks: number | null };

/** Deliveries kept per hook, the taken and the refused apart. */
export const KEPT_DELIVERIES = 200;
export const KEEP_IDS_MS = 30 * 86_400_000;
export const MAX_IDS = 50_000;

const HOOK = "SELECT id, name, event, form, secret, created_at AS createdAt, rotated_at AS rotatedAt FROM hooks";
const DELIVERY = "SELECT id, at, outcome, delivery, bytes, event, tasks FROM hook_deliveries";
const TAKEN = "outcome IN ('accepted', 'repeated')";

export class HookStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hooks (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL UNIQUE,
        event      TEXT NOT NULL,
        form       TEXT NOT NULL,
        secret     TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        rotated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS hook_deliveries (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        hook     TEXT NOT NULL,
        at       INTEGER NOT NULL,
        outcome  TEXT NOT NULL,
        delivery TEXT,
        bytes    INTEGER NOT NULL,
        event    INTEGER,
        tasks    INTEGER
      );
      CREATE INDEX IF NOT EXISTS hook_deliveries_hook ON hook_deliveries(hook, id DESC);
      CREATE TABLE IF NOT EXISTS hook_ids (
        hook TEXT NOT NULL,
        key  TEXT NOT NULL,
        at   INTEGER NOT NULL,
        PRIMARY KEY (hook, key)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS hook_ids_at ON hook_ids(hook, at)`);
  }

  list(): HookRow[] {
    return this.db.query<HookRow, []>(`${HOOK} ORDER BY name`).all();
  }

  byName(name: string): HookRow | undefined {
    return this.db.query<HookRow, [string]>(`${HOOK} WHERE name = ?`).get(name) ?? undefined;
  }

  byId(id: string): HookRow | undefined {
    return this.db.query<HookRow, [string]>(`${HOOK} WHERE id = ?`).get(id) ?? undefined;
  }

  add(h: HookRow): void {
    this.db.query("INSERT INTO hooks (id, name, event, form, secret, created_at, rotated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(h.id, h.name, h.event, h.form, h.secret, h.createdAt, h.rotatedAt);
  }

  rotate(id: string, secret: string, at: number): void {
    this.db.query("UPDATE hooks SET secret = ?, rotated_at = ? WHERE id = ?").run(secret, at, id);
  }

  remove(id: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM hooks WHERE id = ?").run(id);
      this.db.query("DELETE FROM hook_deliveries WHERE hook = ?").run(id);
      this.db.query("DELETE FROM hook_ids WHERE hook = ?").run(id);
    })();
  }

  /** Whether one of a request's keys was taken before. */
  seen(hook: string, keys: string[]): boolean {
    return keys.some((k) => this.db.query("SELECT 1 FROM hook_ids WHERE hook = ? AND key = ?").get(hook, k) !== null);
  }

  /** The request was taken: its keys, those past their time or number dropped. */
  take(hook: string, keys: string[], at: number): void {
    this.db.transaction(() => {
      for (const k of keys) this.db.query("INSERT OR IGNORE INTO hook_ids (hook, key, at) VALUES (?, ?, ?)").run(hook, k, at);
      this.db.query("DELETE FROM hook_ids WHERE hook = ? AND at < ?").run(hook, at - KEEP_IDS_MS);
      const extra = (this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM hook_ids WHERE hook = ?").get(hook)?.n ?? 0) - MAX_IDS;
      if (extra > 0) this.db.query("DELETE FROM hook_ids WHERE hook = ? AND key IN (SELECT key FROM hook_ids WHERE hook = ? ORDER BY at LIMIT ?)").run(hook, hook, extra);
    })();
  }

  record(hook: string, d: Omit<DeliveryRow, "id">): void {
    this.db.query("INSERT INTO hook_deliveries (hook, at, outcome, delivery, bytes, event, tasks) VALUES (?, ?, ?, ?, ?, ?, ?)").run(hook, d.at, d.outcome, d.delivery, d.bytes, d.event, d.tasks);
    const kind = d.outcome === "accepted" || d.outcome === "repeated" ? TAKEN : `NOT ${TAKEN}`;
    this.db.query(`DELETE FROM hook_deliveries WHERE hook = ? AND ${kind} AND id NOT IN (SELECT id FROM hook_deliveries WHERE hook = ? AND ${kind} ORDER BY id DESC LIMIT ?)`).run(hook, hook, KEPT_DELIVERIES);
  }

  /** Newest first. */
  deliveries(hook: string, limit: number): DeliveryRow[] {
    return this.db.query<DeliveryRow, [string, number]>(`${DELIVERY} WHERE hook = ? ORDER BY id DESC LIMIT ?`).all(hook, limit);
  }
}
