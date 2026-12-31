import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_MODELS, apiCost, createAnthropicApi, retryAfterSeconds } from "./anthropic-api.ts";
import type { CompleteInput } from "./types.ts";

const input = (over: Partial<CompleteInput> = {}): CompleteInput => ({ prompt: "hello", system: "Be brief.", model: "haiku", tag: "t", tools: [], timeoutMs: 5000, maxTokens: 100, ...over });

describe("anthropic-api runtime", () => {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const reply = { status: 200, body: {} as unknown };
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const runtime = createAnthropicApi({ name: "api", kind: "anthropic-api", apiKey: "sk-test", apiUrl: "" }, { fetch: fakeFetch });

  test("answers only", () => {
    expect(runtime.backend).toBe("api");
    expect(runtime.capabilities).toEqual({ complete: true, agent: false, chat: false });
    expect(() => runtime.chat({ message: "x", cwd: "/" }, { onEvent: () => {}, onFinish: () => {} })).toThrow(/does not support chat/);
  });

  test("maps aliases to model ids, sends the key, reads usage and prices it", async () => {
    reply.body = { content: [{ type: "text", text: "hi there" }], usage: { input_tokens: 1_000_000, output_tokens: 0 } };
    const r = await runtime.complete(input());
    expect(r).toEqual({ ok: true, text: "hi there", usage: { inputTokens: 1_000_000, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 }, costUsd: 0.5, backend: "api" });
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.body).toMatchObject({ model: API_MODELS.haiku, max_tokens: 100, system: "Be brief.", messages: [{ role: "user", content: "hello" }] });
    expect(calls[0]!.headers["x-api-key"]).toBe("sk-test");
  });

  test("the aliases name the current models, each with a list price of its own", () => {
    expect(API_MODELS).toEqual({ haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" });
    for (const id of Object.values(API_MODELS)) expect(apiCost(id, { inputTokens: 1000, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 })).toBeGreaterThan(0);
  });

  test("the haiku alias answers without thinking; nothing is added for another alias or a model id", async () => {
    reply.body = { content: [{ type: "text", text: "x" }] };
    await runtime.complete(input());
    expect(calls.at(-1)!.body.thinking).toEqual({ type: "disabled" });
    for (const model of ["sonnet", "opus", "claude-haiku-5-5"]) {
      await runtime.complete(input({ model }));
      expect(calls.at(-1)!.body).not.toHaveProperty("thinking");
    }
  });

  test("an unknown model is passed through with no cost; errors carry the status", async () => {
    reply.body = { content: [{ type: "text", text: "x" }], usage: { input_tokens: 1, output_tokens: 1 } };
    const r = await runtime.complete(input({ model: "claude-future-9" }));
    expect(r).toMatchObject({ ok: true, costUsd: undefined });
    expect(calls.at(-1)!.body.model).toBe("claude-future-9");
    reply.status = 429;
    reply.body = { error: { message: "slow down" } };
    expect(await runtime.complete(input())).toEqual({ ok: false, error: "API 429: slow down", backend: "api" });
    reply.status = 200;
  });

  test("the stop reason explains a cut or missing answer", async () => {
    reply.body = { content: [{ type: "text", text: "half an ans" }], stop_reason: "max_tokens" };
    expect(await runtime.complete(input())).toEqual({ ok: true, text: "half an ans", truncated: true, backend: "api" });
    reply.body = { content: [{ type: "text", text: "whole" }], stop_reason: "end_turn" };
    expect(await runtime.complete(input())).toEqual({ ok: true, text: "whole", backend: "api" });
    reply.body = { content: [{ type: "thinking", thinking: "..." }], stop_reason: "max_tokens" };
    expect(await runtime.complete(input())).toEqual({ ok: false, error: "no text before the output cap (maxTokens 100; thinking counts toward it)", backend: "api" });
    reply.body = { content: [], stop_reason: "refusal", stop_details: { category: "cyber" } };
    expect(await runtime.complete(input())).toEqual({ ok: false, error: "the model declined the request (cyber)", backend: "api" });
    reply.body = { content: [], stop_reason: "refusal", stop_details: { category: null } };
    expect(await runtime.complete(input())).toEqual({ ok: false, error: "the model declined the request", backend: "api" });
    reply.body = { content: [], stop_reason: "end_turn" };
    expect(await runtime.complete(input())).toEqual({ ok: false, error: "empty answer (end_turn)", backend: "api" });
    reply.body = { content: [] };
    expect(await runtime.complete(input())).toEqual({ ok: false, error: "empty answer", backend: "api" });
  });

  test("tools are refused rather than dropped", async () => {
    expect(await runtime.complete(input({ tools: ["WebSearch"] }))).toMatchObject({ ok: false, error: expect.stringMatching(/tools need a CLI runtime/) });
  });

  test("apiCost uses the list prices", () => {
    expect(apiCost("claude-sonnet-5-5", { inputTokens: 1e6, cacheWriteTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 })).toBeCloseTo(2 + 2.5 + 0.1 + 10);
    // Haiku 5.5 has a price for prompts up to 100,000 tokens and one above.
    expect(apiCost("claude-haiku-5-5", { inputTokens: 100_000, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1000 })).toBeCloseTo(0.01 + 0.0005);
    expect(apiCost("claude-haiku-5-5", { inputTokens: 100_001, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1000 })).toBeCloseTo(0.0500005 + 0.0025);
    expect(apiCost("nope", { inputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 })).toBeUndefined();
  });
});

describe("a gateway that speaks the Messages API (docs/model-gateway.md#other-gateways)", () => {
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })) as unknown as typeof fetch;
  const gateway = (f: typeof fetch) => createAnthropicApi({ name: "other", kind: "anthropic-api", apiKey: "k", apiUrl: "http://127.0.0.1:4000/v1/messages" }, { fetch: f });

  test("its provider/model id is sent as is, and the model its answer names comes back as served", async () => {
    let sent: Record<string, unknown> = {};
    let answered = "anthropic/claude-haiku-5-5";
    const f = (async (_url: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ model: answered, content: [{ type: "text", text: "hi" }], usage: { input_tokens: 3, output_tokens: 1 } }));
    }) as unknown as typeof fetch;
    const r = await gateway(f).complete(input({ model: "cheap-group" }));
    expect(sent.model).toBe("cheap-group");
    expect(r).toMatchObject({ ok: true, text: "hi", served: "anthropic/claude-haiku-5-5", costUsd: undefined });
    // Nothing new when it names the model asked for, nor from the API itself (an alias answered with its dated id).
    answered = "cheap-group";
    expect(await gateway(f).complete(input({ model: "cheap-group" }))).not.toHaveProperty("served");
    answered = "claude-haiku-5-5-dated";
    expect(await createAnthropicApi({ name: "api", kind: "anthropic-api", apiKey: "k", apiUrl: "" }, { fetch: f }).complete(input({ model: "haiku" }))).not.toHaveProperty("served");
  });

  test("a refusal keeps its Retry-After, in seconds or as a date, where the failure reader finds it", async () => {
    expect(await gateway(answer(429, { error: { message: "all members are resting" } }, { "retry-after": "30" })).complete(input())).toMatchObject({ ok: false, error: "API 429: all members are resting (retry after 30s)" });
    expect(await gateway(answer(503, { error: { message: "down" } })).complete(input())).toMatchObject({ ok: false, error: "API 503: down" });
    expect(retryAfterSeconds("2.2")).toBe(3);
    expect(retryAfterSeconds(new Date(Date.now() + 90_000).toUTCString())).toBeGreaterThanOrEqual(89);
    expect(retryAfterSeconds("soon")).toBeUndefined();
    expect(retryAfterSeconds(null)).toBeUndefined();
  });
});

