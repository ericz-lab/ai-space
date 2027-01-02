import { describe, expect, test } from "bun:test";
import { createModelClient, type ModelClientOptions } from "./model.ts";
import { type Block, type Message, ModelError, type ModelRequest, type ToolSpec } from "./types.ts";
import { apisOf } from "./wire.ts";

type Json = Record<string, unknown>;
type Reply = Response | ((body: Json) => Response);

const sse = (events: (Json | string)[]) => new Response(events.map((e) => (typeof e === "string" ? `data: ${e}\n\n` : `${e.type ? `event: ${String(e.type)}\n` : ""}data: ${JSON.stringify(e)}\n\n`)).join(""), { headers: { "content-type": "text/event-stream" } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refuse = (message: string, code: string | null = null, status = 400) => json({ error: { message, type: "invalid_request_error", param: null, code } }, status);

function client(api: "chat" | "responses", replies: Reply[], options: Partial<ModelClientOptions> = {}) {
  const sent: { url: string; headers: Headers; body: Json }[] = [];
  const notes: string[] = [];
  const model = createModelClient({
    baseUrl: "http://m/gw", token: "sk-secret-0123456789", auth: "x-api-key", apiOf: () => api, backoffMs: 1, onNote: (n) => notes.push(n),
    fetch: async (url, init) => {
      const body = JSON.parse(String(init.body)) as Json;
      sent.push({ url, headers: new Headers(init.headers), body });
      const reply = replies.shift();
      if (!reply) throw new Error("no more replies in this test");
      return typeof reply === "function" ? reply(body) : reply;
    },
    ...options,
  });
  return { model, sent, notes };
}
const user = (...content: (string | Block)[]): Message => ({ role: "user", content: content.map((c) => (typeof c === "string" ? { type: "text", text: c } : c)) });
const assistant = (content: Block[]): Message => ({ role: "assistant", content });
const result = (id: string, content: string | Extract<Block, { type: "text" | "image" }>[], is_error = false): Block => ({ type: "tool_result", tool_use_id: id, content, ...(is_error ? { is_error } : {}) });
const picture: Extract<Block, { type: "image" }> = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
const tool = (name: string): ToolSpec => ({ name, description: `${name} it`, input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } });
const request = (more: Partial<ModelRequest> = {}): ModelRequest => ({ model: "oa/gpt-6-sol", system: ["fixed", "changing"], messages: [user("hello")], tools: [tool("Read")], maxTokens: 1000, signal: new AbortController().signal, ...more });
const failure = async (p: Promise<unknown>): Promise<ModelError> => {
  const e = await p.then(() => new Error("it answered"), (e: unknown) => e);
  if (!(e instanceof ModelError)) throw e;
  return e;
};

test("SPACE_HARNESS_API: one word for all, or the models that do not speak Messages", () => {
  expect(apisOf(undefined)("a/b")).toBe("messages");
  expect(apisOf("chat")("a/b")).toBe("chat");
  const api = apisOf('{"oa/gpt-6-sol":"responses","groq/x":"chat","bad/y":"soap"}');
  expect(["oa/gpt-6-sol", "groq/x", "bad/y", "ds/z"].map(api)).toEqual(["responses", "chat", "messages", "messages"]);
  expect(() => apisOf("soap")).toThrow(/SPACE_HARNESS_API must be/);
});

// ---------------------------------------------------------------- Responses

const reasoning = (id: string, sealed: string) => ({ type: "reasoning", id, summary: [{ type: "summary_text", text: "Look" }, { type: "summary_text", text: "first" }], encrypted_content: sealed });
const call = (call_id: string, args: string) => ({ type: "function_call", id: `fc_${call_id}`, call_id, name: "Read", arguments: args, status: "completed" });
const message = (text: string, phase?: string) => ({ type: "message", id: "msg_1", role: "assistant", status: "completed", ...(phase ? { phase } : {}), content: [{ type: "output_text", text, annotations: [] }] });
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 120 };
/** The stream OpenAI sends for these items. */
const streamed = (output: Json[], more: Json = {}): Json[] => [
  { type: "response.created", response: { id: "resp_1", model: "gpt-6-sol-2026", status: "in_progress", output: [] } },
  ...output.flatMap((item, output_index): Json[] => {
    const start = { type: "response.output_item.added", output_index, item: { ...item, ...(item.type === "message" ? { content: [] } : item.type === "reasoning" ? { summary: [], encrypted_content: "early" } : { arguments: "" }) } };
    const done = { type: "response.output_item.done", output_index, item };
    if (item.type === "reasoning") return [start, ...(item.summary as Json[]).flatMap((p, summary_index): Json[] => [{ type: "response.reasoning_summary_part.added", output_index, summary_index }, { type: "response.reasoning_summary_text.delta", output_index, summary_index, delta: p.text }]), done];
    if (item.type === "message") return [start, ...String((item.content as Json[])[0]!.text).split(/(?<= )/).map((delta) => ({ type: "response.output_text.delta", output_index, content_index: 0, delta })), done];
    return [start, ...(String(item.arguments).match(/.{1,5}/g) ?? []).map((delta) => ({ type: "response.function_call_arguments.delta", output_index, delta })), done];
  }),
  { type: "response.completed", response: { id: "resp_1", model: "gpt-6-sol-2026", status: "completed", output, usage, ...more } },
];

