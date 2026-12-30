import type { Database } from "bun:sqlite";
import { decode, lenient, number, object } from "../decode.ts";
import type { Usage } from "../runtimes/types.ts";
import { addMissingColumns } from "../sqlite.ts";
import { type RestorePoint, isPersonLine, snapshotsOfLines } from "./rewind.ts";

/**
 * Each Developer turn of a session as the Server saw it end (docs/develop.md#transcript): its run,
 * when it ran, how it ended, and what the runtime reported it used. A runtime's own record of the
 * conversation holds none of this (Claude Code writes no `result` line to it), so the transcript
 * route takes it from here and places it on the turn the run started, by the run's id (the turn
 * snapshot's) or by the run's time, as it places snapshots. The runtime's own id for the turn
 * (`runtimeTurn`, Codex's turn id) is kept too: it names the turn in Codex's record, which carries
 * no times the page can read.
 *
 * Written by `DevelopStatus` when a session's run ends; a row goes with its session (a trigger).
 */

export type TurnFigures = {
  /** The run's wall time, from its start to its end. */
  durationMs: number;
  /** `done`, `error`, `stopped`, … as the run ended. */
  status: string;
  model?: string;
  usage?: Usage;
  costUsd?: number;
  /** The cost is worked out at list prices: the runtime did not say the turn's own. */
  estimated?: boolean;
};

export type LoggedTurn = TurnFigures & {
  runId: string;
  sessionId: number;
  startedAt: number;
  endedAt: number;
  /** The runtime's id of the turn (Codex), when its stream named one. */
  runtimeTurn?: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS develop_turns (
  run_id       TEXT PRIMARY KEY,
  session_id   INTEGER NOT NULL,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER NOT NULL,
  status       TEXT NOT NULL,
  model        TEXT,
  usage        TEXT,
  cost_usd     REAL,
  runtime_turn TEXT
);
CREATE INDEX IF NOT EXISTS develop_turns_session ON develop_turns(session_id, started_at);
CREATE TRIGGER IF NOT EXISTS develop_turns_gone AFTER DELETE ON develop_sessions BEGIN DELETE FROM develop_turns WHERE session_id = OLD.id; END;
`;

/** The newest turns a session keeps; older ones go (their turns then show their duration only). */
export const TURNS_KEPT = 2_000;

type Row = { run_id: string; session_id: number; started_at: number; ended_at: number; status: string; model: string | null; usage: string | null; cost_usd: number | null; runtime_turn: string | null; estimated: number };

const usageDecoder = object({ inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number });

function usageOf(json: string | null): Usage | undefined {
  if (!json) return undefined;
  try {
    return decode(json, lenient(usageDecoder), "develop turn usage") ?? undefined;
  } catch {
    return undefined;
  }
}

const turnOf = (r: Row): LoggedTurn => {
  const usage = usageOf(r.usage);
  return {
    runId: r.run_id,
    sessionId: r.session_id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: Math.max(0, r.ended_at - r.started_at),
    status: r.status,
    ...(r.model ? { model: r.model } : {}),
    ...(usage ? { usage } : {}),
    ...(r.cost_usd !== null ? { costUsd: r.cost_usd, ...(r.estimated ? { estimated: true } : {}) } : {}),
    ...(r.runtime_turn ? { runtimeTurn: r.runtime_turn } : {}),
  };
};

/** The turns' table (the sessions' table must exist: the store makes it first). */
export class TurnLog {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    addMissingColumns(db, "develop_turns", { estimated: "INTEGER NOT NULL DEFAULT 0" });
  }

  add(t: Omit<LoggedTurn, "durationMs">): void {
    this.db
      .query("INSERT INTO develop_turns (run_id, session_id, started_at, ended_at, status, model, usage, cost_usd, runtime_turn, estimated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET ended_at = excluded.ended_at, status = excluded.status, model = excluded.model, usage = excluded.usage, cost_usd = excluded.cost_usd, runtime_turn = excluded.runtime_turn, estimated = excluded.estimated")
      .run(t.runId, t.sessionId, t.startedAt, Math.max(t.startedAt, t.endedAt), t.status, t.model ?? null, t.usage ? JSON.stringify(t.usage) : null, t.costUsd ?? null, t.runtimeTurn ?? null, t.estimated ? 1 : 0);
    this.db.query("DELETE FROM develop_turns WHERE session_id = ? AND run_id NOT IN (SELECT run_id FROM develop_turns WHERE session_id = ? ORDER BY started_at DESC LIMIT ?)").run(t.sessionId, t.sessionId, TURNS_KEPT);
  }

  /** A session's turns, oldest first. */
  of(sessionId: number): LoggedTurn[] {
    return this.db.query<Row, [number]>("SELECT * FROM develop_turns WHERE session_id = ? ORDER BY started_at, run_id").all(sessionId).map(turnOf);
  }
}

/** What a turn's footer shows, as the transcript route puts it on the turn's message (`turn`). */
export const figuresOf = (t: LoggedTurn): TurnFigures => ({ durationMs: t.durationMs, status: t.status, ...(t.model ? { model: t.model } : {}), ...(t.usage ? { usage: t.usage } : {}), ...(t.costUsd !== undefined ? { costUsd: t.costUsd, ...(t.estimated ? { estimated: true } : {}) } : {}) });

/**
 * Which line of a transcript starts which logged turn, and which lines are messages added to a turn
 * while it ran (`"steer"`). A turn's line is the one its snapshot was placed on (`snapshots`, from
 * `snapshotsOfLines`), matched by the snapshot's run; a turn without one (a directory that is not a
 * git repository, a pruned snapshot) gets the first message of the person's written while its run
 * ran, by the same rule. Every later message of the person's written before the run ended, and
 * before the next turn's line, was added to that run: the runtime may record it as a turn of its own
 * (Claude Code starts its next turn with a message that came at the end of one), the page does not.
 */
export function placeTurns(lines: unknown[], turns: LoggedTurn[], snapshots: Map<number, number>, snaps: Pick<RestorePoint, "n" | "runId">[]): Map<number, LoggedTurn | "steer"> {
  const out = new Map<number, LoggedTurn | "steer">();
  if (!turns.length) return out;
  const byRun = new Map(turns.map((t) => [t.runId, t]));
  const runOf = new Map(snaps.map((p) => [p.n, p.runId]));
  const starts = new Map<LoggedTurn, number>();
  for (const [i, n] of snapshots) {
    const t = byRun.get(runOf.get(n) ?? "");
    if (t && !starts.has(t)) starts.set(t, i);
  }
  const rest = turns.filter((t) => !starts.has(t));
  if (rest.length) {
    const masked = lines.map((l, i) => (snapshots.has(i) ? null : l));
    for (const [i, k] of snapshotsOfLines(masked, rest.map((t, k) => ({ n: k, atMs: t.startedAt, untilMs: t.endedAt + 1 })))) starts.set(rest[k]!, i);
  }
  const startLines = new Set([...starts.values(), ...snapshots.keys()]);
  const timeOf = (l: unknown): number | null => {
    const ts = l && typeof l === "object" ? (l as Record<string, unknown>).timestamp : undefined;
    const t = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    return Number.isFinite(t) ? t : null;
  };
  for (const [t, i] of starts) {
    out.set(i, t);
    for (let j = i + 1; j < lines.length; j++) {
      if (startLines.has(j)) break;
      const at = timeOf(lines[j]);
      if (at !== null && at > t.endedAt) break;
      if (at !== null && isPersonLine(lines[j])) out.set(j, "steer");
    }
  }
  return out;
}