describe("images in an API call", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  test("each file goes as a base64 image block after a text block naming it, then the prompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "api-img-"));
    try {
      await Bun.write(join(dir, "img1.png"), png);
      let sent: { messages: { content: unknown }[] } | undefined;
      const f = (async (_url: string, init?: RequestInit) => {
        sent = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ content: [{ type: "text", text: "a red square" }] }), { status: 200 });
      }) as unknown as typeof fetch;
      const rt = createAnthropicApi({ name: "api", kind: "anthropic-api", apiKey: "k", apiUrl: "" }, { fetch: f });
      const r = await rt.complete(input({ prompt: "What is in img1.png?", files: [{ name: "img1.png", path: join(dir, "img1.png") }] }));
      expect(r).toMatchObject({ ok: true, text: "a red square" });
      expect(sent!.messages[0]!.content).toEqual([
        { type: "text", text: "img1.png" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from(png).toString("base64") } },
        { type: "text", text: "What is in img1.png?" },
      ]);
      // Not an image, or a name that is not one ai-space makes: refused before any request.
      await Bun.write(join(dir, "img2.png"), "plain text");
      expect(await rt.complete(input({ files: [{ name: "img2.png", path: join(dir, "img2.png") }] }))).toMatchObject({ ok: false, error: expect.stringMatching(/not a png, jpeg, gif or webp/) });
      expect(await rt.complete(input({ files: [{ name: "../x.png", path: join(dir, "img1.png") }] }))).toMatchObject({ ok: false, error: "file name not allowed" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
