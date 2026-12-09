import type { Database } from "bun:sqlite";

/**
 * Groups in Orders (docs/orders.md#groups): a chat of the person with several team members. A group is
 * a row of `order_topics` with `kind = 'group'` (title, state, summary, archived, its lead's role in
 * `group_lead`); this store keeps the rest in `space.db`:
 *
 * - `order_group_members`: who is in it, in the order they were added, each with its own session of
 *   the group and `seen`, the last `seq` of the group's messages it was given.
 * - `order_group_messages`: what was said, and the turns waiting to be taken. A row is the person's
 *   message (`speaker = 'person'`), a member's turn (`speaker` = its role: `pending` until it starts,
 *   `running`, then `done`, `error`, `stopped` or `cancelled`), or a pause (`speaker = 'space'`,
 *   `status = 'held'`: a hand-over held at the bound). `seq` is given when a row is said (the person's
 *   at once, a turn's when it ends), so "what was said since a member's last turn" is in the order it
 *   was said, whatever order the turns were queued in.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS order_group_members (
  topic_id   INTEGER NOT NULL,
  role       TEXT NOT NULL,
  agent      TEXT NOT NULL,
  position   INTEGER NOT NULL,
  session_id TEXT,
  seen       INTEGER NOT NULL DEFAULT 0,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (topic_id, role)
);
CREATE TABLE IF NOT EXISTS order_group_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id   INTEGER NOT NULL,
  speaker    TEXT NOT NULL,
  agent      TEXT,
  text       TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL,
  trigger    TEXT,
  cause      INTEGER,
  run_id     TEXT,
  client_id  TEXT UNIQUE,
  seq        INTEGER,
  created_at INTEGER NOT NULL,
  ended_at   INTEGER,
  error      TEXT
);
CREATE INDEX IF NOT EXISTS order_group_messages_topic ON order_group_messages(topic_id, id);
`;

/** Who speaks: the person, a member (its role), or the Space itself (a pause). */
export const PERSON = "person";
export const SPACE_SPEAKER = "space";

/** A row's status: the person's words are `said`; a turn goes pending → running → an end; a pause is `held`. */
export const TURN_ENDS = ["done", "error", "stopped", "cancelled"] as const;
export type GroupMessageStatus = "said" | "pending" | "running" | (typeof TURN_ENDS)[number] | "held";
/** Why a member takes a turn: the person addressed it (or it leads and no one was named), or a member handed over to it. */
export type TurnTrigger = "person" | "agent";

export type GroupMember = { topicId: number; role: string; agent: string; position: number; sessionId: string | null; seen: number; addedAt: number };
export type GroupMessage = {
  id: number;
  topicId: number;
  /** `person`, a member's role, or `space` (a pause). */
  speaker: string;
  /** The member's agent when the turn was queued. */
  agent: string | null;
  text: string;
  status: GroupMessageStatus;
  trigger: TurnTrigger | null;
  /** The message that gave this turn (the person's, or the reply that handed over); for a pause, the reply it held. */
  cause: number | null;
  runId: string | null;
  clientId: string | null;
  /** When it was said, in the group's order; null for a turn not ended yet. */
  seq: number | null;
  createdAt: number;
  endedAt: number | null;
  error: string | null;
};

type MemberRow = { topic_id: number; role: string; agent: string; position: number; session_id: string | null; seen: number; added_at: number };
type MessageRow = { id: number; topic_id: number; speaker: string; agent: string | null; text: string; status: string; trigger: string | null; cause: number | null; run_id: string | null; client_id: string | null; seq: number | null; created_at: number; ended_at: number | null; error: string | null };

export class GroupStore {
  private readonly now: () => number;

  constructor(
    private readonly db: Database,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    db.exec(SCHEMA);
  }

  // ---------------------------------------------------------------- members

  members(topicId: number): GroupMember[] {
    return this.db.query<MemberRow, [number]>("SELECT * FROM order_group_members WHERE topic_id = ? ORDER BY position, added_at").all(topicId).map(memberOf);
  }

  member(topicId: number, role: string): GroupMember | undefined {
    const row = this.db.query<MemberRow, [number, string]>("SELECT * FROM order_group_members WHERE topic_id = ? AND role = ?").get(topicId, role);
    return row ? memberOf(row) : undefined;
  }

  addMember(topicId: number, role: string, agent: string): GroupMember {
    const next = (this.db.query<{ p: number | null }, [number]>("SELECT MAX(position) AS p FROM order_group_members WHERE topic_id = ?").get(topicId)?.p ?? -1) + 1;
    this.db.query("INSERT INTO order_group_members (topic_id, role, agent, position, added_at) VALUES (?, ?, ?, ?, ?)").run(topicId, role, agent, next, this.now());
    return this.member(topicId, role)!;
  }

