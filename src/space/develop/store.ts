import type { Database } from "bun:sqlite";
import { type Decoder, decode, lenient, nullable, number, object, oneOf, optional, string } from "../decode.ts";
import type { Totals } from "../runtimes/claude-figures.ts";
import { addMissingColumns } from "../sqlite.ts";

/**
 * The Develop page's records (docs/develop.md#data) in the Space's database: the directories the
 * owner added as projects, and the sessions worked in them. A session's directory (`cwd`) is fixed
 * when it is made, since the runtimes key a conversation by its directory; `sid` is the runtime's
 * session once the first turn reported one. Instants are unix milliseconds (docs/time.md).
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS develop_projects (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  path       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  pinned     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS develop_sessions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id     INTEGER NOT NULL,
  cwd            TEXT NOT NULL,
  worktree_id    INTEGER,
  sid            TEXT,
  title          TEXT NOT NULL DEFAULT '',
  runtime        TEXT,
  model          TEXT,
  permission     TEXT NOT NULL DEFAULT 'ask',
  effort         TEXT,
  state          TEXT NOT NULL DEFAULT 'idle',
  run_id         TEXT,
  pinned         INTEGER NOT NULL DEFAULT 0,
  archived       INTEGER NOT NULL DEFAULT 0,
  unread         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS develop_sessions_project ON develop_sessions(project_id, last_active_at DESC);
CREATE INDEX IF NOT EXISTS develop_sessions_sid ON develop_sessions(sid);
CREATE INDEX IF NOT EXISTS develop_sessions_run ON develop_sessions(run_id);
`;

/** What the Developer may do without asking: the chat route's permission modes in the page's words. */
export const PERMISSIONS = ["ask", "edit", "plan", "full"] as const;
export type Permission = (typeof PERMISSIONS)[number];
/** The chat route's permission mode for a session's permission (docs/develop.md#the-agent). */
export const PERMISSION_MODE: Record<Permission, string | undefined> = { ask: undefined, edit: "acceptEdits", plan: "plan", full: "bypassPermissions" };

/**
 * How a session's last turn ended, kept on the row (the run registry keeps only its newest rows):
 * `idle` (none yet, or stopped), `done`, `failed`. A running turn is read from the runs, not stored.
 */
export const ENDED_STATES = ["idle", "done", "failed"] as const;
export type EndedState = (typeof ENDED_STATES)[number];

export type Project = { id: number; path: string; name: string; createdAt: number; pinned: boolean };

export type DevelopSession = {
  id: number;
  projectId: number;
  /** The directory the session works in: the project's checkout, or a worktree of it. */
  cwd: string;
  /** The worktree made for the session (worktrees service), or null for the checkout. */
  worktreeId: number | null;
  /** The runtime's session, once the first turn reported it. */
  sid: string | null;
  title: string;
  runtime: string | null;
  /** `runtime/tier` or `runtime/model` the next turn asks for; null: the agent's default. */
  model: string | null;
  permission: Permission;
  effort: string | null;
  state: EndedState;
  /** The session's newest run (a turn of the person's, or one the agent started by itself). */
  runId: string | null;
  pinned: boolean;
  archived: boolean;
  unread: boolean;
  createdAt: number;
  lastActiveAt: number;
  /** A session made as a copy of another (fork from here): the conversation its first turn forks; null once it has its own. */
  forkSid: string | null;
};

type ProjectRow = { id: number; path: string; name: string; created_at: number; pinned: number };
type SessionRow = {
  id: number; project_id: number; cwd: string; worktree_id: number | null; sid: string | null; title: string; runtime: string | null; model: string | null;
  permission: string; effort: string | null; state: string; run_id: string | null; pinned: number; archived: number; unread: number; created_at: number; last_active_at: number;
  fork_sid?: string | null;
};

