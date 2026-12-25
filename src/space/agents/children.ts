import { DEFAULT_POLICY, type Level, type ResolvedPolicy, type Scope, type SwitchName, narrower } from "../permissions/types.ts";
import type { TeamMember, TeamPermission } from "../team/store.ts";
import { DEVELOPER_AGENT, DIRECTOR_AGENT, FIXER_AGENT, PAGE_EDITOR_AGENT } from "./builtin.ts";
import type { RunCaller } from "./run-tokens.ts";

/**
 * What a conversation may start, and with which permission (docs/orders.md#delegation): the limits,
 * the switches and the level. Pure; `delegations.ts` keeps the record and runs the turns.
 */

/** A conversation the person opened starts children (1), those may start one more level (2), and no further. */
export const MAX_DEPTH = 2;
/** How many may run at once under the conversation all of them started from. */
export const MAX_RUNNING = 6;

/** The owner's settings (permissions/), and a question put to the person in a running turn. */
export type ChildPermissions = {
  resolve: (at: { agent: string }) => ResolvedPolicy;
  askPerson: (runId: string, ask: { title: string; detail?: string }) => Promise<"allow" | "deny">;
};

const SPACE_SCOPE: Scope = { kind: "space", ref: "" };
/** What holds without the owner's settings: the Space's defaults. */
export const DEFAULT_RESOLVED: ResolvedPolicy = { ...DEFAULT_POLICY, from: { level: SPACE_SCOPE, children: SPACE_SCOPE, apps: SPACE_SCOPE, machines: SPACE_SCOPE } };

/** What a switch stops, as the refusal and the question say it. */
export const SWITCH_WORDS: Record<Extract<SwitchName, "children" | "machines">, string> = {
  children: "start other conversations",
  machines: "work on another machine",
};

/**
 * A target of a delegation: a member of the team, or any other agent by its id (`team` false), and
 * where its agent runs.
 */
export type ChildTarget = { member: Pick<TeamMember, "role" | "title" | "agent" | "model" | "permission">; team: boolean; where: { machine: string; agent: string } };

/** Agents nobody starts: each works only behind its own button or in its own page. */
const NOT_STARTED = new Map<string, string>([
  [DIRECTOR_AGENT, "the Director leads the person's order topics and takes no delegations"],
  [FIXER_AGENT, "the Fix Engineer takes Fix this requests and the person's own orders, not delegations; give app work to the engineer"],
  [DEVELOPER_AGENT, "the Developer works only in a Develop session the person opened; give code work to the engineer"],
  [PAGE_EDITOR_AGENT, "the page editor works only in a page's own conversation"],
]);
/** Why an agent (its id on its own machine) takes no work from others; undefined when it does. */
export const notStarted = (agent: string): string | undefined => NOT_STARTED.get(agent);

/**
 * The permission a delegate of the Director runs with (docs/orders.md#permission): Full when the
 * Director's team row is Full, else the member's own level, set by the owner.
 */
export const delegatePermission = (delegator: TeamPermission | undefined, member: Level): Level => (delegator === "full" ? "full" : member);

/**
 * The level a child runs at. A conversation in Plan gives Plan. The Director gives a member of the
 * team the member's own level; any other gives the narrower of its own level and the child's. A
 * member's own level is its row, or the owner's exception for that agent when that is narrower (a
 * row cannot say Plan); another agent's is what the owner's settings hold for it.
 */
export function childLevel(p: { caller: Pick<RunCaller, "agent" | "level">; plan: boolean; directorRow?: TeamPermission; target: ChildTarget; resolved: ResolvedPolicy }): Level {
  if (p.plan || p.caller.level === "plan") return "plan";
  const director = p.caller.agent === DIRECTOR_AGENT;
  const row = p.target.member.permission;
  const own = !p.target.team ? p.resolved.level : p.resolved.from.level.kind === "agent" ? narrower(row, p.resolved.level) : row;
  if (director && p.target.team) return delegatePermission(p.directorRow, own);
  return narrower(director ? (p.directorRow ?? "ask") : p.caller.level, own);
}