  removeMember(topicId: number, role: string): void {
    this.db.query("DELETE FROM order_group_members WHERE topic_id = ? AND role = ?").run(topicId, role);
  }

  setSession(topicId: number, role: string, sessionId: string): void {
    this.db.query("UPDATE order_group_members SET session_id = ? WHERE topic_id = ? AND role = ?").run(sessionId, topicId, role);
  }

  setSeen(topicId: number, role: string, seq: number): void {
    this.db.query("UPDATE order_group_members SET seen = MAX(seen, ?) WHERE topic_id = ? AND role = ?").run(seq, topicId, role);
  }

  /** The member's agent as it is now on the team (a member whose team row changed agent follows it). */
  setAgent(topicId: number, role: string, agent: string): void {
    this.db.query("UPDATE order_group_members SET agent = ? WHERE topic_id = ? AND role = ?").run(agent, topicId, role);
  }

  /** Sessions of the members of unarchived groups, of `agent` or of any agent: exempt from the chat sessions' retention. */
  pinnedSessions(agent?: string): string[] {
    const sql = `SELECT m.session_id AS s FROM order_group_members m JOIN order_topics t ON t.id = m.topic_id WHERE t.archived = 0 AND m.session_id IS NOT NULL${agent === undefined ? "" : " AND m.agent = ?"}`;
    const rows = agent === undefined ? this.db.query<{ s: string }, []>(sql).all() : this.db.query<{ s: string }, [string]>(sql).all(agent);
    return rows.map((r) => r.s);
  }

  /** The group a member's session belongs to. */
  groupOfSession(sessionId: string): number | undefined {
    return this.db.query<{ topic_id: number }, [string]>("SELECT topic_id FROM order_group_members WHERE session_id = ?").get(sessionId)?.topic_id;
  }

  // ---------------------------------------------------------------- messages

  message(id: number): GroupMessage | undefined {
    const row = this.db.query<MessageRow, [number]>("SELECT * FROM order_group_messages WHERE id = ?").get(id);
    return row ? messageOf(row) : undefined;
  }

  byClientId(clientId: string): GroupMessage | undefined {
    const row = this.db.query<MessageRow, [string]>("SELECT * FROM order_group_messages WHERE client_id = ?").get(clientId);
    return row ? messageOf(row) : undefined;
  }

  /** A group's rows: what was said in the order it was said, then the turns still to end in the order they were queued. */
  messages(topicId: number): GroupMessage[] {
    return this.db.query<MessageRow, [number]>("SELECT * FROM order_group_messages WHERE topic_id = ? ORDER BY seq IS NULL, seq, id").all(topicId).map(messageOf);
  }

  /** What was said after `seq` (the person's words, members' ended replies, pauses), in order. */
  saidAfter(topicId: number, seq: number): GroupMessage[] {
    return this.db.query<MessageRow, [number, number]>("SELECT * FROM order_group_messages WHERE topic_id = ? AND seq > ? ORDER BY seq").all(topicId, seq).map(messageOf);
  }

  /** The person's words, said now. */
  addPersonMessage(topicId: number, text: string, clientId: string | null): GroupMessage {
    const at = this.now();
    return this.tx(() => messageOf(this.db.query<MessageRow, [number, string, string | null, number, number, number]>("INSERT INTO order_group_messages (topic_id, speaker, text, status, client_id, seq, created_at, ended_at) VALUES (?, 'person', ?, 'said', ?, ?, ?, ?) RETURNING *").get(topicId, text, clientId, this.nextSeq(topicId), at, at)!));
  }

  /** A turn for a member, waiting its turn. */
  addTurn(topicId: number, role: string, agent: string, trigger: TurnTrigger, cause: number): GroupMessage {
    return messageOf(this.db.query<MessageRow, [number, string, string, string, number, number]>("INSERT INTO order_group_messages (topic_id, speaker, agent, status, trigger, cause, created_at) VALUES (?, ?, ?, 'pending', ?, ?, ?) RETURNING *").get(topicId, role, agent, trigger, cause, this.now())!);
  }

  /** A pause: the hand-over to `role` that `cause` asked for is held until the person writes. */
  addHeld(topicId: number, role: string, cause: number): GroupMessage {
    const at = this.now();
    return this.tx(() => messageOf(this.db.query<MessageRow, [number, string, number, number, number, number]>("INSERT INTO order_group_messages (topic_id, speaker, text, status, cause, seq, created_at, ended_at) VALUES (?, 'space', ?, 'held', ?, ?, ?, ?) RETURNING *").get(topicId, role, cause, this.nextSeq(topicId), at, at)!));
  }

