import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { decode, lenient, nullable, number, object, string } from "../decode.ts";
import { kindTraits } from "../runtimes/kinds.ts";
import { isArchivedRollout } from "../runtimes/codex-rollouts.ts";
import { personWords } from "../runtimes/tool-text.ts";
import { abandonedLines, claudeTranscriptPath, readCodexTurns } from "../runtimes/transcripts.ts";
import { type Plan, type RestorePoint, RewindError, dropAll, isPersonLine, listPoints, plan, pointOf, prune, restore, snapshotsOfLines } from "./rewind.ts";
import type { RunsPort } from "./service.ts";
import { topOf } from "./snapshots.ts";
import type { DevelopSession, DevelopStore } from "./store.ts";
import { type TurnFigures, type TurnLog, figuresOf, placeTurns } from "./turn-log.ts";
import { addMissingColumns } from "../sqlite.ts";

/**
 * Checkpoints and rewind of a Develop session (docs/develop.md#checkpoints-and-rewind): going back to
 * before one of its turns, in the files (rewind.ts), in the conversation where the runtime can, or
 * both; undoing that; and restoring any of the session's restore points. It also tells the transcript
 * route which snapshot belongs to which turn, and the chat route where a rewound conversation resumes.
 *
 * The conversation: Claude Code and Codex can go back. Claude Code's print mode takes `--resume <sid>
 * --resume-session-at <assistant message uuid> --fork-session`, which continues a copy of the
 * conversation that ends at that message (the original stays); Codex's app-server takes `thread/fork`
 * with `lastTurnId`, a copy through that turn. So a conversation rewind changes no file and no record
 * of the runtime's: the session's next turn forks there, and until then the session shows the
 * conversation cut at that point. Undo puts the session's conversation back as it was.
 */

export type RewindWhat = "files" | "conversation" | "both";
export const REWIND_WHATS: readonly RewindWhat[] = ["files", "conversation", "both"];

/** What a rewind did, kept per session: the transcript's marker, the "Rewound — Undo" strip. */
export type RewindRecord = {
  id: number;
  sessionId: number;
  at: number;
  /** The turn gone back to before: the person's message (its id in the transcript, its first words). */
  turnUuid: string | null;
  turnText: string;
  /** The turn snapshot restored (files), or the restore point (`turn:3`, `undo:2`). */
  point: string | null;
  what: RewindWhat | "undo" | "restore";
  /** The undo point recorded before the files changed. */
  undo: string | null;
  commitsAfter: number;
  counts: { change: number; remove: number; restore: number } | null;
  exact: boolean;
  /** The conversation before a conversation rewind, for its undo. */
  conversation: { sid: string | null; forkSid: string | null; forkAt: string | null } | null;
  /** Open until the next turn starts: the strip offers Undo while it is. */
  open: boolean;
  undoneAt: number | null;
};

/** A turn that started without a snapshot of its files: taking it took too long, or failed. */
export type MissedSnapshot = { runId: string; /** When the turn was sent (ms). */ at: number; why: "late" | "failed" };

