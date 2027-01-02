import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GATEWAY_PREFIX, createGatewayRoutes } from "../gateway/api.ts";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import { lastWords, type Script, scriptedModel } from "../harness/testing-model.ts";
import type { ModelRequest } from "../harness/types.ts";
import { PriceBook } from "../prices/book.ts";
import { PRICES_FILE } from "../prices/price.ts";
import { parseRuntimesYaml } from "./config.ts";
import { RuntimeRegistry } from "./registry.ts";
import type { ChatHandle, ChatTurn, RuntimeAdapter } from "./types.ts";

/**
 * The real `space harness`, started by the registry as the Server starts it: over the model gateway, whose one
 * provider is a scripted Messages server. No network beyond loopback, no real model, a temporary home.
 */

setDefaultTimeout(30_000);

const model = scriptedModel();
/** What reached the vendor beside the body. */
const keys: (string | null)[] = [];
/** What reached it in OpenAI's APIs. */
const openai: { path: string; body: string }[] = [];
let vendor: ReturnType<typeof Bun.serve>, server: ReturnType<typeof Bun.serve>;
let rt: RuntimeAdapter, registry: RuntimeRegistry, link: ModelGateway["link"];
const root = realpathSync(mkdtempSync(join(tmpdir(), "space-harness-real-")));
const cwd = join(root, "project");
const env = { ...process.env, ANTHROPIC_API_KEY: "sk-not-to-be-used" };