  /** A turn started: its run. */
  started(id: number, runId: string): void {
    this.db.query("UPDATE order_group_messages SET status = 'running', run_id = ? WHERE id = ?").run(runId, id);
  }

  /** A turn ended (or did not start): what it said, how it ended; it is said now. */
  ended(id: number, end: { status: "done" | "error" | "stopped"; text: string; error?: string | null }): GroupMessage {
    const cur = this.message(id);
    if (!cur) throw new Error(`unknown group message ${id}`);
    const at = this.now();
    this.tx(() => this.db.query("UPDATE order_group_messages SET status = ?, text = ?, error = ?, seq = ?, ended_at = ? WHERE id = ?").run(end.status, end.text, end.error ?? null, this.nextSeq(cur.topicId), at, id));
    return this.message(id)!;
  }

  /** Turns not started yet are dropped (the person stopped the group, or the member left). */
  cancelPending(topicId: number, role?: string): number {
    const at = this.now();
    return role === undefined
      ? this.db.query("UPDATE order_group_messages SET status = 'cancelled', ended_at = ? WHERE topic_id = ? AND status = 'pending'").run(at, topicId).changes
      : this.db.query("UPDATE order_group_messages SET status = 'cancelled', ended_at = ? WHERE topic_id = ? AND status = 'pending' AND speaker = ?").run(at, topicId, role).changes;
  }

  /** The turns of a group not ended: running first, then pending in the order they were queued. */
  open(topicId: number): GroupMessage[] {
    return this.db.query<MessageRow, [number]>("SELECT * FROM order_group_messages WHERE topic_id = ? AND status IN ('pending', 'running') ORDER BY status = 'pending', id").all(topicId).map(messageOf);
  }

  /** Every group with a turn not ended (for the start). */
  groupsWithOpenTurns(): number[] {
    return this.db.query<{ topic_id: number }, []>("SELECT DISTINCT topic_id FROM order_group_messages WHERE status IN ('pending', 'running') ORDER BY topic_id").all().map((r) => r.topic_id);
  }

  /** The number of member turns handed over by members (not addressed by the person) since the person last wrote. */
  agentTurnsSincePerson(topicId: number): number {
    const last = this.db.query<{ id: number | null }, [number]>("SELECT MAX(id) AS id FROM order_group_messages WHERE topic_id = ? AND speaker = 'person'").get(topicId)?.id ?? 0;
    return this.db.query<{ n: number }, [number, number]>("SELECT COUNT(*) AS n FROM order_group_messages WHERE topic_id = ? AND id > ? AND trigger = 'agent' AND status != 'cancelled'").get(topicId, last)?.n ?? 0;
  }

  /** The last row said (by seq). */
  lastSaid(topicId: number): GroupMessage | undefined {
    const row = this.db.query<MessageRow, [number]>("SELECT * FROM order_group_messages WHERE topic_id = ? AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1").get(topicId);
    return row ? messageOf(row) : undefined;
  }

  count(topicId: number): number {
    return this.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM order_group_messages WHERE topic_id = ? AND status != 'cancelled'").get(topicId)?.n ?? 0;
  }

  private nextSeq(topicId: number): number {
    return (this.db.query<{ s: number | null }, [number]>("SELECT MAX(seq) AS s FROM order_group_messages WHERE topic_id = ?").get(topicId)?.s ?? 0) + 1;
  }

  private tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}

function memberOf(r: MemberRow): GroupMember {
  return { topicId: r.topic_id, role: r.role, agent: r.agent, position: r.position, sessionId: r.session_id, seen: r.seen, addedAt: r.added_at };
}

const STATUSES: readonly string[] = ["said", "pending", "running", ...TURN_ENDS, "held"];

function messageOf(r: MessageRow): GroupMessage {
  return {
    id: r.id,
    topicId: r.topic_id,
    speaker: r.speaker,
    agent: r.agent,
    text: r.text,
    status: (STATUSES.includes(r.status) ? r.status : "error") as GroupMessageStatus,
    trigger: r.trigger === "person" || r.trigger === "agent" ? r.trigger : null,
    cause: r.cause,
    runId: r.run_id,
    clientId: r.client_id,
    seq: r.seq,
    createdAt: r.created_at,
    endedAt: r.ended_at,
    error: r.error,
  };
}
