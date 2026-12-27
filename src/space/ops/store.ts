import type { Database } from "bun:sqlite";
import type { Sample } from "./samples.ts";
import { DEFAULT_OPS_SETTINGS, type OpsSettings, PROBLEM_KINDS, type Problem } from "./types.ts";

/**
 * The problems found, in space.db (docs/ops.md#data). Only what changes is written: a problem when it
 * opens, gets worse or is over. A scan that finds nothing new writes nothing, so the tables stay small
 * however many things are watched. Instants are epoch milliseconds (docs/time.md).
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ops_problems (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id     TEXT NOT NULL,
  kind         TEXT NOT NULL,
  app          TEXT NOT NULL,
  name         TEXT NOT NULL,
  code         TEXT NOT NULL,
  detail       TEXT NOT NULL,
  error        TEXT,
  value        REAL,
  threshold    REAL,
  since        INTEGER,
  opened_at    INTEGER NOT NULL,
  resolved_at  INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ops_problems_open ON ops_problems (check_id) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS ops_problems_resolved ON ops_problems (resolved_at);
-- What the person said about a check: 'ignored' (say nothing more about it), 'sleeps' (this peer may sleep).
CREATE TABLE IF NOT EXISTS ops_marks (
  check_id  TEXT NOT NULL,
  mark      TEXT NOT NULL,
  at        INTEGER NOT NULL,
  PRIMARY KEY (check_id, mark)
);
CREATE TABLE IF NOT EXISTS ops_settings (key TEXT PRIMARY KEY, value REAL NOT NULL);
-- Problems of peers without a notification channel that this machine passed on, until they are over.
CREATE TABLE IF NOT EXISTS ops_relayed (
  peer     TEXT NOT NULL,
  problem  INTEGER NOT NULL,
  title    TEXT NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (peer, problem)
);
`;

const KEEP_MS = 90 * 86_400_000;
const RECENT_MS = 7 * 86_400_000;
const RECENT_MAX = 20;

export type Mark = "ignored" | "sleeps";

type Row = {
  id: number; check_id: string; kind: string; app: string; name: string; code: string; detail: string;
  error: string | null; value: number | null; threshold: number | null; since: number | null; opened_at: number; resolved_at: number | null;
};

const iso = (ms: number) => new Date(ms).toISOString();

export class OpsStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  open(): Problem[] {
    const ignored = this.marked("ignored");
    const rows = this.db.query<Row, []>("SELECT * FROM ops_problems WHERE resolved_at IS NULL ORDER BY opened_at DESC, id DESC").all().map((r) => view(r, ignored));
    return [...rows.filter((p) => !p.ignored), ...rows.filter((p) => p.ignored)];
  }

  recent(now: number): Problem[] {
    const ignored = this.marked("ignored");
    return this.db.query<Row, [number, number]>("SELECT * FROM ops_problems WHERE resolved_at >= ? ORDER BY resolved_at DESC, id DESC LIMIT ?").all(now - RECENT_MS, RECENT_MAX).map((r) => view(r, ignored));
  }

  add(s: Sample, now: number): Problem {
    const row = this.db
      .query<Row, (string | number | null)[]>("INSERT INTO ops_problems (check_id, kind, app, name, code, detail, error, value, threshold, since, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
      .get(s.check, s.kind, s.app, s.name, ...changing(s), now)!;
    return view(row, this.marked("ignored"));
  }

  /** What the check says now, on its open problem; nothing is written when nothing changed. */
  update(p: Problem, s: Sample): void {
    if (p.name === s.name && p.code === s.code && p.detail === s.detail && p.error === s.error) return;
    this.db.query("UPDATE ops_problems SET name = ?, code = ?, detail = ?, error = ?, value = ?, threshold = ?, since = ? WHERE id = ?").run(s.name, ...changing(s), p.id);
  }

  resolve(id: number, now: number): void {
    this.db.query("UPDATE ops_problems SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL").run(now, id);
  }

  marked(mark: Mark): Set<string> {
    return new Set(this.db.query<{ check_id: string }, [string]>("SELECT check_id FROM ops_marks WHERE mark = ?").all(mark).map((r) => r.check_id));
  }

  mark(check: string, mark: Mark, on: boolean, now: number): void {
    if (on) this.db.query("INSERT OR IGNORE INTO ops_marks (check_id, mark, at) VALUES (?, ?, ?)").run(check, mark, now);
    else this.db.query("DELETE FROM ops_marks WHERE check_id = ? AND mark = ?").run(check, mark);
  }

  settings(): OpsSettings {
    const v = new Map(this.db.query<{ key: string; value: number }, []>("SELECT key, value FROM ops_settings").all().map((r) => [r.key, r.value]));
    const d = DEFAULT_OPS_SETTINGS;
    return {
      notify: (v.get("notify") ?? Number(d.notify)) !== 0,
      diskPercent: v.get("diskPercent") ?? d.diskPercent,
      memoryPercent: v.get("memoryPercent") ?? d.memoryPercent,
      cpuPercent: v.get("cpuPercent") ?? d.cpuPercent,
    };
  }

  saveSettings(patch: Partial<OpsSettings>): void {
    const set = this.db.query("INSERT INTO ops_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    for (const [key, value] of Object.entries(patch)) if (value !== undefined) set.run(key, Number(value));
  }

  relayed(peer: string): Map<number, string> {
    return new Map(this.db.query<{ problem: number; title: string }, [string]>("SELECT problem, title FROM ops_relayed WHERE peer = ?").all(peer).map((r) => [r.problem, r.title]));
  }

  relay(peer: string, p: Problem, title: string, now: number): void {
    this.db.query("INSERT OR IGNORE INTO ops_relayed (peer, problem, title, at) VALUES (?, ?, ?, ?)").run(peer, p.id, title, now);
  }

  unrelay(peer: string, problem: number): void {
    this.db.query("DELETE FROM ops_relayed WHERE peer = ? AND problem = ?").run(peer, problem);
  }

  prune(now: number): void {
    this.db.query("DELETE FROM ops_problems WHERE resolved_at < ?").run(now - KEEP_MS);
  }
}

/** The columns that follow the check while its problem is open, in the statements' order. */
const changing = (s: Sample) => [s.code, s.detail, s.error ?? null, s.value ?? null, s.threshold ?? null, s.at ? Date.parse(s.at) : null] as const;

function view(r: Row, ignored: ReadonlySet<string>): Problem {
  return {
    id: r.id,
    check: r.check_id,
    kind: PROBLEM_KINDS.find((k) => k === r.kind) ?? "task",
    app: r.app,
    name: r.name,
    code: r.code,
    detail: r.detail,
    ...(r.error !== null ? { error: r.error } : {}),
    ...(r.value !== null ? { value: r.value } : {}),
    ...(r.threshold !== null ? { threshold: r.threshold } : {}),
    ...(r.since !== null ? { at: iso(r.since) } : {}),
    openedAt: iso(r.opened_at),
    ...(r.resolved_at !== null ? { resolvedAt: iso(r.resolved_at) } : {}),
    ...(ignored.has(r.check_id) ? { ignored: true } : {}),
  };
}
