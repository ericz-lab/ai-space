import type { Database } from "bun:sqlite";
import type { Ignored, Platform } from "./types.ts";

/**
 * The people an owner lets write from a chat app, and their messages while they are worked on (docs/messengers.md), in
 * space.db. A message is kept before the platform is told it arrived; its text goes once it is in the conversation.
 */

export type PersonRow = { user: string; tenant: string; name: string; agent: string; approve: boolean; conversation: string | null; lang: string | null; createdAt: number; lastAt: number | null };
/** `waiting` for a turn; `running`: in the turn `run`, its answer not sent yet; `done`. */
export type MessageRow = { id: string; user: string; text: string; at: number; state: "waiting" | "running" | "done"; run: string | null };
/** An answer on its way to a person, until `sent`: `parts` of it arrived; `tried`: when the next one may have, first. */
export type AnswerRow = { id: string; user: string; text: string; at: number; parts: number; tried: number | null };

/** How long a message's id is remembered. Feishu sends one again for some 7 hours. */
const KEEP_MS = 30 * 86_400_000;

const PERSON = "SELECT user, tenant, name, agent, approve, conversation, lang, created_at AS createdAt, last_at AS lastAt FROM messenger_people";
const MESSAGE = "SELECT id, user, text, at, state, run FROM messenger_messages";
type Raw = Omit<PersonRow, "approve"> & { approve: number };
const personRow = (r: Raw): PersonRow => ({ ...r, approve: r.approve === 1 });

