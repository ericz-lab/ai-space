import { Database } from "bun:sqlite";
import { repriceBasis, type Price } from "../prices/price.ts";
import type { PriceBasis } from "../runtimes/types.ts";
import { modelCostSql } from "../prices/gpt.ts";
import { type CallStatus, type CallTrace, type ModelCall, type ModelCallInput, type Origin, type Usage, type UsageTotals } from "./types.ts";

/**
 * The ledger: one row per model call, in ai-space's own database next to the
 * scheduler tables. Same migration rule: extend ADDED_COLUMNS with nullable
 * columns, never rewrite tables. With a retention set, rows older than it are
 * pruned on insert; by default everything is kept, since the panel's history
 * (days recorded, totals, the daily grid) is read from here.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS model_calls (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  app                 TEXT NOT NULL,
  tag                 TEXT NOT NULL,
  model               TEXT NOT NULL,
  backend             TEXT NOT NULL,
  origin              TEXT NOT NULL,
  status              TEXT NOT NULL,
  error               TEXT,
  started_at          INTEGER NOT NULL,
  duration_ms         INTEGER NOT NULL,
  prompt_chars        INTEGER NOT NULL,
  output_chars        INTEGER,
  input_tokens        INTEGER,
  cache_write_tokens  INTEGER,
  cache_read_tokens   INTEGER,
  output_tokens       INTEGER,
  cost_usd            REAL
);
CREATE INDEX IF NOT EXISTS model_calls_started ON model_calls(started_at DESC);
CREATE INDEX IF NOT EXISTS model_calls_app_started ON model_calls(app, started_at DESC);
`;

const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "model_calls", column: "runtime", ddl: "TEXT" },
  { table: "model_calls", column: "mode", ddl: "TEXT" },
  { table: "model_calls", column: "model_source", ddl: "TEXT" },
  { table: "model_calls", column: "machine", ddl: "TEXT" },
  // Fallback and trace (docs/model.md#trace): the first choice when another answered, how many runtimes were tried, the decision as JSON.
  { table: "model_calls", column: "fallback_from", ddl: "TEXT" },
  { table: "model_calls", column: "tries", ddl: "INTEGER" },
  { table: "model_calls", column: "trace", ddl: "TEXT" },
  // Through the built-in model gateway: each answer as JSON, to cost the call again when a price changes (docs/model-gateway.md#prices).
  { table: "model_calls", column: "price_basis", ddl: "TEXT" },
];

/** Days of ledger kept; 0 keeps everything (the default: the ledger is the history the panel shows). */
export const DEFAULT_RETENTION_DAYS = 0;

type Row = {
  id: number;
  app: string;
  tag: string;
  model: string;
  runtime: string | null;
  machine: string | null;
  mode: ModelCall["mode"] | null;
  model_source: string | null;
  backend: string;
  origin: string;
  status: string;
  error: string | null;
  started_at: number;
  duration_ms: number;
  prompt_chars: number;
  output_chars: number | null;
  input_tokens: number | null;
  cache_write_tokens: number | null;
  cache_read_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  fallback_from: string | null;
  tries: number | null;
  trace: string | null;
  price_basis: string | null;
  effective_cost_usd: number | null;
};

const totalsSql = () => `
  COUNT(*) AS calls,
  SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(${modelCostSql()}), 0) AS cost_usd,
  SUM(CASE WHEN price_basis IS NOT NULL AND cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced,
  COALESCE(SUM(duration_ms), 0) AS duration_ms`;

type TotalsRow = { calls: number; errors: number; input_tokens: number; cache_write_tokens: number; cache_read_tokens: number; output_tokens: number; cost_usd: number; unpriced: number | null; duration_ms: number };

export type GroupTotals<K extends Record<string, string>> = K & UsageTotals;

/**
 * Which rows a read covers: one app, and what a view that merges several
 * machines' ledgers leaves out (docs/model-machines.md#ledger). A bare string
 * is the app, as before.
 */
export type LedgerScope = {
  app?: string;
  /**
   * Spaces whose forwarded calls are left out: rows with `origin: peer` under
   * `<space>/<app>`. The calling space's own row already counts each of them.
   */
  skipCallers?: string[];
  /** Apps left out entirely. */
  skipApps?: string[];
};

