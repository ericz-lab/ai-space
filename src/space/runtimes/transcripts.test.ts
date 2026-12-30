import { expect, test } from "bun:test";
import { buildTurns, messagesToEvents } from "../../web/develop/develop-turns.ts";
import { readTodos } from "../agents/todos.ts";
import { parseClaudeTranscript, parseCodexTranscript, scriptPlans } from "./transcripts.ts";

const queued = (prompt: unknown, over: Record<string, unknown> = {}) => ({ type: "attachment", attachment: { type: "queued_command", prompt, commandMode: "prompt", ...over } });
const says = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const parsed = (...lines: unknown[]) => parseClaudeTranscript(lines.map((l) => JSON.stringify(l)).join("\n"));

test("a message added to a running turn is in Claude Code's transcript where the turn read it", () => {
  const messages = parsed(
    { type: "user", message: { content: "build it" } },
    says("Building."),
    queued("and test it"),
    queued([{ type: "text", text: "on a phone" }, { type: "image", source: {} }], { commandMode: undefined }),
    says("Done."),
  );
  expect(messages.map((m) => [m.role, m.text, m.role === "user" && !!m.added])).toEqual([["user", "build it", false], ["ai", "Building.", false], ["user", "and test it", true], ["user", "on a phone", true], ["ai", "Done.", false]]);
  // One turn, as it was while it ran.
  const turns = buildTurns(messagesToEvents(messages));
  expect(turns.map((t) => [t.person, t.steps.map((s) => s.kind)])).toEqual([["build it", ["text", "steer", "steer", "text"]]]);
});

test("what the CLI queued for the model itself is not a message", () => {
  expect(parsed({ type: "user", message: { content: "go" } }, queued("a reminder", { isMeta: true }), says("ok")).map((m) => m.text)).toEqual(["go", "ok"]);
});

test("a message that begins with a tag stays in the conversation, and its answer with it", () => {
  const html = '<div class="card">does not centre, why?';
  const lines = [
    { type: "user", message: { content: "hello" } },
    says("hi"),
    { type: "user", message: { content: "<command-name>/model</command-name>" } },
    { type: "user", message: { content: html } },
    says("Because it is inline."),
    { type: "user", message: { content: [{ type: "text", text: "<system-reminder>for the model</system-reminder>\n" }, { type: "text", text: "and now?" }] } },
    says("Now it does."),
  ];
  const told = [["hello", "hi"], [html, "Because it is inline."], ["and now?", "Now it does."]];
  const shown = (events: unknown[]) => buildTurns(events).map((t) => [t.person, ...t.steps.map((s) => (s.kind === "text" ? s.text : s.kind))]);
  // Read back as messages (the search index's source too), and as the lines a Develop session is drawn from.
  expect(shown(messagesToEvents(parsed(...lines)))).toEqual(told);
  expect(shown(lines)).toEqual(told);
});

test("the line Claude Code closes an unanswered turn with is no reply; an API error it writes the same way is shown", () => {
  const own = (text: string) => ({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text }] } });
  const lines = [{ type: "user", message: { content: "go" } }, own("No response requested."), { type: "user", message: { content: "again" } }, own("API Error: 529"), { type: "assistant", message: { model: "claude-opus-5-6", content: [{ type: "text", text: "No response requested." }] } }];
  const shown = (events: unknown[]) => buildTurns(events).map((t) => [t.person, ...t.steps.map((s) => (s.kind === "text" ? s.text : s.kind))]);
  const told = [["go"], ["again", "API Error: 529", "No response requested."]];
  expect(shown(lines)).toEqual(told);
  expect(parsed(...lines).map((m) => m.text)).toEqual(["go", "again", "API Error: 529\n\nNo response requested."]);
});

test("Codex: a message that begins with a tag is kept in either form, what Codex put in is not", () => {
  const item = (text: string) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  const lines = [{ type: "session_meta", payload: { id: "s-0000001", cwd: "/w" } }, item("<environment_context>x</environment_context>"), item("<turn_aborted>x</turn_aborted>"), item("<p>why?"), { type: "event_msg", payload: { type: "user_message", message: "<p>why?" } }];
  const messages = parseCodexTranscript(lines.map((l) => JSON.stringify(l)).join("\n"), "/w", "s-0000001")!;
  expect(messages).toEqual([{ role: "user", text: "<p>why?" }]);
  expect(buildTurns(messagesToEvents(messages)).map((t) => t.person)).toEqual(["<p>why?"]);
});

const listed = (messages: Parameters<typeof messagesToEvents>[0]) => [...readTodos(buildTurns(messagesToEvents(messages))).lists.values()].map((items) => items.map((i) => `${i.text} ${i.status}`));

test("the steps written with the Task tools come together from a stored transcript, over two turns", () => {
  let n = 0;
  const call = (name: string, input: unknown, output: string) => {
    const id = `t${++n}`;
    return [{ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] } }];
  };
  const ask = (content: string) => ({ type: "user", message: { content } });
  const messages = parsed(
    ask("tidy the notes"),
    ...call("TaskCreate", { subject: "Read the notes", description: "all" }, "Task #1 created successfully: Read the notes"),
    ...call("TaskCreate", { subject: "Sort them", description: "by day" }, "Task #2 created successfully: Sort them"),
    ...call("TaskUpdate", { taskId: "1", status: "completed" }, "Updated task #1 status"),
    ...call("TaskUpdate", { taskId: "2", status: "in_progress" }, "Updated task #2 status"),
    says("Which order?"),
    ask("newest first"),
    ...call("TaskUpdate", { taskId: "2", status: "completed" }, "Updated task #2 status"),
    says("Done."),
  );
  expect(listed(messages)).toEqual([["Read the notes done", "Sort them active"], ["Read the notes done", "Sort them done"]]);
});

test("Codex's plan is read back from its call, and from code mode's script, beside the items", () => {
  const sid = "c0de0005-0000-4000-8000-000000000000";
  const plan = (a: string, b: string) => ({ plan: [{ step: "Read", status: a }, { step: "Write", status: b }] });
  const script = (p: unknown) => ({ type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "x", input: `await tools.update_plan(${p});\ntext("ok");` } });
  const jsonl = (...rest: unknown[]) => [{ type: "session_meta", payload: { id: sid, cwd: "/w" } }, { type: "event_msg", payload: { type: "user_message", message: "go" } }, { type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "c", command: "ls", aggregated_output: "", status: "completed", exit_code: 0 } } }, ...rest].map((l) => JSON.stringify(l)).join("\n");
  const direct = { type: "response_item", payload: { type: "function_call", name: "update_plan", call_id: "p", arguments: JSON.stringify(plan("in_progress", "pending")) } };
  expect(listed(parseCodexTranscript(jsonl(direct), "/w", sid)!)).toEqual([["Read active", "Write pending"]]);
  expect(listed(parseCodexTranscript(jsonl(script(JSON.stringify(plan("completed", "in_progress")))), "/w", sid)!)).toEqual([["Read done", "Write active"]]);
  expect(scriptPlans('await tools.update_plan({ explanation: "a } b", plan: [{ step: \'One\', status: "pending" },] }); tools.update_plan(made)')).toEqual([{ explanation: "a } b", plan: [{ step: "One", status: "pending" }] }]);
});
