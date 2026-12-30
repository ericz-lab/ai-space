import type { Database } from "bun:sqlite";
import { type DiffSide, excerptOf, placeOf, readDiff } from "./diff.ts";
import { linesText } from "./seen-lines.ts";
import { WorktreeError } from "./service.ts";
import type { Worktree } from "./store.ts";

/**
 * Comments on a worktree's diff (docs/worktrees.md#changes): the person marks a line or a range of
 * lines of the Changes view and writes what should change. A comment is a draft until "Send to
 * agent" sends every draft of the worktree as one message to the worktree's topic, which steers it
 * into the topic's running turn or starts the next turn with it (`OrdersService.submit`); then it
 * is kept as sent, with the order that carried it. Editing a sent comment makes it a draft again.
 *
 * Each comment keeps the hunk's text around its lines as it was when written: the lines move when
 * the agent edits the file, the excerpt still says what was meant.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS worktree_comments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  worktree_id INTEGER NOT NULL,
  path        TEXT NOT NULL,
  old_path    TEXT,
  side        TEXT NOT NULL,
  start_line  INTEGER NOT NULL,
  end_line    INTEGER NOT NULL,
  body        TEXT NOT NULL,
  hunk        TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'draft',
  order_id    INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  sent_at     INTEGER
);
CREATE INDEX IF NOT EXISTS worktree_comments_worktree ON worktree_comments(worktree_id, id);
`;

export type CommentState = "draft" | "sent";

export type WorktreeComment = {
  id: number;
  worktreeId: number;
  path: string;
  /** A renamed file's former path. */
  oldPath: string | null;
  /** `new`: lines of the file now (added or unchanged); `old`: removed lines, by their number before. */
  side: DiffSide;
  startLine: number;
  endLine: number;
  body: string;
  /** The hunk's text around the lines when the comment was written (patch form, under its `@@` header). */
  hunk: string;
  state: CommentState;
  /** The order that carried it to the topic, once sent. */
  orderId: number | null;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
};

/** A comment as the routes answer it: instants as ISO strings. */
export type CommentView = Omit<WorktreeComment, "createdAt" | "updatedAt" | "sentAt"> & { createdAt: string; updatedAt: string; sentAt: string | null };

type Row = { id: number; worktree_id: number; path: string; old_path: string | null; side: string; start_line: number; end_line: number; body: string; hunk: string; state: string; order_id: number | null; created_at: number; updated_at: number; sent_at: number | null };

export class CommentStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
  }

  create(c: Pick<WorktreeComment, "worktreeId" | "path" | "oldPath" | "side" | "startLine" | "endLine" | "body" | "hunk">): WorktreeComment {
    const at = this.now();
    const r = this.db
      .query("INSERT INTO worktree_comments (worktree_id, path, old_path, side, start_line, end_line, body, hunk, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.worktreeId, c.path, c.oldPath, c.side, c.startLine, c.endLine, c.body, c.hunk, at, at);
    return this.get(Number(r.lastInsertRowid))!;
  }

  get(id: number): WorktreeComment | undefined {
    const row = this.db.query<Row, [number]>("SELECT * FROM worktree_comments WHERE id = ?").get(id);
    return row ? commentOf(row) : undefined;
  }

  /** A worktree's comments by file, then line, then age. */
  list(worktreeId: number): WorktreeComment[] {
    return this.db.query<Row, [number]>("SELECT * FROM worktree_comments WHERE worktree_id = ? ORDER BY path, start_line, id").all(worktreeId).map(commentOf);
  }

  /** New words; a sent comment becomes a draft again. */
  edit(id: number, body: string): WorktreeComment | undefined {
    this.db.query("UPDATE worktree_comments SET body = ?, state = 'draft', order_id = NULL, sent_at = NULL, updated_at = ? WHERE id = ?").run(body, this.now(), id);
    return this.get(id);
  }

  remove(id: number): void {
    this.db.query("DELETE FROM worktree_comments WHERE id = ?").run(id);
  }

  markSent(ids: number[], orderId: number): void {
    const at = this.now();
    const q = this.db.query("UPDATE worktree_comments SET state = 'sent', order_id = ?, sent_at = ?, updated_at = ? WHERE id = ? AND state = 'draft'");
    this.db.transaction(() => {
      for (const id of ids) q.run(orderId, at, at, id);
    })();
  }
}

function commentOf(r: Row): WorktreeComment {
  return { id: r.id, worktreeId: r.worktree_id, path: r.path, oldPath: r.old_path, side: r.side === "old" ? "old" : "new", startLine: r.start_line, endLine: r.end_line, body: r.body, hunk: r.hunk, state: r.state === "sent" ? "sent" : "draft", orderId: r.order_id, createdAt: r.created_at, updatedAt: r.updated_at, sentAt: r.sent_at };
}