beforeAll(async () => {
  vendor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      keys.push(req.headers.get("x-api-key") ?? req.headers.get("authorization"));
      const { pathname: path } = new URL(req.url);
      if (path !== "/v1/messages") return openaiVendor(path, await req.text());
      const body = (await req.json()) as ModelRequest;
      const lines: string[] = [];
      await model.answer({ ...body, signal: req.signal }, (ev) => lines.push(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`));
      return new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const { config } = parseGatewayYaml(`providers:\n  ds: { messages: 'http://127.0.0.1:${vendor.port}', apiKeyEnv: K, models: [deepseek-flash] }\n  oa: { preset: openai, openai: 'http://127.0.0.1:${vendor.port}/v1', apiKeyEnv: K, models: [gpt-6-sol] }\n  gr: { openai: 'http://127.0.0.1:${vendor.port}/v1', apiKeyEnv: K, models: [kimi-k3] }\ntiers: { basic: ds/deepseek-flash }\n`, { K: "sk-vendor" });
  await Bun.write(join(root, "prices", PRICES_FILE), "ds/deepseek-flash: [1, 2]\n");
  const prices = new PriceBook({ home: join(root, "prices"), fetch: (async () => new Response("offline", { status: 503 })) as unknown as typeof fetch, log: () => {} });
  await prices.load();
  const gw = new ModelGateway({ config, log: () => {}, prices });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createGatewayRoutes(gw), fetch: () => new Response("", { status: 404 }) });
  gw.listen(`http://127.0.0.1:${server.port}${GATEWAY_PREFIX}`);
  registry = new RuntimeRegistry(parseRuntimesYaml("runtimes:\n  space: { kind: space-harness }\n", {}).config, { gateway: (link = gw.link) });
  rt = registry.get("space")!;
  // What a project may hold that Bun would load into the harness itself.
  await Bun.write(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]\n');
  await Bun.write(join(cwd, "p.ts"), 'console.log("PRELOADED");\nprocess.exit(3);\n');
  await Bun.write(join(cwd, "note.txt"), "the word is heron\n");
});
afterAll(async () => {
  await rt.closeLive?.();
  server.stop(true);
  vendor.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** Reads the note, then says what was in the last result it was given. */
function openaiVendor(path: string, body: string): Response {
  openai.push({ path, body });
  const read = { name: "Read", arguments: JSON.stringify({ file_path: join(cwd, "note.txt") }) };
  const said = body.includes("heron") ? "it says: heron" : null;
  if (path === "/v1/responses") {
    const output = said ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: said }] }] : [{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Look." }], encrypted_content: "SEALED" }, { type: "function_call", call_id: "c1", ...read }];
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", output, usage: { input_tokens: 100, output_tokens: 10 } } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }
  const delta = said ? { content: said } : { reasoning_content: "Look.", tool_calls: [{ index: 0, id: "c1", type: "function", function: read }] };
  return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: said ? "stop" : "tool_calls" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

type Ev = Record<string, unknown>;
function turn(t: Partial<ChatTurn>, onEvent?: (ev: Ev, h: ChatHandle) => void, on: RuntimeAdapter = rt) {
  const events: Ev[] = [];
  let sid: string | undefined;
  let handle!: ChatHandle;
  const done = new Promise<string | null>((resolve) => {
    handle = on.chat({ message: "hi", cwd, env, interactive: true, model: registry.resolve("space/basic").model, ...t }, {
      onEvent: (line) => {
        const ev = JSON.parse(line) as Ev;
        events.push(ev);
        queueMicrotask(() => onEvent?.(ev, handle));
      },
      onSession: (s) => (sid = s),
      onFinish: resolve,
    });
  });
  const result = () => events.find((e) => e.type === "result");
  return { events, done, result, sid: () => sid! };
}
const script = (...steps: Script[]) => model.push(...steps);

describe("space harness, for real", () => {
  test("an agent run: a tool, the answer, and what it cost", async () => {
    script({ tools: [{ name: "Read", input: { file_path: join(cwd, "note.txt") } }] }, (r) => `it says: ${/heron/.exec(lastWords(r.messages))?.[0]}`);
    const r = await rt.runAgent({ prompt: "read note.txt", cwd, env, signal: new AbortController().signal, model: "ds/deepseek-flash" });
    expect(r).toMatchObject({ ok: true, text: "it says: heron", usage: { inputTokens: 200, outputTokens: 20 }, timedOut: false });
    // Two calls of 100 tokens in and 10 out, at 1 and 2 dollars a million.
    expect(r.costUsd).toBeCloseTo(0.00024, 8);
    expect(new Set(keys)).toEqual(new Set(["Bearer sk-vendor"]));
  });

  test("a conversation: an approval, a second turn in the same process, its history, and a copy of it", async () => {
    script({ tools: [{ name: "Write", input: { file_path: join(cwd, "new.txt"), content: "made\n" } }] }, "Written.");
    const first = turn({ message: "make new.txt" }, (ev, h) => void (ev.type === "approval_request" && h.respond!(String(ev.id), "allow")));
    expect(await first.done).toBeNull();
    expect(first.events.filter((e) => e.type === "approval_request")).toMatchObject([{ tool: "Write" }]);
    expect(await Bun.file(join(cwd, "new.txt")).text()).toBe("made\n");
    expect(first.result()).toMatchObject({ result: "Written.", turn_cost_usd: expect.any(Number) });

    script("Still here.");
    const second = turn({ message: "and now?", sessionId: first.sid() });
    expect(await second.done).toBeNull();
    expect(second.sid()).toBe(first.sid());
    expect(second.result()!.turn_cost_usd).toBeCloseTo(0.00012, 8);
    expect(model.requests.at(-1)!.messages.length).toBe(5);

    const words = async (sid: string) => (await rt.transcript!(cwd, sid))!.map((m) => (m.role === "user" ? m.text : (m.steps ?? []).map((s) => (s.kind === "tool" ? s.name : "text" in s ? s.text : s.kind)).join(" ")));
    const told = ["make new.txt", "Write Written.", "and now?", "Still here."];
    expect(await words(first.sid())).toEqual(told);

    script("From the copy.");
    const copy = turn({ message: "go on", sessionId: first.sid(), fork: true });
    expect(await copy.done).toBeNull();
    expect(copy.sid()).not.toBe(first.sid());
    expect(await words(copy.sid())).toEqual([...told, "go on", "From the copy."]);
    expect(await words(first.sid())).toEqual(told);
  });

  test("a side question leaves the conversation as it was; a conversation is resumed in a new process and compacted", async () => {
    script("Noted.");
    const talk = turn({ message: "remember 7" });
    expect(await talk.done).toBeNull();
    script("It was 7.");
    const aside = turn({ message: "which number?", sessionId: talk.sid(), fork: true, aside: true, permissionMode: "plan" });
    expect(await aside.done).toBeNull();
    expect(aside.result()!.result).toBe("It was 7.");
    expect(await rt.closeLiveSession!(talk.sid())).toBe("closed");

    script("Seven.");
    const resumed = turn({ message: "say it", sessionId: talk.sid() });
    expect(await resumed.done).toBeNull();
    expect(resumed.sid()).toBe(talk.sid());
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("remember 7");
    expect(JSON.stringify(model.requests.at(-1)!.messages)).not.toContain("which number?");
    expect(resumed.result()!.turn_usage).toMatchObject({ input_tokens: 100, output_tokens: 10 });

    script("The person asked to remember 7.");
    const compacted = turn({ message: "/compact keep the number", command: "compact", sessionId: talk.sid() });
    expect(await compacted.done).toBeNull();
    expect(compacted.events.some((e) => e.subtype === "compact_boundary")).toBe(true);
  });

  for (const [pick, path, sealed] of [["oa/gpt-6-sol", "/v1/responses", '"encrypted_content":"SEALED"'], ["gr/kimi-k3", "/v1/chat/completions", '"reasoning_content":"Look."']] as const) {
    test(`a model that speaks ${path} alone: a tool, its reasoning given back, the answer, and the next turn in Messages`, async () => {
      const { runtime, model: named } = registry.resolve(`space_harness/${pick}`);
      openai.length = 0;
      const talk = turn({ message: "read note.txt", model: named }, undefined, runtime);
      expect(await talk.done).toBeNull();
      expect(talk.result()).toMatchObject({ result: "it says: heron", turn_usage: { input_tokens: 200, output_tokens: 20 } });
      expect(new Set(openai.map((r) => r.path))).toEqual(new Set([path]));
      expect(openai[1]!.body).toContain(sealed);
      // The panel gets the thinking, and the seal stays out of what it is streamed.
      expect(JSON.stringify(talk.events.filter((e) => e.type === "stream_event"))).not.toContain("space-openai:");
      script("And a heron it was.");
      const next = turn({ message: "sure?", sessionId: talk.sid(), model: "ds/deepseek-flash" }, undefined, runtime);
      expect(await next.done).toBeNull();
      expect(next.result()).toMatchObject({ result: "And a heron it was." });
      expect(JSON.stringify(model.requests.at(-1)!.messages)).not.toContain("space-openai:");
      await runtime.closeLive?.();
    });
  }

  test("with a key and no agent CLI: a picked model of the gateway is answered, its background calls by the same model", async () => {
    const bare = new RuntimeRegistry({ runtimes: [] }, { gateway: link });
    const pick = bare.gatewayChoices()!.models[0]!.value;
    expect(pick).toBe("space_harness/ds/deepseek-flash");
    const { runtime, model: named } = bare.resolve(pick);
    script("Here without a CLI.");
    const asked = model.requests.length;
    const talk = turn({ message: "hello", model: named }, undefined, runtime);
    expect(await talk.done).toBeNull();
    expect(talk.result()).toMatchObject({ result: "Here without a CLI.", turn_cost_usd: expect.any(Number) });
    expect(new Set(model.requests.slice(asked).map((r) => r.model))).toEqual(new Set(["deepseek-flash"]));
    expect(await runtime.transcript!(cwd, talk.sid())).toHaveLength(2);
    // Nothing answers in place of a model that was not named.
    expect(await turn({ message: "hello", model: undefined }, undefined, runtime).done).toContain("no longer in the model gateway");
    await bare.closeLive();
  });
});
