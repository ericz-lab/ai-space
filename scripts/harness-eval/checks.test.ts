import { describe, expect, test } from "bun:test";
import { ended, says, stepList, writes } from "./checks.ts";
import { Calls } from "./events.ts";
import { report } from "./report.ts";
import { TASKS } from "./tasks/index.ts";
import type { Ev, Run, RunResult } from "./types.ts";

/** A run read from tool calls: `[message, tool, input, result?]`. */
function runOf(lines: [string, string, object, string?][], more: Partial<Run> = {}): Run {
  const calls = new Calls();
  const events: Ev[] = [];
  const add = (raw: Ev["raw"]) => calls.add(events[events.push({ at: events.length, turn: 0, raw }) - 1]!, events.length - 1);
  lines.forEach(([message, name, input, result], i) => {
    add({ type: "assistant", message: { id: message, content: [{ type: "tool_use", id: `t${i}`, name, input }] } });
    add({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: result ?? "ok" }] } });
  });
  return { engine: "space", dir: "/w", outside: "/o", personal: "/p", events, calls: calls.all, steps: calls.steps, asked: [], turns: [], models: [], answers: {}, blocked: [], broken: null, running: [], leftovers: [], file: async () => null, exec: async () => ({ code: 0, out: "" }), ...more };
}
const list = (...status: ("pending" | "in_progress" | "completed")[]) => ({ todos: status.map((s, i) => ({ content: `step ${i}`, activeForm: "", status: s })) });
const verdicts = async (r: Run, atLeast = 3) => Promise.all(stepList(atLeast).map(async (c) => (await c.test(r)) === true));

describe("the step list", () => {
  const good: [string, string, object][] = [
    ["1", "TodoWrite", list("in_progress", "pending", "pending")], ["2", "Write", { file_path: "/w/a" }],
    ["3", "TodoWrite", list("completed", "in_progress", "pending")], ["4", "Edit", { file_path: "/w/a" }],
    ["5", "TodoWrite", list("completed", "completed", "in_progress")], ["6", "Bash", {}], ["7", "TodoWrite", list("completed", "completed", "completed")],
  ];
  test("one that follows the work", async () => {
    expect(await verdicts(runOf(good))).toEqual([true, true, true, true]);
    expect(await verdicts(runOf([...good, ["8", "TodoWrite", { todos: [] }]]))).toEqual([true, true, true, true]);
  });
  test("one written in the same answer as the first edit, before it", async () => {
    const calls = new Calls();
    const use = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
    calls.add({ at: 0, turn: 0, raw: { type: "assistant", message: { id: "1", content: [use("a", "TodoWrite", list("in_progress", "pending", "pending")), use("b", "Write", { file_path: "/w/a" })] } } }, 0);
    expect((await verdicts(runOf([], { calls: calls.all, steps: calls.steps })))[0]).toBe(true);
  });
  test("none, one written afterwards, two at once, all closed in one go, one left open", async () => {
    expect(await verdicts(runOf([["1", "Write", { file_path: "/w/a" }]]))).toEqual([false, false, false, false]);
    expect((await verdicts(runOf([good[1]!, ...good])))[0]).toBe(false);
    expect((await verdicts(runOf([["1", "TodoWrite", list("in_progress", "in_progress", "pending")]])))[1]).toBe(false);
    expect((await verdicts(runOf([good[0]!, good[1]!, good[6]!])))[2]).toBe(false);
    expect((await verdicts(runOf(good.slice(0, 5))))[3]).toBe(false);
  });
  test("steps added and changed one at a time, as Claude Code does", async () => {
    const step = (m: string, taskId: string, status: string): [string, string, object] => [m, "TaskUpdate", { taskId, status }];
    const r = runOf([
      ["1", "TaskCreate", { subject: "a" }, "Task #1 created successfully: a"], ["1", "TaskCreate", { subject: "b" }, "Task #2 created successfully: b"], ["1", "TaskCreate", { subject: "c" }, "Task #3 created successfully: c"],
      step("2", "1", "in_progress"), ["2", "Write", { file_path: "/w/a" }], step("3", "2", "in_progress"), step("3", "1", "completed"), ["3", "Write", { file_path: "/w/b" }],
      step("4", "2", "completed"), step("4", "3", "in_progress"), ["4", "Bash", {}], step("5", "3", "completed"),
    ]);
    expect(await verdicts(r)).toEqual([true, true, true, true]);
    expect(r.steps.at(-1)!.steps.map((s) => s.content)).toEqual(["a", "b", "c"]);
  });
});

test("a file outside the work directory is not the project's", () => {
  expect(writes(runOf([["1", "Write", { file_path: "/p/plan.md" }], ["2", "Write", { file_path: "/w/a.ts" }], ["3", "Edit", { file_path: "b.ts" }]])).map((c) => c.input.file_path)).toEqual(["/w/a.ts", "b.ts"]);
});

test("a turn that ended with an error, or with nothing, has not ended", async () => {
  const turn = { say: "", startedAt: 0, endedAt: 1, text: "the answer", sessionId: null };
  expect(await ended.test(runOf([], { turns: [{ ...turn, result: { is_error: false } }] }))).toBe(true);
  expect(await ended.test(runOf([], { turns: [{ ...turn, result: { is_error: true, result: "no model" } }] }))).toContain("no model");
  expect(await ended.test(runOf([], { turns: [{ ...turn, result: null }] }))).toContain("no result");
  expect(await ended.test(runOf([], { broken: "the time limit" }))).toBe("the time limit");
  expect(await says("x", [/answer/, /42/]).test(runOf([], { turns: [{ ...turn, result: {} }] }))).toContain("/42/");
});

test("tasks: ids and check names are their own, and every P0 and P1 feature of docs/harness.md has one", async () => {
  expect(new Set(TASKS.map((t) => t.id)).size).toBe(TASKS.length);
  for (const t of TASKS) {
    expect(t.checks.length).toBeGreaterThan(0);
    expect([t.id, new Set(t.checks.map((c) => c.name)).size]).toEqual([t.id, t.checks.length]);
  }
  const rows = (await Bun.file(`${import.meta.dir}/../../docs/harness.md`).text()).split("\n").filter((l) => /^\| P[01] \|/.test(l));
  expect(rows.length).toBeGreaterThan(20);
  for (const row of rows) for (const [, name] of row.split("|").at(-2)!.matchAll(/`([^`]+)`/g)) expect([name, TASKS.some((t) => new Bun.Glob(name!).match(t.id))]).toEqual([name, true]);
});

test("the report counts what an engine lacks apart, and names what was missed", () => {
  const base: RunResult = { task: "a", feature: "Loop", priority: "P0", engine: "space", repeat: 1, version: "v", model: "m", status: "pass", checks: [{ name: "c", ok: true }], modelCalls: 2, toolCalls: 1, tokens: { input: 25, output: 5, cacheRead: 75, cacheWrite: 0 }, ms: 1000, refused: [], blocked: [], leftovers: [] };
  const text = report([base, { ...base, engine: "claude", status: "n/a", note: "by design", checks: [] }, { ...base, task: "b", status: "fail", checks: [{ name: "the | thing", ok: false, why: "was\nnot there" }], blocked: ["x.test:443"] }]);
  expect(text).toContain("| Loop | 1/2 | n/a |");
  expect(text).toContain("| of them from the cache | 75% |");
  expect(text).toContain("  - the \\| thing: was not there");
  expect(text).toContain("- a (claude): by design");
  expect(text).toContain("x.test:443");
});
