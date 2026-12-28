import { expect, test } from "bun:test";
import { buildTurns, messagesToEvents } from "../../web/develop/develop-turns.ts";
import { parseClaudeTranscript } from "./transcripts.ts";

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