describe("Responses", () => {
  test("an answer: reasoning, text and two calls, as the same events and blocks as from Messages", async () => {
    const { model, sent } = client("responses", [sse(streamed([reasoning("rs_1", "SEALED"), message("I read both.", "commentary"), call("c1", '{"path":"/a"}'), call("c2", '{"path":"/b"}')]))]);
    const events: Json[] = [];
    const answer = await model.answer(request({ effort: "high" }), (e) => events.push(e));
    expect(answer).toMatchObject({ id: "resp_1", model: "gpt-6-sol-2026", stopReason: "tool_use", usage: { input_tokens: 30, cache_read_input_tokens: 60, cache_creation_input_tokens: 10, output_tokens: 20 } });
    expect(answer.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use", "tool_use"]);
    expect(answer.content[0]).toMatchObject({ thinking: "Look\n\nfirst" });
    expect(answer.content.slice(1)).toEqual([{ type: "text", text: "I read both." }, { type: "tool_use", id: "c1", name: "Read", input: { path: "/a" } }, { type: "tool_use", id: "c2", name: "Read", input: { path: "/b" } }]);
    // The seal is for the conversation, not for whoever watches.
    expect(JSON.stringify(events)).not.toContain("SEALED");
    expect([events[0]!.type, events.at(-1)!.type]).toEqual(["message_start", "message_stop"]);

    expect(sent[0]!.url).toBe("http://m/gw/v1/responses");
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer sk-secret-0123456789");
    expect(sent[0]!.body).toEqual({
      model: "oa/gpt-6-sol",
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "fixed" }, { type: "input_text", text: "changing" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
      ],
      tools: [{ type: "function", name: "Read", description: "Read it", parameters: tool("Read").input_schema, strict: false }],
      max_output_tokens: 1000,
      reasoning: { effort: "high", summary: "auto" },
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: expect.stringMatching(/^[0-9a-f]{32}$/),
      store: false,
      stream: true,
    });
  });

  test("the next request gives the reasoning and the phase back as they came, and the results with their pictures", async () => {
    const { model, sent } = client("responses", [sse(streamed([reasoning("rs_1", "SEALED"), message("I look.", "commentary"), call("c1", '{"path":"/a"}')])), sse(streamed([message("Done.", "final_answer")]))]);
    const first = await model.answer(request());
    await model.answer(request({ messages: [user("hello"), assistant(first.content), user(result("c1", [{ type: "text", text: "a cat" }, picture]), "and now?")] }));
    expect((sent[1]!.body.input as Json[]).slice(2)).toEqual([
      reasoning("rs_1", "SEALED"),
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "I look." }], phase: "commentary" },
      { type: "function_call", call_id: "c1", name: "Read", arguments: '{"path":"/a"}' },
      { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "a cat" }, { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "auto" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "and now?" }] },
    ]);
    // One conversation, one key.
    expect(sent[1]!.body.prompt_cache_key).toBe(sent[0]!.body.prompt_cache_key);
  });

  test("a phase without reasoning is kept too", async () => {
    const { model, sent } = client("responses", [sse(streamed([message("One moment.", "commentary"), call("c1", "{}")])), sse(streamed([message("Done.")]))]);
    const first = await model.answer(request());
    expect(first.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    await model.answer(request({ messages: [user("hello"), assistant(first.content), user(result("c1", "x"))] }));
    expect((sent[1]!.body.input as Json[])[2]).toMatchObject({ role: "assistant", phase: "commentary" });
  });

  test("what another model thought, and reasoning that nothing came of, is not sent", async () => {
    const { model } = client("responses", [sse(streamed([reasoning("rs_1", "SEALED"), message("Hi.")]))]);
    const sealed = (await model.answer(request())).content[0]!;
    const next = client("responses", [sse(streamed([message("ok")])), sse(streamed([message("ok")]))]);
    const talk = (content: Block[]) => [user("hello"), assistant(content), user("go on")];
    await next.model.answer(request({ messages: talk([sealed]) }));
    expect((next.sent[0]!.body.input as Json[])[2]).toEqual({ type: "message", role: "assistant", content: [{ type: "output_text", text: "(no answer)" }] });
    await next.model.answer(request({ model: "oa/gpt-5.5", messages: talk([{ type: "thinking", thinking: "claude's", signature: "sig" }, sealed, { type: "text", text: "Hi." }]) }));
    expect(JSON.stringify(next.sent[1]!.body)).not.toMatch(/SEALED|claude's|space-openai/);
  });

  test("Messages gets no seal: Claude nothing at all, another model the thinking as unsigned", async () => {
    const { model } = client("responses", [sse(streamed([reasoning("rs_1", "SEALED"), message("Hi.")]))]);
    const talk = [user("hello"), assistant((await model.answer(request())).content), user("go on")];
    const claude = client("chat", [json({ content: [{ type: "text", text: "ok" }] }), json({ content: [{ type: "text", text: "ok" }] })], { apiOf: () => "messages" });
    await claude.model.answer(request({ model: "claude-opus-5-6", messages: talk }));
    expect((claude.sent[0]!.body.messages as Message[])[1]!.content).toEqual([{ type: "text", text: "Hi." }]);
    await claude.model.answer(request({ model: "deepseek-flash", messages: talk }));
    expect((claude.sent[1]!.body.messages as Message[])[1]!.content).toEqual([{ type: "thinking", thinking: "Look\n\nfirst", signature: "" }, { type: "text", text: "Hi." }]);
  });

  test("the whole at the end names an item at another place than its pieces did: it is there once", async () => {
    const c = call("c1", '{"path":"/a"}');
    const events = streamed([message("Hi."), c]);
    (events.at(-1)!.response as Json).output = [c];
    expect((await client("responses", [sse(events)]).model.answer(request())).content.map((b) => b.type)).toEqual(["text", "tool_use"]);
  });

  test("a vendor that only says the whole at the end, or answers one JSON", async () => {
    const output = [reasoning("rs_1", "S"), message("Hi."), call("c1", '{"path":"/a"}')];
    const { model } = client("responses", [sse([{ type: "response.completed", response: { id: "r", model: "m", status: "completed", output, usage } }]), json({ id: "r", model: "m", status: "completed", output, usage })]);
    const streamedOnce = await model.answer(request());
    expect(streamedOnce.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(await model.answer(request())).toEqual(streamedOnce);
  });

  test("how it ended: cut, filtered, refused, failed, broken off", async () => {
    const incomplete = (reason: string) => sse([...streamed([message("Half")]).slice(0, -1), { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason }, output: [], usage } }]);
    const { model } = client("responses", [
      incomplete("max_output_tokens"), incomplete("content_filter"),
      sse([{ type: "response.output_item.added", output_index: 0, item: { type: "message" } }, { type: "response.refusal.delta", output_index: 0, delta: "I can't." }, { type: "response.completed", response: { status: "completed", output: [] } }]),
      // Before a word was said it is asked again.
      sse([{ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "The server had an error" } } }]), sse(streamed([message("Again.")])),
      sse([{ type: "error", code: "rate_limit_exceeded", message: "Rate limit reached" }]), sse(streamed([message("Later.")])),
    ]);
    expect(await model.answer(request())).toMatchObject({ stopReason: "max_tokens", content: [{ type: "text", text: "Half" }] });
    expect((await model.answer(request())).stopReason).toBe("refusal");
    expect(await model.answer(request())).toMatchObject({ stopReason: "refusal", content: [{ type: "text", text: "I can't." }] });
    expect(await model.answer(request())).toMatchObject({ content: [{ text: "Again." }] });
    expect(await model.answer(request())).toMatchObject({ content: [{ text: "Later." }] });
    const cut = client("responses", [sse(streamed([message("Half a")]).slice(0, -1))]);
    expect(await failure(cut.model.answer(request(), () => {}))).toMatchObject({ kind: "network", message: "the answer broke off before its end" });
  });

  test("what a model refuses is left out from then on", async () => {
    const ok = () => sse(streamed([message("ok")]));
    const { model, sent } = client("responses", [
      refuse("Unsupported value: 'max' is not supported with the 'gpt-5.1' model. Supported values are: 'none', 'low', 'medium', and 'high'.", "unsupported_value"),
      refuse("Your organization must be verified to generate reasoning summaries.", "unsupported_value"),
      refuse("Unknown parameter: 'prompt_cache_key'.", "unknown_parameter"),
      refuse("Invalid 'max_output_tokens': integer above maximum value. Expected a value <= 800, but got 1000 instead.", "integer_above_max_value"),
      ok(), ok(),
    ]);
    await model.answer(request({ effort: "max" }));
    await model.answer(request({ effort: "low" }));
    expect(sent[4]!.body).toMatchObject({ max_output_tokens: 800, reasoning: { effort: "high" } });
    expect(sent[4]!.body.prompt_cache_key).toBeUndefined();
    expect(sent[5]!.body.reasoning).toEqual({ effort: "low" });

    const old = client("responses", [refuse("Unsupported parameter: 'reasoning.effort' is not supported with this model.", "unsupported_parameter"), ok()]);
    await old.model.answer(request({ model: "oa/gpt-4.1", effort: "high" }));
    expect(old.sent[1]!.body.reasoning).toBeUndefined();
    expect(old.sent[1]!.body.include).toBeUndefined();
  });

  test("sealed reasoning that is refused goes, and the conversation goes on", async () => {
    const { model } = client("responses", [sse(streamed([reasoning("rs_1", "SEALED"), message("Hi.")]))]);
    const talk = [user("hello"), assistant((await model.answer(request())).content), user("go on")];
    for (const said of ["The encrypted content gAAA... could not be verified. Reason: Encrypted content could not be decrypted or parsed.", "Item 'rs_1' of type 'reasoning' was provided without its required following item."]) {
      const other = client("responses", [refuse(said, "invalid_encrypted_content"), sse(streamed([message("ok")]))]);
      await other.model.answer(request({ messages: talk }));
      expect((other.sent[0]!.body.input as Json[]).some((i) => i.type === "reasoning")).toBe(true);
      expect((other.sent[1]!.body.input as Json[]).some((i) => i.type === "reasoning")).toBe(false);
    }
  });

  test("an MCP tool whose schema is refused is named and left out; a full context is an overflow", async () => {
    const { model, sent, notes } = client("responses", [refuse("Invalid schema for function 'mcp__x__y': schema must have type 'object'.", "invalid_function_parameters"), sse(streamed([message("ok")])), refuse("Your input exceeds the context window of this model. Please adjust your input and try again.", "context_length_exceeded")]);
    const tools = [tool("Read"), tool("mcp__x__y")];
    await model.answer(request({ tools }));
    expect((sent[1]!.body.tools as Json[]).map((t) => t.name)).toEqual(["Read"]);
    expect(notes[0]).toContain("mcp__x__y");
    expect((await failure(model.answer(request({ tools })))).kind).toBe("overflow");
  });
});

