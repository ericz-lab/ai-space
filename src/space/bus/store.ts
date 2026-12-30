import type { Database } from "bun:sqlite";
import { type CallRecord, type Consumer, type ConsumerCall, type ConsumerSubscription, type Delivery, type DeliveryKind, type DeliveryStatus, type HttpMethod, MAX_CALLS, MAX_DELIVERIES } from "./types.ts";
import { addMissingColumns, openSpaceDb } from "../sqlite.ts";

/**
 * SQLite persistence for deliveries, calls and external consumers, in ai-space's own database next
 * to the scheduler's `events` table. A delivery row carries its target (kind,
 * method, path), so it can still be attempted after a restart or after the app
 * changed its manifest. Same migration rule as the other stores: add nullable
 * columns to ADDED_COLUMNS, never rewrite tables.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bus_deliveries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     INTEGER NOT NULL,
  event        TEXT NOT NULL,
  app          TEXT NOT NULL,
  kind         TEXT NOT NULL,
  method       TEXT,
  path         TEXT,
  status       TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_at      INTEGER,
  last_error   TEXT,
  last_status  INTEGER,
  sent_at      INTEGER,
  ended_at     INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bus_deliveries_status_next ON bus_deliveries(status, kind, next_at);
CREATE INDEX IF NOT EXISTS bus_deliveries_app_status ON bus_deliveries(app, status, id);
CREATE INDEX IF NOT EXISTS bus_deliveries_event ON bus_deliveries(event_id);
CREATE TABLE IF NOT EXISTS bus_calls (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  caller       TEXT NOT NULL,
  app          TEXT NOT NULL,
  capability   TEXT NOT NULL,
  status       INTEGER NOT NULL,
  ok           INTEGER NOT NULL,
  duration_ms  INTEGER NOT NULL,
  error        TEXT,
  at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bus_calls_app_at ON bus_calls(app, at DESC);
CREATE TABLE IF NOT EXISTS bus_consumers (
  name          TEXT PRIMARY KEY,
  description   TEXT,
  subscriptions TEXT NOT NULL,
  calls         TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  token_hint    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  rotated_at    INTEGER,
  last_seen_at  INTEGER
);
`;

const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [];

type DeliveryRow = {
  id: number;
  event_id: number;
  event: string;
  app: string;
  kind: string;
  method: string | null;
  path: string | null;
  status: string;
  attempts: number;
  next_at: number | null;
  last_error: string | null;
  last_status: number | null;
  sent_at: number | null;
  ended_at: number | null;
  created_at: number;
};

type CallRow = {
  id: number;
  caller: string;
  app: string;
  capability: string;
  status: number;
  ok: number;
  duration_ms: number;
  error: string | null;
  at: number;
};

type ConsumerRow = {
  name: string;
  description: string | null;
  subscriptions: string;
  calls: string;
  token_hash: string;
  token_hint: string;
  created_at: number;
  rotated_at: number | null;
  last_seen_at: number | null;
};

export type ConsumerCreate = Omit<Consumer, "lastSeenAt" | "rotatedAt"> & { tokenHash: string };

export type DeliveryCreate = {
  eventId: number;
  event: string;
  app: string;
  kind: DeliveryKind;
  method?: HttpMethod;
  path?: string;
  createdAt: number;
};

export type DeliveryPatch = Partial<Pick<Delivery, "status" | "attempts" | "nextAt" | "lastError" | "lastStatus" | "sentAt" | "endedAt">>;

export class BusStore {
  readonly db: Database;

  constructor(path: string) {
    // Several stores share space.db: WAL, and a 5 s busy timeout to wait for another connection's write.
    this.db = openSpaceDb(path);
    this.db.exec(SCHEMA);
    for (const { table, column, ddl } of ADDED_COLUMNS) addMissingColumns(this.db, table, { [column]: ddl });
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- deliveries

  addDelivery(input: DeliveryCreate): Delivery {
    const r = this.db
      .query("INSERT INTO bus_deliveries (event_id, event, app, kind, method, path, status, attempts, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)")
      .run(input.eventId, input.event, input.app, input.kind, input.method ?? null, input.path ?? null, input.createdAt, input.createdAt);
    // Finished rows beyond the cap go first; a pending row is never dropped by the cap.
    this.db
      .query(`DELETE FROM bus_deliveries WHERE status IN ('ok', 'dead', 'skipped') AND id <= (SELECT MAX(id) FROM bus_deliveries) - ?`)
      .run(MAX_DELIVERIES);
    return { id: Number(r.lastInsertRowid), eventId: input.eventId, event: input.event, app: input.app, kind: input.kind, ...(input.method ? { method: input.method } : {}), ...(input.path ? { path: input.path } : {}), status: "pending", attempts: 0, nextAt: input.createdAt, createdAt: input.createdAt };
  }

  getDelivery(id: number): Delivery | undefined {
    const row = this.db.query<DeliveryRow, [number]>("SELECT * FROM bus_deliveries WHERE id = ?").get(id);
    return row ? rowToDelivery(row) : undefined;
  }

  patchDelivery(id: number, patch: DeliveryPatch): void {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    const put = (col: string, v: string | number | null | undefined) => {
      if (v === undefined) return;
      sets.push(`${col} = ?`);
      args.push(v);
    };
    put("status", patch.status);
    put("attempts", patch.attempts);
    if ("nextAt" in patch) put("next_at", patch.nextAt ?? null);
    if ("lastError" in patch) put("last_error", patch.lastError ?? null);
    if ("lastStatus" in patch) put("last_status", patch.lastStatus ?? null);
    if ("sentAt" in patch) put("sent_at", patch.sentAt ?? null);
    if ("endedAt" in patch) put("ended_at", patch.endedAt ?? null);
    if (!sets.length) return;
    this.db.query(`UPDATE bus_deliveries SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
  }

  /** The apps with an http delivery that is due. */
  dueHttpApps(now: number): string[] {
    return this.db
      .query<{ app: string }, [number]>("SELECT DISTINCT app FROM bus_deliveries WHERE status = 'pending' AND kind = 'http' AND next_at <= ?")
      .all(now)
      .map((r) => r.app);
  }

  /** The app's oldest pending http delivery, due or waiting for its retry: the next one to go. */
  oldestHttp(app: string): Delivery | undefined {
    const row = this.db
      .query<DeliveryRow, [string]>("SELECT * FROM bus_deliveries WHERE app = ? AND status = 'pending' AND kind = 'http' ORDER BY id LIMIT 1")
      .get(app);
    return row ? rowToDelivery(row) : undefined;
  }

  /** stream deliveries waiting for a consumer of the app, oldest first; `limit` is a page size. */
  pendingStream(app: string, limit = 500): Delivery[] {
    return this.db
      .query<DeliveryRow, [string, number]>("SELECT * FROM bus_deliveries WHERE status = 'pending' AND kind = 'stream' AND app = ? ORDER BY id LIMIT ?")
      .all(app, limit)
      .map(rowToDelivery);
  }

  /** stream deliveries pushed to a consumer that has not acked them by their deadline. */
  unacked(now: number): Delivery[] {
    return this.db
      .query<DeliveryRow, [number]>("SELECT * FROM bus_deliveries WHERE status = 'sent' AND next_at <= ? ORDER BY id")
      .all(now)
      .map(rowToDelivery);
  }

  /**
   * The earliest moment an app's oldest pending http delivery, or any sent stream delivery, needs
   * attention. `running` are the apps whose http queue looks after itself.
   */
  nextDueAt(running: string[] = []): number | undefined {
    const row = this.db
      .query<{ next: number | null }, [string]>(
        `SELECT MIN(next_at) AS next FROM bus_deliveries d WHERE status = 'sent'
           OR (status = 'pending' AND kind = 'http' AND app NOT IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM bus_deliveries p WHERE p.app = d.app AND p.kind = 'http' AND p.status = 'pending' AND p.id < d.id))`,
      )
      .get(JSON.stringify(running));
    return row?.next ?? undefined;
  }

  listDeliveries(opts: { app?: string; status?: DeliveryStatus; eventId?: number; limit?: number } = {}): Delivery[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.app) {
      where.push("app = ?");
      args.push(opts.app);
    }
    if (opts.status) {
      where.push("status = ?");
      args.push(opts.status);
    }
    if (opts.eventId !== undefined) {
      where.push("event_id = ?");
      args.push(opts.eventId);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 1000));
    const sql = `SELECT * FROM bus_deliveries ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    return this.db.query<DeliveryRow, (string | number)[]>(sql).all(...args, limit).map(rowToDelivery);
  }

  countDeliveries(app: string): Record<DeliveryStatus, number> {
    const out: Record<DeliveryStatus, number> = { pending: 0, sent: 0, ok: 0, dead: 0, skipped: 0 };
    for (const r of this.db.query<{ status: DeliveryStatus; n: number }, [string]>("SELECT status, COUNT(*) AS n FROM bus_deliveries WHERE app = ? GROUP BY status").all(app)) out[r.status] = r.n;
    return out;
  }

  /** Open deliveries (pending or sent) of one app or consumer end as skipped with the reason; returns how many. */
  skipOpen(app: string, reason: string, now: number): number {
    const r = this.db
      .query("UPDATE bus_deliveries SET status = 'skipped', last_error = ?, ended_at = ?, next_at = NULL WHERE app = ? AND status IN ('pending', 'sent')")
      .run(reason, now, app);
    return r.changes;
  }

  /**
   * Keep at most `max` pending stream deliveries for the app or consumer: the oldest beyond that are
   * skipped, so a stream nobody reads cannot grow the table. Returns how many.
   */
  trimBacklog(app: string, max: number, now: number): number {
    const r = this.db
      .query(
        `UPDATE bus_deliveries SET status = 'skipped', last_error = 'backlog over ${Math.floor(max)} deliveries', ended_at = ?, next_at = NULL
           WHERE app = ? AND status = 'pending' AND kind = 'stream'
             AND id < (SELECT id FROM bus_deliveries WHERE app = ? AND status = 'pending' AND kind = 'stream' ORDER BY id DESC LIMIT 1 OFFSET ?)`,
      )
      .run(now, app, app, Math.max(0, Math.floor(max) - 1));
    return r.changes;
  }

  // ---------------------------------------------------------------- external consumers

  addConsumer(c: ConsumerCreate): void {
    this.db
      .query("INSERT INTO bus_consumers (name, description, subscriptions, calls, token_hash, token_hint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(c.name, c.description ?? null, JSON.stringify(c.subscriptions), JSON.stringify(c.calls), c.tokenHash, c.tokenHint, c.createdAt);
  }

  getConsumer(name: string): Consumer | undefined {
    const row = this.db.query<ConsumerRow, [string]>("SELECT * FROM bus_consumers WHERE name = ?").get(name);
    return row ? rowToConsumer(row) : undefined;
  }

  consumerByTokenHash(hash: string): Consumer | undefined {
    const row = this.db.query<ConsumerRow, [string]>("SELECT * FROM bus_consumers WHERE token_hash = ?").get(hash);
    return row ? rowToConsumer(row) : undefined;
  }

  listConsumers(): Consumer[] {
    return this.db.query<ConsumerRow, []>("SELECT * FROM bus_consumers ORDER BY name").all().map(rowToConsumer);
  }

  countConsumers(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM bus_consumers").get()?.n ?? 0;
  }

  setConsumerToken(name: string, tokenHash: string, tokenHint: string, now: number): boolean {
    return this.db.query("UPDATE bus_consumers SET token_hash = ?, token_hint = ?, rotated_at = ? WHERE name = ?").run(tokenHash, tokenHint, now, name).changes > 0;
  }

  touchConsumer(name: string, now: number): void {
    this.db.query("UPDATE bus_consumers SET last_seen_at = ? WHERE name = ?").run(now, name);
  }

  removeConsumer(name: string): boolean {
    return this.db.query("DELETE FROM bus_consumers WHERE name = ?").run(name).changes > 0;
  }

  // ---------------------------------------------------------------- calls

  addCall(input: Omit<CallRecord, "id">): CallRecord {
    const r = this.db
      .query("INSERT INTO bus_calls (caller, app, capability, status, ok, duration_ms, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(input.caller, input.app, input.capability, input.status, input.ok ? 1 : 0, input.durationMs, input.error ?? null, input.at);
    this.db.query("DELETE FROM bus_calls WHERE id <= (SELECT MAX(id) FROM bus_calls) - ?").run(MAX_CALLS);
    return { id: Number(r.lastInsertRowid), ...input };
  }

  listCalls(opts: { app?: string; caller?: string; limit?: number } = {}): CallRecord[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.app) {
      where.push("app = ?");
      args.push(opts.app);
    }
    if (opts.caller) {
      where.push("caller = ?");
      args.push(opts.caller);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 1000));
    const sql = `SELECT * FROM bus_calls ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    return this.db.query<CallRow, (string | number)[]>(sql).all(...args, limit).map(rowToCall);
  }

  /** Per capability: calls, failures and mean duration over the kept history. */
  callStats(app: string): { capability: string; calls: number; failures: number; meanMs: number }[] {
    return this.db
      .query<{ capability: string; calls: number; failures: number; mean_ms: number }, [string]>(
        "SELECT capability, COUNT(*) AS calls, SUM(CASE WHEN ok = 1 THEN 0 ELSE 1 END) AS failures, AVG(duration_ms) AS mean_ms FROM bus_calls WHERE app = ? GROUP BY capability",
      )
      .all(app)
      .map((r) => ({ capability: r.capability, calls: r.calls, failures: r.failures, meanMs: Math.round(r.mean_ms) }));
  }
}