const project = (r: ProjectRow): Project => ({ id: r.id, path: r.path, name: r.name, createdAt: r.created_at, pinned: !!r.pinned });
const session = (r: SessionRow): DevelopSession => ({
  id: r.id,
  projectId: r.project_id,
  cwd: r.cwd,
  worktreeId: r.worktree_id,
  sid: r.sid,
  title: r.title,
  runtime: r.runtime,
  model: r.model,
  permission: (PERMISSIONS as readonly string[]).includes(r.permission) ? (r.permission as Permission) : "ask",
  effort: r.effort,
  state: (ENDED_STATES as readonly string[]).includes(r.state) ? (r.state as EndedState) : "idle",
  runId: r.run_id,
  pinned: !!r.pinned,
  archived: !!r.archived,
  unread: !!r.unread,
  createdAt: r.created_at,
  lastActiveAt: r.last_active_at,
  forkSid: r.fork_sid ?? null,
});

/** The fields of a session a write may change (store-level: the service checks them first). */
export type SessionPatch = Partial<Pick<DevelopSession, "title" | "pinned" | "archived" | "unread" | "model" | "permission" | "effort" | "sid" | "runtime" | "state" | "runId" | "lastActiveAt" | "forkSid">>;

const COLUMN: Record<keyof SessionPatch, string> = {
  title: "title", pinned: "pinned", archived: "archived", unread: "unread", model: "model", permission: "permission", effort: "effort", sid: "sid", runtime: "runtime", state: "state", runId: "run_id", lastActiveAt: "last_active_at", forkSid: "fork_sid",
};

