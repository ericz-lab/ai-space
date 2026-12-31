import { fieldsOrNull } from "../../decode.ts";
import type { Todo, Tool } from "../types.ts";
import { defineTool, failed } from "./define.ts";

/**
 * The step list (`TodoWrite`) the person watches while the work goes on, and the end of plan mode (`ExitPlanMode`).
 * The whole list is sent each time: with one form of the call a weak model cannot lose a step by addressing it wrong,
 * and the result says at once what is odd about the list.
 */

const STATUS: Record<string, Todo["status"]> = {
  pending: "pending", todo: "pending", open: "pending", not_started: "pending", queued: "pending",
  in_progress: "in_progress", inprogress: "in_progress", active: "in_progress", doing: "in_progress", current: "in_progress", started: "in_progress",
  completed: "completed", complete: "completed", done: "completed", finished: "completed",
};

/** A value that may have come as JSON text; other text stays what it is. */
export function unwrapped(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const words = (fields: Record<string, unknown>, keys: string[]) => {
  const key = keys.find((k) => typeof fields[k] === "string" && fields[k].trim());
  return key ? (fields[key] as string).trim() : "";
};

/** The list out of what a model sent, or what is wrong with it. */
export function readTodos(raw: unknown): Todo[] | string {
  const input = unwrapped(raw);
  const fields = fieldsOrNull(input);
  const list = unwrapped(Array.isArray(input) ? input : (fields?.todos ?? fields?.steps ?? fields?.tasks ?? fields?.items ?? fields?.plan));
  if (!Array.isArray(list)) return 'todos is missing: the whole list of steps, for example {"todos": [{"content": "Add the test", "activeForm": "Adding the test", "status": "in_progress"}, {"content": "Run the tests", "activeForm": "Running the tests", "status": "pending"}]}';
  const todos: Todo[] = [];
  for (const [i, item] of list.entries()) {
    const step = fieldsOrNull(unwrapped(item)) ?? (typeof item === "string" ? { content: item } : {});
    const content = words(step, ["content", "step", "title", "text", "task", "description", "subject", "name"]);
    if (!content) return `step ${i + 1} has no content: say in a few words what is done in it. Send every step whole, also those that did not change`;
    const said = step.status ?? (step.completed === true || step.done === true ? "completed" : "pending");
    const word = String(said).trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (word === "cancelled" || word === "canceled" || word === "skipped" || word === "deleted") continue; // off the list, as it should have been sent
    const status = Object.hasOwn(STATUS, word) ? STATUS[word] : undefined;
    if (!status) return `step ${i + 1} has the status ${JSON.stringify(said)}: use pending, in_progress or completed`;
    todos.push({ content, activeForm: words(step, ["activeForm", "active_form"]) || content, status });
  }
  return todos;
}

const quoted = (todos: Todo[]) => todos.map((t) => `"${t.content}"`).join(", ");

/** What the model is told about the list it just wrote. */
function answer(before: Todo[], now: Todo[]): string {
  if (!now.length) return "The step list is empty now.";
  const by = (list: Todo[], status: Todo["status"]) => list.filter((t) => t.status === status);
  const done = by(now, "completed");
  const active = by(now, "in_progress");
  const pending = by(now, "pending");
  const was = new Map(before.map((t) => [t.content, t.status]));
  const out = [`Step list saved: ${done.length} of ${now.length} done.`];
  if (active.length === 1) out.push(`In progress: ${active[0]!.activeForm}. Go on with it.`);
  if (active.length > 1) out.push(`${active.length} steps are in_progress: ${quoted(active)}. Work on one at a time: at your next change leave only the one you are doing in_progress and set the others back to pending.`);
  if (!active.length && pending.length) out.push(`No step is in_progress. Set ${quoted(pending.slice(0, 1))} to in_progress before you work on it.`);
  if (!active.length && !pending.length) out.push("Every step is done. If you have not run a check of the result yet, do that now; then give the person your final answer.");
  const closed = done.filter((t) => was.has(t.content) && was.get(t.content) !== "completed");
  if (closed.length > 1) out.push(`You marked ${closed.length} steps done at once. The person follows this list: mark each step as soon as it is done.`);
  // A list that shares no step with the old one is a new one, for new work.
  const kept = now.some((t) => was.has(t.content));
  const lost = before.filter((t) => t.status !== "completed" && !now.some((n) => n.content === t.content));
  if (kept && lost.length && now.length < before.length) out.push(`These open steps are no longer on the list: ${quoted(lost)}. Put them back unless they are not needed any more.`);
  return out.join(" ");
}

export function todoTool(): Tool {
  return {
    name: "TodoWrite",
    description: [
      "Write the list of steps of the work at hand. The person watches it to see where you are.",
      "Use it when the request takes 3 or more steps or asks for several things: write the list before you start. Do not use it for a question or a small change.",
      "- Send the whole list each time, with every step in it: the new list replaces the old one.",
      "- Keep exactly one step in_progress while you work.",
      "- When a step is done, call this again at once: that step completed, the next one in_progress. Do not save this up for the end.",
      "- Send this call together with other calls, not alone: in the same answer as the first call of the next step. If you do several steps in one answer, put a TodoWrite between them: Write (step 1), TodoWrite (1 completed, 2 in_progress), Write (step 2), TodoWrite (2 completed, 3 in_progress).",
      "- A step is completed only when it really is: not when a test fails or a part is missing. Add steps you find on the way; remove one that is not needed any more.",
      "- If the person numbered the steps or listed several things, each of theirs is a step of its own, in their order: 12 points are at least 12 steps. Do not combine them.",
      "- A step is one result that can be checked (\"Add the --json flag\", \"Run the tests\"), in the person's language.",
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "The whole list, in the order of the work",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "The step as a task: \"Run the tests\"" },
              activeForm: { type: "string", description: "The same step while it is worked on: \"Running the tests\"" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["content", "activeForm", "status"],
          },
        },
      },
      required: ["todos"],
      additionalProperties: false,
    },
    parse(raw) {
      const todos = readTodos(raw);
      return typeof todos === "string" ? { ok: false, error: `The list was not saved: ${todos}.` } : { ok: true, input: { todos } };
    },
    access: () => ({ kind: "none" }),
    async run(input, ctx) {
      const { todos } = input as { todos: Todo[] };
      const before = ctx.todos.get();
      ctx.todos.set(todos);
      return { content: answer(before, todos), detail: { oldTodos: before, newTodos: todos } };
    },
  };
}

