import type { Database, SQLQueryBindings } from "bun:sqlite";
import { DEVELOPER_AGENT, DIRECTOR_AGENT } from "../agents/builtin.ts";
import type { RunStatus } from "../agents/runs.ts";
import { addMissingColumns } from "../sqlite.ts";
import { titleFrom } from "../develop/service.ts";
import type { ConversationSource } from "./types.ts";

/**
 * The conversation record in `space.db` (docs/unified-shell.md#as-built-the-record-beside-the-stores): one row per chat session, Orders
 * topic (a group too) and Develop session, giving each an id that never changes. It is additive: the three
 * stores stay as they are, and a row holds only what its store has no place for. For a chat that is all the
 * list shows; for a topic the pin and the unread mark; for a Develop session the id and the parent alone.
 *
 * This file is the one place that reads the three stores' tables beside their own stores: which session
 * belongs to which record (`owner`), and which have no row yet (`adopt`).
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id             TEXT PRIMARY KEY,
  source         TEXT NOT NULL,
  agent          TEXT NOT NULL,
  sid            TEXT,
  ref            INTEGER,
  title          TEXT NOT NULL DEFAULT '',
  state          TEXT NOT NULL DEFAULT 'idle',
  run_id         TEXT,
  unread         INTEGER NOT NULL DEFAULT 0,
  pinned         INTEGER NOT NULL DEFAULT 0,
  archived       INTEGER NOT NULL DEFAULT 0,
  parent_id      TEXT,
  created_at     INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_ref ON conversations(source, ref) WHERE ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS conversations_sid ON conversations(agent, sid) WHERE sid IS NOT NULL;
CREATE INDEX IF NOT EXISTS conversations_run ON conversations(run_id);
CREATE TABLE IF NOT EXISTS conversation_peers (
  space    TEXT PRIMARY KEY,
  rows     TEXT NOT NULL,
  heard_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_links (
  child  TEXT PRIMARY KEY,
  parent TEXT NOT NULL
);
`;

/** How a chat's newest turn ended, or that it runs (then the run registry says whether it waits for the person). */
export type StoredState = "running" | "idle" | "done" | "failed";
export const endedState = (status: RunStatus): StoredState => (status === "running" ? "running" : status === "done" ? "done" : status === "stopped" ? "idle" : "failed");