export const commentView = (c: WorktreeComment): CommentView => ({ ...c, createdAt: new Date(c.createdAt).toISOString(), updatedAt: new Date(c.updatedAt).toISOString(), sentAt: c.sentAt === null ? null : new Date(c.sentAt).toISOString() });

export const MAX_COMMENT = 4_000;
/** Lines one comment may cover. */
export const MAX_RANGE = 500;
/** The message, under the orders' 20,000 characters with room for the Director's order label. */
export const MAX_MESSAGE = 19_000;

export type NewComment = { path: string; oldPath?: string | null; side: DiffSide; startLine: number; endLine: number; body: string; /** The lines as the person saw them (`seenText`). */ seen?: string };

/** Where the message goes: the topic, and what the topic is doing; a delegation of the worktree still running. */
export type CommentDelivery = {
  /** An order in the topic: steered into its running turn, or the start of the next. */
  order: (topicId: number, text: string) => Promise<{ order: number }>;
  /** The topic's state now (`working`, …); undefined for a topic that is gone. */
  topicState: (topicId: number) => string | undefined;
  /** A delegation still running or waiting: its label and its delegate; undefined otherwise. */
  runningDelegation?: (delegationId: number) => { label: string; agent: string } | undefined;
};

export type SendResult = { order: number; topic: number; sent: number; topicState: string; message: string };

/**
 * The comments of a worktree: add one on lines of its diff (the excerpt read from the diff now),
 * edit, delete, and send every draft as one message.
 */
export class CommentService {
  constructor(
    private readonly store: CommentStore,
    private readonly delivery: CommentDelivery,
  ) {}

  list(w: Pick<Worktree, "id">): WorktreeComment[] {
    return this.store.list(w.id);
  }

  async add(w: Worktree, c: NewComment): Promise<WorktreeComment> {
    const body = c.body.trim();
    if (!body) throw new WorktreeError(400, "the comment is empty");
    if (body.length > MAX_COMMENT) throw new WorktreeError(400, `the comment is ${body.length} characters; the limit is ${MAX_COMMENT}`);
    if (!c.path || c.path.length > 4096) throw new WorktreeError(400, "path must name a file of the diff");
    if (c.side !== "old" && c.side !== "new") throw new WorktreeError(400, "side must be old or new");
    if (!Number.isInteger(c.startLine) || !Number.isInteger(c.endLine) || c.startLine < 1 || c.endLine < c.startLine) throw new WorktreeError(400, "start and end must be line numbers, start not after end");
    if (c.endLine - c.startLine + 1 > MAX_RANGE) throw new WorktreeError(400, `a comment covers at most ${MAX_RANGE} lines`);
    const diff = await readDiff(w, { only: c.oldPath ? [c.oldPath, c.path] : [c.path] });
    const file = diff.files.find((f) => f.path === c.path);
    if (!file) throw new WorktreeError(400, `${c.path} is not in worktree #${w.id}'s diff`, "not-in-diff");
    const ex = excerptOf(file, c.side, c.startLine, c.endLine);
    if (!ex) throw new WorktreeError(400, `${rangeWords(c.side, c.startLine, c.endLine)} of ${c.path} are not in one hunk of the diff`, "not-in-diff");
    // The file was written again since the page read it: these numbers are other lines now.
    if (c.seen !== undefined && c.seen !== linesText(ex.hunk.lines, ex.from, ex.to)) throw new WorktreeError(409, `those lines of ${c.path} changed since they were shown: look at them again`, "stale");
    return this.store.create({ worktreeId: w.id, path: c.path, oldPath: file.oldPath ?? null, side: c.side, startLine: c.startLine, endLine: c.endLine, body, hunk: ex.text });
  }

  edit(w: Pick<Worktree, "id">, id: number, body: string): WorktreeComment {
    this.own(w, id);
    const text = body.trim();
    if (!text) throw new WorktreeError(400, "the comment is empty: delete it instead");
    if (text.length > MAX_COMMENT) throw new WorktreeError(400, `the comment is ${text.length} characters; the limit is ${MAX_COMMENT}`);
    return this.store.edit(id, text)!;
  }

  remove(w: Pick<Worktree, "id">, id: number): void {
    this.own(w, id);
    this.store.remove(id);
  }

