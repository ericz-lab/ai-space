import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machinesFor, pickError } from "../assistant/options.ts";
import { GATEWAY_PREFIX, createGatewayRoutes } from "../gateway/api.ts";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import type { AgentView } from "../panel/view.ts";
import { turnCosts } from "../runtimes/claude-code.ts";
import { GATEWAY_RUNTIME, HARNESS_RUNTIME, gatewayModelGone, gatewayModelOf, gatewayPick, goneGatewayModel } from "../runtimes/gateway-models.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import type { RuntimeSpec } from "../runtimes/types.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgents } from "./api.ts";
import { SessionStore } from "./sessions.ts";

/**
 * The model gateway's own models in a conversation (docs/model-gateway.md#in-a-conversation): the list,
 * the pick and a model that goes away, over the real gateway routes with a vendor and a Claude Code
 * stand-in. No network, no real key.
 */

const YAML = (vendor: string) => `providers:
  anthropic: { preset: anthropic, messages: '${vendor}', apiKeyEnv: K, models: [claude-opus-5-6, claude-haiku-5-5] }
  router: { messages: '${vendor}', apiKeyEnv: K, models: [deepseek/deepseek-chat] }
  minimax: { preset: minimax, messages: '${vendor}', apiKeyEnv: K, models: [MiniMax-M3, speech-2.8-hd] }
  openai: { preset: openai, openai: '${vendor}/v1', apiKeyEnv: K, models: [gpt-image-2] }
  dark: { messages: '${vendor}', apiKeyEnv: K, disabled: true, models: [night] }
  keyless: { messages: '${vendor}', apiKeyEnv: NONE, models: [locked-out] }
groups:
  fast: [anthropic/claude-haiku-5-5]
`;

/** Claude Code as far as this needs it: one request with its model and one with its small fast one, then the answer. */
const CLI = `
const args = process.argv.slice(2);
const after = (f) => args[args.indexOf(f) + 1];
await Bun.stdin.text();
const env = (await Bun.file(after("--settings")).json()).env;
const ask = async (model) => {
  const r = await fetch(env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { authorization: "Bearer " + env.ANTHROPIC_AUTH_TOKEN, "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 9, messages: [{ role: "user", content: "hi" }] }) });
  return (await r.json()).content[0].text;
};
await ask(process.env.ANTHROPIC_SMALL_FAST_MODEL);
const text = await ask(after("--model"));
const session_id = args.includes("--resume") ? after("--resume") : crypto.randomUUID();
const out = (o) => console.log(JSON.stringify(o));
out({ type: "system", subtype: "init", session_id });
out({ type: "assistant", message: { content: [{ type: "text", text }] } });
out({ type: "result", session_id, is_error: false, result: text, total_cost_usd: 9.99 });
`;

let home = "";
let vendor: ReturnType<typeof Bun.serve>;
let front: ReturnType<typeof Bun.serve>;
let gateway: ModelGateway;
let asked: string[] = [];
let bin: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "space-gateway-chat-")));
  await Bun.write(join(home, "claude.ts"), CLI);
  bin = [process.execPath, join(home, "claude.ts")];
  vendor = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const { model } = (await req.json()) as { model: string };
    asked.push(model);
    return Response.json({ type: "message", role: "assistant", model, content: [{ type: "text", text: `I am ${model}` }], usage: { input_tokens: 4, output_tokens: 2 } });
  } });
  gateway = new ModelGateway({ log: () => {} });
  front = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createGatewayRoutes(gateway), fetch: () => new Response("", { status: 404 }) });
  servers.push(vendor, front);
  use(YAML(`http://127.0.0.1:${vendor.port}`));
  gateway.listen(`http://127.0.0.1:${front.port}${GATEWAY_PREFIX}`);
});
afterAll(async () => {
  for (const s of servers) s.stop(true);
  await removeTemp(home);
});