function rowToDelivery(r: DeliveryRow): Delivery {
  return {
    id: r.id,
    eventId: r.event_id,
    event: r.event,
    app: r.app,
    kind: r.kind as DeliveryKind,
    ...(r.method ? { method: r.method as HttpMethod } : {}),
    ...(r.path ? { path: r.path } : {}),
    status: r.status as DeliveryStatus,
    attempts: r.attempts,
    ...(r.next_at !== null ? { nextAt: r.next_at } : {}),
    ...(r.last_error ? { lastError: r.last_error } : {}),
    ...(r.last_status !== null ? { lastStatus: r.last_status } : {}),
    ...(r.sent_at !== null ? { sentAt: r.sent_at } : {}),
    ...(r.ended_at !== null ? { endedAt: r.ended_at } : {}),
    createdAt: r.created_at,
  };
}

function rowToConsumer(r: ConsumerRow): Consumer {
  return {
    name: r.name,
    ...(r.description ? { description: r.description } : {}),
    subscriptions: JSON.parse(r.subscriptions) as ConsumerSubscription[],
    calls: JSON.parse(r.calls) as ConsumerCall[],
    tokenHint: r.token_hint,
    createdAt: r.created_at,
    ...(r.rotated_at !== null ? { rotatedAt: r.rotated_at } : {}),
    ...(r.last_seen_at !== null ? { lastSeenAt: r.last_seen_at } : {}),
  };
}

function rowToCall(r: CallRow): CallRecord {
  return { id: r.id, caller: r.caller, app: r.app, capability: r.capability, status: r.status, ok: r.ok === 1, durationMs: r.duration_ms, ...(r.error ? { error: r.error } : {}), at: r.at };
}