  /** Every draft, as one message to the worktree's topic. 409 `no-drafts`, `no-topic`. */
  async send(w: Worktree): Promise<SendResult> {
    const drafts = this.store.list(w.id).filter((c) => c.state === "draft");
    if (!drafts.length) throw new WorktreeError(409, `worktree #${w.id} has no draft comments to send`, "no-drafts");
    if (w.topicId === null) throw new WorktreeError(409, `worktree #${w.id} belongs to no topic: there is no agent to send its comments to`, "no-topic");
    const state = this.delivery.topicState(w.topicId);
    if (state === undefined) throw new WorktreeError(409, `topic #${w.topicId} of worktree #${w.id} no longer exists`, "no-topic");
    const delegation = w.delegationId !== null ? this.delivery.runningDelegation?.(w.delegationId) : undefined;
    const baseSha = await placeOf(w).then((p) => p.base, () => w.baseSha); // as the diff they were written on; a worktree that is gone still sends
    const message = reviewMessage({ ...w, baseSha }, drafts, delegation ? { id: w.delegationId!, ...delegation } : undefined);
    const { order } = await this.delivery.order(w.topicId, message);
    this.store.markSent(drafts.map((c) => c.id), order);
    return { order, topic: w.topicId, sent: drafts.length, topicState: state, message };
  }

  private own(w: Pick<Worktree, "id">, id: number): WorktreeComment {
    const c = this.store.get(id);
    if (!c || c.worktreeId !== w.id) throw new WorktreeError(404, `worktree #${w.id} has no comment ${id}`);
    return c;
  }
}

const rangeWords = (side: DiffSide, start: number, end: number) => `${side === "old" ? "removed " : ""}${start === end ? `line ${start}` : `lines ${start}–${end}`}`;

/**
 * The one message the drafts go as (docs/worktrees.md#the-message): the worktree, then each comment
 * with its file, its lines, the hunk's text as it was, and the person's words. Excerpts are cut to
 * the commented lines when the whole would pass `MAX_MESSAGE`; 413 when even that is too long.
 */
export function reviewMessage(w: Pick<Worktree, "id" | "repo" | "path" | "branch" | "baseRef" | "baseSha">, comments: Pick<WorktreeComment, "path" | "oldPath" | "side" | "startLine" | "endLine" | "body" | "hunk">[], delegation?: { id: number; label: string; agent: string }): string {
  return reviewMessageOf(
    {
      what: `worktree #${w.id}`,
      where: `Worktree: ${w.path} (branch ${w.branch}, against ${w.baseRef} at ${w.baseSha.slice(0, 7)}).`,
      ask: delegation ? `${delegation.label} (${delegation.agent}) made this worktree and is still running: pass these comments on to it with \`space delegate say ${delegation.id}\` rather than changing the files yourself.` : "Change the code there as the comments ask, check it, commit, and say in your reply what you did about each.",
    },
    comments,
  );
}

/**
 * `reviewMessage` for any diff (the Develop page's sessions too): `what` names it ("worktree #3"),
 * `where` is the line that says where and against what, `ask` what the agent is asked to do.
 */
export function reviewMessageOf(subject: { what: string; where: string; ask: string }, comments: Pick<WorktreeComment, "path" | "oldPath" | "side" | "startLine" | "endLine" | "body" | "hunk">[]): string {
  const build = (short: boolean) => {
    const n = comments.length;
    const head = [`Review of ${subject.what}: ${n} comment${n === 1 ? "" : "s"} from the person on its diff.`, subject.where, subject.ask];
    const parts = comments.map((c, i) => {
      const where = `${i + 1}. ${c.path}${c.oldPath && c.oldPath !== c.path ? ` (was ${c.oldPath})` : ""}, ${rangeWords(c.side, c.startLine, c.endLine)}`;
      const hunk = short ? shorten(c.hunk) : c.hunk;
      const fence = "`".repeat(Math.max(3, longestRun(hunk, "`") + 1));
      return [where, `${fence}diff`, hunk, fence, `Comment: ${c.body}`].join("\n");
    });
    return [head.join("\n"), ...parts].join("\n\n");
  };
  const full = build(false);
  if (full.length <= MAX_MESSAGE) return full;
  const short = build(true);
  if (short.length <= MAX_MESSAGE) return short;
  throw new WorktreeError(413, `the ${comments.length} comments make a message of ${short.length} characters; the limit is ${MAX_MESSAGE}: shorten or delete some, and send the rest after`, "too-long");
}

/** A hunk excerpt cut to its header and at most eight lines. */
function shorten(hunk: string): string {
  const lines = hunk.split("\n");
  return lines.length <= 9 ? hunk : [...lines.slice(0, 9), "…"].join("\n");
}

function longestRun(s: string, ch: string): number {
  let best = 0;
  let cur = 0;
  for (const c of s) {
    cur = c === ch ? cur + 1 : 0;
    if (cur > best) best = cur;
  }
  return best;
}
