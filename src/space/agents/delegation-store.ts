import type { Database } from "bun:sqlite";
import { LEVELS, type Level } from "../permissions/types.ts";
import { addMissingColumns } from "../sqlite.ts";
import { DELEGATION_STATES, type DelegationState, type NoteKind } from "./delegation-view.ts";

/*
 * The delegation record (docs/orders.md#delegation): `delegations` and `delegation_notes` in space.db.
 * The brief is note 1 and is never rewritten; every added message, the stop and the result are
 * appended. The service that writes it is `delegations.ts`.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS delegations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  from_agent   TEXT NOT NULL,
  from_session TEXT,
  from_run     TEXT,
  to_agent     TEXT NOT NULL,
  to_role      TEXT NOT NULL,
  to_title     TEXT NOT NULL DEFAULT '',
  to_machine   TEXT NOT NULL DEFAULT '',
  to_session   TEXT,
  run_id       TEXT,
  state        TEXT NOT NULL,
  permission   TEXT NOT NULL DEFAULT 'ask',
  order_id     INTEGER,
  continued    INTEGER,
  delivered    TEXT,
  created_at   INTEGER NOT NULL,
  ended_at     INTEGER,
  to_seq       INTEGER NOT NULL DEFAULT 0,
  unreachable_since INTEGER,
  race_id      INTEGER,
  model        TEXT,
  parent_id    INTEGER,
  root_agent   TEXT,
  root_session TEXT,
  depth        INTEGER NOT NULL DEFAULT 1,
  from_level   TEXT,
  request_id   TEXT
);
CREATE INDEX IF NOT EXISTS delegations_from ON delegations(from_agent, from_session, id);
CREATE TABLE IF NOT EXISTS delegation_notes (
  delegation_id INTEGER NOT NULL,
  seq           INTEGER NOT NULL,
  at            INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  text          TEXT NOT NULL,
  taken         INTEGER,
  read_at       INTEGER,
  reason        TEXT,
  PRIMARY KEY (delegation_id, seq)
);
`;

/** Columns added after phase 2; each is added once to an older table. */
const ADDED: [column: string, decl: string][] = [
  ["to_seq", "INTEGER NOT NULL DEFAULT 0"],
  ["unreachable_since", "INTEGER"],
  ["race_id", "INTEGER"],
  ["model", "TEXT"],
  ["parent_id", "INTEGER"],
  ["root_agent", "TEXT"],
  ["root_session", "TEXT"],
  ["depth", "INTEGER NOT NULL DEFAULT 1"],
  ["from_level", "TEXT"],
  ["request_id", "TEXT"],
];

/** The root has as many conversations running as it may (`create` with a `limit`). */
export class ChildLimitError extends Error {}

export type Delegation = {
  id: number;
  fromAgent: string;
  fromSession: string | null;
  fromRun: string | null;
  toAgent: string;
  toRole: string;
  toTitle: string;
  toMachine: string;
  toSession: string | null;
  runId: string | null;
  state: DelegationState;
  /** What the delegate runs with. */
  permission: Level;
  orderId: number | null;
  continued: number | null;
  /** `race`: a racer's result, delivered with its race's (docs/orders.md#race). */
  delivered: "steered" | "turn" | "held" | "skipped" | "race" | null;
  createdAt: number;
  endedAt: number | null;
  /** A delegate on another machine: the last event of its run whose effect (a message read) is recorded. */
  toSeq: number;
  /** A delegate on another machine: since when its machine does not answer; null while it does. */
  unreachableSince: number | null;
  /** A racer: the race it runs in (`delegation_races`). */
  raceId: number | null;
  /** The model it was started on when one was given (a racer's), else null: the member's. */
  model: string | null;
  /** The delegation whose delegate started this one; null when a conversation nobody started did. */
  parentId: number | null;
  /** The conversation all of it started from (docs/orders.md#children-of-children): `from` itself at depth 1. */
  rootAgent: string;
  rootSession: string | null;
  /** 1 for a child of that conversation, 2 for a child's child. */
  depth: number;
  /** The level the turn that started it ran at, which its result's turn runs at; null in rows older than this. */
  fromLevel: Level | null;
  /** A delegate on another machine: the id its turn was asked for under (sent.ts), by which the machine tells whether it has it; null in rows older than this. */
  requestId: string | null;
};

