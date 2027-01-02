import { SPACE_APP } from "../space-app.ts";
import type { AskWords, PersonAsk } from "../agents/runs.ts";
import type { ApprovalDecision } from "../runtimes/types.ts";
import type { TeamMember, TeamPermission, TeamStore } from "../team/store.ts";
import { NOTHING, type PermissionStore, type StoredPolicy } from "./store.ts";
import { DEFAULT_POLICY, LEVELS, LEVEL_MODE, type Level, type PermissionsView, type Policy, type PolicyRow, type PolicySubject, type ResolvedPolicy, type Scope, type SwitchName, narrower } from "./types.ts";

/**
 * What an agent may do (docs/permissions.md): the level a new conversation starts with and the three
 * switches, looked up from the agent outwards. The person sets them; an agent only ever reads them,
 * through what `allow` answers to its turn.
 */

const SPACE: Scope = { kind: "space", ref: "" };
const FIELDS = ["level", "children", "apps", "machines"] as const satisfies readonly (keyof Policy)[];
const same = (a: Scope, b: Scope) => a.kind === b.kind && a.ref === b.ref;

/** The level as a team row can hold it: it has no `plan`, whose nearest is `ask`. */
const teamLevel = (level: Level): TeamPermission => (level === "plan" ? "ask" : level);

/** What each switch lets an agent do, for the refusal it reads. */
const DOING: Record<SwitchName, string> = { children: "start other conversations", apps: "make or change apps", machines: "work on other machines" };

/** How long a command waits for the person before it tells the agent to run it again: shorter than the agents' own command timeouts. */
const WAIT_MS = 60_000;

/** What an agent reads then. Left to itself it takes two such answers for a no and makes something else, which the person did not ask for. */
const stillWaiting = ({ title, zh }: AskWords) =>
  `the person has not answered yet, which is not a no: "${title}"${zh ? ` ("${zh.title}" on a page in Chinese)` : ""} is waiting for them in this conversation. Nothing was done so far. ` +
  "Run the same command again to go on waiting, and again as often as it takes: they may be away for some minutes. Do not make something else in its place. " +
  "After about ten minutes without an answer, end your turn and say what they have to allow; the question closes with the turn, and you ask again when they are back";

export type PermissionDeps = {
  store: PermissionStore;
  team: Pick<TeamStore, "byAgent" | "list" | "update">;
  /** Every agent, app and project of this Space a policy can be set for. */
  subjects: () => Promise<PolicySubject[]>;
  /** The other machines' names, for the page. */
  machines: () => string[];
  runs: { askPerson(runId: string, ask: PersonAsk): Promise<ApprovalDecision>; running(): { id: string }[] };
  now?: () => number;
  waitMs?: number;
};

/** A turn that wants to do something a switch decides. `project`: the Develop project it works in. */
export type AskingRun = { agent: string; runId: string; project?: number };
/** `makes`: a yes also covers what the same turn does later to the thing it names, asked with it as `made`: an app it was let make, it may install. */
export type SwitchAsk = AskWords & { makes?: string; made?: string };
export type Allowed = { ok: true } | { ok: false; reason: "off" | "denied" | "waiting"; error: string };

export class PermissionService {
  private readonly now: () => number;
  /** Questions asked in a running turn, by run, switch and words: a command run again waits on the same one, or takes its answer. */
  private readonly questions = new Map<string, { runId: string; answer: Promise<ApprovalDecision> }>();
  /** What the person let a running turn make, by run and switch (`SwitchAsk.makes`). */
  private readonly making = new Map<string, { runId: string }>();

