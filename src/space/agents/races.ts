import type { Database } from "bun:sqlite";
import { array, decode, string } from "../decode.ts";
import { type DelegationState, ENDED_STATES, delegateName, delegationLabel, raceHeader, raceLabel } from "./delegation-view.ts";
import type { Delegation, DelegationStore } from "./delegation-store.ts";
import { DelegationError, type DelegationService, MAX_BRIEF } from "./delegations.ts";
import type { RunCaller } from "./run-tokens.ts";
import { MAX_RACERS, MIN_RACERS, RACE_STATES, type RaceState, type RaceView, type RaceWorktree, type RacerView, racerWorktreeName } from "./race-view.ts";

/**
 * A race (docs/orders.md#race): the same brief given to one team member on two or three models at
 * once, one delegation per model, each in its own worktree. The racers' results are held and come
 * back to the delegator as one message once all of them ended (or the race was stopped), so a race
 * costs one result-triggered turn. The delegator, or the person, then names the winner; the losers'
 * worktrees are listed for the person to remove and never removed here.
 *
 * The racers are ordinary delegations (`delegations.race_id`): `say`, `stop`, approvals, the topic's
 * state and the run token are theirs as for any delegation. This adds the race's record
 * (`delegation_races`), the checks before anything starts, the lane each racer is told, and the
 * one delivery.
 */

/** How long one racer's report may be in the race's message: the three together stay under an order's 20,000. */
const REPORT_IN_MESSAGE = 4_500;
/** Files named per worktree in the race's message. */
const FILES_IN_MESSAGE = 12;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS delegation_races (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  from_agent   TEXT NOT NULL,
  from_session TEXT NOT NULL,
  from_run     TEXT,
  topic_id     INTEGER,
  to_agent     TEXT NOT NULL,
  to_role      TEXT NOT NULL,
  to_title     TEXT NOT NULL DEFAULT '',
  models       TEXT NOT NULL,
  brief        TEXT NOT NULL,
  state        TEXT NOT NULL,
  stopped_by   TEXT,
  delivered    TEXT,
  picked       INTEGER,
  picked_by    TEXT,
  picked_at    INTEGER,
  created_at   INTEGER NOT NULL,
  ended_at     INTEGER
);
CREATE INDEX IF NOT EXISTS delegation_races_from ON delegation_races(from_session, id);
`;

export type Race = {
  id: number;
  fromAgent: string;
  fromSession: string;
  fromRun: string | null;
  topicId: number | null;
  toAgent: string;
  toRole: string;
  toTitle: string;
  models: string[];
  brief: string;
  state: RaceState;
  stoppedBy: "delegator" | "person" | null;
  /** `skipped`: stopped by its delegator, whose stop already answered with what each racer had said. */
  delivered: "steered" | "turn" | "held" | "skipped" | null;
  picked: number | null;
  pickedBy: "delegator" | "person" | null;
  pickedAt: number | null;
  createdAt: number;
  endedAt: number | null;
};

type Row = {
  id: number;
  from_agent: string;
  from_session: string;
  from_run: string | null;
  topic_id: number | null;
  to_agent: string;
  to_role: string;
  to_title: string;
  models: string;
  brief: string;
  state: string;
  stopped_by: string | null;
  delivered: string | null;
  picked: number | null;
  picked_by: string | null;
  picked_at: number | null;
  created_at: number;
  ended_at: number | null;
};

const who = (v: string | null) => (v === "delegator" || v === "person" ? v : null);

function raceOf(r: Row): Race {
  let models: string[] = [];
  try {
    models = decode(r.models, array(string), `race ${r.id}'s models`);
  } catch { /* none */ }
  return {
    id: r.id,
    fromAgent: r.from_agent,
    fromSession: r.from_session,
    fromRun: r.from_run,
    topicId: r.topic_id,
    toAgent: r.to_agent,
    toRole: r.to_role,
    toTitle: r.to_title,
    models,
    brief: r.brief,
    state: (RACE_STATES as readonly string[]).includes(r.state) ? (r.state as RaceState) : "ended",
    stoppedBy: who(r.stopped_by),
    delivered: (["steered", "turn", "held", "skipped"] as const).find((x) => x === r.delivered) ?? null,
    picked: r.picked,
    pickedBy: who(r.picked_by),
    pickedAt: r.picked_at,
    createdAt: r.created_at,
    endedAt: r.ended_at,
  };
}

