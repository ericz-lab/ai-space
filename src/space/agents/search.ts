import type { Database } from "bun:sqlite";
import type { TranscriptMessage } from "../runtimes/types.ts";

/**
 * Full-text search over the chat sessions of every agent of this Space (docs/sessions.md#search).
 *
 * The runtimes keep the transcripts (agents read them back with `transcript`); this index keeps a
 * searchable copy of their words: one row per message in `session_messages` (the agent, the session,
 * the message's place in the transcript, its role and text), and an FTS5 table over its text with the
 * trigram tokenizer, which matches any three characters in a row, so Chinese without spaces is
 * searchable as well as English. A session is indexed again whole when one of its turns ends, and
 * every recorded session not indexed yet is indexed once at start (`backfill`). Only the sessions in
 * `chat_sessions` are searched. A runtime may delete its transcripts; the text kept here then is all that
 * is left of a conversation, so it is never replaced by nothing, and `stored` gives it back to be read.
 *
 * Without FTS5 in the SQLite Bun was built with, `available` is false and search answers that.
 */

/** What a search found: one message of one session, where it is in the transcript, and a piece of its text around the hit. */
export type SessionHit = {
  agent: string;
  sid: string;
  /** The session's title and last activity, as the session list shows them. */
  title: string;
  ts: number;
  runtime: string | null;
  /** The message's index in the session's transcript (`GET /api/agents/:app/:agent/sessions/:sid` `messages`). */
  seq: number;
  role: "user" | "ai";
  /** The text around the first hit, at most about 160 characters, with `…` where it was cut. */
  snippet: string;
};

/** A transcript's text for the index: what the person wrote; what the agent wrote, and what its tools were given. */
export function messageText(m: TranscriptMessage): string {
  if (m.role === "user") return m.text;
  const tools = (m.steps ?? []).flatMap((s) => (s.kind === "tool" && s.input ? [`${s.name}: ${s.input}`] : []));
  return [m.text, ...tools].filter(Boolean).join("\n").slice(0, MAX_BODY);
}

const MAX_BODY = 20_000;
const SNIPPET = 160;
/** The trigram tokenizer matches terms of three characters or more; shorter ones are matched with LIKE. */
const TRIGRAM = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session_messages (
  id    INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  sid   TEXT NOT NULL,
  seq   INTEGER NOT NULL,
  role  TEXT NOT NULL,
  body  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_messages_session ON session_messages(agent, sid, seq);
CREATE TABLE IF NOT EXISTS session_index_state (
  agent      TEXT NOT NULL,
  sid        TEXT NOT NULL,
  indexed_at INTEGER NOT NULL,
  messages   INTEGER NOT NULL,
  PRIMARY KEY (agent, sid)
);
`;

const FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS session_fts USING fts5(body, content='session_messages', content_rowid='id', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS session_messages_ai AFTER INSERT ON session_messages BEGIN
  INSERT INTO session_fts(rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER IF NOT EXISTS session_messages_ad AFTER DELETE ON session_messages BEGIN
  INSERT INTO session_fts(session_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
`;

/** The words of a query: quoted phrases kept whole, the rest split on spaces; empty ones dropped; at most 8. */
export function queryTerms(q: string): string[] {
  const terms: string[] = [];
  for (const m of q.matchAll(/"([^"]*)"|(\S+)/g)) {
    const term = (m[1] ?? m[2] ?? "").trim();
    if (term && !terms.includes(term)) terms.push(term);
  }
  return terms.slice(0, 8);
}

/** `text` around the first of `terms` it holds (case ignored), cut to about `SNIPPET` characters. */
export function snippetOf(text: string, terms: string[]): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const at = Math.min(...terms.map((t) => lower.indexOf(t.toLowerCase())).filter((i) => i >= 0), flat.length);
  const start = at >= flat.length ? 0 : Math.max(0, at - Math.floor(SNIPPET / 3));
  const end = Math.min(flat.length, start + SNIPPET);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