/** gateway.yaml as Settings leaves it: read again, with no restart. */
const use = (yaml: string) => gateway.reload({ config: parseGatewayYaml(yaml, { K: "sk-vendor" }).config });
const yaml = () => YAML(`http://127.0.0.1:${vendor.port}`);
const claude = (over: Partial<Extract<RuntimeSpec, { kind: "claude-code" }>> = {}): RuntimeSpec => ({ name: "claude", kind: "claude-code", bin, chatArgs: [], ...over });
const registry = (runtimes: RuntimeSpec[] = [claude()]) => new RuntimeRegistry({ runtimes }, { gateway: gateway.link });
const offered = (r: RuntimeRegistry) => r.gatewayChoices()?.models.map((m) => [m.model, m.vendor]);

describe("the list", () => {
  test("text models of the providers that are on, each with its vendor", () => {
    expect(offered(registry())).toEqual([
      ["anthropic/claude-opus-5-6", "Anthropic"], ["anthropic/claude-haiku-5-5", "Anthropic"], ["router/deepseek/deepseek-chat", "router"], ["minimax/MiniMax-M3", "MiniMax"],
    ]);
    expect(registry().gatewayChoices()!.models[0]!.value).toBe("model_gateway/anthropic/claude-opus-5-6");
  });

  test("it stays out of what walks the runtimes: the list, the tiers, the specs", () => {
    const r = registry();
    expect(r.list().map((x) => x.name)).toEqual(["claude"]);
    expect(r.tierOptions({ all: true }).some((o) => o.runtime === GATEWAY_RUNTIME)).toBe(false);
    expect(r.spec(GATEWAY_RUNTIME)).toBeUndefined();
    // It holds conversations and nothing else: no app's call, no task.
    for (const name of [GATEWAY_RUNTIME, HARNESS_RUNTIME]) {
      expect(r.spec(name)).toBeUndefined();
      expect(r.get(name)!.capabilities).toEqual({ complete: false, agent: false, chat: true });
    }
  });

  test("either harness runs them: Claude Code first where it is, ai-space's own without it", () => {
    const both = registry().gatewayChoices()!;
    expect(both.runs).toEqual({ space_harness: "space-harness", model_gateway: "claude-code" });
    expect(both.missing).toBeUndefined();

    const none = registry([{ name: "codex", kind: "codex-cli", bin: ["codex"] }]);
    expect(offered(none)).toHaveLength(4);
    expect(none.gatewayChoices()).toMatchObject({ missing: "claude-code", models: [{ value: "space_harness/anthropic/claude-opus-5-6" }, {}, {}, {}] });
    expect(none.resolve(gatewayPick("minimax/MiniMax-M3", HARNESS_RUNTIME))).toMatchObject({ runtime: { name: HARNESS_RUNTIME }, model: "minimax/MiniMax-M3" });
    expect(() => none.resolve(gatewayPick("minimax/MiniMax-M3"))).toThrow(/runs in Claude Code, which is not on this machine/);
    none.setClaude(() => "/usr/local/bin/claude");
    expect(none.gatewayChoices()).toMatchObject({ models: [{ value: "model_gateway/anthropic/claude-opus-5-6" }, {}, {}, {}] });
    expect(none.gatewayChoices()!.missing).toBeUndefined();
    // Configured, and the probe did not find it. Signed out is no matter: the gateway has the key.
    const probed = registry();
    probed.setAvailability(() => ({ state: "missing" }));
    expect(probed.gatewayChoices()?.missing).toBe("claude-code");
    probed.setAvailability(() => ({ state: "disabled", reason: "signed-out" }));
    expect(probed.gatewayChoices()?.missing).toBeUndefined();
    // On another machine's login is not here.
    expect(registry([claude({ sshHost: "box" })]).gatewayChoices()?.missing).toBe("claude-code");
  });

  test("a provider with an OpenAI base alone: its models are for ai-space's own harness, and Claude Code refuses them", () => {
    use(yaml().replace("models: [gpt-image-2]", "models: [gpt-image-2, gpt-6-sol]"));
    try {
      const r = registry();
      const choices = r.gatewayChoices()!;
      expect(choices.models.at(-1)).toEqual({ value: "space_harness/openai/gpt-6-sol", model: "openai/gpt-6-sol", vendor: "OpenAI", only: "space-harness" });
      expect(r.resolve("space_harness/openai/gpt-6-sol")).toMatchObject({ runtime: { name: HARNESS_RUNTIME }, model: "openai/gpt-6-sol" });
      expect(() => r.resolve("model_gateway/openai/gpt-6-sol")).toThrow(/Claude Code does not speak/);
      const here = machinesFor({ name: "mac", local: () => ({ runtime: "claude", default: { runtime: "claude", source: "default" }, models: [], gateway: choices }) }, "space", "assistant");
      expect(pickError(here, { machine: "", model: "space_harness/openai/gpt-6-sol" })).toBeNull();
      expect(pickError(here, { machine: "", model: "model_gateway/openai/gpt-6-sol" })).toContain("gpt-6-sol");
      // The tiers and the apps' answers go through Messages, as before.
      expect(gateway.link.choices().text).not.toContain("openai/gpt-6-sol");
    } finally {
      use(yaml());
    }
  });

  test("a runtime of runtimes.yaml that answers through the gateway is named with its harness", () => {
    const r = registry([claude(), claude({ name: "gw", gateway: "space" }), { name: "space", kind: "space-harness", gateway: "space" }]);
    expect(r.gatewayChoices()!.runs).toEqual({ gw: "claude-code", space: "space-harness", space_harness: "space-harness", model_gateway: "claude-code" });
  });

  test("no gateway, or one with nothing for a conversation: no group and no line about it", () => {
    expect(new RuntimeRegistry({ runtimes: [claude()] }).gatewayChoices()).toBeUndefined();
    expect(new RuntimeRegistry({ runtimes: [claude()] }, { gateway: new ModelGateway({ log: () => {} }).link }).gatewayChoices()).toBeUndefined();
  });
});

