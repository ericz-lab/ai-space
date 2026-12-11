import type { Database } from "bun:sqlite";
import type { TeamPermission } from "../team/store.ts";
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
  model        TEXT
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
];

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
  permission: TeamPermission;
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
};
type NoteRow = { delegation_id: number; seq: number; at: number; kind: string; text: string; taken: number | null; read_at: number | null; reason: string | null };

export class DelegationStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(delegations)").all();
    for (const [column, decl] of ADDED) if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE delegations ADD COLUMN ${column} ${decl}`);
  }

  /** `toAgent` is the agent on its machine (`<app>/<agent>`); `toMachine` the peer it runs on, empty for this Space. */
  create(d: Pick<Delegation, "fromAgent" | "fromSession" | "fromRun" | "toAgent" | "toRole" | "toTitle" | "permission" | "orderId" | "continued"> & { toMachine?: string; raceId?: number | null; model?: string | null }, brief: string): Delegation {
    const at = this.now();
    const id = this.db.transaction(() => {
      const r = this.db
        .query("INSERT INTO delegations (from_agent, from_session, from_run, to_agent, to_role, to_title, to_machine, state, permission, order_id, continued, created_at, race_id, model) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)")
        .run(d.fromAgent, d.fromSession, d.fromRun, d.toAgent, d.toRole, d.toTitle, d.toMachine ?? "", d.permission, d.orderId, d.continued, at, d.raceId ?? null, d.model ?? null);
      const id = Number(r.lastInsertRowid);
      this.db.query("INSERT INTO delegation_notes (delegation_id, seq, at, kind, text) VALUES (?, 1, ?, 'brief', ?)").run(id, at, brief);
      return id;
    })();
    return this.get(id)!;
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

  /** A race's racers, in lane order. */
  ofRace(raceId: number): Delegation[] {
    return this.db.query<Row, [number]>("SELECT * FROM delegations WHERE race_id = ? ORDER BY id").all(raceId).map(delegationOf);
  }

  /** The delegations not ended, and the ended ones whose result was never handled (a restart in between). */
  unsettled(): Delegation[] {
    return this.db.query<Row, []>("SELECT * FROM delegations WHERE state IN ('running', 'waiting') OR delivered IS NULL ORDER BY id").all().map(delegationOf);
  }

  recent(limit = 50): Delegation[] {
    return this.db.query<Row, [number]>("SELECT * FROM delegations ORDER BY id DESC LIMIT ?").all(limit).map(delegationOf);
  }

  patch(id: number, p: Partial<Pick<Delegation, "toSession" | "runId" | "state" | "delivered" | "endedAt" | "fromSession" | "toSeq" | "unreachableSince">>): void {
    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    const map: Record<string, string> = { toSession: "to_session", runId: "run_id", state: "state", delivered: "delivered", endedAt: "ended_at", fromSession: "from_session", toSeq: "to_seq", unreachableSince: "unreachable_since" };
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined) continue;
      cols.push(`${map[k]} = ?`);
      vals.push(v as string | number | null);
    }
    if (cols.length) this.db.query(`UPDATE delegations SET ${cols.join(", ")} WHERE id = ?`).run(...vals, id);
  }

  /** A delegator's session got a new id from its runtime: its delegations follow it. */
  renameSession(agent: string, from: string, to: string): void {
    this.db.query("UPDATE delegations SET from_session = ? WHERE from_agent = ? AND from_session = ?").run(to, agent, from);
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

  /** The oldest message taken and not yet read whose text is `text` (else the oldest one): it is read now. */
  markRead(id: number, text: string): DelegationNote | undefined {
    const open = this.notes(id).filter((n) => n.kind === "say" && n.taken && n.readAt === null);
    const hit = open.find((n) => n.text.trim() === text.trim()) ?? open[0];
    if (!hit) return undefined;
    this.db.query("UPDATE delegation_notes SET read_at = ? WHERE delegation_id = ? AND seq = ?").run(this.now(), id, hit.seq);
    return { ...hit, readAt: this.now() };
  }
}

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
    permission: r.permission === "edit" || r.permission === "full" ? r.permission : "ask",
    orderId: r.order_id,
    continued: r.continued,
    delivered: (["steered", "turn", "held", "skipped", "race"] as const).find((x) => x === r.delivered) ?? null,
    createdAt: r.created_at,
    endedAt: r.ended_at,
    toSeq: r.to_seq ?? 0,
    unreachableSince: r.unreachable_since ?? null,
    raceId: r.race_id ?? null,
    model: r.model ?? null,
  };
}

function noteOf(r: NoteRow): DelegationNote {
  return { delegationId: r.delegation_id, seq: r.seq, at: r.at, kind: r.kind as NoteKind, text: r.text, taken: r.taken === null ? null : r.taken === 1, readAt: r.read_at, reason: r.reason };
}
