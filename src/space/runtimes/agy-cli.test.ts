import { describe, expect, test } from "bun:test";
import { agyPermissionArgs, agyStreamArgs, agyUserLine, createAgyCli, parseAgyStream, parseAgyUsage, translateAgyEvent } from "./agy-cli.ts";
import { fakeAgyBin } from "./testing-agy.ts";
import { Unsupported, type AgyCliSpec, type ChatTurn } from "./types.ts";
import { RuntimeRegistry } from "./registry.ts";
import { ModelService } from "../model/service.ts";
import { ModelStore } from "../model/store.ts";

const spec = (over: Partial<AgyCliSpec> = {}): AgyCliSpec => ({ name: "agy", kind: "agy-cli", bin: fakeAgyBin(), ...over });

describe("agy-cli helpers", () => {
  test("permission flags map each ai-space tier and keep default mode when omitted", () => {
    expect(agyPermissionArgs(undefined)).toEqual(["--settings", '{"agentMode":""}']);
    expect(agyPermissionArgs("acceptEdits")).toEqual(["--mode", "accept-edits"]);
    expect(agyPermissionArgs("plan")).toEqual(["--mode", "plan"]);
    expect(agyPermissionArgs("bypassPermissions")).toEqual(["--dangerously-skip-permissions"]);
  });

  test("stream args pass flags cleanly", () => {
    expect(agyStreamArgs({ model: "gemini-4-neon-high", effort: "xhigh", permissionMode: "acceptEdits", sessionId: "abc-12345678" })).toEqual([
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--disable-slash-commands",
      "--mode", "accept-edits",
      "--model", "gemini-4-neon-high",
      "--effort", "xhigh",
      "--conversation", "abc-12345678",
    ]);
  });

  test("user line encodes prompt as NDJSON", () => {
    expect(JSON.parse(agyUserLine("hello\nworld"))).toEqual({ event: "user", message: { content: "hello\nworld" } });
  });

  test("usage parser reads input, output and cache read tokens", () => {
    expect(parseAgyUsage({ input_tokens: 100, output_tokens: 20, cache_read_tokens: 40 })).toEqual({
      inputTokens: 100,
      cacheWriteTokens: 0,
      cacheReadTokens: 40,
      outputTokens: 20,
    });
    expect(parseAgyUsage({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 })).toBeUndefined();
    expect(parseAgyUsage(undefined)).toBeUndefined();
  });

  test("parseAgyStream extracts session id, text, status, error and usage", () => {
    const stdout = [
      JSON.stringify({ event: "init", conversation_id: "conv-1", init: { cwd: "/tmp" } }),
      JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "hi " } }),
      JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "there" } }),
      JSON.stringify({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response: "hi there\n", usage: { input_tokens: 50, output_tokens: 5, cache_read_tokens: 10 } } }),
    ].join("\n");
    expect(parseAgyStream(stdout)).toEqual({
      done: true,
      sessionId: "conv-1",
      status: "SUCCESS",
      text: "hi there",
      usage: { inputTokens: 50, cacheWriteTokens: 0, cacheReadTokens: 10, outputTokens: 5 },
    });
  });

  test("translateAgyEvent maps init, text delta, tool call/result and result into Claude stream-json", () => {
    const state: Parameters<typeof translateAgyEvent>[1] = { seenTools: new Set() };
    const init = translateAgyEvent(JSON.stringify({ event: "init", conversation_id: "c1", init: { cwd: "/w", model: "gemini-4-neon-high" } }), state);
    expect(JSON.parse(init[0]!)).toEqual({ type: "system", subtype: "init", session_id: "c1", cwd: "/w", model: "gemini-4-neon-high" });

    const delta = translateAgyEvent(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "hello" } }), state);
    expect(delta.map((l) => JSON.parse(l))).toEqual([{ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } } }]);

    const toolDone = translateAgyEvent(
      JSON.stringify({ event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "ls" }, output: "a.ts" } } }),
      state,
    );
    expect(toolDone.map((l) => JSON.parse(l))).toEqual([
      { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "agy-step-3", name: "run_command", input: { CommandLine: "ls" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agy-step-3", is_error: false, content: "a.ts" }] } },
    ]);

    const res = translateAgyEvent(JSON.stringify({ event: "result", result: { conversation_id: "c1", status: "ERROR", error: "bad model" } }), state);
    expect(JSON.parse(res[0]!)).toEqual({ type: "result", session_id: "c1", is_error: true, result: "bad model" });
    expect(state.failed).toBe("bad model");
  });

  test("translateAgyEvent joins text deltas cut mid-line into one message, not one paragraph each", () => {
    const state: Parameters<typeof translateAgyEvent>[1] = { seenTools: new Set() };
    // Pieces as Gemini streams a quoted reply: cut inside a line, a word and a bold label.
    const pieces = ["> Claude Code提高了效率\n>\n> 这", "件事特别值得程序员思考。\n> AI让我们更容易完成", "一个项目。\n\n- **链接**", ": https://x.com/a/status/2130503", "744572051942"];
    const lines = pieces.flatMap((text) => translateAgyEvent(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: text } }), state));
    expect(lines.map((l) => JSON.parse(l).type)).toEqual(pieces.map(() => "stream_event"));
    const end = translateAgyEvent(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: pieces.join("") } }), state).map((l) => JSON.parse(l));
    expect(end[0]).toEqual({ type: "assistant", message: { content: [{ type: "text", text: pieces.join("") }] } });
    expect(end[1]).toMatchObject({ type: "result", is_error: false });
  });
});

