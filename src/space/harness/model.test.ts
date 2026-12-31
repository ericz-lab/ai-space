import { afterEach, describe, expect, test } from "bun:test";
import { contextWindow, createModelClient, estimateTokens, maxOutput, type ModelClientOptions, type ModelRetry, unparsedInput, unparsedMessage } from "./model.ts";
import { type Block, type Message, ModelError, type ModelRequest } from "./types.ts";

const TOKEN = "sk-secret-0123456789abcdef";
type Json = Record<string, unknown>;
type Reply = Response | Error | ((body: Json, init: RequestInit) => Response | Promise<Response>);

const line = (event: unknown) => `event: x\ndata: ${JSON.stringify(event)}\n\n`;
const sse = (events: unknown[] | string, headers: Record<string, string> = {}) => new Response(typeof events === "string" ? events : events.map(line).join(""), { headers: { "content-type": "text/event-stream", ...headers } });
const start = (usage: Json = { input_tokens: 7 }) => ({ type: "message_start", message: { id: "msg_1", model: "deepseek-flash-1214", role: "assistant", content: [], usage } });
const end = (stop_reason = "end_turn", usage: Json = { output_tokens: 3 }) => [{ type: "message_delta", delta: { stop_reason }, usage }, { type: "message_stop" }];
const textEvents = (text: string, index = 0) => [
  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index },
];
const toolEvents = (json: string, index = 0, id = `call_${index}`, name = "Write") => [
  { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } },
  ...(json.match(/[\s\S]{1,7}/g) ?? []).map((partial_json) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } })),
  { type: "content_block_stop", index },
];
const ok = (text = "hi") => () => sse([start(), ...textEvents(text), ...end()]);
const refuse = (status: number, message: string, more: Json = {}, headers: Record<string, string> = {}) => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message, ...more } }), { status, headers });

const servers: { stop(force: boolean): unknown }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

function client(replies: Reply[], options: Partial<ModelClientOptions> = {}) {
  const sent: { url: string; headers: Headers; body: Json }[] = [];
  const retries: ModelRetry[] = [];
  const model = createModelClient({
    baseUrl: "http://m/",
    token: TOKEN,
    auth: "bearer",
    backoffMs: 1,
    onRetry: (r) => retries.push(r),
    fetch: async (url, init) => {
      const body = JSON.parse(String(init.body)) as Json;
      sent.push({ url, headers: new Headers(init.headers), body });
      const reply = replies.shift();
      if (!reply) throw new Error("no more replies in this test");
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply(body, init) : reply;
    },
    ...options,
  });
  return { model, sent, retries };
}
const user = (...content: (string | Block)[]): Message => ({ role: "user", content: content.map((c) => (typeof c === "string" ? { type: "text", text: c } : c)) });
const assistant = (...content: (string | Block)[]): Message => ({ ...user(...content), role: "assistant" });
const request = (more: Partial<ModelRequest> = {}): ModelRequest => ({ model: "deepseek-flash", system: ["fixed", "changing"], messages: [user("hello")], tools: [], maxTokens: 1000, signal: new AbortController().signal, ...more });
const failure = async (p: Promise<unknown>): Promise<ModelError> => {
  const e = await p.then(
    () => new Error("it answered"),
    (e: unknown) => e,
  );
  if (!(e instanceof ModelError)) throw e;
  return e;
};

describe("the answer", () => {
  test("is put together from the stream: thinking with its signature, text, several calls, usage", async () => {
    const { model, sent } = client([
      sse([
        start({ input_tokens: 7, cache_read_input_tokens: 4096 }),
        { type: "ping" },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hm" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "s1" } },
        { type: "content_block_stop", index: 0 },
        ...textEvents("I read 两个 files.", 1),
        ...toolEvents('{"file_path":"/a","content":"x\\ny"}', 2),
        ...toolEvents("", 3),
        ...end("tool_use", { output_tokens: 30, input_tokens: 0 }),
      ]),
    ]);
    const events: Json[] = [];
    const answer = await model.answer(request(), (e) => events.push(e));
    expect(answer).toEqual({
      id: "msg_1",
      model: "deepseek-flash-1214",
      stopReason: "tool_use",
      usage: { input_tokens: 7, output_tokens: 30, cache_read_input_tokens: 4096, cache_creation_input_tokens: 0 },
      content: [
        { type: "thinking", thinking: "Hm", signature: "s1" },
        { type: "text", text: "I read 两个 files." },
        { type: "tool_use", id: "call_2", name: "Write", input: { file_path: "/a", content: "x\ny" } },
        { type: "tool_use", id: "call_3", name: "Write", input: {} },
      ],
    });
    expect(events[0]!.type).toBe("message_start");
    expect(events.at(-1)!.type).toBe("message_stop");
    expect(sent[0]!.url).toBe("http://m/v1/messages");
    expect(sent[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  test("is read whatever the line ends, comments and cuts between chunks", async () => {
    const bytes = new TextEncoder().encode(`: keep-alive\r\n\r\n${[start(), ...textEvents("你好 🌊"), ...end()].map((e) => line(e).replaceAll("\n", "\r\n")).join("")}`);
    const body = new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3));
        c.close();
      },
    });
    const { model } = client([new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } })]);
    expect((await model.answer(request())).content).toEqual([{ type: "text", text: "你好 🌊" }]);
  });

  test("a vendor's odd streams: no index, no block start, no message_stop, [DONE], a call with end_turn, the same id twice", async () => {
    const { model } = client([
      sse(
        `${[
          start(),
          { type: "content_block_delta", delta: { type: "text_delta", text: "a" } },
          { type: "content_block_start", content_block: { type: "tool_use", id: "x", name: "Read", input: { file_path: "/whole" } } },
          { type: "content_block_start", content_block: { type: "tool_use", id: "x", name: "Read" } },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
        ]
          .map(line)
          .join("")}data: [DONE]`,
      ),
    ]);
    const answer = await model.answer(request());
    expect(answer.stopReason).toBe("tool_use");
    expect(answer.content[0]).toEqual({ type: "text", text: "a" });
    expect(answer.content[1]).toEqual({ type: "tool_use", id: "x", name: "Read", input: { file_path: "/whole" } });
    expect(answer.content[2]).toMatchObject({ type: "tool_use", input: {} });
    expect(answer.content[2]).not.toMatchObject({ id: "x" });
  });

  test("a whole JSON message instead of a stream is taken too, and an error said with a 200 is an error", async () => {
    const { model } = client([Response.json({ id: "m", type: "message", model: "z", content: [{ type: "text", text: "whole" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 } }), Response.json({ error: { message: "Insufficient Balance", code: "invalid_request_error" } })]);
    expect(await model.answer(request())).toMatchObject({ content: [{ type: "text", text: "whole" }], usage: { output_tokens: 2 } });
    expect((await failure(model.answer(request()))).kind).toBe("quota");
  });
});