export class DevelopStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
    // Fork from here (docs/develop.md#transcript): a column added after the first version.
    addMissingColumns(db, "develop_sessions", { fork_sid: "TEXT" });
    migrateStatus(db);
  }

  projects(): Project[] {
    return this.db.query<ProjectRow, []>("SELECT * FROM develop_projects ORDER BY pinned DESC, name COLLATE NOCASE, id").all().map(project);
  }

  project(id: number): Project | undefined {
    const r = this.db.query<ProjectRow, [number]>("SELECT * FROM develop_projects WHERE id = ?").get(id);
    return r ? project(r) : undefined;
  }

  projectAt(path: string): Project | undefined {
    const r = this.db.query<ProjectRow, [string]>("SELECT * FROM develop_projects WHERE path = ?").get(path);
    return r ? project(r) : undefined;
  }

  addProject(path: string, name: string): Project {
    const r = this.db.query<ProjectRow, [string, string, number]>("INSERT INTO develop_projects (path, name, created_at) VALUES (?, ?, ?) RETURNING *").get(path, name, this.now());
    return project(r!);
  }

  updateProject(id: number, patch: { name?: string; pinned?: boolean }): Project | undefined {
    if (patch.name !== undefined) this.db.query("UPDATE develop_projects SET name = ? WHERE id = ?").run(patch.name, id);
    if (patch.pinned !== undefined) this.db.query("UPDATE develop_projects SET pinned = ? WHERE id = ?").run(patch.pinned ? 1 : 0, id);
    return this.project(id);
  }

  /** Forget a project and its sessions' rows; nothing on disk is touched. */
  removeProject(id: number): { sessions: number } {
    const tx = this.db.transaction(() => {
      const n = this.db.query("DELETE FROM develop_sessions WHERE project_id = ?").run(id).changes;
      this.db.query("DELETE FROM develop_projects WHERE id = ?").run(id);
      return n;
    });
    return { sessions: tx() };
  }

  /** Sessions newest first: of one project, and archived ones only when asked. */
  sessions(filter: { projectId?: number; archived?: boolean } = {}): DevelopSession[] {
    const where: string[] = [];
    const args: (number | string)[] = [];
    if (filter.projectId !== undefined) {
      where.push("project_id = ?");
      args.push(filter.projectId);
    }
    if (filter.archived !== undefined) {
      where.push("archived = ?");
      args.push(filter.archived ? 1 : 0);
    }
    return this.db.query<SessionRow, (number | string)[]>(`SELECT * FROM develop_sessions${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY last_active_at DESC, id DESC`).all(...args).map(session);
  }

  session(id: number): DevelopSession | undefined {
    const r = this.db.query<SessionRow, [number]>("SELECT * FROM develop_sessions WHERE id = ?").get(id);
    return r ? session(r) : undefined;
  }

  /** The session a run belongs to: by the run's id, else by the runtime session it ran on. */
  sessionOfRun(runId: string, sid: string | null): DevelopSession | undefined {
    const r = this.db.query<SessionRow, [string]>("SELECT * FROM develop_sessions WHERE run_id = ?").get(runId)
      ?? (sid ? this.db.query<SessionRow, [string]>("SELECT * FROM develop_sessions WHERE sid = ? ORDER BY id DESC").get(sid) : null);
    return r ? session(r) : undefined;
  }

  /** Every runtime session a Develop session continues (for the chat sessions' retention). */
  sids(): string[] {
    return this.db.query<{ sid: string }, []>("SELECT sid FROM develop_sessions WHERE sid IS NOT NULL UNION SELECT fork_sid FROM develop_sessions WHERE fork_sid IS NOT NULL").all().map((r) => r.sid);
  }

  addSession(s: { projectId: number; cwd: string; worktreeId: number | null; title: string; model: string | null; permission: Permission; effort: string | null; runtime?: string | null; forkSid?: string | null }): DevelopSession {
    const now = this.now();
    const r = this.db
      .query<SessionRow, [number, string, number | null, string, string | null, string, string | null, number, number, string | null, string | null]>("INSERT INTO develop_sessions (project_id, cwd, worktree_id, title, model, permission, effort, created_at, last_active_at, runtime, fork_sid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
      .get(s.projectId, s.cwd, s.worktreeId, s.title, s.model, s.permission, s.effort, now, now, s.runtime ?? null, s.forkSid ?? null);
    return session(r!);
  }

  updateSession(id: number, patch: SessionPatch): DevelopSession | undefined {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(patch) as [keyof SessionPatch, SessionPatch[keyof SessionPatch]][]) {
      if (value === undefined) continue;
      sets.push(`${COLUMN[key]} = ?`);
      args.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
    }
    if (sets.length) this.db.query(`UPDATE develop_sessions SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
    return this.session(id);
  }

  removeSession(id: number): boolean {
    return this.db.query("DELETE FROM develop_sessions WHERE id = ?").run(id).changes > 0;
  }
}

// ------------------------------------------------------------------ usage and status (docs/develop.md#usage-and-status)

/**
 * A session's running totals over its turns: the four token kinds, the cost (reported, else priced;
 * `unpriced` counts the turns with neither, `estimated` those priced at list prices), the context after the last turn and its window, and the
 * last turn on its own. What the composer's ring and the transcript's footer read.
 */
export type SessionUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
  unpriced: number;
  estimated?: number;
  turns: number;
  contextTokens: number | null;
  contextWindow: number | null;
  model: string | null;
  lastTurn: { tokens: number; costUsd: number | null; durationMs: number; model: string | null } | null;
};

/**
 * Why the session cannot go on now, as the conversation shows it: the Space's budget refused its
 * turn (`budget`), or a runtime's limit refused or cut off its last turn (`limit`); `resetsAt` (unix
 * ms) when known. Cleared when a turn starts.
 */
export type SessionNotice = { kind: "budget" | "limit"; message: string; resetsAt: number | null; at: number };

/** Who wrote the title: the first message's line (`auto`, a model title still to come), a model, the first line kept (`kept`), the person. */
export type TitleBy = "auto" | "model" | "kept" | "person";

/** The page's setting for notifications: every end too, only when a session needs the person, none. */
export const NOTIFY_SETTINGS = ["all", "needs-you", "off"] as const;
export type NotifySetting = (typeof NOTIFY_SETTINGS)[number];

const STATUS_COLUMNS: [string, string][] = [
  ["status", "TEXT NOT NULL DEFAULT 'idle'"],
  ["usage", "TEXT"],
  ["notice", "TEXT"],
  ["totals", "TEXT"],
  ["title_by", "TEXT NOT NULL DEFAULT 'auto'"],
];

function migrateStatus(db: Database): void {
  addMissingColumns(db, "develop_sessions", Object.fromEntries(STATUS_COLUMNS));
  db.exec("CREATE TABLE IF NOT EXISTS develop_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
}

const usageDecoder: Decoder<SessionUsage> = object({
  inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, costUsd: nullable(number), unpriced: number, estimated: optional(number), turns: number,
  contextTokens: nullable(number), contextWindow: nullable(number), model: nullable(string),
  lastTurn: nullable(object({ tokens: number, costUsd: nullable(number), durationMs: number, model: nullable(string) })),
});
const totalsDecoder: Decoder<Totals> = object({ costUsd: number, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number });
const noticeDecoder: Decoder<SessionNotice> = object({ kind: oneOf(["budget", "limit"] as const), message: string, resetsAt: nullable(number), at: number });

const read = <T>(json: string | null, d: Decoder<T>, what: string): T | null => {
  if (!json) return null;
  try {
    return decode(json, lenient(d), what) ?? null;
  } catch {
    return null;
  }
};

export const EMPTY_USAGE: SessionUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, unpriced: 0, turns: 0, contextTokens: null, contextWindow: null, model: null, lastTurn: null };

export type StatusRow = { status: string; usage: SessionUsage | null; notice: SessionNotice | null; titleBy: TitleBy };

/** The usage and status columns of the sessions, beside the store's own (status.ts reads and writes them). */
export class DevelopStatusStore {
  constructor(private readonly db: Database) {
    migrateStatus(db);
  }

  of(id: number): StatusRow | undefined {
    const r = this.db.query<{ status: string; usage: string | null; notice: string | null; title_by: string }, [number]>("SELECT status, usage, notice, title_by FROM develop_sessions WHERE id = ?").get(id);
    if (!r) return undefined;
    const titleBy = (["auto", "model", "kept", "person"] as const).find((t) => t === r.title_by) ?? "auto";
    return { status: r.status, usage: read(r.usage, usageDecoder, "develop session usage"), notice: read(r.notice, noticeDecoder, "develop session notice"), titleBy };
  }

  setStatus(id: number, status: string): boolean {
    return this.db.query("UPDATE develop_sessions SET status = ? WHERE id = ? AND status != ?").run(status, id, status).changes > 0;
  }

  setUsage(id: number, usage: SessionUsage): void {
    this.db.query("UPDATE develop_sessions SET usage = ? WHERE id = ?").run(JSON.stringify(usage), id);
  }

  /** What the session's conversation had spent as its runtime last said it (runtimes/claude-figures.ts); a rewound one goes on from these too. */
  totals(id: number): Totals | undefined {
    return read(this.db.query<{ totals: string | null }, [number]>("SELECT totals FROM develop_sessions WHERE id = ?").get(id)?.totals ?? null, totalsDecoder, "develop session totals") ?? undefined;
  }

  setTotals(id: number, totals: Totals | null): void {
    this.db.query("UPDATE develop_sessions SET totals = ? WHERE id = ?").run(totals ? JSON.stringify(totals) : null, id);
  }

  setNotice(id: number, notice: SessionNotice | null): void {
    this.db.query("UPDATE develop_sessions SET notice = ? WHERE id = ?").run(notice ? JSON.stringify(notice) : null, id);
  }

  setTitleBy(id: number, by: TitleBy): void {
    this.db.query("UPDATE develop_sessions SET title_by = ? WHERE id = ?").run(by, id);
  }

  /** A model's title, only while the title is still the first message's line (`kept`): never over the person's. */
  writeModelTitle(id: number, title: string): boolean {
    return this.db.query("UPDATE develop_sessions SET title = ?, title_by = 'model' WHERE id = ? AND title_by = 'kept'").run(title, id).changes > 0;
  }

  /** How many sessions not archived show each status. */
  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.db.query<{ status: string; n: number }, []>("SELECT status, COUNT(*) AS n FROM develop_sessions WHERE archived = 0 GROUP BY status").all()) out[r.status] = r.n;
    return out;
  }

  /** Sessions whose title holds every word (case ignored), newest first. */
  byTitle(words: string[], limit: number): number[] {
    const where = words.map(() => "title LIKE ? ESCAPE '\\'").join(" AND ");
    const args = words.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    return this.db.query<{ id: number }, (string | number)[]>(`SELECT id FROM develop_sessions WHERE ${where || "1"} ORDER BY last_active_at DESC LIMIT ?`).all(...args, limit).map((r) => r.id);
  }

  setting(key: string): string | undefined {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM develop_settings WHERE key = ?").get(key)?.value;
  }

  setSetting(key: string, value: string): void {
    this.db.query("INSERT INTO develop_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}