export function exitPlanTool(): Tool {
  return defineTool({
    name: "ExitPlanMode",
    description: [
      "Show the person your plan and ask for their yes. Only for plan mode, once you have read what the change touches and the plan is ready. After the yes, plan mode is off and you carry the plan out.",
      "Do not use it for a question that needs no change, and do not ask \"is this plan all right?\" in words: this call asks it.",
      "The plan, in Markdown and in the person's language: what will change and why, the files with what changes in each, how you will check the result, and what is uncertain. Short enough to read in a minute.",
    ].join("\n"),
    params: { plan: { type: "string", about: "The whole plan, in Markdown", required: true, also: ["content", "text"], missing: "write the plan here, not in your answer" } },
    // Outside plan mode there is nothing to approve, so the person is not bothered with a card.
    access: (_, ctx) => (ctx.mode() === "plan" ? { kind: "person" } : { kind: "none" }),
    async run({ plan }, ctx) {
      if (ctx.mode() !== "plan") return failed("Plan mode is not on, so there is no plan to approve. Do the work now.");
      const before = ctx.modeBeforePlan?.() ?? "default";
      ctx.setMode(before === "plan" ? "default" : before);
      return { content: "The person approved the plan. Plan mode is off: carry the plan out now. If it has 3 or more steps, write them with TodoWrite first.", detail: { plan } };
    },
  });
}
