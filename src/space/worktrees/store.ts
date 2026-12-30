import type { Database } from "bun:sqlite";
import { addMissingColumns } from "../sqlite.ts";

/**
 * The record of the worktrees the platform made (docs/worktrees.md#record): one row per
 * `space worktree add`, kept after the worktree is removed (`removed_at`), so a topic shows what was
 * worked in and a later part (the Changes view, the pull request) has the repository, branch and
 * base to read against.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS worktrees (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  repo          TEXT NOT NULL,
  path          TEXT NOT NULL,
  branch        TEXT NOT NULL,
  base_ref      TEXT NOT NULL,
  base_sha      TEXT NOT NULL,
  topic_id      INTEGER,
  delegation_id INTEGER,
  agent         TEXT,
  created_at    INTEGER NOT NULL,
  removed_at    INTEGER
);
CREATE INDEX IF NOT EXISTS worktrees_topic ON worktrees(topic_id, id);
CREATE INDEX IF NOT EXISTS worktrees_delegation ON worktrees(delegation_id, id);
`;

/** Columns added after the table first shipped, each added once to an older table (later parts append here). */
const ADDED: [column: string, decl: string][] = [
  // The branch's pull request (pr-service.ts, docs/worktrees.md#pull-requests).
  ["pr_number", "INTEGER"],
  ["pr_url", "TEXT"],
  ["pr_state", "TEXT"],
  ["pr_title", "TEXT"],
  ["pr_checks_passing", "INTEGER"],
  ["pr_checks_failing", "INTEGER"],
  ["pr_checks_pending", "INTEGER"],
  ["pr_checked_at", "INTEGER"],
  ["pr_lookup", "TEXT"],
  ["pr_error", "TEXT"],
  // The newest commit of the branch seen in that pull request, and the branch's tip at the last lookup.
  ["pr_held", "TEXT"],
  ["pr_tip", "TEXT"],
];

export type Worktree = {
  id: number;
  /** The repository's main checkout, absolute. */
  repo: string;
  /** The worktree's directory, absolute. */
  path: string;
  branch: string;
  /** What the branch was cut from as the person reads it (`origin/main`, `main`, a tag). */
  baseRef: string;
  /** The commit `baseRef` named when the branch was cut: what a diff is read against. */
  baseSha: string;
  topicId: number | null;
  delegationId: number | null;
  /** The agent whose turn made it (`space/engineer`); null when the person did. */
  agent: string | null;
  createdAt: number;
  removedAt: number | null;
};

type Row = { id: number; repo: string; path: string; branch: string; base_ref: string; base_sha: string; topic_id: number | null; delegation_id: number | null; agent: string | null; created_at: number; removed_at: number | null };

export class WorktreeStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
    addMissingColumns(db, "worktrees", Object.fromEntries(ADDED));
  }

  create(w: Omit<Worktree, "id" | "createdAt" | "removedAt">): Worktree {
    const r = this.db
      .query("INSERT INTO worktrees (repo, path, branch, base_ref, base_sha, topic_id, delegation_id, agent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(w.repo, w.path, w.branch, w.baseRef, w.baseSha, w.topicId, w.delegationId, w.agent, this.now());
    return this.get(Number(r.lastInsertRowid))!;
  }

  get(id: number): Worktree | undefined {
    const row = this.db.query<Row, [number]>("SELECT * FROM worktrees WHERE id = ?").get(id);
    return row ? worktreeOf(row) : undefined;
  }

  /** Newest first; removed ones only with `removed`. */
  list(filter: { topicId?: number; delegationId?: number; repo?: string; removed?: boolean; limit?: number } = {}): Worktree[] {
    const where: string[] = [];
    const vals: (string | number)[] = [];
    if (filter.topicId !== undefined) where.push("topic_id = ?"), vals.push(filter.topicId);
    if (filter.delegationId !== undefined) where.push("delegation_id = ?"), vals.push(filter.delegationId);
    if (filter.repo !== undefined) where.push("repo = ?"), vals.push(filter.repo);
    if (!filter.removed) where.push("removed_at IS NULL");
    const sql = `SELECT * FROM worktrees${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    return this.db.query<Row, (string | number)[]>(sql).all(...vals, filter.limit ?? 500).map(worktreeOf);
  }

  markRemoved(id: number): Worktree | undefined {
    this.db.query("UPDATE worktrees SET removed_at = ? WHERE id = ? AND removed_at IS NULL").run(this.now(), id);
    return this.get(id);
  }
  /** A removed worktree made again (WorktreeService `restore`): no longer removed. */
  markRestored(id: number): Worktree | undefined {
    this.db.query("UPDATE worktrees SET removed_at = NULL WHERE id = ?").run(id);
    return this.get(id);
  }

}

function worktreeOf(r: Row): Worktree {
  return { id: r.id, repo: r.repo, path: r.path, branch: r.branch, baseRef: r.base_ref, baseSha: r.base_sha, topicId: r.topic_id, delegationId: r.delegation_id, agent: r.agent, createdAt: r.created_at, removedAt: r.removed_at };
}
