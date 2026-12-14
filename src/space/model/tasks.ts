import type { RunResult } from "../scheduler/targets.ts";
import type { Task } from "../scheduler/types.ts";
import type { ModelService } from "./service.ts";

/**
 * Scheduler hook: an agent task runs on its runtime adapter from the
 * scheduler (see scheduler/targets.ts), so its usage reaches the ledger from
 * the run result instead of through `POST /api/model/run`. The row is tagged
 * with the task name and marked `origin: task`; a run that produced no usage
 * (a timeout, an older CLI) is still recorded as a call so the count is
 * honest, with no token figures.
 */

export type AgentRunRecorder = (task: Task, result: RunResult, startedAt: number, endedAt: number) => void;

export function recordAgentRun(service: ModelService, log: (m: string) => void = (m) => console.log(`[model] ${m}`)): AgentRunRecorder {
  return (task, result, startedAt, endedAt) => {
    if (task.target.kind !== "agent") return;
    try {
      service.recordExternal({
        app: task.app,
        tag: task.name,
        model: result.model ?? task.target.model ?? "default",
        runtime: result.runtime ?? task.target.runtime,
        backend: result.backend ?? "local",
        ok: result.status === "ok",
        error: result.status === "ok" ? undefined : (result.error ?? result.status),
        startedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        promptChars: result.promptChars ?? 0,
        outputChars: result.status === "ok" ? result.output?.length : undefined,
        usage: result.usage,
        costUsd: result.costUsd,
        ...(result.priceBasis ? { priceBasis: result.priceBasis } : {}),
      });
    } catch (e) {
      log(`${task.app}/${task.name}: could not record the agent run: ${(e as Error).message}`);
    }
  };
}

/**
 * A scheduled agent task whose app, or the Space, has used up its daily budget (docs/model.md#budgets):
 * the run's result, an error with the budget's words, and its ledger row (`backend: budget`, no
 * runtime), written here because the recorder above would hand the error to the status table as a
 * quota and rest a runtime that did nothing. Undefined when the task may run.
 */
export function refuseAgentTask(service: ModelService, task: Task): RunResult | undefined {
  if (task.target.kind !== "agent") return undefined;
  const refusal = service.overBudget(task.app);
  if (!refusal) return undefined;
  service.recordRefused(task.app, { tag: task.name, model: task.target.model ?? task.target.runtime, promptChars: 0 }, refusal, { origin: "task" });
  return { status: "error", error: refusal.message };
}