export type DelegationNote = { delegationId: number; seq: number; at: number; kind: NoteKind; text: string; taken: boolean | null; readAt: number | null; reason: string | null };

type Row = {
  id: number;
  from_agent: string;
  from_session: string | null;
  from_run: string | null;
  to_agent: string;
  to_role: string;
  to_title: string;
  to_machine: string;
  to_session: string | null;
  run_id: string | null;
  state: string;
  permission: string;
  order_id: number | null;
  continued: number | null;
  delivered: string | null;
  created_at: number;
  ended_at: number | null;
  to_seq: number;
  unreachable_since: number | null;
  race_id: number | null;
  model: string | null;
  parent_id: number | null;
  root_agent: string | null;
  root_session: string | null;
  depth: number;
  from_level: string | null;
  request_id: string | null;
};
type NoteRow = { delegation_id: number; seq: number; at: number; kind: string; text: string; taken: number | null; read_at: number | null; reason: string | null };

export class DelegationStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
    addMissingColumns(db, "delegations", Object.fromEntries(ADDED));
    db.exec("CREATE INDEX IF NOT EXISTS delegations_root ON delegations(root_session, id)");
    // Rows from before a delegate could delegate: each started from its own delegator's session.
    db.exec("UPDATE delegations SET root_agent = from_agent, root_session = from_session WHERE root_agent IS NULL");
  }

  /**
   * `toAgent` is the agent on its machine (`<app>/<agent>`); `toMachine` the peer it runs on, empty for
   * this Space. Without a `parentId` the row starts at its own session. `limit`: at most that many may
   * run under its root with it, counted with the insert; `ChildLimitError` when there is no place.
   */
  create(
    d: Pick<Delegation, "fromAgent" | "fromSession" | "fromRun" | "toAgent" | "toRole" | "toTitle" | "permission" | "orderId" | "continued"> & Partial<Pick<Delegation, "toMachine" | "raceId" | "model" | "parentId" | "rootAgent" | "rootSession" | "depth" | "fromLevel">>,
    brief: string,
    limit = Number.POSITIVE_INFINITY,
  ): Delegation {
    const at = this.now();
    const root = d.rootAgent !== undefined ? { agent: d.rootAgent, session: d.rootSession ?? null } : { agent: d.fromAgent, session: d.fromSession };
    const id = this.db.transaction(() => {
      if (root.session !== null && this.runningUnder(root.agent, root.session) >= limit) throw new ChildLimitError(`no place under ${root.agent}`);
      const r = this.db
        .query("INSERT INTO delegations (from_agent, from_session, from_run, to_agent, to_role, to_title, to_machine, state, permission, order_id, continued, created_at, race_id, model, parent_id, root_agent, root_session, depth, from_level) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(d.fromAgent, d.fromSession, d.fromRun, d.toAgent, d.toRole, d.toTitle, d.toMachine ?? "", d.permission, d.orderId, d.continued, at, d.raceId ?? null, d.model ?? null, d.parentId ?? null, root.agent, root.session, d.depth ?? 1, d.fromLevel ?? null);
      const id = Number(r.lastInsertRowid);
      this.db.query("INSERT INTO delegation_notes (delegation_id, seq, at, kind, text) VALUES (?, 1, ?, 'brief', ?)").run(id, at, brief);
      return id;
    })();
    return this.get(id)!;
  }

  /** How many run under a root now, at any depth. */
  runningUnder(agent: string, session: string): number {
    return this.db.query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM delegations WHERE root_agent = ? AND root_session = ? AND state IN ('running', 'waiting')").get(agent, session)?.n ?? 0;
  }

  get(id: number): Delegation | undefined {
    const row = this.db.query<Row, [number]>("SELECT * FROM delegations WHERE id = ?").get(id);
    return row ? delegationOf(row) : undefined;
  }

  /** A session's delegations, oldest first. */
  ofSession(agent: string | null, session: string): Delegation[] {
    const rows = agent
      ? this.db.query<Row, [string, string]>("SELECT * FROM delegations WHERE from_agent = ? AND from_session = ? ORDER BY id").all(agent, session)
      : this.db.query<Row, [string]>("SELECT * FROM delegations WHERE from_session = ? ORDER BY id").all(session);
    return rows.map(delegationOf);
  }

  /** Everything a session started, at any depth, oldest first. */
  under(session: string): Delegation[] {
    return this.db.query<Row, [string, string]>("SELECT * FROM delegations WHERE from_session = ? OR root_session = ? ORDER BY id").all(session, session).map(delegationOf);
  }

  /** The delegation a conversation of this Space is the delegate's of: the newest one that ran on its session. */
  ofDelegate(agent: string, session: string): Delegation | undefined {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM delegations WHERE to_agent = ? AND to_machine = '' AND to_session = ? ORDER BY id DESC LIMIT 1").get(agent, session);
    return row ? delegationOf(row) : undefined;
  }

  /** The delegation a run of this Space is the delegate's turn of. */
  ofRun(runId: string): Delegation | undefined {
    const row = this.db.query<Row, [string]>("SELECT * FROM delegations WHERE run_id = ? AND to_machine = '' ORDER BY id DESC LIMIT 1").get(runId);
    return row ? delegationOf(row) : undefined;
  }

  /** What a delegate started that still has something to tell it: running, or ended with its result not handled yet. */
  openChildren(id: number): Delegation[] {
    return this.db.query<Row, [number]>("SELECT * FROM delegations WHERE parent_id = ? AND delivered IS NULL ORDER BY id").all(id).map(delegationOf);
  }

  /** Everything a delegate started, oldest first. */
  childrenOf(id: number): Delegation[] {
    return this.db.query<Row, [number]>("SELECT * FROM delegations WHERE parent_id = ? ORDER BY id").all(id).map(delegationOf);
  }

  /** The sessions of an agent that an open delegation goes back to or runs on. */
  openSessions(agent: string): string[] {
    return this.db
      .query<{ sid: string }, [string, string]>("SELECT from_session AS sid FROM delegations WHERE from_agent = ? AND delivered IS NULL AND from_session IS NOT NULL UNION SELECT to_session FROM delegations WHERE to_agent = ? AND to_machine = '' AND delivered IS NULL AND to_session IS NOT NULL")
      .all(agent, agent)
      .map((r) => r.sid);
  }

  /** A race's racers, in lane order. */
  ofRace(raceId: number): Delegation[] {
    return this.db.query<Row, [number]>("SELECT * FROM delegations WHERE race_id = ? ORDER BY id").all(raceId).map(delegationOf);
  }

  /** The delegations not ended, and the ended ones whose result was never handled (a restart in between): a child's child before the child. */
  unsettled(): Delegation[] {
    return this.db.query<Row, []>("SELECT * FROM delegations WHERE state IN ('running', 'waiting') OR delivered IS NULL ORDER BY depth DESC, id").all().map(delegationOf);
  }

  recent(limit = 50): Delegation[] {
    return this.db.query<Row, [number]>("SELECT * FROM delegations ORDER BY id DESC LIMIT ?").all(limit).map(delegationOf);
  }

  patch(id: number, p: Partial<Pick<Delegation, "toSession" | "runId" | "state" | "delivered" | "endedAt" | "toSeq" | "unreachableSince" | "requestId">>): void {
    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    const map: Record<string, string> = { toSession: "to_session", runId: "run_id", state: "state", delivered: "delivered", endedAt: "ended_at", toSeq: "to_seq", unreachableSince: "unreachable_since", requestId: "request_id" };
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined) continue;
      cols.push(`${map[k]} = ?`);
      vals.push(v as string | number | null);
    }
    if (cols.length) this.db.query(`UPDATE delegations SET ${cols.join(", ")} WHERE id = ?`).run(...vals, id);
  }

  /** A session got a new id from its runtime: what it started, and what it was started by, follow it. */
  renameSession(agent: string, from: string, to: string): void {
    this.db.transaction(() => {
      this.db.query("UPDATE delegations SET from_session = ? WHERE from_agent = ? AND from_session = ?").run(to, agent, from);
      this.db.query("UPDATE delegations SET root_session = ? WHERE root_agent = ? AND root_session = ?").run(to, agent, from);
      this.db.query("UPDATE delegations SET to_session = ? WHERE to_agent = ? AND to_machine = '' AND to_session = ?").run(to, agent, from);
    })();
  }

  /** Append a note; the record is never rewritten. */
  note(id: number, kind: NoteKind, text: string, extra: { taken?: boolean; reason?: string } = {}): DelegationNote {
    const seq = (this.db.query<{ n: number | null }, [number]>("SELECT MAX(seq) AS n FROM delegation_notes WHERE delegation_id = ?").get(id)?.n ?? 0) + 1;
    this.db.query("INSERT INTO delegation_notes (delegation_id, seq, at, kind, text, taken, reason) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, seq, this.now(), kind, text, extra.taken === undefined ? null : extra.taken ? 1 : 0, extra.reason ?? null);
    return this.notes(id).find((n) => n.seq === seq)!;
  }

  notes(id: number): DelegationNote[] {
    return this.db.query<NoteRow, [number]>("SELECT * FROM delegation_notes WHERE delegation_id = ? ORDER BY seq").all(id).map(noteOf);
  }

  /**
   * The oldest message taken and not yet read whose text is `text` (else the oldest one): it is read now.
   * One whose taking was never confirmed (`taken` null) counts only by its own text, and was taken then.
   */
  markRead(id: number, text: string): DelegationNote | undefined {
    const open = this.notes(id).filter((n) => n.kind === "say" && n.taken !== false && n.readAt === null);
    const hit = open.find((n) => n.text.trim() === text.trim()) ?? open.find((n) => n.taken);
    if (!hit) return undefined;
    this.db.query("UPDATE delegation_notes SET read_at = ?, taken = 1, reason = NULL WHERE delegation_id = ? AND seq = ?").run(this.now(), id, hit.seq);
    return { ...hit, taken: true, reason: null, readAt: this.now() };
  }
}

