import { expect, test } from "bun:test";
import { lastWords, scriptedModel } from "./testing-model.ts";
import { ModelError, type ModelRequest } from "./types.ts";

const ask = (text: string, signal = new AbortController().signal): ModelRequest => ({ model: "m", system: [], messages: [{ role: "user", content: [{ type: "text", text }] }], tools: [], maxTokens: 10, signal });

test("answers in order, keeps the requests, and streams what it answers", async () => {
  const model = scriptedModel([{ text: "hello", tools: [{ name: "Read", input: { a: 1 } }] }, "done"]);
  const events: Record<string, unknown>[] = [];
  const first = await model.answer(ask("one"), (e) => events.push(e));
  expect(first.stopReason).toBe("tool_use");
  expect(first.content).toEqual([{ type: "text", text: "hello" }, { type: "tool_use", id: "call_1_0", name: "Read", input: { a: 1 } }]);
  expect(events.map((e) => e.type)).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  expect((await model.answer(ask("two"))).content).toEqual([{ type: "text", text: "done" }]);
  expect(model.requests.map((r) => lastWords(r.messages))).toEqual(["one", "two"]);
  expect(model.left()).toBe(0);
  await expect(model.answer(ask("three"))).rejects.toThrow("no step for request 3: three");
});

test("a step with `when` waits for its request", async () => {
  const model = scriptedModel([{ when: (r) => lastWords(r.messages) === "side", text: "aside" }, "main"]);
  const text = async (words: string) => (await model.answer(ask(words))).content;
  expect(await text("x")).toEqual([{ type: "text", text: "main" }]);
  expect(await text("side")).toEqual([{ type: "text", text: "aside" }]);
});

test("throws, and hangs until it is aborted", async () => {
  const model = scriptedModel([{ error: new ModelError("rate", "slow down") }, { text: "half", hang: true }]);
  await expect(model.answer(ask("x"))).rejects.toThrow("slow down");
  const stop = new AbortController();
  const answer = model.answer(ask("y", stop.signal));
  await model.asked(2);
  stop.abort();
  expect(await answer.catch((e: ModelError) => e.kind)).toBe("aborted");
});