export class SessionIndex {
  /** False when this SQLite has no FTS5 with the trigram tokenizer: nothing is indexed, search says so. */
  readonly available: boolean;

  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    let ok = true;
    try {
      db.exec(FTS);
    } catch (e) {
      ok = false;
      console.error(`[sessions] full-text search is off: ${(e as Error).message}`);
    }
    this.available = ok;
  }

  /** Replace what the index holds of one session with its transcript now; no transcript any more (null, or nothing in it) keeps the text it has. */
  put(agent: string, sid: string, messages: TranscriptMessage[] | null, now = Date.now()): void {
    if (!this.available || (!messages?.length && this.stored(agent, sid))) return;
    const tx = this.db.transaction(() => {
      this.db.query("DELETE FROM session_messages WHERE agent = ? AND sid = ?").run(agent, sid);
      const insert = this.db.query("INSERT INTO session_messages (agent, sid, seq, role, body) VALUES (?, ?, ?, ?, ?)");
      for (const [seq, m] of (messages ?? []).entries()) {
        const body = messageText(m);
        if (body.trim()) insert.run(agent, sid, seq, m.role, body);
      }
      this.db
        .query("INSERT INTO session_index_state (agent, sid, indexed_at, messages) VALUES (?, ?, ?, ?) ON CONFLICT(agent, sid) DO UPDATE SET indexed_at = excluded.indexed_at, messages = excluded.messages")
        .run(agent, sid, now, messages?.length ?? 0);
      this.prune();
    });
    tx();
  }

  /** Whether a session was indexed at least once (the backfill skips those). */
  has(agent: string, sid: string): boolean {
    return this.db.query<{ n: number }, [string, string]>("SELECT 1 AS n FROM session_index_state WHERE agent = ? AND sid = ?").get(agent, sid) !== null;
  }

  /** The session's messages as the index holds them, for one whose transcript the runtime no longer has; null when it holds none.
   *  A message it left out for having no words is there empty, so each stands where a hit's `seq` says. */
  stored(agent: string, sid: string): TranscriptMessage<never>[] | null {
    const rows = this.db.query<{ seq: number; role: string; body: string }, [string, string]>("SELECT seq, role, body FROM session_messages WHERE agent = ? AND sid = ? ORDER BY seq").all(agent, sid);
    if (!rows.length) return null;
    const messages = Array.from({ length: rows.at(-1)!.seq + 1 }, (): TranscriptMessage<never> => ({ role: "ai", text: "", tools: [] }));
    for (const r of rows) messages[r.seq] = r.role === "user" ? { role: "user", text: r.body } : { role: "ai", text: r.body, tools: [] };
    return messages;
  }

  /** The runtime gave a session a new id: its text follows, until the session is indexed again under it. */
  rename(agent: string, from: string, to: string): void {
    this.db.query("UPDATE session_messages SET sid = ? WHERE agent = ? AND sid = ?").run(to, agent, from);
    this.db.query("UPDATE OR REPLACE session_index_state SET sid = ? WHERE agent = ? AND sid = ?").run(to, agent, from);
  }

  /** Drop what the index holds of sessions no longer in `chat_sessions`; by session, so the messages are not all read after every turn. */
  private prune(): void {
    const gone = "NOT EXISTS (SELECT 1 FROM chat_sessions c WHERE c.agent = x.agent AND c.sid = x.sid)";
    this.db.exec(`DELETE FROM session_messages WHERE (agent, sid) IN (SELECT x.agent, x.sid FROM session_index_state x WHERE ${gone})`);
    this.db.exec(`DELETE FROM session_index_state AS x WHERE ${gone}`);
  }

  /**
   * Messages whose text holds every word of `q` (case ignored), best first: ranked by FTS5's bm25 when
   * a word is long enough for the index, else newest session first. `agent` narrows it to one agent.
   */
  search(q: string, opts: { agent?: string; limit?: number } = {}): SessionHit[] {
    if (!this.available) return [];
    const terms = queryTerms(q);
    if (!terms.length) return [];
    const long = terms.filter((t) => [...t].length >= TRIGRAM);
    const short = terms.filter((t) => [...t].length < TRIGRAM);
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (long.length) {
      where.push("session_fts MATCH ?");
      args.push(long.map((t) => `"${t.replaceAll('"', '""')}"`).join(" AND "));
    }
    for (const t of short) {
      where.push("m.body LIKE ? ESCAPE '\\'");
      args.push(`%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (opts.agent) {
      where.push("m.agent = ?");
      args.push(opts.agent);
    }
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 30)), 100);
    const from = long.length ? "session_fts JOIN session_messages m ON m.id = session_fts.rowid" : "session_messages m";
    const order = long.length ? "bm25(session_fts), c.ts DESC" : "c.ts DESC, m.seq";
    type Row = { agent: string; sid: string; seq: number; role: string; body: string; title: string; ts: number; runtime: string | null };
    const rows = this.db
      .query<Row, (string | number)[]>(`SELECT m.agent, m.sid, m.seq, m.role, m.body, c.title, c.ts, c.runtime FROM ${from} JOIN chat_sessions c ON c.agent = m.agent AND c.sid = m.sid WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`)
      .all(...args, limit);
    return rows.map((r) => ({ agent: r.agent, sid: r.sid, title: r.title, ts: r.ts, runtime: r.runtime, seq: r.seq, role: r.role === "user" ? "user" : "ai", snippet: snippetOf(r.body, terms) }));
  }
}

/**
 * Keeps the index current: a session is read again from its runtime when one of its turns ends, and
 * the sessions never indexed are read once, one at a time, at start. `read` is the transcript as the
 * session route reads it (null when the runtime has none).
 */
export class SessionIndexer {
  private readonly queue = new Map<string, { agent: string; sid: string }>();
  private draining: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly index: SessionIndex,
    private readonly read: (agent: string, sid: string) => Promise<TranscriptMessage[] | null>,
  ) {}

  /** Index the session again soon (a turn of it ended). */
  touch(agent: string, sid: string): void {
    if (!this.index.available || this.closed) return;
    this.queue.set(`${agent}\n${sid}`, { agent, sid });
    this.draining ??= this.drain();
  }

  /** Queue every recorded session the index has never seen. */
  backfill(sessions: { agent: string; sid: string }[]): void {
    for (const s of sessions) if (!this.index.has(s.agent, s.sid)) this.touch(s.agent, s.sid);
  }

  /** Settles when the queue is empty (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  close(): void {
    this.closed = true;
    this.queue.clear();
  }

  private async drain(): Promise<void> {
    try {
      for (let next = this.queue.entries().next(); !next.done && !this.closed; next = this.queue.entries().next()) {
        const [key, { agent, sid }] = next.value;
        this.queue.delete(key);
        let messages: TranscriptMessage[] | null = null;
        try {
          messages = await this.read(agent, sid);
        } catch (e) {
          console.error(`[sessions] ${agent} ${sid}: transcript not read for the index: ${(e as Error).message}`);
        }
        if (!this.closed) this.index.put(agent, sid, messages);
      }
    } finally {
      this.draining = null;
    }
  }
}