const levelOf = (raw: string | null): Level | null => LEVELS.find((l) => l === raw) ?? null;

function delegationOf(r: Row): Delegation {
  return {
    id: r.id,
    fromAgent: r.from_agent,
    fromSession: r.from_session,
    fromRun: r.from_run,
    toAgent: r.to_agent,
    toRole: r.to_role,
    toTitle: r.to_title,
    toMachine: r.to_machine,
    toSession: r.to_session,
    runId: r.run_id,
    state: (DELEGATION_STATES as readonly string[]).includes(r.state) ? (r.state as DelegationState) : "error",
    permission: levelOf(r.permission) ?? "ask",
    orderId: r.order_id,
    continued: r.continued,
    delivered: (["steered", "turn", "held", "skipped", "race"] as const).find((x) => x === r.delivered) ?? null,
    createdAt: r.created_at,
    endedAt: r.ended_at,
    toSeq: r.to_seq ?? 0,
    unreachableSince: r.unreachable_since ?? null,
    raceId: r.race_id ?? null,
    model: r.model ?? null,
    parentId: r.parent_id ?? null,
    rootAgent: r.root_agent ?? r.from_agent,
    rootSession: r.root_session ?? r.from_session,
    depth: r.depth ?? 1,
    fromLevel: levelOf(r.from_level),
    requestId: r.request_id ?? null,
  };
}

function noteOf(r: NoteRow): DelegationNote {
  return { delegationId: r.delegation_id, seq: r.seq, at: r.at, kind: r.kind as NoteKind, text: r.text, taken: r.taken === null ? null : r.taken === 1, readAt: r.read_at, reason: r.reason };
}