test("a pick names the gateway's model and nothing else", () => {
  expect(gatewayModelOf(gatewayPick("router/deepseek/deepseek-chat"))).toBe("router/deepseek/deepseek-chat");
  for (const other of ["claude/opus", "model_gateway/", "model_gateway/basic", "model_gateway/x/ --flag", "", null, undefined]) expect(gatewayModelOf(other)).toBeUndefined();
  expect(gatewayModelOf(gatewayPick("minimax/MiniMax-M3", HARNESS_RUNTIME))).toBe("minimax/MiniMax-M3");
  expect(goneGatewayModel(gatewayModelGone("minimax/MiniMax-M3"))).toBe("minimax/MiniMax-M3");
  expect(goneGatewayModel("exited with 1")).toBeUndefined();
});

describe("a conversation on one", () => {
  const start = () => {
    const runtimes = registry();
    const sessions = new SessionStore(new Database(":memory:"));
    const agents = createAgents({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(new Database(":memory:")), sessions, runtimes, defaultModel: "claude/junior", home });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: agents.routes });
    servers.push(server);
    const url = `http://127.0.0.1:${server.port}/api/agents`;
    const chat = async (body: Record<string, unknown>) => {
      const r = await fetch(`${url}/space/assistant/chat`, { method: "POST", body: JSON.stringify({ message: "hi", ...body }) });
      return { status: r.status, text: await r.text() };
    };
    const assistant = async () => ((await (await fetch(url)).json()) as { agents: AgentView[] }).agents.find((a) => a.id === "space/assistant")!;
    return { sessions, chat, assistant };
  };

  test("the picked model answers, its background calls too; it goes on, and another of the gateway's may take over", async () => {
    use(yaml());
    asked = [];
    const { sessions, chat, assistant } = start();
    const view = await assistant();
    expect(view.gateway!.models).toHaveLength(4);
    expect(view.defaultModel).toBe("claude/junior");
    // What the box may offer in a conversation on either harness.
    expect(Object.keys(view.chat!).sort()).toEqual(["claude", "model_gateway", "space_harness"]);
    expect(view.modelOptions!.every((o) => o.runtime === "claude")).toBe(true);

    const first = await chat({ model: gatewayPick("anthropic/claude-opus-5-6") });
    expect(first.text).toContain("I am claude-opus-5-6");
    expect(asked).toEqual(["claude-opus-5-6", "claude-opus-5-6"]);
    // The CLI prices any vendor's model at Claude's list prices: its figure is not passed on.
    expect(first.text).not.toContain("total_cost_usd");
    const [session] = sessions.list("space/assistant");
    expect(session).toMatchObject({ runtime: GATEWAY_RUNTIME, model: "anthropic/claude-opus-5-6" });

    // No model named: the one it keeps.
    asked = [];
    expect((await chat({ sessionId: session!.sid })).text).toContain("I am claude-opus-5-6");
    expect((await chat({ sessionId: session!.sid, model: gatewayPick("router/deepseek/deepseek-chat") })).text).toContain("I am deepseek/deepseek-chat");
    expect(asked).toEqual(["claude-opus-5-6", "claude-opus-5-6", "deepseek/deepseek-chat", "deepseek/deepseek-chat"]);
    const other = await chat({ sessionId: session!.sid, model: "claude/junior" });
    expect([other.status, other.text]).toEqual([400, expect.stringContaining("start a new conversation to switch runtimes")]);
  });

  test("a model turned off or removed is gone at once: the conversation says so, nothing answers in its place", async () => {
    use(yaml());
    const { sessions, chat, assistant } = start();
    await chat({ model: gatewayPick("minimax/MiniMax-M3") });
    const { sid } = sessions.list("space/assistant")[0]!;
    use(yaml().replace("minimax: {", "minimax: { disabled: true,"));
    asked = [];
    expect((await assistant()).gateway!.models.map((m) => m.model)).not.toContain("minimax/MiniMax-M3");
    const refused = await chat({ sessionId: sid });
    expect(refused.status).toBe(400);
    expect(goneGatewayModel((JSON.parse(refused.text) as { error: string }).error)).toBe("minimax/MiniMax-M3");
    expect((await chat({ model: gatewayPick("minimax/MiniMax-M3") })).status).toBe(400);
    expect(asked).toEqual([]);
    // Another model takes the conversation on; back on, the first does.
    expect((await chat({ sessionId: sid, model: gatewayPick("anthropic/claude-haiku-5-5") })).text).toContain("I am claude-haiku-5-5");
    use(yaml());
    expect((await chat({ sessionId: sid, model: gatewayPick("minimax/MiniMax-M3") })).text).toContain("I am MiniMax-M3");
  });

  test("a runtime of runtimes.yaml that goes through the gateway keeps its model over a resume too", async () => {
    use(yaml());
    asked = [];
    const runtimes = registry([claude({ name: "gw", gateway: "space", models: { basic: "anthropic/claude-haiku-5-5" } })]);
    const sessions = new SessionStore(new Database(":memory:"));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createAgents({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(new Database(":memory:")), sessions, runtimes, defaultModel: "gw/basic", home }).routes });
    servers.push(server);
    const chat = async (body: object) => (await fetch(`http://127.0.0.1:${server.port}/api/agents/space/assistant/chat`, { method: "POST", body: JSON.stringify({ message: "hi", ...body }) })).text();
    expect(await chat({})).toContain("I am claude-haiku-5-5");
    expect(await chat({ sessionId: sessions.list("space/assistant")[0]!.sid })).toContain("I am claude-haiku-5-5");
  });
});

test("a turn costs what the gateway's trace grew by, and nothing is said once an answer had no price", () => {
  let trace: { costUsd?: number; unpriced?: string[] } | undefined;
  const line = turnCosts({ trace: () => trace as never }, "r");
  const result = () => JSON.parse(line(JSON.stringify({ type: "result", result: "x", total_cost_usd: 5 }))) as Record<string, unknown>;
  trace = { costUsd: 0.25 };
  expect(result()).toEqual({ type: "result", result: "x", turn_cost_usd: 0.25 });
  trace = { costUsd: 0.75 };
  expect(result().turn_cost_usd).toBe(0.5);
  trace = { unpriced: ["minimax/MiniMax-M3"] };
  expect(result()).toEqual({ type: "result", result: "x" });
  trace = { costUsd: 2 };
  expect(result().turn_cost_usd).toBeUndefined();
  expect(line('{"type":"assistant","text":"a \\"result\\""}')).toBe('{"type":"assistant","text":"a \\"result\\""}');
});