/** The WHERE clause of a read: rows since a point in time, within the scope. */
function scopeWhere(since: number | undefined, scope: string | LedgerScope | undefined): { sql: string; args: (string | number)[] } {
  const s: LedgerScope = typeof scope === "string" ? { app: scope } : (scope ?? {});
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (since !== undefined) {
    where.push("started_at >= ?");
    args.push(since);
  }
  if (s.app) {
    where.push("app = ?");
    args.push(s.app);
  }
  for (const space of s.skipCallers ?? []) {
    // substr, not LIKE: `_` in a space name is a LIKE wildcard.
    const prefix = `${space}/`;
    where.push("NOT (origin = 'peer' AND substr(app, 1, ?) = ?)");
    args.push(prefix.length, prefix);
  }
  if (s.skipApps?.length) {
    where.push(`app NOT IN (${s.skipApps.map(() => "?").join(", ")})`);
    args.push(...s.skipApps);
  }
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
}

export type LedgerHistory = { firstAt?: number; totals: UsageTotals; days: (UsageTotals & { day: string })[] };

export class ModelStore {
  readonly db: Database;
  private readonly retentionMs: number;
  /** Bumped on every write through this store; `PRAGMA data_version` covers the other connections'. */
  private writes = 0;
  private historyCache: { version: string; byScope: Map<string, LedgerHistory> } = { version: "", byScope: new Map() };

  constructor(path: string, opts: { retentionDays?: number } = {}) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    // Several stores share space.db: wait for another connection's write instead of failing at once.
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
    for (const { table, column, ddl } of ADDED_COLUMNS) {
      const cols = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
      if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
    const days = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.retentionMs = days > 0 ? days * 86400_000 : 0;
  }

  close(): void {
    this.db.close();
  }