describe("a call's input", () => {
  const input = async (json: string, stop = "tool_use") => {
    const { model } = client([sse([start(), ...toolEvents(json), ...end(stop)])]);
    const answer = await model.answer(request());
    const block = answer.content[0]!;
    return block.type === "tool_use" ? block.input : undefined;
  };
  test("is mended where models slip inside strings", async () => {
    expect(await input('{"command":"line one\nline\ttwo","pattern":"\\d+\\s"}')).toEqual({ command: "line one\nline\ttwo", pattern: "\\d+\\s" });
    expect(await input(JSON.stringify(JSON.stringify({ a: 1 })))).toEqual({ a: 1 });
    expect(await input("null")).toEqual({});
  });
  test("that is cut off is never closed: the text is kept and the model is told", async () => {
    const cut = await input('{"file_path":"/a","content":"half of the fi', "max_tokens");
    expect(unparsedInput(cut)).toBe('{"file_path":"/a","content":"half of the fi');
    expect(unparsedMessage("Write", cut, true)).toContain("cut off at the output limit after 43 characters");
    expect(unparsedMessage("Write", await input("[1,2]"))).toContain("not valid JSON");
    expect(unparsedMessage("Write", { content: "fine" })).toBeNull();
    expect(unparsedInput(null)).toBeNull();
  });
  test("goes back to the model short, as an object", async () => {
    const { model, sent } = client([ok()]);
    const broken = await input(`{"content":"${"x".repeat(5000)}`);
    await model.answer(request({ messages: [user("a"), assistant({ type: "tool_use", id: "1", name: "Write", input: broken }, { type: "tool_use", id: "2", name: "Write", input: "text" }), user({ type: "tool_result", tool_use_id: "1", content: "no", is_error: true }, { type: "tool_result", tool_use_id: "2", content: "" })] }));
    const messages = sent[0]!.body.messages as { content: Json[] }[];
    expect(JSON.stringify(messages[1]).length).toBeLessThan(600);
    expect(messages[1]!.content[1]!.input).toEqual({ value: "text" });
    expect(messages[2]!.content[1]!.content).toBe("(no output)");
  });
});