describe("agy-cli adapter", () => {
  test("exposes agent and chat only, never complete", async () => {
    const rt = createAgyCli(spec());
    expect(rt.capabilities).toEqual({ complete: false, agent: true, chat: true });
    expect(rt.backend).toBe("local");
    await expect(
      rt.complete({ prompt: "hi", system: "", model: "gemini-4-neon-high", tag: "other", tools: [], timeoutMs: 5000, maxTokens: 100 }),
    ).rejects.toThrow(Unsupported);

    // ModelService refuses completion requests directed at agy-cli before spawning anything.
    const registry = new RuntimeRegistry({ runtimes: [spec()] });
    const service = new ModelService({ store: new ModelStore(":memory:"), runtimes: registry });
    expect(() => service.resolve("agy/basic")).toThrow(/does not answer requests/);
  });

  test("runAgent runs headless stream-json, passes model and permissions, and reports usage", async () => {
    const rt = createAgyCli(spec());
    const out = await rt.runAgent({
      prompt: "check workspace",
      cwd: process.cwd(),
      env: process.env,
      model: "gemini-4-carbon-medium",
      permissionMode: "acceptEdits",
      signal: new AbortController().signal,
    });
    expect(out.ok).toBe(true);
    expect(out.text).toContain("echo: check workspace");
    expect(out.text).toContain("model: gemini-4-carbon-medium");
    expect(out.text).toContain("mode: accept-edits");
    expect(out.text).toContain("slashOff: true");
    expect(out.usage).toEqual({ inputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 60, outputTokens: 25 });
    expect(out.timedOut).toBe(false);
  });

  test("runAgent defaults to read-only default mode and surfaces failures and aborts", async () => {
    const rt = createAgyCli(spec());
    const ro = await rt.runAgent({ prompt: "inspect", cwd: process.cwd(), env: process.env, signal: new AbortController().signal });
    expect(ro.ok).toBe(true);
    expect(ro.text).toContain("mode: default");

    const failed = await rt.runAgent({ prompt: "fail", cwd: process.cwd(), env: process.env, signal: new AbortController().signal });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("simulated failure");

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const aborted = await rt.runAgent({ prompt: "sleep", cwd: process.cwd(), env: process.env, signal: ac.signal });
    expect(aborted.ok).toBe(false);
    expect(aborted.timedOut).toBe(true);
  });

  test("one-shot headless chat translates deltas, tool calls, resume and refuses images", async () => {
    const rt = createAgyCli(spec());
    const runChat = (turn: Partial<ChatTurn>) =>
      new Promise<{ events: Record<string, unknown>[]; sid?: string; error: string | null }>((resolve) => {
        const events: Record<string, unknown>[] = [];
        let sid: string | undefined;
        rt.chat({ message: "hi", cwd: process.cwd(), env: process.env, ...turn }, {
          onEvent: (line) => events.push(JSON.parse(line) as Record<string, unknown>),
          onSession: (s) => (sid = s),
          onFinish: (error) => resolve({ events, sid, error }),
        });
      });

    const first = await runChat({ message: "hello", systemPrompt: "Be brief.", model: "gemini-4-hydrogen-medium" });
    expect(first.error).toBeNull();
    expect(first.sid).toBe("agy-conv-0001");
    expect(first.events[0]).toMatchObject({ type: "system", subtype: "init", session_id: "agy-conv-0001" });
    const text = first.events
      .filter((e) => e.type === "assistant")
      .map((e) => ((e.message as { content: { text?: string }[] }).content[0]?.text ?? ""))
      .join("");
    expect(text).toContain("Be brief.");
    expect(text).toContain("hello");

    const toolRun = await runChat({ message: "tool", sessionId: "agy-conv-9999" });
    expect(toolRun.error).toBeNull();
    expect(toolRun.sid).toBe("agy-conv-9999");
    expect(toolRun.events.some((e) => e.type === "assistant" && (e.message as { content: { type: string }[] }).content[0]?.type === "tool_use")).toBe(true);
    expect(toolRun.events.some((e) => e.type === "user" && (e.message as { content: { type: string }[] }).content[0]?.type === "tool_result")).toBe(true);

    const imgRun = await runChat({ message: "see", images: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }] });
    expect(imgRun.error).toContain("live chat");
  });
});