export class RaceStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
  }

  create(r: Pick<Race, "fromAgent" | "fromSession" | "fromRun" | "topicId" | "toAgent" | "toRole" | "toTitle" | "models" | "brief">): Race {
    const res = this.db
      .query("INSERT INTO delegation_races (from_agent, from_session, from_run, topic_id, to_agent, to_role, to_title, models, brief, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?)")
      .run(r.fromAgent, r.fromSession, r.fromRun, r.topicId, r.toAgent, r.toRole, r.toTitle, JSON.stringify(r.models), r.brief, this.now());
    return this.get(Number(res.lastInsertRowid))!;
  }

  get(id: number): Race | undefined {
    const row = this.db.query<Row, [number]>("SELECT * FROM delegation_races WHERE id = ?").get(id);
    return row ? raceOf(row) : undefined;
  }

  ofSession(session: string): Race[] {
    return this.db.query<Row, [string]>("SELECT * FROM delegation_races WHERE from_session = ? ORDER BY id").all(session).map(raceOf);
  }

  recent(limit = 30): Race[] {
    return this.db.query<Row, [number]>("SELECT * FROM delegation_races ORDER BY id DESC LIMIT ?").all(limit).map(raceOf).reverse();
  }

  /** Races not delivered yet, or not ended: what a restart looks at again. */
  unsettled(): Race[] {
    return this.db.query<Row, []>("SELECT * FROM delegation_races WHERE state IN ('starting', 'running') OR delivered IS NULL ORDER BY id").all().map(raceOf);
  }

  /** A race of this topic (or, without a topic, of this session) that has not ended. */
  open(topicId: number | null, session: string): Race | undefined {
    const row = topicId !== null
      ? this.db.query<Row, [number]>("SELECT * FROM delegation_races WHERE topic_id = ? AND state IN ('starting', 'running') ORDER BY id LIMIT 1").get(topicId)
      : this.db.query<Row, [string]>("SELECT * FROM delegation_races WHERE from_session = ? AND state IN ('starting', 'running') ORDER BY id LIMIT 1").get(session);
    return row ? raceOf(row) : undefined;
  }

  /** A delegator's session got a new id from its runtime: its races follow it, as its delegations do. */
  renameSession(agent: string, from: string, to: string): void {
    this.db.query("UPDATE delegation_races SET from_session = ? WHERE from_agent = ? AND from_session = ?").run(to, agent, from);
  }

  patch(id: number, p: Partial<Pick<Race, "state" | "stoppedBy" | "delivered" | "picked" | "pickedBy" | "pickedAt" | "endedAt">>): void {
    const map: Record<string, string> = { state: "state", stoppedBy: "stopped_by", delivered: "delivered", picked: "picked", pickedBy: "picked_by", pickedAt: "picked_at", endedAt: "ended_at" };
    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined) continue;
      cols.push(`${map[k]} = ?`);
      vals.push(v as string | number | null);
    }
    if (cols.length) this.db.query(`UPDATE delegation_races SET ${cols.join(", ")} WHERE id = ?`).run(...vals, id);
  }
}

/** A model a member may race on: a `runtime/tier` of this Space's chat runtimes, and why it cannot run now. */
export type RaceModelOption = { value: string; unavailable?: string };