describe("the request", () => {
  const body = async (more: Partial<ModelRequest>) => {
    const { model, sent } = client([ok()]);
    await model.answer(request(more));
    return sent[0]!.body as { model: string; system: Json[]; messages: { role: string; content: Json[] }[]; thinking?: Json; output_config?: Json; max_tokens: number };
  };
  test("marks what stays the same for the cache: the fixed system prompt, its end, the person's last two messages", async () => {
    const sent = await body({ system: ["fixed", "", "changing"], messages: [user("1"), assistant("a"), user("2"), assistant("b"), user("3", "4")] });
    const marks = (blocks: Json[]) => blocks.map((b) => !!b.cache_control);
    expect(marks(sent.system)).toEqual([true, true]);
    expect(sent.messages.map((m) => marks(m.content))).toEqual([[false], [false], [true], [false], [false, true]]);
  });
  test("thinks the way the model takes it", async () => {
    const how = async (model: string, effort?: ModelRequest["effort"], maxTokens = 32_000) => {
      const { thinking, output_config } = await body({ model, maxTokens, ...(effort ? { effort } : {}) });
      return { thinking, output_config };
    };
    expect(await how("deepseek-flash", "high")).toEqual({ thinking: { type: "enabled" }, output_config: { effort: "high" } });
    expect(await how("deepseek-flash")).toEqual({ thinking: undefined, output_config: undefined });
    expect(await how("claude-opus-5-6", "xhigh")).toEqual({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "xhigh" } });
    expect(await how("anthropic/claude-sonnet-4-6[1m]", "xhigh")).toEqual({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" } });
    expect(await how("claude-haiku-4-5", "high")).toEqual({ thinking: { type: "enabled", budget_tokens: 20_000 }, output_config: undefined });
    expect(await how("claude-haiku-4-5", "high", 8000)).toMatchObject({ thinking: { budget_tokens: 6976 } });
    expect(await how("claude-haiku-4-5")).toEqual({ thinking: undefined, output_config: undefined });
    expect((await body({ model: "claude-opus-5-6[1m]" })).model).toBe("claude-opus-5-6");
  });
  test("gives back thinking as the vendor needs it and says a failure in words where the flag is ignored", async () => {
    const messages = [user("a"), assistant({ type: "thinking", thinking: "", signature: "s" }, { type: "thinking", thinking: "unsigned" }, { type: "text", text: " " }, { type: "tool_use", id: "1", name: "Read", input: {} }), user({ type: "tool_result", tool_use_id: "1", content: "no such file", is_error: true })];
    const deepseek = (await body({ messages })).messages;
    expect(deepseek[1]!.content.map((b) => b.type)).toEqual(["thinking", "thinking", "tool_use"]);
    expect(deepseek[1]!.content[0]).toEqual({ type: "thinking", thinking: "", signature: "s" });
    expect(deepseek[2]!.content[0]).toMatchObject({ content: "Error: no such file", is_error: true });
    const claude = (await body({ messages, model: "claude-opus-5-6" })).messages;
    expect(claude[1]!.content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
    expect(claude[2]!.content[0]).toMatchObject({ content: "no such file" });
  });
  test("holds no half character, also where the stored conversation does; signed thinking is left as it is", async () => {
    const half = "\ud83d";
    let raw = "";
    const watched = client([], {
      fetch: async (_url, init) => {
        raw = String(init.body);
        return ok()();
      },
    });
    const use = (id: string, input: unknown): Block => ({ type: "tool_use", id, name: "Bash", input });
    const messages = [
      user(`text ${half}`),
      assistant({ type: "thinking", thinking: `unsigned ${half}` }, `said ${half}`, use("1", { [`k${half}`]: [`v${half}`, { deep: `🌊${half}` }], n: 1, none: null }), use("2", { _unparsed_input: `${"x".repeat(299)}${"🌊".repeat(9)}` })),
      user({ type: "tool_result", tool_use_id: "1", content: `out ${half}` }, { type: "tool_result", tool_use_id: "2", content: [{ type: "text", text: `out ${half}` }] }),
    ];
    await watched.model.answer(request({ system: [`fixed ${half}`], messages }));
    // JSON.stringify writes a lone half as an escape, a whole character as itself.
    expect(raw).not.toMatch(/\\ud[89a-f]/i);
    expect(raw).toContain('{"k\ufffd":["v\ufffd",{"deep":"🌊\ufffd"}],"n":1,"none":null}');
    await watched.model.answer(request({ messages: [user("a"), assistant({ type: "thinking", thinking: `signed ${half}`, signature: "s" }, "b"), user("c")] }));
    expect(raw).toContain('"signed \\ud83d"');
  });
  test("has only names and ids the API takes, each result with its own call, the same way every time", async () => {
    const turn = (id: string, name: string, said: string): Message[] => [assistant({ type: "tool_use", id, name, input: {} }), user({ type: "tool_result", tool_use_id: id, content: said })];
    const messages = [user("a"), ...turn("toolu_01", "Read", "0"), ...turn("functions.Bash:0", "functions.Bash", "1"), ...turn("call_0", "", "2"), ...turn("call_0", "Bash<|channel|>commentary", "3"), ...turn("functions_Bash_0", "x".repeat(200), "4"), ...turn("", "读", "5")];
    const sent = (await body({ messages })).messages;
    const calls = sent.flatMap((m) => m.content.filter((b) => b.type === "tool_use"));
    const results = sent.flatMap((m) => m.content.filter((b) => b.type === "tool_result"));
    expect(calls.map((c) => c.name)).toEqual(["Read", "functions_Bash", "unknown_tool", "Bash__channel__commentary", "x".repeat(64), "_"]);
    expect(calls.map((c) => c.id)).toEqual(["toolu_01", "functions_Bash_0", "call_0", "call_0_2", "functions_Bash_0_2", "call"]);
    expect(results.map((r) => [r.tool_use_id, r.content])).toEqual(calls.map((c, i) => [c.id, String(i)]));
    // What was sent once stays as it was when the conversation goes on: the vendor's cache holds on to it.
    const later = (await body({ messages: [...messages, ...turn("functions.Bash:0", "Read", "6")] })).messages;
    const plain = (list: typeof sent) => list.map((m) => m.content.map(({ cache_control: _, ...b }) => b));
    expect(plain(later).slice(0, sent.length)).toEqual(plain(sent));
    expect(later.at(-1)!.content[0]).toMatchObject({ tool_use_id: "functions_Bash_0_3", content: "6" });
  });
  test("a failed call that brings a picture says its failure in words: Claude takes no picture beside the flag", async () => {
    const picture: Block = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } };
    const failed = async (content: (typeof picture | { type: "text"; text: string })[]) =>
      (await body({ model: "claude-opus-5-6", messages: [user("a"), assistant({ type: "tool_use", id: "1", name: "click", input: {} }), user({ type: "tool_result", tool_use_id: "1", content, is_error: true }, "go on")] })).messages[2]!.content[0]!;
    expect(await failed([{ type: "text", text: "Element not found" }, picture])).toEqual({ type: "tool_result", tool_use_id: "1", content: [{ type: "text", text: "Error: Element not found" }, picture] });
    expect(await failed([picture])).toEqual({ type: "tool_result", tool_use_id: "1", content: [{ type: "text", text: "Error:" }, picture] });
    expect(await failed([{ type: "text", text: "Element not found" }])).toMatchObject({ content: [{ text: "Element not found" }], is_error: true });
  });
  test("uses the header of its key, and an address with /v1", async () => {
    const { model, sent } = client([ok()], { auth: "x-api-key", baseUrl: "http://m/anthropic/v1/" });
    await model.answer(request());
    expect(sent[0]!.url).toBe("http://m/anthropic/v1/messages");
    expect(sent[0]!.headers.get("x-api-key")).toBe(TOKEN);
    expect(sent[0]!.headers.get("authorization")).toBeNull();
  });
});