// ---------------------------------------------------------------- Chat Completions

const chunk = (delta: Json, finish_reason: string | null = null, more: Json = {}) => ({ id: "chatcmpl-1", model: "served-1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...more });
const counts = { id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens: 9 } };
const piece = (index: number | undefined, id: string | undefined, name: string | undefined, args: unknown, more: Json = {}) => ({ tool_calls: [{ ...(index === undefined ? {} : { index }), ...(id ? { id, type: "function" } : {}), function: { ...(name ? { name } : {}), arguments: args }, ...more }] });
const KIMI = { model: "kimi/k3" };

describe("Chat Completions", () => {
  test("an answer: thinking, text, interleaved calls, and the counts that come last", async () => {
    const { model, sent } = client("chat", [
      sse([
        chunk({ role: "assistant", content: "" }), chunk({ reasoning_content: "Hm" }), chunk({ reasoning_content: "m." }), chunk({ content: "I read " }), chunk({ content: "both." }),
        chunk(piece(0, "c1", "Read", "")), chunk(piece(1, "c2", "Read", '{"path":')), chunk(piece(0, undefined, undefined, '{"path":"/a"}')), chunk(piece(1, undefined, undefined, '"/b"}')),
        chunk({}, "tool_calls"), counts, "[DONE]",
      ]),
    ]);
    const answer = await model.answer(request({ ...KIMI, effort: "high" }));
    expect(answer).toMatchObject({ id: "chatcmpl-1", model: "served-1", stopReason: "tool_use", usage: { input_tokens: 30, cache_read_input_tokens: 20, output_tokens: 9 } });
    expect(answer.content[0]).toMatchObject({ type: "thinking", thinking: "Hmm." });
    expect(answer.content.slice(1)).toEqual([{ type: "text", text: "I read both." }, { type: "tool_use", id: "c1", name: "Read", input: { path: "/a" } }, { type: "tool_use", id: "c2", name: "Read", input: { path: "/b" } }]);
    expect(sent[0]!.url).toBe("http://m/gw/v1/chat/completions");
    expect(sent[0]!.body).toEqual({
      model: "kimi/k3",
      messages: [{ role: "system", content: "fixed\n\nchanging" }, { role: "user", content: "hello" }],
      tools: [{ type: "function", function: { name: "Read", description: "Read it", parameters: tool("Read").input_schema } }],
      max_tokens: 1000,
      reasoning_effort: "high",
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  test("the next request: thinking in the field it came in, results right after the calls, their pictures after them", async () => {
    const { model, sent } = client("chat", [sse([chunk({ reasoning: "Hm." }), chunk(piece(0, "c1", "Read", '{"path":"/a"}')), chunk(piece(1, "c2", "Read", "{}")), chunk({}, "tool_calls"), "[DONE]"]), sse([chunk({ content: "ok" }, "stop"), "[DONE]"])]);
    const first = await model.answer(request(KIMI));
    await model.answer(request({ ...KIMI, messages: [user("hello"), assistant(first.content), user(result("c1", [{ type: "text", text: "a cat" }, picture]), result("c2", "no such file", true), "and now?")] }));
    expect((sent[1]!.body.messages as Json[]).slice(2)).toEqual([
      { role: "assistant", content: null, reasoning: "Hm.", tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: '{"path":"/a"}' } }, { id: "c2", type: "function", function: { name: "Read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "a cat\n\n[its pictures are in the next message]" },
      { role: "tool", tool_call_id: "c2", content: "Error: no such file" },
      { role: "user", content: [{ type: "text", text: "[the picture of the result of call c1]" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }, { type: "text", text: "and now?" }] },
    ]);
  });

  test("Gemini's signature on a call goes back with it, whatever id the call has by then", async () => {
    const extra_content = { google: { thought_signature: "SIG" } };
    const { model, sent } = client("chat", [
      sse([chunk(piece(0, "c1", "Read", "{}", { extra_content })), chunk(piece(1, "c2", "Read", "{}")), chunk({}, "stop"), "[DONE]"]), sse([chunk({ content: "ok" }, "stop"), "[DONE]"]),
      refuse("Function call is missing a thought_signature in functionCall parts."), sse([chunk({ content: "ok" }, "stop"), "[DONE]"]),
    ]);
    const first = await model.answer(request({ model: "gemini/gemini-4-pro" }));
    expect(first.stopReason).toBe("tool_use");
    const renamed = first.content.map((b) => (b.type === "tool_use" ? { ...b, id: `x${b.id}` } : b));
    const talk = (content: Block[]) => [user("hello"), assistant(content), user(result("xc1", "1"), result("xc2", "2"))];
    await model.answer(request({ model: "gemini/gemini-4-pro", messages: talk(renamed) }));
    const calls = (n: number) => (sent[n]!.body.messages as Json[])[2]!.tool_calls as Json[];
    expect(calls(1).map((c) => [c.id, c.extra_content])).toEqual([["xc1", extra_content], ["xc2", undefined]]);
    // Another model's calls have none: Gemini is told that on purpose.
    await model.answer(request({ model: "gemini/gemini-4-pro", messages: talk(renamed.filter((b) => b.type !== "thinking")) }));
    expect(calls(3).map((c) => c.extra_content)).toEqual([{ google: { thought_signature: "skip_thought_signature_validator" } }, undefined]);
  });

  test("thinking written into the text is thinking, however it is cut, and does not go back", async () => {
    const say = (...parts: string[]) => sse([...parts.map((content) => chunk({ content })), chunk({}, "stop"), "[DONE]"]);
    const { model, sent } = client("chat", [say("\n<thi", "nk>a < b</th", "ink>\n\nThe ", "answer"), say("<", "b>bold"), say("<think>never closed"), say("It says <think> here")]);
    const first = await model.answer(request(KIMI));
    expect(first.content).toMatchObject([{ type: "thinking", thinking: "a < b" }, { type: "text", text: "The answer" }]);
    expect((await model.answer(request({ ...KIMI, messages: [user("hello"), assistant(first.content), user("go on")] }))).content).toEqual([{ type: "text", text: "<b>bold" }]);
    expect((sent[1]!.body.messages as Json[])[2]).toEqual({ role: "assistant", content: "The answer" });
    expect((await model.answer(request(KIMI))).content).toMatchObject([{ type: "thinking", thinking: "never closed" }]);
    expect((await model.answer(request(KIMI))).content).toEqual([{ type: "text", text: "It says <think> here" }]);
  });

  test("calls as vendors send them: one number for all, none at all, the name late, the input as an object", async () => {
    const calls = async (...deltas: Json[]) => (await client("chat", [sse([...deltas.map((d) => chunk(d)), chunk({}, "stop"), "[DONE]"])]).model.answer(request(KIMI))).content;
    const two = [{ id: "a", name: "Read", input: { path: "/a" } }, { id: "b", name: "Write", input: { path: "/b" } }];
    expect(await calls(piece(0, "a", "Read", '{"path":"/a"}'), piece(0, "b", "Write", '{"path":'), piece(0, "b", "Write", '"/b"}'))).toMatchObject(two);
    expect(await calls(piece(undefined, "a", "Read", '{"path":'), piece(undefined, undefined, undefined, '"/a"}'), piece(undefined, "b", "Write", { path: "/b" }))).toMatchObject(two);
    expect(await calls(piece(0, "a", undefined, '{"path":'), piece(0, undefined, "Read", '"/a"}'))).toMatchObject(two.slice(0, 1));
    // No ids at all, and one number: another name, or the same one after a whole input.
    const bare = (await calls(piece(0, "", "Read", '{"path":"/a"}'), piece(0, "", "Write", '{"path":"/b"}'), piece(0, "", "Write", '{"path":"/c"}'))) as Extract<Block, { type: "tool_use" }>[];
    expect(bare.map((c) => [c.name, c.input])).toEqual([["Read", { path: "/a" }], ["Write", { path: "/b" }], ["Write", { path: "/c" }]]);
    expect(new Set(bare.map((c) => c.id)).size).toBe(3);
    // And one whose name is said with every piece.
    expect(await calls(piece(0, "", "Read", '{"path":'), piece(0, "", "Read", '"/a"}'), piece(0, "", "Read", ""))).toMatchObject([{ input: { path: "/a" } }]);
  });

  test("the whole answer once more in the last chunk is not said twice", async () => {
    const last = { id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Hello world", tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: "{}" } }] }, finish_reason: "tool_calls" }] };
    const { model } = client("chat", [sse([chunk({ role: "assistant", content: "" }), chunk({ content: "Hello " }), chunk({ content: "world" }), chunk(piece(0, "c1", "Read", "{}")), last, "[DONE]"]), sse([chunk({ role: "assistant", content: "" }), last, "[DONE]"])]);
    for (let i = 0; i < 2; i++) expect((await model.answer(request(KIMI))).content).toEqual([{ type: "text", text: "Hello world" }, { type: "tool_use", id: "c1", name: "Read", input: {} }]);
  });

  test("how it ended: without [DONE], without a reason, cut, filtered, with an error, broken off, as one JSON", async () => {
    const { model } = client("chat", [
      sse([chunk({ content: "a" }, "stop")]), sse([chunk({ content: "b" }), "[DONE]"]), sse([chunk({ content: "c" }, "length"), "[DONE]"]), sse([chunk({ content: "d" }, "content_filter"), "[DONE]"]),
      sse([{ error: { message: "Provider returned error", code: 502 } }]), sse([chunk({ content: "e" }, "stop"), "[DONE]"]),
      json({ id: "x", model: "m", choices: [{ index: 0, message: { role: "assistant", reasoning_content: "Hm", content: "f", tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: "{}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    ]);
    const stops = [];
    for (let i = 0; i < 5; i++) stops.push((await model.answer(request(KIMI))).stopReason);
    expect(stops).toEqual(["end_turn", "end_turn", "max_tokens", "refusal", "end_turn"]);
    const whole = await model.answer(request(KIMI));
    expect(whole.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(whole.usage).toMatchObject({ input_tokens: 5, output_tokens: 2 });
    const cut = client("chat", [sse([chunk({ content: "Half a" })])]);
    expect((await failure(cut.model.answer(request(KIMI), () => {}))).kind).toBe("network");
  });

  test("what a vendor refuses: the name of the limit, the counts, an empty or unknown reasoning_content", async () => {
    const ok = () => sse([chunk({ content: "ok" }, "stop"), "[DONE]"]);
    const limits = client("chat", [refuse("Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead."), refuse("Unrecognized request argument supplied: stream_options"), ok()]);
    await limits.model.answer(request());
    expect([limits.sent[0]!.body.max_completion_tokens, limits.sent[2]!.body.max_tokens, limits.sent[2]!.body.stream_options]).toEqual([1000, 1000, undefined]);

    const talk = [user("hello"), assistant([{ type: "text", text: "Hi." }]), user("go on")];
    const wants = client("chat", [refuse("The `reasoning_content` in the thinking mode must be passed back to the API."), ok()]);
    await wants.model.answer(request({ model: "ds/deepseek-pro", messages: talk }));
    expect((wants.sent[1]!.body.messages as Json[])[2]).toEqual({ role: "assistant", content: "Hi.", reasoning_content: " " });

    const first = await client("chat", [sse([chunk({ reasoning_content: "Hm" }), chunk({ content: "Hi." }, "stop"), "[DONE]"])]).model.answer(request(KIMI));
    const hates = client("chat", [refuse("'messages.2' : for 'role:assistant' the following must be satisfied[('messages.2' : property 'reasoning_content' is unsupported)]"), ok()]);
    await hates.model.answer(request({ ...KIMI, messages: [user("hello"), assistant(first.content), user("go on")] }));
    expect((hates.sent[0]!.body.messages as Json[])[2]).toMatchObject({ reasoning_content: "Hm" });
    expect((hates.sent[1]!.body.messages as Json[])[2]).toEqual({ role: "assistant", content: "Hi." });
  });

  test("the limits as Groq, vLLM and OpenRouter say them", async () => {
    const ok = () => sse([chunk({ content: "ok" }, "stop"), "[DONE]"]);
    const asked = async (said: string, status = 400) => {
      const { model, sent } = client("chat", [refuse(said, null, status), ok()]);
      await model.answer(request({ ...KIMI, maxTokens: 32_000 }));
      return Number(sent[1]!.body.max_tokens);
    };
    expect(await asked("`max_tokens` must be less than or equal to `16384`, the maximum value for `max_tokens` is less than the `context_window` for this model")).toBe(16_384);
    const vllm = await asked("'max_tokens' or 'max_completion_tokens' is too large: 32000. This model's maximum context length is 32768 tokens and your request has 6000 input tokens (32000 > 32768 - 6000).");
    const router = await asked("This endpoint's maximum context length is 32768 tokens. However, you requested about 38000 tokens (5000 of text input, 1000 of tool input, 32000 in the output). Please reduce the length of either one.");
    for (const n of [vllm, router]) expect(n > 20_000 && n < 26_768).toBe(true);
  });

  test("refusals in a list or an object are read: FastAPI's, Mistral's, Gemini's", async () => {
    const ok = () => sse([chunk({ content: "ok" }, "stop"), "[DONE]"]);
    const detail = [{ type: "extra_forbidden", loc: ["body", "stream_options"], msg: "Extra inputs are not permitted" }];
    for (const body of [{ detail }, { object: "error", message: { detail }, type: "invalid_request_error" }]) {
      const { model, sent } = client("chat", [json(body, 422), ok()]);
      await model.answer(request(KIMI));
      expect(sent[1]!.body.stream_options).toBeUndefined();
    }
    const gemini = client("chat", [json([{ error: { code: 400, message: "The model is not for chat.", status: "INVALID_ARGUMENT" } }], 400)]);
    expect((await failure(gemini.model.answer(request(KIMI)))).message).toBe("The model is not for chat. (HTTP 400)");
  });

  test("what Groq says of a call written wrongly is tried again; more than a minute's tokens is no full context", async () => {
    const wrong = client("chat", [refuse("Failed to call a function. Please adjust your prompt.", "tool_use_failed"), sse([chunk({ content: "ok" }, "stop"), "[DONE]"])]);
    expect((await wrong.model.answer(request(KIMI))).content).toMatchObject([{ text: "ok" }]);
    const tpm = await failure(client("chat", [refuse("Request too large for model `x` on tokens per minute (TPM): Limit 8000, Requested 41000", "rate_limit_exceeded", 413)]).model.answer(request(KIMI)));
    expect(tpm.kind).toBe("bad_request");
    expect(tpm.message).toContain("Limit 8000");
  });

  test("Mistral's ids of nine letters, in the calls and their results; Gemini's tool by its own number", async () => {
    const ok = () => sse([chunk({ content: "ok" }, "stop"), "[DONE]"]);
    const mistral = client("chat", [refuse("Tool call id was toolu_01 but must be a-z, A-Z, 0-9, with a length of 9."), ok()]);
    const again = [assistant([{ type: "tool_use", id: "toolu_01", name: "Read", input: {} }]), user(result("toolu_01", "x"))];
    await mistral.model.answer(request({ model: "mi/mistral-large", messages: [user("hello"), ...again, ...again] }));
    const messages = mistral.sent[1]!.body.messages as Json[];
    const ids = messages.flatMap((m) => ((m.tool_calls as Json[]) ?? []).map((c) => c.id as string));
    expect(ids.every((id) => /^[a-zA-Z0-9]{9}$/.test(id)) && ids[0] !== ids[1]).toBe(true);
    expect(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id as string)).toEqual(ids);

    const gemini = client("chat", [refuse("* GenerateContentRequest.tools[0].function_declarations[1].parameters.properties[q].items: missing field."), ok()]);
    await gemini.model.answer(request({ model: "gemini/gemini-4-pro", tools: [tool("Read"), tool("mcp__x__y")] }));
    expect((gemini.sent[1]!.body.tools as Json[]).length).toBe(1);
  });

  test("a text model that wants each content as a string: the pictures go", async () => {
    for (const said of ["messages[1].content must be a string", "'messages.1' : for 'role:user' the following must be satisfied[('messages.1.content' : value must be a string)]"]) {
      const { model, sent } = client("chat", [refuse(said), sse([chunk({ content: "ok" }, "stop"), "[DONE]"])]);
      await model.answer(request({ ...KIMI, messages: [user("hello", picture)] }));
      expect((sent[1]!.body.messages as Json[])[1]!.content).toBeString();
    }
  });

  test("a model that sees no pictures, and a call id too long for OpenAI", async () => {
    const long = `call_${"x".repeat(80)}`;
    const { model, sent } = client("chat", [refuse("This model does not support image inputs."), sse([chunk({ content: "ok" }, "stop"), "[DONE]"])]);
    await model.answer(request({ messages: [user("hello", picture), assistant([{ type: "tool_use", id: long, name: "Read", input: {} }]), user(result(long, "x"))] }));
    const messages = sent[1]!.body.messages as Json[];
    expect(messages[1]!.content).toContain("this model cannot see pictures");
    const id = (messages[2]!.tool_calls as Json[])[0]!.id as string;
    expect(id.length).toBe(64);
    expect(messages[3]!.tool_call_id).toBe(id);
  });
});