export class MessengerStore {
  constructor(private readonly db: Database, private readonly platform: Platform) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS messenger_people (
        platform     TEXT NOT NULL,
        user         TEXT NOT NULL,
        tenant       TEXT NOT NULL,
        name         TEXT NOT NULL,
        agent        TEXT NOT NULL,
        approve      INTEGER NOT NULL DEFAULT 0,
        conversation TEXT,
        lang         TEXT,
        created_at   INTEGER NOT NULL,
        last_at      INTEGER,
        PRIMARY KEY (platform, user),
        UNIQUE (platform, name)
      );
      CREATE TABLE IF NOT EXISTS messenger_messages (
        platform TEXT NOT NULL,
        id       TEXT NOT NULL,
        user     TEXT NOT NULL,
        text     TEXT NOT NULL,
        at       INTEGER NOT NULL,
        state    TEXT NOT NULL,
        run      TEXT,
        PRIMARY KEY (platform, id)
      );
      CREATE INDEX IF NOT EXISTS messenger_messages_at ON messenger_messages(platform, at);
      CREATE TABLE IF NOT EXISTS messenger_answers (
        platform TEXT NOT NULL,
        id       TEXT NOT NULL,
        user     TEXT NOT NULL,
        text     TEXT NOT NULL,
        at       INTEGER NOT NULL,
        parts    INTEGER NOT NULL DEFAULT 0,
        tried    INTEGER,
        sent     INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (platform, id)
      );
      CREATE TABLE IF NOT EXISTS messenger_ignored (
        platform TEXT NOT NULL,
        reason   TEXT NOT NULL,
        count    INTEGER NOT NULL,
        last_at  INTEGER NOT NULL,
        PRIMARY KEY (platform, reason)
      )`);
  }

  people(): PersonRow[] {
    return this.db.query<Raw, [string]>(`${PERSON} WHERE platform = ? ORDER BY name`).all(this.platform).map(personRow);
  }

  person(user: string): PersonRow | undefined {
    const r = this.db.query<Raw, [string, string]>(`${PERSON} WHERE platform = ? AND user = ?`).get(this.platform, user);
    return r ? personRow(r) : undefined;
  }

  named(name: string): PersonRow | undefined {
    return this.people().find((p) => p.name === name);
  }

  addPerson(p: Pick<PersonRow, "user" | "tenant" | "name" | "agent" | "approve" | "createdAt">): void {
    this.db.query("INSERT INTO messenger_people (platform, user, tenant, name, agent, approve, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(this.platform, p.user, p.tenant, p.name, p.agent, p.approve ? 1 : 0, p.createdAt);
  }

  patchPerson(user: string, patch: Partial<Pick<PersonRow, "tenant" | "agent" | "approve" | "conversation" | "lang" | "lastAt">>): void {
    const now = this.person(user);
    if (!now) return;
    const p = { ...now, ...patch };
    this.db.query("UPDATE messenger_people SET tenant = ?, agent = ?, approve = ?, conversation = ?, lang = ?, last_at = ? WHERE platform = ? AND user = ?").run(p.tenant, p.agent, p.approve ? 1 : 0, p.conversation, p.lang, p.lastAt, this.platform, user);
  }

  /** The person, what they had waiting and what was on its way to them. */
  removePerson(user: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM messenger_people WHERE platform = ? AND user = ?").run(this.platform, user);
      this.db.query("UPDATE messenger_messages SET state = 'done', text = '' WHERE platform = ? AND user = ?").run(this.platform, user);
      this.db.query("UPDATE messenger_answers SET sent = 1, text = '' WHERE platform = ? AND user = ?").run(this.platform, user);
    })();
  }

  /** Whether this message came before. */
  seen(id: string): boolean {
    return this.db.query("SELECT 1 FROM messenger_messages WHERE platform = ? AND id = ?").get(this.platform, id) !== null;
  }

  add(m: Pick<MessageRow, "id" | "user" | "text" | "at" | "state">): void {
    this.db.query("INSERT INTO messenger_messages (platform, id, user, text, at, state) VALUES (?, ?, ?, ?, ?, ?)").run(this.platform, m.id, m.user, m.text, m.at, m.state);
    this.db.query("DELETE FROM messenger_messages WHERE platform = ? AND at < ? AND state = 'done'").run(this.platform, m.at - KEEP_MS);
  }

  /** In the order they came. */
  open(state: "waiting" | "running", user?: string): MessageRow[] {
    return this.db.query<MessageRow, [string, string]>(`${MESSAGE} WHERE platform = ? AND state = ? ORDER BY rowid`).all(this.platform, state).filter((m) => user === undefined || m.user === user);
  }

  /** Given to a turn: its text is in the conversation from here on. */
  running(id: string, run: string): void {
    this.db.query("UPDATE messenger_messages SET state = 'running', run = ?, text = '' WHERE platform = ? AND id = ?").run(run, this.platform, id);
  }

  done(id: string): void {
    this.db.query("UPDATE messenger_messages SET state = 'done', text = '' WHERE platform = ? AND id = ?").run(this.platform, id);
  }

  /** Keeps an answer until it is sent; one with this id already is left as it is. `message`: what it was the last word on. */
  answer(a: Pick<AnswerRow, "id" | "user" | "text" | "at">, message?: string): void {
    this.db.transaction(() => {
      this.db.query("INSERT OR IGNORE INTO messenger_answers (platform, id, user, text, at) VALUES (?, ?, ?, ?, ?)").run(this.platform, a.id, a.user, a.text, a.at);
      if (message !== undefined) this.done(message);
      this.db.query("DELETE FROM messenger_answers WHERE platform = ? AND at < ? AND sent = 1").run(this.platform, a.at - KEEP_MS);
    })();
  }

  /** In the order they were given. */
  unsent(): AnswerRow[] {
    return this.db.query<AnswerRow, [string]>("SELECT id, user, text, at, parts, tried FROM messenger_answers WHERE platform = ? AND sent = 0 ORDER BY rowid").all(this.platform);
  }

  tried(id: string, parts: number, at: number | null): void {
    this.db.query("UPDATE messenger_answers SET parts = ?, tried = ? WHERE platform = ? AND id = ?").run(parts, at, this.platform, id);
  }

  sent(id: string): void {
    this.db.query("UPDATE messenger_answers SET sent = 1, text = '' WHERE platform = ? AND id = ?").run(this.platform, id);
  }

  ignored(): { reason: Ignored; count: number; lastAt: number }[] {
    return this.db.query<{ reason: Ignored; count: number; lastAt: number }, [string]>("SELECT reason, count, last_at AS lastAt FROM messenger_ignored WHERE platform = ? ORDER BY reason").all(this.platform);
  }

  ignore(reason: Ignored, at: number): void {
    this.db.query("INSERT INTO messenger_ignored (platform, reason, count, last_at) VALUES (?, ?, 1, ?) ON CONFLICT DO UPDATE SET count = count + 1, last_at = excluded.last_at").run(this.platform, reason, at);
  }
}
