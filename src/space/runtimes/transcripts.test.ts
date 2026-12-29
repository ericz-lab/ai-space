import { expect, test } from "bun:test";
import { buildTurns, messagesToEvents } from "../../web/develop/develop-turns.ts";
import { type KeptImage, keptImages, namedImage, sentId } from "./sent-images.ts";
import { parseClaudeTranscript, parseCodexTranscript } from "./transcripts.ts";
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