/** The newest of them a session keeps. */
const MISSED_KEPT = 200;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS develop_rewinds (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL,
  at           INTEGER NOT NULL,
  turn_uuid    TEXT,
  turn_text    TEXT NOT NULL DEFAULT '',
  point        TEXT,
  what         TEXT NOT NULL,
  undo         TEXT,
  commits_after INTEGER NOT NULL DEFAULT 0,
  counts       TEXT,
  exact        INTEGER NOT NULL DEFAULT 1,
  conversation TEXT,
  open         INTEGER NOT NULL DEFAULT 1,
  undone_at    INTEGER
);
CREATE INDEX IF NOT EXISTS develop_rewinds_session ON develop_rewinds(session_id, id DESC);
CREATE TABLE IF NOT EXISTS develop_missed_snapshots (
  run_id       TEXT PRIMARY KEY,
  session_id   INTEGER NOT NULL,
  at           INTEGER NOT NULL,
  why          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS develop_missed_snapshots_session ON develop_missed_snapshots(session_id, at DESC);
CREATE TRIGGER IF NOT EXISTS develop_missed_snapshots_gone AFTER DELETE ON develop_sessions BEGIN DELETE FROM develop_missed_snapshots WHERE session_id = OLD.id; END;
`;

type Row = { id: number; session_id: number; at: number; turn_uuid: string | null; turn_text: string; point: string | null; what: string; undo: string | null; commits_after: number; counts: string | null; exact: number; conversation: string | null; open: number; undone_at: number | null };

const countsDecoder = object({ change: number, remove: number, restore: number });
const conversationDecoder = object({ sid: nullable(string), forkSid: nullable(string), forkAt: nullable(string) });
const read = <T>(json: string | null, d: Parameters<typeof lenient<T>>[0], what: string): T | null => {
  if (!json) return null;
  try {
    return decode(json, lenient(d), what) ?? null;
  } catch {
    return null;
  }
};

const WHATS = ["files", "conversation", "both", "undo", "restore"] as const;
const recordOf = (r: Row): RewindRecord => ({
  id: r.id,
  sessionId: r.session_id,
  at: r.at,
  turnUuid: r.turn_uuid,
  turnText: r.turn_text,
  point: r.point,
  what: WHATS.find((w) => w === r.what) ?? "files",
  undo: r.undo,
  commitsAfter: r.commits_after,
  counts: read(r.counts, countsDecoder, "develop rewind counts"),
  exact: !!r.exact,
  conversation: read(r.conversation, conversationDecoder, "develop rewind conversation"),
  open: !!r.open,
  undoneAt: r.undone_at,
});

/** The rewinds' table, the turns without a snapshot, and the session column a conversation rewind needs (`fork_at`). */
export class RewindStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
    addMissingColumns(db, "develop_sessions", { fork_at: "TEXT" });
  }

  forkAt(id: number): string | null {
    return this.db.query<{ fork_at: string | null }, [number]>("SELECT fork_at FROM develop_sessions WHERE id = ?").get(id)?.fork_at ?? null;
  }
  setForkAt(id: number, uuid: string | null): void {
    this.db.query("UPDATE develop_sessions SET fork_at = ? WHERE id = ?").run(uuid, id);
  }

  add(r: Omit<RewindRecord, "id" | "at" | "open" | "undoneAt">): RewindRecord {
    // A newer rewind closes the older one's strip; the session was active (the page reads its files again).
    this.db.query("UPDATE develop_rewinds SET open = 0 WHERE session_id = ?").run(r.sessionId);
    this.db.query("UPDATE develop_sessions SET last_active_at = ? WHERE id = ?").run(this.now(), r.sessionId);
    const row = this.db
      .query<Row, [number, number, string | null, string, string | null, string, string | null, number, string | null, number, string | null]>("INSERT INTO develop_rewinds (session_id, at, turn_uuid, turn_text, point, what, undo, commits_after, counts, exact, conversation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
      .get(r.sessionId, this.now(), r.turnUuid, r.turnText, r.point, r.what, r.undo, r.commitsAfter, r.counts ? JSON.stringify(r.counts) : null, r.exact ? 1 : 0, r.conversation ? JSON.stringify(r.conversation) : null);
    return recordOf(row!);
  }

  list(sessionId: number, limit = 50): RewindRecord[] {
    return this.db.query<Row, [number, number]>("SELECT * FROM develop_rewinds WHERE session_id = ? ORDER BY id DESC LIMIT ?").all(sessionId, limit).map(recordOf);
  }

  open(sessionId: number): RewindRecord | undefined {
    const r = this.db.query<Row, [number]>("SELECT * FROM develop_rewinds WHERE session_id = ? AND open = 1 AND undone_at IS NULL ORDER BY id DESC LIMIT 1").get(sessionId);
    return r ? recordOf(r) : undefined;
  }

  close(sessionId: number): void {
    this.db.query("UPDATE develop_rewinds SET open = 0 WHERE session_id = ? AND open = 1").run(sessionId);
  }

  undone(id: number): void {
    this.db.query("UPDATE develop_rewinds SET open = 0, undone_at = ? WHERE id = ?").run(this.now(), id);
    this.db.query("UPDATE develop_sessions SET last_active_at = ? WHERE id = (SELECT session_id FROM develop_rewinds WHERE id = ?)").run(this.now(), id);
  }

  addMissed(sessionId: number, m: MissedSnapshot): void {
    this.db.query("INSERT OR REPLACE INTO develop_missed_snapshots (run_id, session_id, at, why) VALUES (?, ?, ?, ?)").run(m.runId, sessionId, m.at, m.why);
    this.db.query("DELETE FROM develop_missed_snapshots WHERE session_id = ? AND run_id NOT IN (SELECT run_id FROM develop_missed_snapshots WHERE session_id = ? ORDER BY at DESC LIMIT ?)").run(sessionId, sessionId, MISSED_KEPT);
  }

  /** The session's turns without a snapshot, newest first. */
  missed(sessionId: number): MissedSnapshot[] {
    return this.db.query<{ run_id: string; at: number; why: string }, [number]>("SELECT run_id, at, why FROM develop_missed_snapshots WHERE session_id = ? ORDER BY at DESC").all(sessionId).map((r) => ({ runId: r.run_id, at: r.at, why: r.why === "late" ? "late" : "failed" }));
  }

  removeSession(sessionId: number): void {
    this.db.query("DELETE FROM develop_rewinds WHERE session_id = ?").run(sessionId);
  }
}

/** Why something is not offered, in words the page shows. */
export type Ability = { ok: true } | { ok: false; reason: string; message: string };

export type RewindPreview = {
  turn: { uuid: string; text: string; snapshot: number | null } | null;
  point: string | null;
  files: Ability;
  conversation: Ability & { how?: "fork" | "new" };
  /** The files' plan (counts, paths, staged ones, commits since) when files can be rewound or the plan says why not. */
  plan: (Omit<Plan, "top" | "target"> & { files: Plan["files"] }) | null;
};

type Line = Record<string, unknown>;
const lineRec = (v: unknown): Line | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Line) : undefined);
const personText = (l: Line): string => {
  const c = lineRec(l.message)?.content;
  if (typeof c === "string") return personWords(c);
  return Array.isArray(c) ? personWords(c.map((b) => (lineRec(b)?.type === "text" ? String(lineRec(b)?.text ?? "") : "")).join("")) : "";
};

export type RewindServiceOptions = {
  store: DevelopStore;
  rewinds: RewindStore;
  runs: Pick<RunsPort, "get">;
  /** A runtime's kind by name (`claude-code`, `codex-cli`, …). */
  runtimeKind: (name: string) => string | undefined;
  /** Where Claude Code keeps its transcripts (the home directory); for tests. */
  claudeHome?: string;
  /** Where Codex keeps its rollouts (`CODEX_HOME`); for tests. */
  codexHome?: string;
  /** Each session's turns with their figures and the runtime's turn ids (turn-log.ts); absent: none placed. */
  turns?: Pick<TurnLog, "of">;
  log?: (line: string) => void;
  now?: () => number;
};

/** What the transcript route says of a turn of a runtime whose record it does not serve (Codex), by the runtime's turn id. */
export type RuntimeMarks = { marks: Record<string, { snapshot?: number; /** When its run started (ms): the turn's time, which Codex's messages lack. */ at: number; turn: TurnFigures }>; cutAfter?: string };

export class RewindService {
  /** Directories (repository tops) a restore is changing now: no turn starts in them meanwhile. */
  private readonly busyTops = new Set<string>();

  constructor(private readonly opts: RewindServiceOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private session(id: number): DevelopSession {
    const s = this.opts.store.session(id);
    if (!s) throw new RewindError(404, `no develop session #${id}`, "no-session");
    return s;
  }

  // ---------------------------------------------------------------- what other parts ask

  /** Why a turn cannot start on this session now: a restore is changing its files. */
  busy(s: Pick<DevelopSession, "cwd">): string | null {
    for (const top of this.busyTops) if (s.cwd === top || s.cwd.startsWith(top + sep)) return "a rewind is changing this session's files; send again in a moment";
    return null;
  }

  /** Where the session's next turn resumes its rewound conversation (`--resume-session-at`), when it forks. */
  forkAt(id: number): string | null {
    return this.opts.rewinds.forkAt(id);
  }

  /** A turn started: the last rewind can no longer be undone from the strip (Restore points still can). */
  started(id: number): void {
    this.opts.rewinds.close(id);
  }

  /** The session was deleted: its snapshots and undo points go (git's gc collects the commits later). */
  async removed(s: Pick<DevelopSession, "id" | "cwd">): Promise<void> {
    this.opts.rewinds.removeSession(s.id);
    const top = await topOf(s.cwd).catch(() => null);
    if (top) await dropAll(top, s.id).catch((e: Error) => this.log(`session ${s.id}: its snapshots were not removed: ${e.message}`));
  }

  private log(line: string) {
    (this.opts.log ?? ((l) => console.log(`[develop] ${l}`)))(line);
  }

  // ---------------------------------------------------------------- the transcript

  /** The conversation the page shows: the session's, else the one it forks on its next turn. */
  private source(s: DevelopSession): string | null {
    return s.sid ?? s.forkSid;
  }

  /** The raw lines of the conversation shown, cut where a pending rewind resumes it. */
  private async rawLines(s: DevelopSession): Promise<Line[] | null> {
    const sid = this.source(s);
    if (!sid) return null;
    let path: string;
    try {
      path = claudeTranscriptPath(s.cwd, sid, this.opts.claudeHome ?? homedir());
    } catch {
      return null;
    }
    const f = Bun.file(path);
    if (!(await f.exists())) return null;
    const events: unknown[] = [];
    for (const raw of (await f.text()).split("\n")) {
      if (!raw.trim()) continue;
      try {
        events.push(JSON.parse(raw));
      } catch {
        // a torn last line while the CLI writes
      }
    }
    // As the page reads them (transcript.ts `pageLines`): a branch left in the CLI is nothing to resume at.
    const abandoned = abandonedLines(events);
    const out: Line[] = [];
    for (const ev of events) {
      const l = abandoned.has(ev) ? null : lineRec(ev);
      if (l) out.push(l);
    }
    return this.cut(s, out);
  }

  /** Lines up to and including the message a pending conversation rewind resumes at. */
  private cut<T>(s: DevelopSession, lines: T[]): T[] {
    if (s.sid || !s.forkSid) return lines;
    const at = this.forkAt(s.id);
    if (!at) return lines;
    const i = lines.findIndex((l) => lineRec(l)?.uuid === at);
    return i >= 0 ? lines.slice(0, i + 1) : lines;
  }

  /**
   * The transcript route's lines with, on each message of the person's that has one, the turn
   * snapshot that belongs to it (`snapshot: n`) and the figures of the run it started (`turn`, from the
   * turn log), a message added to a run while it ran marked `steer`; cut where a pending conversation
   * rewind resumes.
   */
  async annotate(s: DevelopSession, lines: Line[] | null): Promise<Line[] | null> {
    if (!lines) return lines;
    const cut = this.cut(s, lines);
    const top = await topOf(s.cwd).catch(() => null);
    const snaps = top ? (await listPoints(top, s.id)).filter((p) => p.kind === "turn") : [];
    const map = snaps.length ? snapshotsOfLines(cut, snaps) : new Map<number, number>();
    const placed = placeTurns(cut, this.opts.turns?.of(s.id) ?? [], map, snaps);
    if (!map.size && !placed.size) return cut;
    return cut.map((l, i) => {
      const n = map.get(i);
      const p = placed.get(i);
      if (n === undefined && !p) return l;
      return { ...l, ...(n !== undefined ? { snapshot: n } : {}), ...(p === "steer" ? { steer: true } : p ? { turn: figuresOf(p) } : {}) };
    });
  }

  /**
   * For a conversation whose record the route does not serve (Codex: the page reads the agent's
   * transcript route, whose messages name their turn), each logged turn by the runtime's turn id with
   * its snapshot and figures, and the turn a pending conversation rewind resumes after. Null when
   * there is nothing to say.
   */
  async runtimeMarks(s: DevelopSession): Promise<RuntimeMarks | null> {
    const logged = (this.opts.turns?.of(s.id) ?? []).filter((t) => t.runtimeTurn);
    const cutAfter = !s.sid && s.forkSid ? this.forkAt(s.id) : null;
    if (!logged.length && !cutAfter) return null;
    const top = logged.length ? await topOf(s.cwd).catch(() => null) : null;
    const snaps = top ? (await listPoints(top, s.id)).filter((p) => p.kind === "turn") : [];
    const marks: RuntimeMarks["marks"] = {};
    for (const t of logged) {
      const snap = snaps.find((p) => p.runId === t.runId);
      marks[t.runtimeTurn!] = { ...(snap ? { snapshot: snap.n } : {}), at: t.startedAt, turn: figuresOf(t) };
    }
    return { marks, ...(cutAfter ? { cutAfter } : {}) };
  }

  /** A Codex conversation's turns in order, up to the one a pending conversation rewind resumes after. */
  private async codexTurns(s: DevelopSession): Promise<{ id: string; text: string }[] | null> {
    const sid = this.source(s);
    const turns = sid ? await readCodexTurns(s.cwd, sid, this.opts.codexHome) : null;
    if (!turns) return null;
    const at = !s.sid && s.forkSid ? this.forkAt(s.id) : null;
    const i = at ? turns.findIndex((t) => t.id === at) : -1;
    return i >= 0 ? turns.slice(0, i + 1) : turns;
  }

  // ---------------------------------------------------------------- what can be done

  /** Why nothing may change now: a turn on these files, or another rewind of them. */
  private running(s: DevelopSession, top: string | null): string | null {
    return this.turnRunning(s, top) ?? (top && this.busyTops.has(top) ? "another rewind is changing these files" : null);
  }

  private turnRunning(s: DevelopSession, top: string | null): string | null {
    const runningRun = (x: DevelopSession) => !!x.runId && this.opts.runs.get(x.runId)?.status === "running";
    if (runningRun(s)) return "a turn is running: stop it or wait for it to end";
    if (top) {
      const root = resolve(top); // git writes `C:/repo` on Windows, a session's directory is `C:\repo`
      const other = this.opts.store.sessions().find((x) => x.id !== s.id && (x.cwd === root || x.cwd.startsWith(root + sep)) && runningRun(x));
      if (other) return `a turn of session #${other.id} is running in the same repository: wait for it to end`;
    }
    return null;
  }

  /** Can the conversation go back to before the person's message `uuid`; where it resumes then. */
  private async conversationAbility(s: DevelopSession, uuid: string | null): Promise<{ ability: Ability & { how?: "fork" | "new" }; resumeAt: string | null; text: string; lines: Line[] | null }> {
    const no = (reason: string, message: string) => ({ ability: { ok: false as const, reason, message }, resumeAt: null, text: "", lines: null });
    const rewind = s.runtime ? kindTraits(this.opts.runtimeKind(s.runtime))?.rewind : undefined;
    if (!this.source(s)) return no("no-conversation", "this session has no conversation yet");
    if (rewind === "codex-turns") {
      // Codex names a turn by its id; the copy goes through the turn before it (`thread/fork` with `lastTurnId`).
      if (!uuid) return no("no-turn", "pick a message of yours to go back to");
      const turns = await this.codexTurns(s);
      if (!turns) return no("no-transcript", "the conversation's record cannot be read");
      const sid = this.source(s)!;
      if (await isArchivedRollout(sid, this.opts.codexHome)) return no("archived", `Codex has archived this conversation: run \`codex unarchive ${sid}\` first`);
      const i = turns.findIndex((t) => t.id === uuid);
      if (i < 0) return no("no-turn", "that turn is not in this conversation");
      const resumeAt = i > 0 ? turns[i - 1]!.id : null;
      return { ability: { ok: true, how: resumeAt ? "fork" : "new" }, resumeAt, text: turns[i]!.text.trim().slice(0, 200), lines: null };
    }
    if (rewind !== "claude-lines") return no("runtime", `${s.runtime ?? "this runtime"} cannot resume a conversation at an earlier message; only Claude Code and Codex can`);
    if (!uuid) return no("no-turn", "pick a message of yours to go back to");
    const lines = await this.rawLines(s);
    if (!lines) return no("no-transcript", "the conversation's record cannot be read");
    const i = lines.findIndex((l) => l.uuid === uuid);
    if (i < 0 || !isPersonLine(lines[i])) return no("no-turn", "that message is not in this conversation");
    let resumeAt: string | null = null;
    for (let j = i - 1; j >= 0; j--) {
      const l = lines[j]!;
      if (l.type === "assistant" && l.isSidechain !== true && typeof l.uuid === "string") {
        resumeAt = l.uuid;
        break;
      }
    }
    return { ability: { ok: true, how: resumeAt ? "fork" : "new" }, resumeAt, text: personText(lines[i]!).trim().slice(0, 200), lines };
  }

  /** The snapshot of the turn the person's message `uuid` starts, from the same mapping the transcript route gives. */
  private async snapshotOfTurn(s: DevelopSession, top: string, uuid: string, lines: Line[] | null): Promise<number | null> {
    // Codex: the turn's run, by the turn id the turn log kept, and that run's snapshot.
    if (s.runtime && kindTraits(this.opts.runtimeKind(s.runtime))?.rewind === "codex-turns") {
      const run = this.opts.turns?.of(s.id).find((t) => t.runtimeTurn === uuid)?.runId;
      return run ? ((await listPoints(top, s.id)).find((p) => p.kind === "turn" && p.runId === run)?.n ?? null) : null;
    }
    const all = lines ?? (await this.rawLines(s));
    if (!all) return null;
    const snaps = (await listPoints(top, s.id)).filter((p) => p.kind === "turn");
    const i = all.findIndex((l) => l.uuid === uuid);
    return i >= 0 ? snapshotsOfLines(all, snaps).get(i) ?? null : null;
  }

  /** What going back to before a turn (or to a restore point) would do, and what cannot be done with why. */
  async preview(id: number, req: { turn?: string; point?: string }): Promise<RewindPreview & { top: string | null; target: RestorePoint | null; resumeAt: string | null }> {
    const s = this.session(id);
    const top = await topOf(s.cwd).catch(() => null);
    const conv = req.turn ? await this.conversationAbility(s, req.turn) : { ability: { ok: false as const, reason: "no-turn", message: "a restore point changes files only" }, resumeAt: null, text: "", lines: null };
    let turn: RewindPreview["turn"] = null;
    let target: RestorePoint | null = null;
    let files: Ability = { ok: true };
    if (!top) files = { ok: false, reason: "not-git", message: "this directory is not a git repository: its files have no snapshots to go back to" };
    else if (req.point) target = await pointOf(top, s.id, req.point);
    else if (req.turn) {
      const n = await this.snapshotOfTurn(s, top, req.turn, conv.lines);
      if (n === null) files = { ok: false, reason: "no-snapshot", message: "this turn has no snapshot (it was before snapshots, in the conversation this one was forked from, the snapshot could not be taken in time, or it was pruned)" };
      else target = await pointOf(top, s.id, `turn:${n}`).catch(() => null);
      if (n !== null && !target) files = { ok: false, reason: "no-snapshot", message: "this turn's snapshot was pruned" };
    }
    if (req.turn) turn = { uuid: req.turn, text: conv.text, snapshot: target?.kind === "turn" ? target.n : null };
    const busy = this.running(s, top);
    let p: Plan | null = null;
    if (top && target && files.ok) {
      p = await plan(top, s.cwd, target);
      if (p.refusal) files = { ok: false, reason: p.refusal.reason, message: p.refusal.message };
    }
    if (busy && files.ok) files = { ok: false, reason: "running", message: busy };
    const conversation = busy && conv.ability.ok ? { ok: false as const, reason: "running", message: busy } : conv.ability;
    const planView = p ? (({ top: _t, target: _g, ...rest }) => rest)(p) : null;
    return { turn, point: target?.id ?? req.point ?? null, files, conversation, plan: planView, top, target, resumeAt: conv.resumeAt };
  }

  // ---------------------------------------------------------------- doing it

  /**
   * Change the files of the repository `top` for session `s`: turns are kept out from here on, and one
   * that started since the preview (planning a large repository takes seconds) refuses it.
   */
  private async withTop<T>(s: DevelopSession, top: string, f: () => Promise<T>): Promise<T> {
    if (this.busyTops.has(top)) throw new RewindError(409, "another rewind is changing these files", "running");
    const turn = this.turnRunning(this.session(s.id), top);
    if (turn) throw new RewindError(409, turn, "running");
    this.busyTops.add(top);
    try {
      return await f();
    } finally {
      this.busyTops.delete(top);
    }
  }

  /** Go back to before the person's message `turn`: its files, its conversation, or both. */
  async rewind(id: number, req: { turn: string; what: RewindWhat; expect?: string }): Promise<{ record: RewindRecord; exact: boolean; differ: string[] }> {
    const pre = await this.preview(id, { turn: req.turn });
    const wantFiles = req.what !== "conversation";
    const wantConv = req.what !== "files";
    if (wantFiles && !pre.files.ok) throw new RewindError(409, pre.files.message, pre.files.reason);
    if (wantConv && !pre.conversation.ok) throw new RewindError(409, pre.conversation.message, pre.conversation.reason);
    const s = this.session(id);
    let applied: Awaited<ReturnType<typeof restore>> | null = null;
    if (wantFiles && pre.top && pre.target) {
      const target = pre.target;
      applied = await this.withTop(s, pre.top, () => restore(pre.top!, s.cwd, s.id, target, `rewind to before turn ${target.n}`, { ...(req.expect ? { expect: req.expect } : {}), ...(this.opts.now ? { now: this.opts.now } : {}) }));
    } else {
      // The conversation alone: the same check, with nothing awaited between it and the change.
      const turn = this.running(s, pre.top);
      if (turn) throw new RewindError(409, turn, "running");
    }
    let conversation: RewindRecord["conversation"] = null;
    if (wantConv) {
      conversation = { sid: s.sid, forkSid: s.forkSid, forkAt: this.forkAt(s.id) };
      const source = this.source(s);
      if (pre.resumeAt) {
        this.opts.store.updateSession(s.id, { sid: null, forkSid: source, lastActiveAt: this.now() });
        this.opts.rewinds.setForkAt(s.id, pre.resumeAt);
      } else {
        this.opts.store.updateSession(s.id, { sid: null, forkSid: null, lastActiveAt: this.now() });
        this.opts.rewinds.setForkAt(s.id, null);
      }
    }
    const record = this.opts.rewinds.add({
      sessionId: s.id,
      turnUuid: req.turn,
      turnText: pre.turn?.text ?? "",
      point: pre.target?.id ?? null,
      what: req.what,
      undo: applied?.undo.id ?? null,
      commitsAfter: applied?.plan.commitsAfter ?? pre.plan?.commitsAfter ?? 0,
      counts: applied?.counts ?? null,
      exact: applied?.exact ?? true,
      conversation,
    });
    if (applied && pre.top) await prune(pre.top, s.id).catch(() => []);
    return { record, exact: applied?.exact ?? true, differ: applied?.differ ?? [] };
  }

  /** Put the files back as a restore point has them (files only), through the same guarded path. */
  async restorePoint(id: number, point: string, expect?: string): Promise<{ record: RewindRecord; exact: boolean; differ: string[] }> {
    const pre = await this.preview(id, { point });
    if (!pre.files.ok) throw new RewindError(409, pre.files.message, pre.files.reason);
    const s = this.session(id);
    const target = pre.target!;
    const applied = await this.withTop(s, pre.top!, () => restore(pre.top!, s.cwd, s.id, target, `restore ${target.id}`, { ...(expect ? { expect } : {}), ...(this.opts.now ? { now: this.opts.now } : {}) }));
    await prune(pre.top!, s.id).catch(() => []);
    const record = this.opts.rewinds.add({ sessionId: s.id, turnUuid: null, turnText: target.trigger ?? "", point: target.id, what: "restore", undo: applied.undo.id, commitsAfter: applied.plan.commitsAfter, counts: applied.counts, exact: applied.exact, conversation: null });
    return { record, exact: applied.exact, differ: applied.differ };
  }

  /** Undo the session's last rewind while its strip shows: the files from its undo point, the conversation as it was. */
  async undo(id: number): Promise<{ record: RewindRecord; exact: boolean; differ: string[] }> {
    const s = this.session(id);
    const last = this.opts.rewinds.open(id);
    if (!last) throw new RewindError(409, "there is no rewind to undo: a turn started since, or it was undone (Restore points still lists every undo point)", "nothing-to-undo");
    const top = await topOf(s.cwd).catch(() => null);
    const busy = this.running(s, top);
    if (busy) throw new RewindError(409, busy, "running");
    let exact = true;
    let differ: string[] = [];
    if (last.undo) {
      if (!top) throw new RewindError(409, "the directory is no longer a git repository", "not-git");
      const target = await pointOf(top, s.id, last.undo);
      const applied = await this.withTop(s, top, () => restore(top, s.cwd, s.id, target, `undo ${last.what === "restore" ? `restore ${last.point}` : "rewind"}`, this.opts.now ? { now: this.opts.now } : {}));
      exact = applied.exact;
      differ = applied.differ;
    }
    if (last.conversation) {
      this.opts.store.updateSession(s.id, { sid: last.conversation.sid, forkSid: last.conversation.forkSid, lastActiveAt: this.now() });
      this.opts.rewinds.setForkAt(s.id, last.conversation.forkAt);
    }
    this.opts.rewinds.undone(last.id);
    if (last.undo && top) await prune(top, s.id).catch(() => []);
    return { record: { ...last, open: false, undoneAt: this.now() }, exact, differ };
  }

  /** The session's restore points, newest first, its recent rewinds, and its turns without a snapshot. */
  async points(id: number): Promise<{ git: boolean; points: RestorePoint[]; rewinds: RewindRecord[]; open: RewindRecord | null; missed: MissedSnapshot[] }> {
    const s = this.session(id);
    const top = await topOf(s.cwd).catch(() => null);
    const points = top ? (await listPoints(top, s.id)).sort((a, b) => b.atMs - a.atMs) : [];
    return { git: !!top, points, rewinds: this.opts.rewinds.list(id), open: this.opts.rewinds.open(id) ?? null, missed: this.opts.rewinds.missed(id) };
  }

  /** Drop the oldest points beyond the caps now (or all of them). */
  async prune(id: number, all = false): Promise<{ removed: string[] }> {
    const s = this.session(id);
    const top = await topOf(s.cwd).catch(() => null);
    if (!top) return { removed: [] };
    if (this.running(s, top)) throw new RewindError(409, "a turn is running: prune when it ended", "running");
    if (all) {
      const ids = (await listPoints(top, s.id)).map((p) => p.id);
      await dropAll(top, s.id);
      return { removed: ids };
    }
    return { removed: await prune(top, s.id) };
  }
}