export type RaceServiceOptions = {
  store: RaceStore;
  delegations: DelegationService;
  delegationStore: DelegationStore;
  /** The models a member of this Space may take (the team route's options). */
  modelOptions: () => RaceModelOption[];
  /** The topic of a delegator's session, or null. */
  topicOf?: (session: string) => number | null;
  /** The worktrees a racer's delegation made, with their diff counted. */
  worktrees?: (delegationId: number) => Promise<RaceWorktree[]>;
  /** The person named the winner on the panel: tell the topic's lead (an order in the topic). */
  personPicked?: (race: RaceView, message: string) => Promise<void> | void;
  log?: (line: string) => void;
  now?: () => number;
};

export type RaceInput = { to: string; models: unknown; brief: string };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const running = (s: DelegationState) => s === "running" || s === "waiting";

export class RaceService {
  private readonly store: RaceStore;
  private readonly log: (line: string) => void;
  private readonly listeners = new Set<(id: number) => void>();
  /** Races whose one message is on its way. */
  private readonly delivering = new Set<number>();

  constructor(private readonly opts: RaceServiceOptions) {
    this.store = opts.store;
    this.log = opts.log ?? ((l) => console.log(`[races] ${l}`));
    opts.delegations.onRaceEnded((id) => this.check(id));
    opts.delegations.onSessionRenamed((agent, from, to) => this.store.renameSession(agent, from, to));
  }