/** The header lines ai-space puts before a delegate's or an order's message (`〔Delegation #3 · from the Director〕`). */
const HEADER = /^(?:\s*〔[^〕\n]*〕)+/;
/** The label a brief starts with, as its author was told to write one (orders/prompt.ts): `Goal: …`, `**Goal**: …`, or a heading. */
const GOAL = /^\s*(?:#+\s*|\*\*)?(?:goal|目标)(?:\*\*)?\s*(?:[:：]|\n)(?:\*\*)?\s*/i;

/** A chat's title from its first message, without the header and the label before what it is about. */
export const titleOf = (message: string): string => titleFrom(message.replace(HEADER, "").replace(GOAL, "")) || titleFrom(message);

export type ConversationRow = {
  id: string;
  source: ConversationSource;
  agent: string;
  /** A chat's session; a topic's and a Develop session's is in their own store. */
  sid: string | null;
  ref: number | null;
  title: string;
  /** The person or a model gave a chat its title; else it is the first message's. */
  titled: boolean;
  state: StoredState;
  runId: string | null;
  unread: boolean;
  pinned: boolean;
  archived: boolean;
  /** A chat's newest turn is one nobody talks with here (`StartRun.unattended`). */
  quiet: boolean;
  parentId: string | null;
  createdAt: number;
  lastActiveAt: number;
};

/** The topic or Develop session a chat session belongs to. */
export type Owner = { source: "topic" | "develop"; ref: number };
/** A delegation on this machine: who started which session. */
export type Link = { toMachine: string; fromAgent: string; fromSession: string | null; fromRun: string | null; toAgent: string; toSession: string | null; runId: string | null };

const COLUMN = { sid: "sid", title: "title", titled: "titled", state: "state", runId: "run_id", unread: "unread", pinned: "pinned", archived: "archived", quiet: "quiet", parentId: "parent_id", lastActiveAt: "last_active_at" } as const;
type Patch = Partial<Pick<ConversationRow, keyof typeof COLUMN>>;

const SELECT = "SELECT id, source, agent, sid, ref, title, titled, state, run_id AS runId, unread, pinned, archived, quiet, parent_id AS parentId, created_at AS createdAt, last_active_at AS lastActiveAt FROM conversations";
type Read = Omit<ConversationRow, "titled" | "unread" | "pinned" | "archived" | "quiet"> & { titled: number; unread: number; pinned: number; archived: number; quiet: number };
const rowOf = (r: Read): ConversationRow => ({ ...r, titled: r.titled === 1, unread: r.unread === 1, pinned: r.pinned === 1, archived: r.archived === 1, quiet: r.quiet === 1 });

const TOPIC_LEAD = `COALESCE(t.agent, '${DIRECTOR_AGENT}')`;

export class ConversationStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
    addMissingColumns(db, "conversations", { titled: "INTEGER NOT NULL DEFAULT 0", quiet: "INTEGER NOT NULL DEFAULT 0" });
  }

  all(): ConversationRow[] {
    return this.db.query<Read, []>(SELECT).all().map(rowOf);
  }

  /** Whether this Space ever kept a conversation. */
  any(): boolean {
    return this.db.query("SELECT 1 FROM conversations LIMIT 1").get() !== null;
  }

  get(id: string): ConversationRow | undefined {
    return this.one("id = ?", id);
  }
  byRef(source: "topic" | "develop", ref: number): ConversationRow | undefined {
    return this.one("source = ? AND ref = ?", source, ref);
  }
  bySid(agent: string, sid: string): ConversationRow | undefined {
    return this.one("agent = ? AND sid = ?", agent, sid);
  }
  /** The chat whose newest turn is this run. */
  byRun(runId: string): ConversationRow | undefined {
    return this.one("source = 'chat' AND run_id = ?", runId);
  }

  add(r: { source: ConversationSource; agent: string; sid?: string | null; ref?: number; title?: string; state?: StoredState; runId?: string | null; quiet?: boolean; createdAt: number; lastActiveAt?: number }): ConversationRow {
    const id = crypto.randomUUID();
    this.db
      .query("INSERT INTO conversations (id, source, agent, sid, ref, title, state, run_id, quiet, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, r.source, r.agent, r.sid ?? null, r.ref ?? null, r.title ?? "", r.state ?? "idle", r.runId ?? null, Number(r.quiet ?? false), r.createdAt, r.lastActiveAt ?? r.createdAt);
    return this.get(id)!;
  }

  patch(id: string, p: Patch): void {
    const sets: string[] = [];
    const values: SQLQueryBindings[] = [];
    for (const [key, column] of Object.entries(COLUMN)) {
      const v = p[key as keyof Patch];
      if (v === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(typeof v === "boolean" ? Number(v) : v);
    }
    if (sets.length) this.db.query(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  remove(id: string): void {
    this.db.query("DELETE FROM conversations WHERE id = ?").run(id);
  }

  /** The topic, group or Develop session a session or a run belongs to; undefined for a chat of its own. */
  owner(agent: string, sid: string | null, runId: string | null): Owner | undefined {
    const ref = (sql: string, ...args: SQLQueryBindings[]) => this.db.query<{ ref: number }, SQLQueryBindings[]>(sql).get(...args)?.ref;
    if (agent === DEVELOPER_AGENT) {
      const id = ref("SELECT id AS ref FROM develop_sessions WHERE run_id = ? OR sid = ? ORDER BY run_id IS ? DESC, id DESC LIMIT 1", runId, sid, runId);
      return id === undefined ? undefined : { source: "develop", ref: id };
    }
    const id =
      ref(`SELECT t.id AS ref FROM order_topics t WHERE (t.session_id = ? AND ${TOPIC_LEAD} = ?) OR t.run_id = ? ORDER BY t.id DESC LIMIT 1`, sid, agent, runId) ??
      ref("SELECT topic_id AS ref FROM order_group_members WHERE session_id = ? LIMIT 1", sid) ??
      ref("SELECT topic_id AS ref FROM order_group_messages WHERE run_id = ? LIMIT 1", runId);
    return id === undefined ? undefined : { source: "topic", ref: id };
  }

  /** Give every topic and Develop session without a record one. */
  adoptRefs(): void {
    const add = (source: "topic" | "develop", sql: string) => {
      for (const r of this.db.query<{ ref: number; agent: string; createdAt: number }, []>(sql).all()) this.add({ source, ...r });
    };
    const missing = (source: string) => `NOT EXISTS (SELECT 1 FROM conversations c WHERE c.source = '${source}' AND c.ref = t.id)`;
    add("topic", `SELECT t.id AS ref, ${TOPIC_LEAD} AS agent, t.created_at AS createdAt FROM order_topics t WHERE ${missing("topic")}`);
    add("develop", `SELECT t.id AS ref, '${DEVELOPER_AGENT}' AS agent, t.created_at AS createdAt FROM develop_sessions t WHERE ${missing("develop")}`);
  }

  /**
   * At boot: a record for every chat session without one, with its newest run where that is still kept, and none
   * for a session a topic, a group or a Develop session shows. The Developer works in Develop sessions only: a
   * session of its without one is what is left of a Develop session the person removed.
   */
  adoptChats(): void {
    const owned = (agent: string, sid: string) =>
      `(${agent} = '${DEVELOPER_AGENT}' OR EXISTS (SELECT 1 FROM order_topics t WHERE t.session_id = ${sid} AND ${TOPIC_LEAD} = ${agent}) OR EXISTS (SELECT 1 FROM order_group_members m WHERE m.session_id = ${sid}))`;
    this.db.transaction(() => {
      this.db.exec(`DELETE FROM conversations WHERE source = 'chat' AND ${owned("conversations.agent", "conversations.sid")}`);
      const rows = this.db
        .query<{ agent: string; sid: string; title: string; ts: number }, []>(`SELECT s.agent, s.sid, s.title, s.ts FROM chat_sessions s WHERE NOT ${owned("s.agent", "s.sid")} AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.agent = s.agent AND c.sid = s.sid)`)
        .all();
      const newest = this.db.query<{ id: string; status: RunStatus }, [string, string, string]>("SELECT id, status FROM agent_runs WHERE agent = ? AND (sid = ? OR session_id = ?) ORDER BY started_at DESC LIMIT 1");
      // The session's own title is cut short, for a delegate right after the header: its brief is the title then.
      const brief = this.db.query<{ text: string }, [string, string]>("SELECT n.text FROM delegations d JOIN delegation_notes n ON n.delegation_id = d.id AND n.kind = 'brief' WHERE d.to_machine = '' AND d.to_agent = ? AND d.to_session = ? ORDER BY d.id, n.seq LIMIT 1");
      for (const s of rows) {
        const run = newest.get(s.agent, s.sid, s.sid);
        // A topic takes its first session when that turn ends: cut off before, only the run is known to be its.
        if (run && this.owner(s.agent, s.sid, run.id)) continue;
        this.add({ source: "chat", agent: s.agent, sid: s.sid, title: s.title.startsWith("〔") ? titleOf(brief.get(s.agent, s.sid)?.text ?? s.title) : s.title, createdAt: s.ts, ...(run ? { runId: run.id, state: endedState(run.status) } : {}) });
      }
    })();
  }

  /** A model's title, unless the chat has one by now; whether it was written. */
  writeTitle(id: string, title: string): boolean {
    return this.db.query("UPDATE conversations SET title = ?, titled = 1 WHERE id = ? AND source = 'chat' AND titled = 0").run(title, id).changes > 0;
  }

  /** The chats whose title is still the first message's, not archived and at rest, newest first. */
  untitledChats(limit: number): string[] {
    return this.db.query<{ id: string }, [number]>("SELECT id FROM conversations WHERE source = 'chat' AND titled = 0 AND archived = 0 AND state != 'running' AND sid IS NOT NULL ORDER BY last_active_at DESC LIMIT ?").all(limit).map((r) => r.id);
  }

  /** The oldest run of a session still kept that carries a message. */
  firstRun(agent: string, sid: string): { id: string; message: string } | undefined {
    return this.db.query<{ id: string; message: string }, [string, string, string]>("SELECT id, message FROM agent_runs WHERE agent = ? AND (sid = ? OR session_id = ?) AND message != '' ORDER BY started_at LIMIT 1").get(agent, sid, sid) ?? undefined;
  }

  /** The Develop sessions whose title is still the first message's line (develop/store.ts `TitleBy`). */
  untitledSessions(): Set<number> {
    return new Set(this.db.query<{ id: number }, []>("SELECT id FROM develop_sessions WHERE title_by IN ('auto', 'kept')").all().map((r) => r.id));
  }

  /** The delegations started on this machine (agents/delegation-store.ts), oldest first. */
  links(): Link[] {
    return this.db.query<Link, []>("SELECT to_machine AS toMachine, from_agent AS fromAgent, from_session AS fromSession, from_run AS fromRun, to_agent AS toAgent, to_session AS toSession, run_id AS runId FROM delegations ORDER BY id").all();
  }

  /** Grows with every row this connection writes, in any table: unchanged means no store changed. */
  writes(): number {
    return this.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
  }

  /** The rows a peer last answered, as JSON, by its Space id, so they outlive a restart while it is away. */
  peerRows(space: string): { rows: string; heardAt: number } | undefined {
    return this.db.query<{ rows: string; heardAt: number }, [string]>("SELECT rows, heard_at AS heardAt FROM conversation_peers WHERE space = ?").get(space) ?? undefined;
  }
  setPeerRows(space: string, rows: string): void {
    this.db.query("INSERT INTO conversation_peers (space, rows, heard_at) VALUES (?, ?, ?) ON CONFLICT(space) DO UPDATE SET rows = excluded.rows, heard_at = excluded.heard_at").run(space, rows, this.now());
  }

  /** Which conversation stands under which, across machines, for the rail alone: both as `<space id>/<conversation id>`. */
  railLinks(): Map<string, string> {
    return new Map(this.db.query<{ child: string; parent: string }, []>("SELECT child, parent FROM conversation_links").all().map((r) => [r.child, r.parent]));
  }
  setRailLink(child: string, parent: string): void {
    this.db.query("INSERT INTO conversation_links (child, parent) VALUES (?, ?) ON CONFLICT(child) DO UPDATE SET parent = excluded.parent").run(child, parent);
  }

  private one(where: string, ...args: SQLQueryBindings[]): ConversationRow | undefined {
    const r = this.db.query<Read, SQLQueryBindings[]>(`${SELECT} WHERE ${where}`).get(...args);
    return r ? rowOf(r) : undefined;
  }
}
