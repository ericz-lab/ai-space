import type { Database } from "bun:sqlite";
import type { DiffSide } from "../worktrees/diff.ts";
import type { Scope } from "./changes.ts";

/**
 * The person's comments on a Develop session's diff (docs/develop.md#changes): drafts on a line or a
 * range of lines, in the scope they were written in, kept until they are sent together as one
 * message to the session (the page sends it: a steer while a turn runs, the next turn otherwise),
 * then kept as sent. Editing a sent one makes it a draft again. Each keeps the hunk's text as it was,
 * as the worktrees' comments do (worktrees/comments.ts), so the message still says what was meant
 * after the lines moved.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS develop_comments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER NOT NULL,
  scope       TEXT NOT NULL,
  turn        INTEGER,
  path        TEXT NOT NULL,
  old_path    TEXT,
  side        TEXT NOT NULL,
  start_line  INTEGER NOT NULL,
  end_line    INTEGER NOT NULL,
  body        TEXT NOT NULL,
  hunk        TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'draft',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  sent_at     INTEGER
);
CREATE INDEX IF NOT EXISTS develop_comments_session ON develop_comments(session_id, id);
CREATE TRIGGER IF NOT EXISTS develop_comments_gone AFTER DELETE ON develop_sessions BEGIN DELETE FROM develop_comments WHERE session_id = OLD.id; END;
`;

export type DevelopComment = {
  id: number;
  sessionId: number;
  scope: Scope;
  turn: number | null;
  path: string;
  oldPath: string | null;
  side: DiffSide;
  startLine: number;
  endLine: number;
  body: string;
  hunk: string;
  state: "draft" | "sent";
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
};

/** As the routes answer it: instants as ISO strings. */
export type DevelopCommentView = Omit<DevelopComment, "createdAt" | "updatedAt" | "sentAt"> & { createdAt: string; updatedAt: string; sentAt: string | null };

type Row = { id: number; session_id: number; scope: string; turn: number | null; path: string; old_path: string | null; side: string; start_line: number; end_line: number; body: string; hunk: string; state: string; created_at: number; updated_at: number; sent_at: number | null };

const scopeOf = (s: string): Scope => (s === "base" ? "base" : s === "turn" ? "turn" : "uncommitted");

function commentOf(r: Row): DevelopComment {
  return { id: r.id, sessionId: r.session_id, scope: scopeOf(r.scope), turn: r.turn, path: r.path, oldPath: r.old_path, side: r.side === "old" ? "old" : "new", startLine: r.start_line, endLine: r.end_line, body: r.body, hunk: r.hunk, state: r.state === "sent" ? "sent" : "draft", createdAt: r.created_at, updatedAt: r.updated_at, sentAt: r.sent_at };
}

export const commentView = (c: DevelopComment): DevelopCommentView => ({ ...c, createdAt: new Date(c.createdAt).toISOString(), updatedAt: new Date(c.updatedAt).toISOString(), sentAt: c.sentAt === null ? null : new Date(c.sentAt).toISOString() });

export class DevelopCommentStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
  }

  create(c: Pick<DevelopComment, "sessionId" | "scope" | "turn" | "path" | "oldPath" | "side" | "startLine" | "endLine" | "body" | "hunk">): DevelopComment {
    const at = this.now();
    const r = this.db
      .query("INSERT INTO develop_comments (session_id, scope, turn, path, old_path, side, start_line, end_line, body, hunk, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.sessionId, c.scope, c.turn, c.path, c.oldPath, c.side, c.startLine, c.endLine, c.body, c.hunk, at, at);
    return this.get(Number(r.lastInsertRowid))!;
  }

  get(id: number): DevelopComment | undefined {
    const row = this.db.query<Row, [number]>("SELECT * FROM develop_comments WHERE id = ?").get(id);
    return row ? commentOf(row) : undefined;
  }

  /** A session's comments by file, then line, then age. */
  list(sessionId: number): DevelopComment[] {
    return this.db.query<Row, [number]>("SELECT * FROM develop_comments WHERE session_id = ? ORDER BY path, start_line, id").all(sessionId).map(commentOf);
  }

  edit(id: number, body: string): DevelopComment | undefined {
    this.db.query("UPDATE develop_comments SET body = ?, state = 'draft', sent_at = NULL, updated_at = ? WHERE id = ?").run(body, this.now(), id);
    return this.get(id);
  }

  remove(id: number): void {
    this.db.query("DELETE FROM develop_comments WHERE id = ?").run(id);
  }

  /** Mark these drafts of the session sent; the number marked. */
  markSent(sessionId: number, ids: number[]): number {
    const at = this.now();
    const q = this.db.query("UPDATE develop_comments SET state = 'sent', sent_at = ?, updated_at = ? WHERE id = ? AND session_id = ? AND state = 'draft'");
    let n = 0;
    this.db.transaction(() => {
      for (const id of ids) n += q.run(at, at, id, sessionId).changes;
    })();
    return n;
  }
}