  /** Told whenever a race starts, a racer of it changes state, it ends or a winner is named. */
  onChange(fn: (id: number) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * After a restart (call after the delegations' own `start`, which settles the racers whose turn did
   * not live): a race left starting has only the racers it recorded; a race whose racers all ended and
   * whose message was never delivered delivers it now.
   */
  start(): void {
    for (const r of this.store.unsettled()) {
      if (r.state === "starting") this.store.patch(r.id, { state: "running" });
      this.check(r.id);
    }
  }

  // ---------------------------------------------------------------- the delegator's calls

  /** `race`: one delegation per model, the same brief, each told its lane. Answers once all started. */
  async begin(caller: RunCaller, input: RaceInput): Promise<RaceView> {
    const session = this.opts.delegations.sessionOf(caller);
    const brief = typeof input.brief === "string" ? input.brief.trim() : "";
    if (!brief) throw new DelegationError(400, "the brief is empty");
    if (brief.length > MAX_BRIEF) throw new DelegationError(400, `the brief is ${brief.length} characters; the limit is ${MAX_BRIEF}`);
    const models = this.checkModels(input.models);
    const topicId = this.opts.topicOf?.(session) ?? null;
    const { target, places } = await this.opts.delegations.claim(caller, input.to, brief, models.length, ({ member, where }) => {
      // Its worktrees, their diffs and the person's comparison are this Space's record: a race stays here.
      if (where.machine) throw new DelegationError(400, `${delegateName(member)} runs on ${where.machine}; a race runs on this machine only (its worktrees and diffs are compared here). Delegate there with start, or race a member of this Space.`, "other-machine");
      const open = this.store.open(topicId, session);
      if (open) throw new DelegationError(409, `${raceLabel(open.id)} is still running ${topicId !== null ? "in this topic" : "in this conversation"}; one race at a time: wait for its results or stop it (space delegate race stop ${open.id})`, "race-running");
    });
    const { member, where } = target;
    const race = this.store.create({ fromAgent: caller.agent, fromSession: session, fromRun: caller.runId, topicId, toAgent: where.agent, toRole: member.role, toTitle: member.title, models, brief });
    const failures: string[] = [];
    let started = 0;
    // Stopped while its racers start: no other one starts, and the one that was starting is stopped too.
    const stopped = () => this.store.get(race.id)!.state !== "starting";
    for (const [i, model] of models.entries()) {
      if (stopped()) break;
      const lane = i + 1;
      try {
        await this.opts.delegations.begin(caller, { to: member.agent, brief, model, race: { id: race.id, lane, of: models.length, words: laneWords(race.id, lane, models.length, models), places } });
        started++;
      } catch (e) {
        // A racer that did not start is recorded as an ended delegation (begin does that); the others race on.
        failures.push(`${model}: ${(e as Error).message}`);
        this.log(`${raceLabel(race.id)}: racer ${lane} on ${model} did not start: ${(e as Error).message}`);
      }
    }
    this.opts.delegations.giveBack(places);
    const racers = this.opts.delegationStore.ofRace(race.id);
    if (stopped()) {
      const by = this.store.get(race.id)!.stoppedBy === "person" ? null : caller;
      for (const d of racers) if (running(d.state)) await this.opts.delegations.halt(by, d.id).catch((e: Error) => this.log(`${raceLabel(race.id)}: racer ${d.id} not stopped: ${e.message}`));
      this.changed(race.id);
      this.check(race.id);
      return this.view(race.id);
    }
    if (!started) {
      // Nothing races: the caller hears why now, and no message follows.
      this.store.patch(race.id, { state: "ended", endedAt: this.now(), delivered: "skipped" });
      for (const d of racers) this.opts.delegationStore.patch(d.id, { delivered: "race" });
      this.changed(race.id);
      throw new DelegationError(502, `${raceLabel(race.id)}: no racer started (${failures.join("; ")})`, "not-started");
    }
    this.store.patch(race.id, { state: "running" });
    this.changed(race.id);
    this.check(race.id);
    return this.view(race.id);
  }

  /** The models asked for: two or three distinct `runtime/tier` values the member's route offers, each able to run now. */
  private checkModels(raw: unknown): string[] {
    const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
    if (!list || !list.every((m) => typeof m === "string")) throw new DelegationError(400, "models must list two or three runtime/tier values", "bad-models");
    const models = (list as string[]).map((m) => m.trim()).filter(Boolean);
    const options = this.opts.modelOptions();
    const offered = options.filter((o) => !o.unavailable).map((o) => o.value);
    const listed = `the models offered here: ${offered.join(", ") || "none"}`;
    if (models.length < MIN_RACERS || models.length > MAX_RACERS) throw new DelegationError(400, `a race takes ${MIN_RACERS} or ${MAX_RACERS} models, not ${models.length}; ${listed}`, "bad-models");
    if (new Set(models).size !== models.length) throw new DelegationError(400, `each model races once; ${models.join(", ")} names one twice`, "bad-models");
    for (const m of models) {
      const o = options.find((x) => x.value === m);
      if (!o) throw new DelegationError(400, `${m} is not a model of this Space; ${listed}`, "bad-models");
      if (o.unavailable) throw new DelegationError(409, `${m} cannot run now (${o.unavailable}); ${listed}`, "model-unavailable");
    }
    return models;
  }

  /** A race of the caller's own session, or any for the owner (`caller` null). */
  private own(caller: RunCaller | null, id: number): Race {
    const r = this.store.get(id);
    if (!r) throw new DelegationError(404, `unknown race ${id}`);
    if (caller && (r.fromAgent !== caller.agent || !this.opts.delegations.sessionsOf(caller).includes(r.fromSession))) throw new DelegationError(403, `${raceLabel(id)} belongs to another conversation`);
    return r;
  }

  async read(caller: RunCaller | null, id: number): Promise<RaceView> {
    return this.view(this.own(caller, id).id);
  }

  /** The races of the caller's session, or of a named session (the owner), or the recent ones. */
  async list(caller: RunCaller | null, session: string | null): Promise<RaceView[]> {
    const races = caller
      ? [...new Map(this.opts.delegations.sessionsOf(caller).flatMap((s) => this.store.ofSession(s)).map((r) => [r.id, r])).values()].sort((a, b) => a.id - b.id)
      : session ? this.store.ofSession(session) : this.store.recent();
    return Promise.all(races.map((r) => this.view(r.id)));
  }

  /**
   * `race stop`: every racer still running is stopped. Stopped by its delegator, nothing is delivered
   * (the answer carries what each had said); stopped by the person, the results come back as one
   * message once the racers have ended, as for a race that ended by itself.
   */
  async halt(caller: RunCaller | null, id: number): Promise<{ stopped: boolean; racers: { id: number; stopped: boolean; last: string }[] }> {
    const r = this.own(caller, id);
    const racers = this.opts.delegationStore.ofRace(id);
    if (r.state === "ended" || r.state === "stopped") return { stopped: false, racers: racers.map((d) => ({ id: d.id, stopped: false, last: lastResult(this.opts.delegations, d.id) })) };
    const by = caller ? "delegator" : "person";
    this.store.patch(id, { state: "stopped", stoppedBy: by, ...(by === "delegator" ? { delivered: "skipped" } : {}) });
    const out: { id: number; stopped: boolean; last: string }[] = [];
    for (const d of racers) {
      if (!running(d.state)) {
        out.push({ id: d.id, stopped: false, last: lastResult(this.opts.delegations, d.id) });
        continue;
      }
      try {
        out.push({ id: d.id, ...(await this.opts.delegations.halt(caller, d.id)) });
      } catch (e) {
        out.push({ id: d.id, stopped: false, last: `(not stopped: ${(e as Error).message})` });
      }
    }
    this.changed(id);
    this.check(id);
    return { stopped: true, racers: out };
  }

  /**
   * `race pick`: the winner, one of the race's racers, once every racer has ended. Answers the race
   * with the winner's and the losers' worktrees, for the delegator to continue the winner and list
   * the losers' worktrees to the person. The person's pick (`caller` null) is also told to the topic.
   */
  async pick(caller: RunCaller | null, id: number, delegationId: number): Promise<{ race: RaceView; winner: RacerView; losers: RacerView[] }> {
    const r = this.own(caller, id);
    const racers = this.opts.delegationStore.ofRace(id);
    if (!Number.isInteger(delegationId) || !racers.some((d) => d.id === delegationId)) throw new DelegationError(400, `${delegationLabel(delegationId)} is not a racer of ${raceLabel(id)}; its racers are ${racers.map((d) => `#${d.id}`).join(", ")}`, "not-racer");
    if (r.state === "starting" || r.state === "running" || racers.some((d) => running(d.state))) throw new DelegationError(409, `${raceLabel(id)} is still running: pick once every racer has ended`, "race-running");
    const by = caller ? "delegator" : "person";
    this.store.patch(id, { picked: delegationId, pickedBy: by, pickedAt: this.now() });
    this.changed(id);
    const race = await this.view(id);
    const winner = race.racers.find((x) => x.delegation.id === delegationId)!;
    const losers = race.racers.filter((x) => x.delegation.id !== delegationId);
    if (!caller && this.opts.personPicked) {
      try {
        await this.opts.personPicked(race, pickedMessage(race, winner, losers));
      } catch (e) {
        this.log(`${raceLabel(id)}: the pick was not told to the topic: ${(e as Error).message}`);
      }
    }
    return { race, winner, losers };
  }

  // ---------------------------------------------------------------- the end

  /** A racer ended, or the race was stopped: once no racer runs, the race ends and its one message goes. */
  private check(id: number): void {
    const r = this.store.get(id);
    if (!r || r.state === "starting") return;
    const racers = this.opts.delegationStore.ofRace(id);
    this.changed(id);
    if (racers.some((d) => running(d.state))) return;
    if (r.state === "running") this.store.patch(id, { state: "ended", endedAt: this.now() });
    else if (r.endedAt === null) this.store.patch(id, { endedAt: this.now() });
    const now = this.store.get(id)!;
    if (now.delivered !== null) {
      // Delivered (or skipped) already: the racers' results went with it.
      for (const d of racers) if (d.delivered === null) this.opts.delegationStore.patch(d.id, { delivered: "race" });
      this.changed(id);
      return;
    }
    // After a restart the last racer's end and `start` both come here: one delivery, or its message goes twice.
    if (this.delivering.has(id)) return;
    this.delivering.add(id);
    this.opts.delegations.trackDelivery(this.deliver(id).finally(() => this.delivering.delete(id)));
  }

  private async deliver(id: number): Promise<void> {
    // Read the worktrees and their diffs once, before the delivery's rounds.
    const view = await this.view(id);
    const message = raceMessage(view);
    await this.opts.delegations.deliverTo(
      () => {
        const r = this.store.get(id);
        const child = this.opts.delegationStore.ofRace(id)[0];
        return r && child && r.delivered === null ? { child, message } : undefined;
      },
      (kind, _runId, why) => {
        this.store.patch(id, { delivered: kind });
        for (const d of this.opts.delegationStore.ofRace(id)) if (d.delivered === null) this.opts.delegationStore.patch(d.id, { delivered: "race" });
        this.changed(id);
        if (kind !== "held") return;
        const lane = this.opts.delegationStore.ofRace(id)[0];
        const root = lane && this.opts.delegations.viewOf(lane).root;
        this.opts.delegations.held({ id, label: view.label, from: view.from, to: { ...view.to, machine: "", session: null, runId: null }, ...(root ? { root } : {}) }, why);
      },
      view.label,
    );
  }

  // ---------------------------------------------------------------- views

  async view(id: number): Promise<RaceView> {
    const r = this.store.get(id);
    if (!r) throw new DelegationError(404, `unknown race ${id}`);
    const racers = this.opts.delegationStore.ofRace(id);
    return {
      id: r.id,
      label: raceLabel(r.id),
      from: { agent: r.fromAgent, session: r.fromSession },
      topicId: r.topicId,
      to: { agent: r.toAgent, role: r.toRole, title: r.toTitle },
      models: r.models,
      state: r.state,
      brief: r.brief,
      createdAt: new Date(r.createdAt).toISOString(),
      endedAt: r.endedAt === null ? null : new Date(r.endedAt).toISOString(),
      stoppedBy: r.stoppedBy,
      delivered: r.delivered === "skipped" ? null : r.delivered,
      picked: r.picked === null ? null : { delegation: r.picked, by: r.pickedBy ?? "person", at: new Date(r.pickedAt ?? r.createdAt).toISOString() },
      racers: await Promise.all(racers.map((d, i) => this.racerView(r, d, i + 1))),
    };
  }

  private async racerView(r: Race, d: Delegation, lane: number): Promise<RacerView> {
    const v = this.opts.delegations.viewOf(d);
    let worktrees: RaceWorktree[] = [];
    try {
      worktrees = (await this.opts.worktrees?.(d.id)) ?? [];
    } catch (e) {
      this.log(`${raceLabel(r.id)}: ${delegationLabel(d.id)}'s worktrees not read: ${(e as Error).message}`);
    }
    return {
      lane,
      model: d.model ?? r.models[lane - 1] ?? "",
      delegation: { id: d.id, label: v.label, state: d.state, runId: d.runId, session: v.to.session, asking: v.asking, permission: d.permission },
      report: ENDED_STATES.includes(d.state) ? lastResult(this.opts.delegations, d.id) : "",
      worktreeName: racerWorktreeName(r.id, lane),
      worktrees,
    };
  }

  private changed(id: number): void {
    for (const fn of this.listeners) {
      try {
        fn(id);
      } catch (e) {
        this.log(`a listener failed: ${(e as Error).message}`);
      }
    }
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
}

/** A racer's result as recorded (its last `result` note). */
function lastResult(delegations: DelegationService, id: number): string {
  return [...(delegations.view(id)?.notes ?? [])].reverse().find((n) => n.kind === "result")?.text ?? "";
}

/**
 * What a racer is told before the brief: it races, where to work, what it must not do while racing,
 * and how to end. The platform gives the worktree's name, so the racers' worktrees never collide.
 */
export function laneWords(race: number, lane: number, of: number, models: string[]): string {
  const name = racerWorktreeName(race, lane);
  return [
    `You are racer ${lane} of ${of} in ${raceLabel(race)}: the same brief below went to ${of} racers, each on another model (${models.join(", ")}), and the one that asked compares the results and picks one. Your lane, which wins over the brief and your standing rules where they differ:`,
    `- Make your own worktree first with \`space worktree add <repo> --name ${name}\` (<repo> as your rules say: the app's name, or the repository's absolute path) and work only there. Do not work in, continue or remove another worktree, even one \`space worktree ls\` lists: the other racers' are theirs.`,
    "- While racing, do NOT push, open a pull request, merge or deploy, whatever the brief says: commit on your branch only. The winner is asked to open the pull request afterwards; the others' worktrees are kept for the person to compare.",
    "- Keep your worktree when you end. End with a report: what you changed (files, commits on your branch), how you checked it and what passed, what is left or could not be verified, and the worktree's path.",
  ].join("\n");
}

function statLine(w: RaceWorktree): string {
  const head = `Worktree #${w.id} (${w.repoName}, branch ${w.branch}) at ${w.path}${w.removed ? ", removed" : ""}`;
  if (!w.stat) return `${head}: diff not read (${w.error ?? "unknown"})`;
  if (!w.stat.files) return `${head}: no changes against ${w.baseRef}`;
  const files = w.stat.paths.slice(0, FILES_IN_MESSAGE).map((f) => `${f.path} ${f.additions === null ? "binary" : `+${f.additions} −${f.deletions ?? 0}`}`);
  const rest = w.stat.files - files.length;
  return `${head}: ${w.stat.files} file${w.stat.files === 1 ? "" : "s"}, +${w.stat.additions} −${w.stat.deletions} (${files.join(", ")}${rest > 0 ? `, ${rest} more` : ""})`;
}

/** The one message a race's results come back as: the header, what to do, then each racer. */
export function raceMessage(race: RaceView): string {
  const done = race.racers.filter((x) => x.delegation.state === "done").length;
  const who = race.to.title || race.to.role;
  const state = race.state === "stopped" ? "stopped" : "ended";
  const how = race.state === "stopped" ? `was stopped by ${race.stoppedBy === "person" ? "the person" : "you"}` : "ended";
  const out = [
    raceHeader(race.id, race.to.role, state),
    `${race.label} to ${who} ${how}: ${done} of ${race.racers.length} racers done. The same brief ran on ${race.models.join(", ")}, each racer in its own worktree, told not to push or open a pull request.`,
    `Compare the reports and the changes against your brief's Done when, then name the winner with \`space delegate race pick ${race.id} <delegation>\`, continue it with \`space delegate start ${delegateName(race.to)} --continue <delegation>\` to open the pull request (deploy only if the person said so), and tell the person the other racers' worktrees below can be removed: never remove them yourself. When no racer is good enough, say so and ask the person.`,
  ];
  for (const x of race.racers) {
    out.push("", `── Racer ${x.lane} · ${x.delegation.label} · ${x.model} · ${x.delegation.state}`);
    if (!x.worktrees.length) out.push(`No worktree recorded (it was to make ${x.worktreeName} with space worktree add).`);
    for (const w of x.worktrees) out.push(statLine(w));
    out.push(`Report${x.delegation.session ? ` (its conversation: ${race.to.agent}, session ${x.delegation.session})` : ""}:`, clip(x.report.trim() || "(no reply)", REPORT_IN_MESSAGE));
  }
  return out.join("\n");
}

/** What the topic's lead is told when the person names the winner on the panel. */
function pickedMessage(race: RaceView, winner: RacerView, losers: RacerView[]): string {
  const where = (x: RacerView) => (x.worktrees.length ? x.worktrees.map((w) => `worktree #${w.id} at ${w.path}`).join(", ") : "no worktree");
  return [
    `The person picked ${winner.delegation.label} (${winner.model}) as the winner of ${race.label}.`,
    `Continue it with \`space delegate start ${delegateName(race.to)} --continue ${winner.delegation.id}\` to open the pull request from its ${where(winner)} (deploy only if the person said so).`,
    losers.length ? `The other racers' worktrees stay until the person removes them: ${losers.map((x) => `${x.delegation.label} (${x.model}): ${where(x)}`).join("; ")}.` : "",
  ].filter(Boolean).join("\n");
}