describe("failures", () => {
  test("are told apart by status and words, in the languages vendors use", async () => {
    const cases: [number, string, string][] = [
      [400, "prompt is too long: 213462 tokens > 200000 maximum", "overflow"],
      [400, "This model's maximum context length is 131072 tokens. However, your messages resulted in 140000 tokens.", "overflow"],
      [400, "Range of input length should be [1, 98304]", "overflow"],
      [400, "Prompt 超长", "overflow"],
      [400, "输入内容过长，请缩短", "overflow"],
      [400, "Your request exceeded model token limit: 262144 (requested: 300000)", "overflow"],
      [500, "the request exceeds the available context size, try increasing it", "overflow"],
      [500, "Context size has been exceeded.", "overflow"],
      [413, "", "overflow"],
      [402, "Insufficient Balance", "quota"],
      [400, "Your credit balance is too low to access the Anthropic API", "quota"],
      [403, "用户额度不足, 剩余额度: ＄0.00", "quota"],
      [401, "invalid x-api-key", "auth"],
      [400, "tools.0.name: String should match pattern", "bad_request"],
      [404, "model: nothing", "bad_request"],
      [503, "当前分组 default 下对于模型 x 无可用渠道", "bad_request"],
    ];
    for (const [status, words, kind] of cases) {
      const { model, sent } = client([refuse(status, words)]);
      const e = await failure(model.answer(request()));
      expect([words, e.kind, e.status]).toEqual([words, kind, status]);
      expect(sent.length).toBe(1);
    }
  });
  test("a limit, a busy vendor and a lost line are tried again, with the wait the vendor asks for", async () => {
    const { model, sent, retries } = client([refuse(429, "Too many tokens per minute", {}, { "retry-after": "0.05" }), refuse(529, "Overloaded"), new Response("<html>bad gateway</html>", { status: 502 }), new Error("ECONNRESET"), sse([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]), sse([start()]), ok("at last")]);
    const events: Json[] = [];
    const began = Date.now();
    expect((await model.answer(request(), (e) => events.push(e))).content).toEqual([{ type: "text", text: "at last" }]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(45);
    expect(sent.length).toBe(7);
    expect(retries.map((r) => [r.attempt, r.kind, r.status])).toEqual([[1, "rate", 429], [2, "overloaded", 529], [3, "network", 502], [4, "network", null], [5, "overloaded", null], [6, "network", null]]);
    expect(retries[0]!.delayMs).toBe(50);
    // The start that led nowhere was not shown.
    expect(events.filter((e) => e.type === "message_start").length).toBe(1);
  });
  test("an error said inside a stream or a 200 is tried again too, unless it is one that stays", async () => {
    const passing: Json[] = [
      { type: "overloaded_error", message: "Overloaded" },
      { type: "server_error", message: "An error occurred while processing your request. You can retry your request, or contact us" },
      { code: 502, message: "Provider returned error" },
      { code: "429", message: "Provider returned error" },
      { type: "server_busy", message: "Our servers are currently busy, please try again later" },
      { message: "The operation was aborted" },
      { message: "Unable to forward upstream stream" },
      { type: "upstream_error", message: "upstream request failed" },
    ];
    for (const error of passing) {
      for (const reply of [sse([start(), { error }]), Response.json({ error })]) {
        const { model } = client([reply, ok("then")]);
        expect([error, (await model.answer(request(), () => {})).content]).toEqual([error, [{ type: "text", text: "then" }]]);
      }
    }
    const staying: [Json, ModelError["kind"]][] = [
      [{ type: "invalid_request_error", message: "messages: must not be empty" }, "bad_request"],
      [{ code: 400, message: "Provider returned error" }, "bad_request"],
      [{ message: "invalid api key" }, "auth"],
      [{ code: 401, message: "No cookie auth credentials found" }, "auth"],
      [{ message: "insufficient balance" }, "quota"],
    ];
    for (const [error, kind] of staying) {
      const { model, sent } = client([sse([start(), { error }])]);
      expect([(await failure(model.answer(request()))).kind, sent.length]).toEqual([kind, 1]);
    }
  });
  test("an error nobody knows gets two more tries, not all of them", async () => {
    const odd = () => sse([start(), { error: { message: "the moon is full" } }]);
    const { model, sent, retries } = client([new Error("ECONNRESET"), odd(), odd(), odd(), ok()]);
    const e = await failure(model.answer(request()));
    expect([e.kind, e.message, sent.length]).toEqual(["other", "the moon is full", 4]);
    expect(retries.map((r) => [r.attempt, r.maxRetries])).toEqual([[1, 8], [2, 3], [3, 3]]);
  });
  test("a web page is never the message", async () => {
    const { model } = client([sse([{ error: { code: 502, message: "<!DOCTYPE html>\n<html><title>Sorry</title>something went wrong</html>" } }])], { retries: 0 });
    expect((await failure(model.answer(request()))).message).toBe("the model service answered with a web page");
  });
  test("end after the last try, and at once when the wait is too long to sit through", async () => {
    const busy = client(Array.from({ length: 5 }, () => refuse(503, "busy")), { retries: 2 });
    expect((await failure(busy.model.answer(request()))).message).toBe("busy (HTTP 503)");
    expect(busy.sent.length).toBe(3);
    const later = client([refuse(429, "limit", {}, { "retry-after": "3600" })]);
    expect((await failure(later.model.answer(request()))).kind).toBe("rate");
    expect(later.sent.length).toBe(1);
  });
  test("an answer that breaks off after its first words is not begun again behind the reader's back", async () => {
    const half = () => sse([start(), ...textEvents("half an ans").slice(0, 2)]);
    const seen = client([half(), ok()]);
    const e = await failure(seen.model.answer(request(), () => {}));
    expect([e.kind, e.message]).toEqual(["network", "the answer broke off before its end"]);
    expect(seen.sent.length).toBe(1);
    // Nobody saw it: it may.
    const unseen = client([half(), ok("whole")]);
    expect((await unseen.model.answer(request())).content).toEqual([{ type: "text", text: "whole" }]);
  });
  test("never say the key", async () => {
    for (const reply of [refuse(401, `Incorrect API key provided: ${TOKEN}`), refuse(400, "bad header Bearer abcdefghijklmnopqrstuv"), new Response(`plain ${TOKEN}`, { status: 400 }), new Error(`connect failed with ${TOKEN}`)]) {
      const { message } = await failure(client([reply], { retries: 0 }).model.answer(request()));
      expect(message).toContain("[key]");
      expect(message).not.toContain("0123456789");
      expect(message).not.toContain("klmnop");
    }
  });
  test("a context filled to the brim with no answer is an overflow", async () => {
    const { model } = client([sse([start({ input_tokens: 999_000 }), ...end("max_tokens", { output_tokens: 0 })])]);
    expect((await failure(model.answer(request()))).kind).toBe("overflow");
  });
});

describe("what a refusal teaches", () => {
  const thought: Block = { type: "thinking", thinking: "t", signature: "foreign" };
  const picture: Block = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } };
  test("a smaller output limit, kept for the next request", async () => {
    for (const words of ["max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens", "Invalid max_tokens value, the valid range of max_tokens is [1, 32000]"]) {
      const { model, sent } = client([refuse(400, words), ok(), ok()]);
      await model.answer(request({ maxTokens: 64_000 }));
      await model.answer(request({ maxTokens: 64_000 }));
      expect(sent.map((s) => s.body.max_tokens)).toEqual([64_000, 32_000, 32_000]);
    }
  });
  test("a shorter answer where the conversation leaves room for one, else it is an overflow", async () => {
    const { model, sent } = client([refuse(400, "input length and `max_tokens` exceed context limit: 180000 + 32000 > 200000, decrease input length or `max_tokens` and try again"), ok()]);
    await model.answer(request({ maxTokens: 32_000 }));
    expect(sent[1]!.body.max_tokens).toBe(19_000);
    const full = client([refuse(400, "input length and `max_tokens` exceed context limit: 199000 + 32000 > 200000")]);
    expect((await failure(full.model.answer(request({ maxTokens: 32_000 })))).kind).toBe("overflow");
  });
  test("a shorter answer only while the conversation is that long", async () => {
    const long = user("x".repeat(400_000));
    const { model, sent } = client([refuse(400, "input length and `max_tokens` exceed context limit: 150000 + 64000 > 200000"), ok(), ok(), ok()]);
    const ask = (...messages: Message[]) => model.answer(request({ model: "claude-haiku-4-5", effort: "max", maxTokens: 64_000, messages }));
    await ask(long);
    // Grown by what the refused one says are some 1,200 tokens: asked at once for what fits. Compacted: the whole room again.
    await ask(long, assistant("y"), user("z".repeat(3_200)));
    await ask(user("the summary"));
    const limits = sent.map((s) => s.body.max_tokens as number);
    expect(limits[1]).toBe(49_000);
    expect(limits[2]).toBeWithin(47_000, 49_000);
    expect(limits[3]).toBe(64_000);
    // The vendor wants the thinking's share to be smaller than the whole answer.
    expect(sent.map((s) => (s.body.thinking as { budget_tokens: number }).budget_tokens)).toEqual([48_000, 47_976, limits[2]! - 1024, 48_000]);
  });
  test("a smaller window than the model is known for", async () => {
    const long = [user("x".repeat(200_000))];
    for (const [i, words, window] of [[1, "prompt is too long: 48211 tokens > 40000 maximum", 40_000], [2, "This model's maximum context length is 65,536 tokens. However, you requested more.", 65_536], [3, "Range of input length should be [1, 98304]", 98_304], [4, "prompt is too long: 3 tokens > 2 maximum", 128_000], [5, "prompt is too long", 128_000]] as const) {
      const name = `served-small-${i}`;
      await failure(client([refuse(400, words)]).model.answer(request({ model: name, messages: long })));
      expect([name, contextWindow(name)]).toEqual([name, window]);
    }
    expect(contextWindow("served-small-1", { SPACE_HARNESS_CONTEXT: "30000" })).toBe(30_000);
  });
  test("no pictures", async () => {
    const { model, sent } = client([refuse(400, "messages[0]: unknown variant `image`, expected `text`"), ok()]);
    await model.answer(request({ messages: [user("see", picture)] }));
    expect(sent[1]!.body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "see" }, { type: "text", text: "[a picture was here; this model cannot see pictures]", cache_control: { type: "ephemeral" } }] }]);
  });
  describe("about pictures", () => {
    const shot = (data: string): Extract<Block, { type: "image" }> => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
    /** The pictures of a request as it was sent, a note in the place of one that was left out. */
    const shown = (body: Json): string[] => {
      const walk = (b: Json): string[] => (b.type === "image" ? [(b.source as { data: string }).data] : b.type === "tool_result" && Array.isArray(b.content) ? (b.content as Json[]).flatMap(walk) : String(b.text ?? "").startsWith("[") ? [String(b.text)] : []);
      return (body.messages as { content: Json[] }[]).flatMap((m) => m.content.flatMap(walk));
    };
    const others = ["This model does not support image input", "Image inputs are not supported by this model", "No endpoints found that support image input", "Invalid content type. image_url is only supported by certain models.", "At most 0 image(s) may be provided in one prompt.", "该模型不支持图片输入"];
    test("the model takes none: no more are sent", async () => {
      for (const words of others) {
        const { model, sent } = client([refuse(400, words), ok(), ok()]);
        await model.answer(request({ messages: [user("see", shot("A"))] }));
        await model.answer(request({ messages: [user("see", shot("B"))] }));
        expect([words, sent.length, shown(sent[2]!.body)]).toEqual([words, 3, ["[a picture was here; this model cannot see pictures]"]]);
      }
    });
    test("one of them is bad: that one is left out with the reason, the others are still seen", async () => {
      const reasons = [
        "You have uploaded an unsupported image. Please make sure your image is valid and has one of the following formats: webp, png, jpeg, and gif.",
        "image is too large to process: at most 8192 pixels",
        "Could not process image",
        "The image was specified using the image/png media type, but the image appears to be a image/jpeg image",
        "image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes",
        "This model does not support image format bmp",
        "不支持的图片格式",
      ];
      for (const words of reasons) {
        const { model, sent } = client([refuse(400, words), ok(), ok()]);
        // Nothing says which: the last one is new, the vendor took the others before.
        const messages = [user("a", shot("OLD")), assistant("b"), user("see", shot("BAD"))];
        await model.answer(request({ messages }));
        await model.answer(request({ messages: [...messages, assistant("c"), user("and this", shot("NEW"))] }));
        const note = `[the model service refused this picture, so it was left out here: ${words}. A smaller copy or another format may work.]`.replace("..", ".");
        expect(sent.map((s) => shown(s.body))).toEqual([["OLD", "BAD"], ["OLD", note], ["OLD", note, "NEW"]]);
      }
    });
    test("the refusal names the place of the bad one", async () => {
      const tall = (place: string) => refuse(400, `${place}.image.source.base64.data: At least one of the image dimensions exceed max allowed size: 8000 pixels`);
      const messages = [
        user("", "a", shot("TALL")),
        assistant({ type: "tool_use", id: "1", name: "Read", input: {} }),
        user({ type: "tool_result", tool_use_id: "1", content: [{ type: "text", text: "two" }, shot("GOOD"), shot("TALL 2")] }),
      ];
      const { model, sent } = client([tall("messages.0.content.1"), tall("messages.2.content.0.tool_result.content.2"), ok()]);
      await model.answer(request({ messages }));
      const reason = "[the model service refused this picture, so it was left out here: At least one of the image dimensions exceed max allowed size: 8000 pixels. A smaller copy or another format may work.]";
      expect(sent.map((s) => shown(s.body))).toEqual([["TALL", "GOOD", "TALL 2"], [reason, "GOOD", "TALL 2"], [reason, "GOOD", reason]]);
    });
    test("only refusals about pictures count, and one whose place is named never takes the others with it", async () => {
      const tools = ["mcp__a__one", "mcp__a__two"].map((name) => ({ name, description: "", input_schema: { type: "object" as const, properties: {} } }));
      const schema = () => refuse(400, "tools.0.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level");
      const pictures = (sent: { body: Json }[]) => shown(sent.at(-1)!.body).filter((p) => !p.startsWith("["));
      const messages = [user("a", shot("GOOD")), assistant("x"), user("b", shot("BAD 1"), shot("BAD 2"), shot("BAD 3"), shot("BAD 4")), assistant("y"), user("c", shot("LAST"))];
      const tall = (n: number) => refuse(400, `messages.2.content.${n}.image.source.base64.data: At least one of the image dimensions exceed max allowed size: 8000 pixels`);
      const named = client([schema(), schema(), tall(1), tall(2), tall(3), tall(4), ok()]);
      await named.model.answer(request({ messages, tools }));
      expect(pictures(named.sent)).toEqual(["GOOD", "LAST"]);
      const unnamed = client([schema(), schema(), refuse(400, "Could not process image"), ok()]);
      await unnamed.model.answer(request({ messages, tools }));
      expect(pictures(unnamed.sent)).toEqual(["GOOD", "BAD 1", "BAD 2", "BAD 3", "BAD 4"]);
      // More of them than there are tries: the turn does not end for that.
      const many = [user(...Array.from({ length: 20 }, (_, i) => shot(`P${i}`)))];
      const all = client([...Array.from({ length: 12 }, (_, i) => refuse(400, `messages.0.content.${i}.image.source: too large`)), ok()]);
      await all.model.answer(request({ messages: many }));
      expect(pictures(all.sent)).toEqual([]);
    });
    test("refused whatever is left out: the turn goes on without any, and says so in the end when it is not about them", async () => {
      const messages = ["1", "2", "3", "4", "5"].flatMap((n) => [user("see", shot(n)), assistant("ok")]).concat(user("go on"));
      const odd = () => refuse(400, "bad image");
      const { model, sent } = client([odd(), odd(), odd(), ok()]);
      await model.answer(request({ messages }));
      expect(sent.map((s) => shown(s.body).filter((p) => p.length === 1).length)).toEqual([5, 4, 3, 0]);
      const never = client(Array.from({ length: 9 }, odd));
      expect((await failure(never.model.answer(request({ messages })))).message).toBe("bad image (HTTP 400)");
      expect(never.sent.length).toBe(4);
    });
    test("too many of them: the latest ones are sent", async () => {
      const many = (n: number) => [user("see", ...Array.from({ length: n }, (_, i) => shot(`P${i}`)))];
      const { model, sent } = client([refuse(400, "Too many images in request: 12 > 10"), ok(), ok(), ok()]);
      await model.answer(request({ messages: many(12) }));
      const older = "[an earlier picture was left out here: the model service takes 10 at most. Open it again if you need it.]";
      expect(shown(sent[1]!.body)).toEqual([...Array(5).fill(older), ...Array.from({ length: 7 }, (_, i) => `P${i + 5}`)]);
      // One of those left out, opened again, is the latest.
      await model.answer(request({ messages: [...many(12), assistant("a"), user(shot("P0"))] }));
      expect(shown(sent[2]!.body).slice(4)).toEqual([older, ...Array.from({ length: 7 }, (_, i) => `P${i + 5}`), "P0"]);
      await model.answer(request({ messages: many(1) }));
      expect(shown(sent[3]!.body)).toEqual(["P0"]);
      // Without a figure: half of them, until they are taken.
      const strict = client([0, 1].map(() => refuse(400, "messages.0.content.3.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels")).concat(ok()()));
      await strict.model.answer(request({ messages: many(40) }));
      expect(strict.sent.map((s) => shown(s.body).filter((p) => p.startsWith("P")).length)).toEqual([40, 20, 10]);
    });
    test("the oldest are left out many at a time: what was sent before stays the same at most steps", async () => {
      for (const [limit, most] of [[10, 5], [3, 23], [1, 24]] as const) {
        const { model, sent } = client(Array.from({ length: 60 }, () => (body: Json) => {
          const n = shown(body).filter((p) => p.startsWith("P")).length;
          return n > limit ? refuse(400, `Too many images in request: ${n} > ${limit}`) : ok()();
        }));
        const messages = [user("go")];
        let before = "";
        let changes = 0;
        for (let i = 0; i < 25; i++) {
          messages.push(assistant(`step ${i}`), user(shot(`P${i}`)));
          await model.answer(request({ messages }));
          const seen = shown(sent.at(-1)!.body).filter((p) => p.startsWith("P"));
          expect(seen.at(-1)).toBe(`P${i}`);
          expect(seen.length).toBeWithin(Math.min(i + 1, Math.ceil(limit / 2)), limit + 1);
          const now = JSON.stringify(sent.at(-1)!.body.messages).replaceAll(',"cache_control":{"type":"ephemeral"}', "");
          if (!now.startsWith(before.slice(0, -1))) changes++;
          before = now;
        }
        expect([limit, changes]).toEqual([limit, expect.any(Number)]);
        expect(changes).toBeLessThanOrEqual(most);
      }
    });
  });
  test("an MCP tool it does not take is left out and named, the harness's own never", async () => {
    const tool = (name: string) => ({ name, description: "d", input_schema: { type: "object" as const, properties: {} } });
    const tools = ["Bash", "mcp__a__one", "mcp__a__two", "mcp__b__three"].map(tool);
    const words = (n: number) => `tools.${n}.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level`;
    const notes: string[] = [];
    const { model, sent } = client([refuse(400, words(1)), refuse(400, words(2)), ok(), ok(), refuse(400, words(0))], { onNote: (n) => notes.push(n) });
    await model.answer(request({ tools }));
    await model.answer(request({ tools }));
    const names = (i: number) => (sent[i]!.body.tools as { name: string }[]).map((t) => t.name);
    expect([1, 2, 3].map(names)).toEqual([["Bash", "mcp__a__two", "mcp__b__three"], ["Bash", "mcp__a__two"], ["Bash", "mcp__a__two"]]);
    expect(notes).toEqual(["mcp__a__one", "mcp__b__three"].map((name, i) => `the model service does not take the tool ${name}, so the agent works without it: ${words(i + 1)} (HTTP 400)`));
    expect((await failure(model.answer(request({ tools })))).kind).toBe("bad_request");
    // A server whose tools all have the same fault: the first message gets its answer already.
    const eight = client([...Array.from({ length: 8 }, () => refuse(400, words(1))), ok()]);
    await eight.model.answer(request({ tools: ["Bash", ...Array.from({ length: 8 }, (_, i) => `mcp__a__${i}`)].map(tool) }));
    expect(eight.sent.at(-1)!.body.tools).toEqual([tool("Bash")]);
  });
  test("no thinking settings", async () => {
    const { model, sent } = client([refuse(400, "output_config: Extra inputs are not permitted"), ok(), ok()]);
    await model.answer(request({ effort: "high" }));
    await model.answer(request({ effort: "high" }));
    expect(sent.map((s) => !!s.body.output_config)).toEqual([true, false, false]);
  });
  test("thinking another model wrote is left out, what this one wrote later is not", async () => {
    const { model, sent } = client([refuse(400, "messages.1.content.0: Invalid `signature` in `thinking` block"), ok(), ok()]);
    const messages = [user("a"), assistant(thought, "x"), user("b")];
    await model.answer(request({ model: "claude-opus-5-6", messages }));
    await model.answer(request({ model: "claude-opus-5-6", messages: [...messages, assistant({ ...thought, signature: "own" }, "y"), user("c")] }));
    const types = (i: number) => (sent[i]!.body.messages as { content: Json[] }[]).map((m) => m.content.map((b) => b.type));
    expect(types(1)[1]).toEqual(["text"]);
    expect(types(2)).toEqual([["text"], ["text"], ["text"], ["thinking", "text"], ["text"]]);
  });
  test("earlier answers without thinking: an empty one is put there, then thinking is off", async () => {
    const refusal = () => refuse(400, "The `content[].thinking` in the thinking mode must be passed back to the API.");
    const { model, sent } = client([refusal(), refusal(), ok()]);
    await model.answer(request({ effort: "high", messages: [user("a"), assistant("x"), user("b")] }));
    const content = (i: number) => (sent[i]!.body.messages as { content: Json[] }[])[1]!.content.map((b) => b.type);
    expect([content(0), content(1), content(2)]).toEqual([["text"], ["thinking", "text"], ["text"]]);
    expect(sent[2]!.body.thinking).toEqual({ type: "disabled" });
  });
  test("the same refusal twice is the end", async () => {
    const { model, sent } = client(Array.from({ length: 9 }, () => refuse(400, "thinking is not good")));
    expect((await failure(model.answer(request({ effort: "low" })))).kind).toBe("bad_request");
    expect(sent.length).toBe(2);
  });
});

