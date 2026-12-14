import { expect, test } from "bun:test";
import type { RunResult } from "../scheduler/targets.ts";
import type { Task } from "../scheduler/types.ts";
import type { ModelService } from "./service.ts";
import { recordAgentRun } from "./tasks.ts";

/**
 * The scheduler's agent runs reach the model ledger through this hook. Every combination of what a
 * run result may carry is recorded and compared with the row the ledger contract says it gets.
 */

type Entry = Parameters<ModelService["recordExternal"]>[0];

function task(kind: "agent" | "command", model?: string): Task {
  const target = kind === "agent" ? { kind, runtime: "claude", prompt: "p.md", ...(model ? { model } : {}) } : { kind, command: "true" };
  return { id: "t", app: "demo", name: "digest", schedule: { kind: "manual" }, target, timeoutMs: 1000, enabled: true, overrides: {}, source: "manifest", orphaned: false, state: { consecutiveErrors: 0 }, createdAt: 0 } as unknown as Task;
}

/** The row the ledger gets: from the result, else the task's target, else the documented default. */
function expectedRow(t: Task, r: RunResult, startedAt: number, endedAt: number): Entry {
  const target = t.target as { model?: string; runtime: string };
  const ok = r.status === "ok";
  const row: Entry = {
    app: "demo", tag: "digest",
    model: r.model ?? target.model ?? "default",
    runtime: r.runtime ?? target.runtime,
    backend: r.backend ?? "local",
    ok,
    error: ok ? undefined : (r.error ?? r.status),
    startedAt,
    durationMs: endedAt > startedAt ? endedAt - startedAt : 0,
    promptChars: r.promptChars ?? 0,
    outputChars: ok ? r.output?.length : undefined,
    usage: r.usage,
    costUsd: r.costUsd,
  };
  if (r.priceBasis) row.priceBasis = r.priceBasis;
  return row;
}

/** Every subset of the optional fields, for every status. */
function* results(): Generator<RunResult> {
  const optional: Partial<RunResult> = { error: "boom", output: "four", usage: { inputTokens: 1, cacheWriteTokens: 2, cacheReadTokens: 3, outputTokens: 4 }, costUsd: 0.5, priceBasis: { model: "m" } as unknown as RunResult["priceBasis"], promptChars: 12, backend: "ssh:box", runtime: "codex", model: "sonnet" };
  const keys = Object.keys(optional) as (keyof RunResult)[];
  for (const status of ["ok", "error", "skipped"] as const) {
    for (let mask = 0; mask < 1 << keys.length; mask++) {
      const r: RunResult = { status };
      keys.forEach((k, i) => {
        if (mask & (1 << i)) (r as Record<string, unknown>)[k] = optional[k];
      });
      yield r;
    }
  }
}

test("every agent run result becomes the ledger row its fields call for; other targets record nothing", () => {
  const rows: Entry[] = [];
  const logs: string[] = [];
  const service = { recordExternal: (e: Entry) => void rows.push(e) } as unknown as ModelService;
  const record = recordAgentRun(service, (m) => logs.push(m));
  let n = 0;
  for (const r of results()) {
    for (const t of [task("agent"), task("agent", "opus")]) {
      for (const [startedAt, endedAt] of [[1000, 4500], [5000, 4000]] as const) {
        record(t, r, startedAt, endedAt);
        expect(rows.at(-1)).toEqual(expectedRow(t, r, startedAt, endedAt));
        expect("priceBasis" in rows.at(-1)!).toBe(Boolean(r.priceBasis));
        n++;
      }
    }
    record(task("command"), r, 0, 1);
  }
  expect(rows).toHaveLength(n);
  expect(logs).toEqual([]);
});

test("a ledger that refuses the row is logged with the task, never thrown into the scheduler", () => {
  const logs: string[] = [];
  const service = { recordExternal: () => { throw new Error("disk full"); } } as unknown as ModelService;
  expect(() => recordAgentRun(service, (m) => logs.push(m))(task("agent"), { status: "ok" }, 0, 1)).not.toThrow();
  expect(logs).toEqual(["demo/digest: could not record the agent run: disk full"]);
});
