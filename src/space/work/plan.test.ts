import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { RunRegistry } from "../agents/runs.ts";
import type { ChatCallbacks, RuntimeAdapter } from "../runtimes/types.ts";
import { RunPlans } from "./plan.ts";

function start() {
  let cb!: ChatCallbacks;
  const runs = new RunRegistry(new Database(":memory:"));
  const plans = new RunPlans(runs);
  const runtime = { name: "fake", kind: "claude-code", capabilities: { chat: true }, chat: (_: unknown, c: ChatCallbacks) => ((cb = c), { kill: () => {} }) } as unknown as RuntimeAdapter;
  const run = runs.start({ agent: "space/assistant", runtime, turn: { message: "hi", cwd: "/" } }).id;
  return { run, plans, cb, say: (role: string, ...content: unknown[]) => cb.onEvent(JSON.stringify({ type: role, message: { content } })) };
}
const todos = (...items: [string, string][]) => ({ type: "tool_use", id: crypto.randomUUID(), name: "TodoWrite", input: { todos: items.map(([content, status]) => ({ content, status, activeForm: content })) } });

test("a running turn's list says what it is at and how much is done; the end forgets it", async () => {
  const { run, plans, say, cb } = start();
  expect(plans.of(run)).toBeUndefined();
  say("assistant", { type: "text", text: 'about "tool_use"' }, todos(["Read", "completed"], ["Write\nit", "in_progress"], ["Test", "pending"]));
  expect(plans.of(run)).toEqual({ text: "Write it", done: 1, of: 3 });
  say("assistant", todos(["Read", "completed"], ["Write\nit", "completed"], ["Test", "completed"]));
  expect(plans.of(run)).toMatchObject({ done: 3, of: 3 });
  cb.onFinish("done");
  await Bun.sleep(5);
  expect(plans.of(run)).toBeUndefined();
});

test("other tools and broken lines change nothing", () => {
  const { run, plans, say, cb } = start();
  say("assistant", { type: "tool_use", id: "1", name: "Bash", input: { command: "ls" } });
  cb.onEvent('{"type":"assistant","message":"tool_use" "tool_use"');
  expect(plans.of(run)).toBeUndefined();
});
