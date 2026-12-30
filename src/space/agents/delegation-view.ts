/**
 * A delegation as the routes, the run event and the panel see it (docs/orders.md#delegation). Pure:
 * the web page imports it.
 *
 * The run event `{"type":"delegation","delegation":<DelegationView>}` is added to the delegator's
 * running turn whenever a delegation of its session starts or changes; the chat view draws it as
 * one step (keyed by `id`) that the next event of the same id replaces.
 */

export const DELEGATION_STATES = ["running", "waiting", "done", "error", "stopped", "timeout", "interrupted"] as const;
export type DelegationState = (typeof DELEGATION_STATES)[number];
export const ENDED_STATES: readonly DelegationState[] = ["done", "error", "stopped", "timeout", "interrupted"];

export const NOTE_KINDS = ["brief", "say", "stop", "result"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export type DelegationNoteView = {
  seq: number;
  at: string;
  kind: NoteKind;
  text: string;
  /** `say`: the runtime took the message into the running turn; absent while that is not known (`reason: unconfirmed`). */
  taken?: boolean;
  /** `say`: when the runtime reported the agent read it (the run's `steer` event). */
  readAt?: string | null;
  /** `say` not taken: why (`ended`, `unsupported`, `unreachable` for a machine that did not answer), or `unconfirmed` when the machine's answer was lost. `stop`: who stopped it (`delegator`, `person`). `result`: how it reached the delegator. */
  reason?: string;
};

export type DelegationView = {
  id: number;
  label: string;
  from: { agent: string; session: string | null };
  to: { agent: string; role: string; title: string; machine: string; session: string | null; runId: string | null };
  state: DelegationState;
  /** The permission the delegate runs with (docs/orders.md#permission). */
  permission: "plan" | "ask" | "edit" | "full";
  /** A child's child: the delegation whose delegate started it, and the conversation all of it started from. */
  parent?: number;
  root?: { agent: string; session: string | null };
  orderId: number | null;
  /** The delegation it continued (same delegate session), if any. */
  continued: number | null;
  createdAt: string;
  endedAt: string | null;
  /** The brief, the added messages, the stop and the result, in order; never rewritten. */
  notes: DelegationNoteView[];
  /** How the result reached the delegator: added to its running turn, a new turn, or held (the limit of result-triggered turns). */
  delivered: "steered" | "turn" | "held" | null;
  /** What the delegate waits on now (approvals and questions), one line each; what one it started waits on, after that one's name. */
  asking: string[];
  /** A delegate on another machine (`to.machine`) whose machine does not answer: since when; null otherwise. */
  unreachableSince: string | null;
  /** A racer (docs/orders.md#race): its race, its lane (1 to 3) of `of`, and the model it ran on. */
  race?: { id: number; lane: number; of: number; model: string };
};

/** `to.role` of an agent that is not a member of the team: started by its id. */
export const DIRECT_ROLE = "agent";
/** What `space delegate` takes to start on the same one again: a member's role, else the agent's id. */
export const delegateName = (to: { role: string; agent: string }) => (to.role === DIRECT_ROLE ? to.agent : to.role);

/** The label a delegation is spoken of by: "Delegation #3". */
export const delegationLabel = (id: number) => `Delegation #${id}`;

/** The line a delivered result starts with, so a transcript can show it as the delegation's result. */
export const resultHeader = (id: number, role: string, state: DelegationState) => `〔${delegationLabel(id)} · ${role} · ${state}〕`;

/** The label a race is spoken of by: "Race #2". */
export const raceLabel = (id: number) => `Race #${id}`;

/** The line a race's one delivered message starts with: all its racers' results together. */
export const raceHeader = (id: number, role: string, state: string) => `〔${raceLabel(id)} · ${role} · ${state}〕`;

/**
 * The delegation a delivered result is about, from its first line, or the race (`race: true`) whose
 * racers' results came back together; undefined for any other message.
 */
export function parseResultHeader(text: string): { id: number; role: string; state: string; race?: true } | undefined {
  const m = /^〔(Delegation|Race) #(\d+) · ([a-z][a-z0-9-]*) · ([a-z]+)〕/.exec(text.trimStart());
  if (!m) return undefined;
  return { id: Number(m[2]), role: m[3]!, state: m[4]!, ...(m[1] === "Race" ? { race: true as const } : {}) };
}

/** The delegation a `space delegate start` call reported in its output ("Delegation #3 started …"). */
export function startedId(output: string): number | undefined {
  const m = /Delegation #(\d+) started/.exec(output);
  return m ? Number(m[1]) : undefined;
}
