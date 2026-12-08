import type { RunInfo } from "../agents/runs.ts";

/**
 * Each agent's state as its launcher tile shows it (docs/panel.md#agent-state): `working` while one
 * of its turns runs, `waiting` while one of them waits on the person (an approval request or a
 * question). Waiting wins over working; an agent with neither is absent. Served as `agents` in
 * `/api/pets/mood` (docs/app-spec.md#space-mood), keyed by `<app>/<agent>` on this machine.
 */

export type AgentState = "working" | "waiting";

export function agentStates(running: Pick<RunInfo, "agent">[], waiting: Pick<RunInfo, "agent">[]): Record<string, AgentState> {
  const out: Record<string, AgentState> = {};
  for (const r of running) out[r.agent] = "working";
  for (const r of waiting) out[r.agent] = "waiting";
  return out;
}
