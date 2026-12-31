import { expect, test } from "bun:test";
import type { PermissionMode, Todo, ToolContext } from "../types.ts";
import { exitPlanTool, readTodos, todoTool } from "./plan.ts";

const step = (content: string, status: Todo["status"]): Todo => ({ content, activeForm: `Doing ${content}`, status });
function list(start: Todo[] = []) {
  let todos = start;
  const ctx = { todos: { get: () => todos, set: (t: Todo[]) => void (todos = t) } } as unknown as ToolContext;
  const tool = todoTool();
  return {
    write: async (input: unknown) => {
      const parsed = tool.parse(input);
      if (!parsed.ok) return parsed.error;
      return String((await tool.run(parsed.input, ctx)).content);
    },
    get: () => todos,
  };
}

test("a list as models really send it", () => {
  expect(readTodos({ todos: [{ id: "1", content: "a", status: "completed", priority: "high" }, { content: "b", activeForm: "B-ing", status: "in_progress" }] })).toEqual([
    { content: "a", activeForm: "a", status: "completed" },
    { content: "b", activeForm: "B-ing", status: "in_progress" },
  ]);
  const both: Todo[] = [{ content: "a", activeForm: "a", status: "completed" }, { content: "b", activeForm: "b", status: "pending" }];
  expect(readTodos({ todos: '[{"content":"a","status":"done"},"b"]' })).toEqual(both);
  expect(readTodos('{"steps":[{"title":"a","done":true},{"step":"b","status":"todo"}]}')).toEqual(both);
  expect(readTodos([{ text: "a", status: "Completed" }, { task: "b", status: "not started" }, { content: "c", status: "cancelled" }])).toEqual(both);
  expect(readTodos({ todos: [] })).toEqual([]);
});

test("what cannot be read is refused with what to send", () => {
  expect(readTodos({})).toContain('{"todos": [');
  expect(readTodos({ todos: "write tests" })).toContain("the whole list");
  expect(readTodos({ todos: [{ id: "2", status: "completed" }] })).toContain("step 1 has no content");
  expect(readTodos({ todos: [{ content: "a", status: "constructor" }] })).toContain('"constructor": use pending');
});

test("the answer says where the work is and what is odd", async () => {
  const l = list();
  expect(await l.write({ todos: [step("a", "pending"), step("b", "pending")] })).toContain('No step is in_progress. Set "a"');
  expect(await l.write({ todos: [step("a", "in_progress"), step("b", "pending"), step("c", "pending")] })).toBe("Step list saved: 0 of 3 done. In progress: Doing a. Go on with it.");
  expect(await l.write({ todos: [step("a", "in_progress"), step("b", "in_progress"), step("c", "pending")] })).toContain("2 steps are in_progress");
  expect(l.get().filter((t) => t.status === "in_progress")).toHaveLength(2);
  expect(await l.write({ todos: [step("a", "completed"), step("b", "completed"), step("c", "in_progress")] })).toContain("2 steps done at once");
  expect(await l.write({ todos: [step("a", "completed"), step("b", "completed")] })).toContain('no longer on the list: "c"');
  expect(await l.write({ todos: [step("new", "in_progress")] })).not.toContain("no longer");
  expect(await l.write({ todos: [step("new", "completed")] })).toContain("Every step is done");
  expect(await l.write({ nothing: 1 })).toStartWith("The list was not saved");
  expect(l.get()).toEqual([step("new", "completed")]);
});

test("a step in other words is not a lost one", async () => {
  const l = list([step("a", "completed"), step("b", "pending")]);
  expect(await l.write({ todos: [step("a", "completed"), step("b, and its test", "in_progress")] })).not.toContain("no longer");
});

test("the yes to a plan brings back the mode from before", async () => {
  const tool = exitPlanTool();
  const run = async (mode: PermissionMode, before?: PermissionMode) => {
    let now = mode;
    const ctx = { mode: () => now, setMode: (m: PermissionMode) => void (now = m), ...(before ? { modeBeforePlan: () => before } : {}) } as unknown as ToolContext;
    const parsed = tool.parse({ plan: "# Do it" });
    if (!parsed.ok) throw new Error(parsed.error);
    const access = tool.access(parsed.input, ctx).kind;
    const out = await tool.run(parsed.input, ctx);
    return { access, now, error: !!out.isError };
  };
  expect(await run("plan", "acceptEdits")).toEqual({ access: "person", now: "acceptEdits", error: false });
  expect(await run("plan")).toEqual({ access: "person", now: "default", error: false });
  expect(await run("plan", "plan")).toEqual({ access: "person", now: "default", error: false });
  expect(await run("default")).toEqual({ access: "none", now: "default", error: true });
  expect(tool.parse({})).toMatchObject({ ok: false });
});