  add(c: ModelCallInput): ModelCall {
    const r = this.db
      .query(
        `INSERT INTO model_calls (app, tag, model, runtime, machine, mode, model_source, backend, origin, status, error, started_at, duration_ms, prompt_chars, output_chars,
                                  input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_usd, fallback_from, tries, trace, price_basis)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.app,
        c.tag,
        c.model,
        c.runtime ?? null,
        c.machine ?? null,
        c.mode ?? null,
        c.modelSource ?? null,
        c.backend,
        c.origin,
        c.status,
        c.error ?? null,
        c.startedAt,
        c.durationMs,
        c.promptChars,
        c.outputChars ?? null,
        c.usage?.inputTokens ?? null,
        c.usage?.cacheWriteTokens ?? null,
        c.usage?.cacheReadTokens ?? null,
        c.usage?.outputTokens ?? null,
        c.costUsd ?? null,
        c.fallbackFrom ?? null,
        c.tries ?? null,
        c.trace ? JSON.stringify(c.trace) : null,
        c.priceBasis?.length ? JSON.stringify(c.priceBasis) : null,
      );
    if (this.retentionMs) this.db.query("DELETE FROM model_calls WHERE started_at < ?").run(c.startedAt - this.retentionMs);
    this.writes++;
    return { ...c, id: Number(r.lastInsertRowid), costUsd: this.get(Number(r.lastInsertRowid))?.costUsd };
  }

  /**
   * Cost the gateway's rows again at today's prices (docs/model-gateway.md#prices): every row with
   * answers kept. A row whose answers lost their provider is left as it is. Returns the rows changed.
   */
  reprice(priceOf: (served: string) => Price | undefined | null): number {
    const rows = this.db.query<{ id: number; cost_usd: number | null; price_basis: string }, []>("SELECT id, cost_usd, price_basis FROM model_calls WHERE price_basis IS NOT NULL").all();
    const update = this.db.query("UPDATE model_calls SET cost_usd = ? WHERE id = ?");
    let changed = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        let basis: PriceBasis;
        try {
          basis = JSON.parse(r.price_basis) as PriceBasis;
        } catch {
          continue;
        }
        if (!Array.isArray(basis)) continue;
        const next = repriceBasis(basis, priceOf);
        if (next === "keep") continue;
        const cost = next.costUsd ?? null;
        if (cost === r.cost_usd || (cost !== null && r.cost_usd !== null && Math.abs(cost - r.cost_usd) < 1e-12)) continue;
        update.run(cost, r.id);
        changed++;
      }
    })();
    if (changed) this.writes++;
    return changed;
  }

  /** Insert imported rows in one transaction, skipping those already present (same app, start, tag, duration). */
  addImported(rows: ModelCallInput[]): { imported: number; skipped: number } {
    const exists = this.db.query<{ n: number }, [string, number, string, number]>(
      "SELECT 1 AS n FROM model_calls WHERE app = ? AND started_at = ? AND tag = ? AND duration_ms = ? AND origin = 'import' LIMIT 1",
    );
    const insert = this.db.query(
      `INSERT INTO model_calls (app, tag, model, backend, origin, status, error, started_at, duration_ms, prompt_chars, output_chars,
                                input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_usd)
       VALUES (?, ?, ?, ?, 'import', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const run = this.db.transaction((list: ModelCallInput[]) => {
      let imported = 0;
      let skipped = 0;
      for (const c of list) {
        if (exists.get(c.app, c.startedAt, c.tag, c.durationMs)) {
          skipped++;
          continue;
        }
        insert.run(
          c.app,
          c.tag,
          c.model,
          c.backend,
          c.status,
          c.error ?? null,
          c.startedAt,
          c.durationMs,
          c.promptChars,
          c.outputChars ?? null,
          c.usage?.inputTokens ?? null,
          c.usage?.cacheWriteTokens ?? null,
          c.usage?.cacheReadTokens ?? null,
          c.usage?.outputTokens ?? null,
          c.costUsd ?? null,
        );
        imported++;
      }
      return { imported, skipped };
    });
    try {
      return run(rows);
    } finally {
      this.writes++;
    }
  }

  /** Start of the earliest row, or undefined when the ledger is empty. */
  firstAt(scope?: LedgerScope): number | undefined {
    const { sql: where, args } = scopeWhere(undefined, scope);
    return this.db.query<{ t: number | null }, (string | number)[]>(`SELECT MIN(started_at) AS t FROM model_calls ${where}`).get(...args)?.t ?? undefined;
  }

  get(id: number): ModelCall | undefined {
    const row = this.db.query<Row, [number]>(`SELECT *, ${modelCostSql()} AS effective_cost_usd FROM model_calls WHERE id = ?`).get(id);
    return row ? rowToCall(row) : undefined;
  }

  /** Several calls by id in one query (a chat thread's assistant turns); unknown ids are absent. */
  getMany(ids: readonly number[]): Map<number, ModelCall> {
    const out = new Map<number, ModelCall>();
    const unique = [...new Set(ids)];
    // SQLite's default limit on bound parameters is far above a thread's length, but stay under it anyway.
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = this.db.query<Row, number[]>(`SELECT *, ${modelCostSql()} AS effective_cost_usd FROM model_calls WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk);
      for (const row of rows) {
        const call = rowToCall(row);
        out.set(call.id, call);
      }
    }
    return out;
  }

  list(opts: LedgerScope & { tag?: string; since?: number; limit?: number } = {}): ModelCall[] {
    const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 50), 500));
    const { sql: where, args } = scopeWhere(opts.since, opts);
    const clauses = where ? [where] : [];
    if (opts.tag) {
      clauses.push(where ? "AND tag = ?" : "WHERE tag = ?");
      args.push(opts.tag);
    }
    const sql = `SELECT *, ${modelCostSql()} AS effective_cost_usd FROM model_calls ${clauses.join(" ")} ORDER BY started_at DESC, id DESC LIMIT ?`;
    return this.db.query<Row, (string | number)[]>(sql).all(...args, limit).map(rowToCall);
  }

  totals(since: number, scope?: string | LedgerScope): UsageTotals {
    const { sql: where, args } = scopeWhere(since, scope);
    return totalsOf(this.db.query<TotalsRow, (string | number)[]>(`SELECT ${totalsSql()} FROM model_calls ${where}`).get(...args));
  }

  /** Sums grouped by one or more columns, largest first by tokens. */
  groupBy<K extends readonly ("app" | "tag" | "model" | "runtime" | "machine" | "backend" | "origin")[]>(keys: K, since: number, scope?: string | LedgerScope): GroupTotals<Record<K[number], string>>[] {
    const cols = keys.join(", ");
    const { sql: where, args } = scopeWhere(since, scope);
    const sql = `SELECT ${cols}, ${totalsSql()} FROM model_calls ${where} GROUP BY ${cols}
                 ORDER BY (COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(cache_write_tokens), 0) + COALESCE(SUM(cache_read_tokens), 0) + COALESCE(SUM(output_tokens), 0)) DESC, calls DESC`;
    const rows = this.db.query<TotalsRow & Record<string, string | number>, (string | number)[]>(sql).all(...args);
    return rows.map((r) => {
      const out = { ...totalsOf(r) } as Record<string, string | number>;
      // Rows from before runtimes were named have none; the panel shows them under the empty group.
      for (const k of keys) out[k] = r[k] === null || r[k] === undefined ? "" : String(r[k]);
      return out as GroupTotals<Record<K[number], string>>;
    });
  }

  /** Per-day sums (UTC days) since a point in time, oldest first. */
  days(since: number, scope?: LedgerScope): (UsageTotals & { day: string })[] {
    const { sql: where, args } = scopeWhere(since, scope);
    return this.db
      .query<TotalsRow & { day: string }, (string | number)[]>(
        `SELECT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch') AS day, ${totalsSql()} FROM model_calls ${where} GROUP BY day ORDER BY day`,
      )
      .all(...args)
      .map((r) => ({ day: r.day, ...totalsOf(r) }));
  }

  /**
   * The whole-ledger reads of a usage report: the first call and the per-day sums over
   * `skipCallers`/`skipApps` only, the all-time totals within the full scope. They scan
   * every row, and the panel polls the report, so the answer is kept until the ledger
   * changes: a write through this store, or any commit by another connection to the
   * database file (`PRAGMA data_version`, e.g. a peer rename's UPDATE).
   */
  history(scope: LedgerScope = {}): LedgerHistory {
    const version = `${this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version}:${this.writes}`;
    if (this.historyCache.version !== version) this.historyCache = { version, byScope: new Map() };
    const key = JSON.stringify([scope.app ?? "", scope.skipCallers ?? [], scope.skipApps ?? []]);
    const hit = this.historyCache.byScope.get(key);
    if (hit) return hit;
    const all: LedgerScope = { skipCallers: scope.skipCallers, skipApps: scope.skipApps };
    const value: LedgerHistory = { firstAt: this.firstAt(all), totals: this.totals(0, scope), days: this.days(0, all) };
    if (this.historyCache.byScope.size >= 32) this.historyCache.byScope.clear();
    this.historyCache.byScope.set(key, value);
    return value;
  }

  /**
   * What the calls in `[since, until)` spent, for a budget (budgets.ts): all four token kinds and the
   * cost as the usage window counts them, for one app or, without one, every app. Imported history is
   * not spending of that day and is left out.
   */
  spent(since: number, until: number, app?: string): { tokens: number; costUsd: number; calls: number } {
    const r = this.db
      .query<TotalsRow, (string | number)[]>(`SELECT ${totalsSql()} FROM model_calls WHERE started_at >= ? AND started_at < ? AND origin != 'import'${app !== undefined ? " AND app = ?" : ""}`)
      .get(...[since, until, ...(app !== undefined ? [app] : [])]);
    const t = totalsOf(r);
    return { tokens: t.tokens, costUsd: t.costUsd, calls: t.calls };
  }

  /**
   * The failures of the last `days` that a runtime's account or plan caused (credit, quota, rate),
   * newest first, as the rows and their traces recorded them: each failed try of a trace, or the
   * row's own error when it ran one try. RuntimeHealth seeds each cell's last limit from them at boot.
   */
  limitFailures(since: number, limit = 2000): { machine: string; runtime: string; at: number; error: string }[] {
    const rows = this.db
      .query<{ machine: string | null; runtime: string | null; status: string; error: string | null; started_at: number; trace: string | null }, [number, number]>(
        "SELECT machine, runtime, status, error, started_at, trace FROM model_calls WHERE started_at >= ? AND origin != 'import' AND (status = 'error' OR trace IS NOT NULL) ORDER BY started_at DESC, id DESC LIMIT ?",
      )
      .all(since, limit);
    const out: { machine: string; runtime: string; at: number; error: string }[] = [];
    for (const r of rows) {
      const trace = r.trace ? traceOf(r.trace).trace : undefined;
      if (trace) {
        for (const t of trace.tries) if (!t.ok && t.runtime && t.error && (t.kind === "credit" || t.kind === "quota" || t.kind === "rate")) out.push({ machine: t.machine ?? "", runtime: t.runtime, at: r.started_at, error: t.error });
      } else if (r.status === "error" && r.runtime && r.error) out.push({ machine: r.machine ?? "", runtime: r.runtime, at: r.started_at, error: r.error });
    }
    return out;
  }

  /** Tags an app's calls used since a point in time, for the panel's per-tag model rows. */
  tags(app: string, since: number): string[] {
    return this.db.query<{ tag: string }, [string, number]>("SELECT DISTINCT tag FROM model_calls WHERE app = ? AND started_at >= ? ORDER BY tag").all(app, since).map((r) => r.tag);
  }

  /** The newest successful call per machine and runtime ("" = this machine), for the status table. */
  lastOk(): Map<string, number> {
    const rows = this.db.query<{ machine: string | null; runtime: string | null; t: number }, []>("SELECT machine, runtime, MAX(started_at) AS t FROM model_calls WHERE status = 'ok' AND runtime IS NOT NULL AND origin != 'import' GROUP BY machine, runtime").all();
    return new Map(rows.map((r) => [`${r.machine ?? ""}|${r.runtime}`, r.t]));
  }
}

function totalsOf(r: TotalsRow | null | undefined): UsageTotals {
  const inputTokens = r?.input_tokens ?? 0;
  const cacheWriteTokens = r?.cache_write_tokens ?? 0;
  const cacheReadTokens = r?.cache_read_tokens ?? 0;
  const outputTokens = r?.output_tokens ?? 0;
  return {
    calls: r?.calls ?? 0,
    errors: r?.errors ?? 0,
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    outputTokens,
    tokens: inputTokens + cacheWriteTokens + cacheReadTokens + outputTokens,
    costUsd: r?.cost_usd ?? 0,
    unpriced: r?.unpriced ?? 0,
    durationMs: r?.duration_ms ?? 0,
  };
}

function rowToCall(r: Row): ModelCall {
  const usage: Usage | undefined =
    r.input_tokens === null && r.output_tokens === null
      ? undefined
      : { inputTokens: r.input_tokens ?? 0, cacheWriteTokens: r.cache_write_tokens ?? 0, cacheReadTokens: r.cache_read_tokens ?? 0, outputTokens: r.output_tokens ?? 0 };
  return {
    id: r.id,
    app: r.app,
    tag: r.tag,
    model: r.model,
    runtime: r.runtime ?? undefined,
    ...(r.machine ? { machine: r.machine } : {}),
    ...(r.mode ? { mode: r.mode } : {}),
    ...(r.model_source ? { modelSource: r.model_source } : {}),
    backend: r.backend,
    origin: r.origin as Origin,
    status: r.status as CallStatus,
    error: r.error ?? undefined,
    startedAt: r.started_at,
    durationMs: r.duration_ms,
    promptChars: r.prompt_chars,
    outputChars: r.output_chars ?? undefined,
    usage,
    costUsd: r.effective_cost_usd ?? undefined,
    ...(r.fallback_from ? { fallbackFrom: r.fallback_from } : {}),
    ...(r.tries !== null && r.tries !== undefined ? { tries: r.tries } : {}),
    ...(r.trace ? traceOf(r.trace) : {}),
  };
}

/** The stored trace, or nothing when it does not read back (a row is never lost to it). */
function traceOf(text: string): { trace?: CallTrace } {
  try {
    const t = JSON.parse(text) as CallTrace;
    return t && typeof t === "object" && Array.isArray(t.tries) ? { trace: t } : {};
  } catch {
    return {};
  }
}