describe("stopping and silence", () => {
  /** A real server, so that Bun's own fetch is what is stopped. */
  const serve = (handler: (r: Request) => Response | Promise<Response>) => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
    servers.push(server);
    return createModelClient({ baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, auth: "bearer", backoffMs: 1, retries: 1, idleMs: 60, stallMs: 150 });
  };
  const open = (first: string, everyMs?: number, more = ": ping\n\n", times = Number.POSITIVE_INFINITY) =>
    new Response(
      new ReadableStream({
        async start(c) {
          c.enqueue(new TextEncoder().encode(first));
          for (let n = 0; everyMs; n++) {
            await Bun.sleep(everyMs);
            if (n >= times) return c.close();
            try {
              c.enqueue(new TextEncoder().encode(more));
            } catch {
              return;
            }
          }
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );

  test("a stop ends a stream, a request without response and a wait at once", async () => {
    const stopIn = async (model: ReturnType<typeof createModelClient>, ms: number) => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), ms);
      const began = Date.now();
      const e = await failure(model.answer(request({ signal: stop.signal }), () => {}));
      expect(e.kind).toBe("aborted");
      expect(Date.now() - began).toBeLessThan(ms + 100);
    };
    await stopIn(serve(() => open(line(start()) + textEvents("half").slice(0, 2).map(line).join(""))), 30);
    await stopIn(serve(() => new Promise<Response>(() => {})), 30);
    await stopIn(client([refuse(429, "wait", {}, { "retry-after": "60" })]).model, 30);
    // A fetch that does not listen to its signal.
    await stopIn(client([() => new Promise<Response>(() => {})]).model, 30);
    const stopped = new AbortController();
    stopped.abort();
    const { model, sent } = client([ok()]);
    expect((await failure(model.answer(request({ signal: stopped.signal })))).kind).toBe("aborted");
    expect(sent.length).toBe(0);
  });
  test("a dead line is given up, keep-alives are not an answer for ever", async () => {
    const e = await failure(serve(() => open(line(start()) + textEvents("half").slice(0, 2).map(line).join(""))).answer(request(), () => {}));
    expect([e.kind, e.message]).toEqual(["network", "the connection to the model service was silent for 60 ms"]);
    let asked = 0;
    const pinged = serve(() => (asked++, open("", 20)));
    expect((await failure(pinged.answer(request()))).message).toBe("the model service gave no answer for 150 ms");
    expect(asked).toBe(2);
  });
  test("one that failed only after a long wait gets one more try, those that fail at once all of theirs", async () => {
    const never = () => new Promise<Response>(() => {});
    const pings = () => open("", 10);
    const closed = async () => (await Bun.sleep(110), sse(": ping\n\n"));
    const lost = new Error("socket closed");
    // A long answer that breaks off is a lost line, not a wait.
    const long = () => open(line(start()) + line(textEvents("half")[0]), 20, line(textEvents("half")[1]), 6);
    const tries = async (...replies: Reply[]) => {
      const { model, sent } = client(replies, { idleMs: 100, stallMs: 120, retries: 4 });
      const end = await model.answer(request()).then((a) => a.stopReason, (e) => e.kind);
      return [sent.length, end];
    };
    for (const wait of [never, pings, closed]) expect(await tries(...Array(5).fill(wait))).toEqual([2, "network"]);
    for (const quick of [lost, long]) expect(await tries(...Array(5).fill(quick))).toEqual([5, "network"]);
    expect(await tries(never, ok())).toEqual([2, "end_turn"]);
    expect(await tries(never, lost, lost, lost, ok())).toEqual([5, "end_turn"]);
    expect(await tries(lost, never, lost, never, ok())).toEqual([4, "network"]);
  });
});

