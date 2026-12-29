import { expect, test } from "bun:test";
import { todoItems, todoProgress } from "./todos.ts";

test("Claude Code's to-dos: what is being done is said as it is being done", () => {
  const items = todoItems({ name: "TodoWrite", input: { todos: [{ content: "Look", status: "completed", activeForm: "Looking" }, { content: "Fix", status: "in_progress", activeForm: "Fixing" }, { content: "Test", status: "pending" }, "junk"] } })!;
  expect(items).toEqual([{ text: "Look", status: "done" }, { text: "Fixing", status: "active" }, { text: "Test", status: "pending" }]);
  expect(todoProgress(items)).toEqual({ done: 1, total: 3, current: { text: "Fixing", status: "active" } });
});

test("Codex's plan, a list that is all done, and a call that is no list", () => {
  expect(todoItems({ name: "update_plan", input: { plan: [{ step: "Look", status: "inProgress" }] } })).toEqual([{ text: "Look", status: "active" }]);
  expect(todoProgress([{ text: "Look", status: "done" }]).current).toBeNull();
  expect(todoItems({ name: "Bash", input: { plan: [] } })).toBeNull();
});
