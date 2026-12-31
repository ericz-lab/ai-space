import { expect, test } from "bun:test";
import { buildTurns, messagesToEvents } from "../../web/develop/develop-turns.ts";
import { pageLines } from "../develop/transcript.ts";
import { readTodos } from "../agents/todos.ts";
import { type KeptImage, keptImages, namedImage, sentId } from "./sent-images.ts";
import { parseClaudeTranscript, parseCodexTranscript, scriptPlans } from "./transcripts.ts";
import type { TranscriptMessage } from "./types.ts";

const queued = (prompt: unknown, over: Record<string, unknown> = {}) => ({ type: "attachment", attachment: { type: "queued_command", prompt, commandMode: "prompt", ...over } });
const says = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const parsed = (...lines: unknown[]) => parseClaudeTranscript(lines.map((l) => JSON.stringify(l)).join("\n"));
/** As the transcript route gives them: a picture by its id. */
const named = (messages: TranscriptMessage[]) => messages.map((m) => {
  if (m.role !== "user") return m;
  const { images, ...rest } = m;
  return { ...rest, ...(images ? { images: images.map(namedImage) } : {}) };
});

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
  const turns = buildTurns(messagesToEvents(named(messages)));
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
  expect(shown(messagesToEvents(named(parsed(...lines))))).toEqual(told);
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
  expect(buildTurns(messagesToEvents(named(messages))).map((t) => t.person)).toEqual(["<p>why?"]);
});

test("messages the person went back from in the CLI are left out, with all that followed them; calls made side by side stay", () => {
  const at = (uuid: string, parentUuid: string | null, line: object) => ({ ...line, uuid, parentUuid });
  const ask = (text: string) => ({ type: "user", message: { content: text } });
  const use = (id: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: id } }] } });
  const result = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: `ran ${id}` }] } });
  const lines = [
    at("1", null, ask("A")), at("2", "1", says("a")),
    at("3", "2", ask("B, taken back")), at("4", "3", use("gone")), at("5", "4", result("gone")), at("6", "5", says("b")),
    { type: "attachment", uuid: "7", parentUuid: "6", attachment: { type: "queued_command", prompt: "and b2", commandMode: "prompt" } },
    { type: "system", subtype: "compact_boundary", uuid: "8", parentUuid: null, logicalParentUuid: "7" },
    // Two calls of one answer, each with its result: the second call and the first result share a parent.
    at("9", "2", ask("C")), at("10", "9", use("x")), at("11", "10", use("y")), at("12", "10", result("x")), at("13", "11", result("y")), at("14", "13", says("c")),
  ];
  const messages = parsed(...lines);
  expect(messages.map((m) => m.text)).toEqual(["A", "a", "C", "c"]);
  expect(messages.at(-1)).toMatchObject({ steps: [{ kind: "tool", output: "ran x" }, { kind: "tool", output: "ran y" }, { kind: "text" }] });
  // The lines a Develop session is drawn from.
  expect(pageLines(lines.map((l) => JSON.stringify(l)).join("\n")).map((l) => l.uuid)).toEqual(["1", "2", "9", "10", "11", "12", "13", "14"]);
});

const listed = (messages: TranscriptMessage[]) => [...readTodos(buildTurns(messagesToEvents(named(messages)))).lists.values()].map((items) => items.map((i) => `${i.text} ${i.status}`));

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

const PNG: KeptImage = { mediaType: "image/png", data: "iVBORw0KGgo=" };
const block = { type: "image", source: { type: "base64", media_type: PNG.mediaType, data: PNG.data } };

test("the pictures a person sent are read back with their message, and drawn by their id", () => {
  const messages = parsed(
    { type: "user", message: { content: [{ type: "text", text: "what is this" }, block] } },
    says("A button."),
    queued([{ type: "text", text: "and this" }, block]),
    says("Another."),
  );
  expect(messages.map((m) => (m.role === "user" ? m.images : null))).toEqual([[PNG], null, [PNG], null]);
  const [turn] = buildTurns(messagesToEvents(named(messages)));
  const image = { id: sentId(PNG.data), mediaType: "image/png" };
  expect(turn!.images).toEqual([image]);
  expect(turn!.steps.find((s) => s.kind === "steer")).toMatchObject({ text: "and this", images: [image] });
});

test("only a picture whose bytes are in the record counts", () => {
  expect(keptImages([{ type: "image", source: { type: "url", url: "https://x/a.png" } }, { type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "PHN2Zz4=" } }, { type: "input_image", image_url: "https://x/a.png" }])).toEqual([]);
  expect(keptImages("words")).toEqual([]);
});

test("Codex keeps the pictures in one of a message's two records, in either order", () => {
  const sid = "cafe0100-0000-4000-8000-000000000000";
  const plain = { type: "event_msg", payload: { type: "user_message", message: "look" } };
  const full = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: `data:image/png;base64,${PNG.data}` }] } };
  for (const pair of [[plain, full], [full, plain]]) {
    const jsonl = [{ type: "session_meta", payload: { id: sid, cwd: "/w" } }, ...pair].map((l) => JSON.stringify(l)).join("\n");
    expect(parseCodexTranscript(jsonl, "/w", sid)).toEqual([{ role: "user", text: "look", images: [PNG] }]);
  }
});