  constructor(private readonly deps: PermissionDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** What holds for a turn of `agent` (in Develop project `project`): the agent's own, else its app's, the project's, the Space's. */
  resolve(at: { agent: string; project?: number }): ResolvedPolicy {
    return this.over([{ kind: "agent", ref: at.agent }, ...(at.project !== undefined ? [{ kind: "project" as const, ref: String(at.project) }] : [])]);
  }

  /** The level the person set for an app itself, which also bounds what it starts elsewhere (docs/talks.md); null: none. */
  appLevel(app: string): Level | null {
    return this.own({ kind: "app", ref: app }).level;
  }

  /**
   * The mode a turn that an app or ai-space itself asked for runs in: the one asked, but no wider than a level the person set for the
   * agent, its app or the Space. Where nobody set one, the mode stays as asked, as it always was.
   */
  clip(agent: string, mode: string | undefined): string | undefined {
    const { level, from } = this.resolve({ agent });
    if (!this.decided(from.level) && !this.tookBack({ kind: "agent", ref: agent })) return mode;
    const asked = LEVELS.find((l) => LEVEL_MODE[l] !== undefined && LEVEL_MODE[l] === mode) ?? "ask";
    const clipped = narrower(asked, level);
    return clipped === asked ? mode : LEVEL_MODE[clipped];
  }

  /**
   * Whether a running turn may do what switch `name` decides. "ask" puts the question into the turn and
   * waits; when the person takes longer than a command may, the answer is `waiting`, the question stays
   * open, and the same command run again goes on with it. The same when the command goes away (`gone`)
   * before the answer: a yes is not used up by one that is no longer there.
   */
  async allow(run: AskingRun, name: SwitchName, { makes, made, ...ask }: SwitchAsk, gone?: AbortSignal): Promise<Allowed> {
    const value = this.resolve(run)[name];
    if (value === "allow") return { ok: true };
    if (value === "off") return { ok: false, reason: "off", error: `the person does not let ${run.agent} ${DOING[name]}. They can change this in Settings, Permissions; do not try another way` };
    this.forgetEnded();
    const covered = (thing: string) => [run.runId, name, thing].join("\n");
    if (made !== undefined && this.making.has(covered(made))) return { ok: true };
    const key = [run.runId, name, ask.title, ask.detail ?? ""].join("\n");
    const question = this.questions.get(key) ?? {
      runId: run.runId,
      answer: this.deps.runs.askPerson(run.runId, { ...ask, always: () => this.set({ kind: "agent", ref: run.agent }, { [name]: "allow" }, "answer") }),
    };
    this.questions.set(key, question);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"waiting">((r) => {
      timer = setTimeout(() => r("waiting"), this.deps.waitMs ?? WAIT_MS);
      gone?.addEventListener("abort", () => r("waiting"), { once: true });
    });
    const answer = await Promise.race([question.answer, late]);
    clearTimeout(timer);
    if (answer === "waiting" || gone?.aborted) return { ok: false, reason: "waiting", error: stillWaiting(ask) };
    // One answer is for one go: the next time the switch asks again.
    if (this.questions.get(key) === question) this.questions.delete(key);
    if (answer === "allow" && makes !== undefined) this.making.set(covered(makes), { runId: run.runId });
    return answer === "allow" ? { ok: true } : { ok: false, reason: "denied", error: `the person said no to "${ask.title}". Do not try another way; ask them how to go on` };
  }

  /** Set some of a scope's values; null takes one back to the scope above. */
  set(scope: Scope, patch: Partial<Policy>, by: "settings" | "answer" = "settings"): void {
    this.deps.store.transaction(() => {
      const row = this.deps.store.get(scope);
      const { level, ...switches } = patch;
      const next: StoredPolicy = { scope, policy: { ...(row?.policy ?? NOTHING), ...switches }, memberLevel: row?.memberLevel ?? null, changed: { at: this.now(), by } };
      if (level !== undefined) {
        next.policy.level = level;
        const member = this.member(scope);
        if (member) {
          next.memberLevel = teamLevel(level ?? this.above(scope).level);
          this.deps.team.update(member.role, { permission: next.memberLevel });
        }
      }
      this.deps.store.put(next);
      if (scope.kind !== "agent") this.follow();
    });
  }

  /**
   * The app was removed: what the person set for it and its agents goes, so one installed later under its name starts
   * as any app does. A member of the team that was one of its agents keeps no more than the Space's level.
   */
  forget(app: string): void {
    const its = (scope: Scope) => (scope.kind === "app" && scope.ref === app) || this.appOf(scope).some((s) => s.ref === app);
    this.deps.store.transaction(() => {
      for (const { scope } of this.deps.store.all()) if (its(scope)) this.deps.store.put({ scope, policy: NOTHING, memberLevel: null, changed: null });
      const { level } = this.over([]);
      for (const m of this.deps.team.list()) {
        if (its({ kind: "agent", ref: m.agent }) && narrower(m.permission, level) !== m.permission) this.deps.team.update(m.role, { permission: teamLevel(level) });
      }
    });
  }

  async view(): Promise<PermissionsView> {
    const subjects = await this.deps.subjects();
    const rows = this.deps.store.all();
    const members = this.deps.team.list();
    // The team first, in its order.
    const scopes: Scope[] = members.map((m) => ({ kind: "agent", ref: m.agent }));
    for (const { scope } of rows) if (scope.kind !== "space" && !scopes.some((s) => same(s, scope))) scopes.push(scope);
    const exceptions = scopes.flatMap((scope): PolicyRow[] => {
      const policy = this.own(scope);
      const sets = FIELDS.filter((f) => policy[f] !== null);
      // A member with nothing but the level the team gave it is an exception only while that differs.
      if (!sets.length || (sets.length === 1 && policy.level === this.above(scope).level && !this.decided(scope))) return [];
      const changed = rows.find((r) => same(r.scope, scope))?.changed ?? null;
      return [{ ...this.subject(scope, subjects, members), policy, resolved: this.over([scope]), changed: changed && { at: new Date(changed.at).toISOString(), by: changed.by } }];
    });
    return { ok: true, space: this.over([]), exceptions, choices: subjects.filter((s) => !exceptions.some((e) => same(e.scope, s.scope))), machines: this.deps.machines() };
  }

  /** Whether a policy can be set for a scope: the Space, something it has, or something a policy is kept for. */
  async knows(scope: Scope): Promise<boolean> {
    return scope.kind === "space" || !!this.member(scope) || !!this.deps.store.get(scope) || (await this.deps.subjects()).some((s) => same(s.scope, scope));
  }

  // ------------------------------------------------------------------ internals

  /** The values that hold at the first of `scopes`: its own, then those of the scopes above it, out to the Space's. */
  private over(scopes: Scope[]): ResolvedPolicy {
    const chain = scopes.flatMap((s) => [s, ...this.appOf(s)]);
    const owns = [...chain, SPACE].map((scope) => ({ scope, own: this.own(scope) }));
    const from = { level: SPACE, children: SPACE, apps: SPACE, machines: SPACE };
    const out = { ...DEFAULT_POLICY };
    const take = <F extends keyof Policy>(field: F) => {
      const set = owns.find((o) => o.own[field] !== null);
      if (set) from[field] = set.scope;
      return set?.own[field];
    };
    out.level = take("level") ?? out.level;
    for (const s of ["children", "apps", "machines"] as const) out[s] = take(s) ?? out[s];
    return { ...out, from };
  }

  /** What would hold at `scope` if it set nothing itself. */
  private above(scope: Scope): ResolvedPolicy {
    return this.over(this.appOf(scope));
  }

  /** The app an agent of this Space belongs to; none for ai-space's own agents and a peer's (`<peer>/<app>/<agent>`). */
  private appOf(scope: Scope): Scope[] {
    const [app, , more] = scope.ref.split("/");
    return scope.kind === "agent" && app && app !== SPACE_APP && more === undefined ? [{ kind: "app", ref: app }] : [];
  }

  private member(scope: Scope): TeamMember | undefined {
    return scope.kind === "agent" ? this.deps.team.byAgent(scope.ref) : undefined;
  }

  /** What a scope sets itself, a member's level from its team row. */
  private own(scope: Scope): Policy {
    const row = this.deps.store.get(scope);
    const policy = { ...(row?.policy ?? NOTHING) };
    const member = this.member(scope);
    if (member && row?.memberLevel !== member.permission) policy.level = member.permission;
    return policy;
  }

  /** Whether the person set the level here, rather than the team or nobody. */
  private decided(scope: Scope): boolean {
    const row = this.deps.store.get(scope);
    const member = this.member(scope);
    return !!row?.policy.level && (!member || row.memberLevel === member.permission);
  }

  /** Whether the person gave a team member's own level up for the Space's, which counts also where that is still the default. */
  private tookBack(scope: Scope): boolean {
    const row = this.deps.store.get(scope);
    return !!row?.changed && row.policy.level === null && row.memberLevel !== null && row.memberLevel === this.member(scope)?.permission;
  }

  /** The Space's or an app's level changed: write it to the team rows of the members that go with it. */
  private follow(): void {
    for (const row of this.deps.store.all()) {
      const member = this.member(row.scope);
      if (!member || row.policy.level !== null || row.memberLevel !== member.permission) continue;
      const level = teamLevel(this.above(row.scope).level);
      if (level === member.permission) continue;
      this.deps.team.update(member.role, { permission: level });
      this.deps.store.put({ ...row, memberLevel: level });
    }
  }

  private subject(scope: Scope, subjects: PolicySubject[], members: TeamMember[]): PolicySubject {
    const found = subjects.find((s) => same(s.scope, scope));
    if (found) return found;
    const [app = "", ...rest] = scope.ref.split("/");
    const machine = scope.kind === "agent" && rest.length === 2 ? { machine: app } : {};
    const member = scope.kind === "agent" ? members.find((m) => m.agent === scope.ref) : undefined;
    if (member) return { scope, title: member.title, i18n: member.i18n, icon: null, ...machine };
    // An app's own assistant is not in the lists: it goes by its app's name.
    const owner = scope.kind === "agent" ? subjects.find((s) => s.scope.kind === "app" && s.scope.ref === app) : undefined;
    return { ...(owner ?? { title: scope.ref, icon: null }), ...machine, scope };
  }

  private forgetEnded(): void {
    const running = new Set(this.deps.runs.running().map((r) => r.id));
    for (const map of [this.questions, this.making]) for (const [key, q] of map) if (!running.has(q.runId)) map.delete(key);
  }
}