test("sizes: the person's own figure, the model's, or a careful guess", () => {
  expect(contextWindow("deepseek-flash")).toBe(1_000_000);
  expect(contextWindow("deepseek/deepseek-v4-pro")).toBe(1_000_000);
  expect(contextWindow("claude-haiku-4-5-20251001")).toBe(200_000);
  expect(contextWindow("claude-opus-5-6")).toBe(1_000_000);
  expect(contextWindow("somebody-new")).toBe(128_000);
  expect(contextWindow("somebody-new[1m]")).toBe(1_000_000);
  expect(contextWindow("deepseek-flash", { SPACE_HARNESS_CONTEXT: "64k" })).toBe(64_000);
  expect(contextWindow("deepseek-flash", { SPACE_HARNESS_CONTEXT: "a lot" })).toBe(1_000_000);
  expect(maxOutput("deepseek-flash")).toBe(64_000);
  expect(maxOutput("deepseek-flash", { SPACE_HARNESS_CONTEXT: "20000" })).toBe(5_000);
  expect(maxOutput("deepseek-flash", { SPACE_HARNESS_MAX_OUTPUT: "9000" })).toBe(9_000);
});

test("the estimate counts Chinese by the character, English by the word's length, pictures at a flat rate", () => {
  const size = (text: string) => estimateTokens([user(text)]);
  expect(size("汉".repeat(1000))).toBeWithin(700, 1100);
  expect(size("word ".repeat(1000))).toBeWithin(1000, 1700);
  expect(estimateTokens([user({ type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(1_000_000) } })])).toBeLessThan(2000);
  expect(estimateTokens([], ["x".repeat(330)], [{ name: "Read", description: "d", input_schema: { type: "object", properties: {} } }])).toBeGreaterThan(100);
});
