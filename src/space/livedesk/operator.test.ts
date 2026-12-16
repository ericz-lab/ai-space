import { afterAll, describe, expect, test } from "bun:test";
import { createGatewayRoutes, GATEWAY_PREFIX } from "../gateway/api.ts";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import { loadLivedeskConfig } from "./config.ts";
import { FakeOperatorModel } from "./fake_model.ts";
import { resolveOperator } from "./index.ts";
import { gatewayOperatorModel, type OperatorDeps, OperatorModelError, OperatorRun, type OperatorRow, parseChat, stepLabel } from "./operator.ts";
import { operatorPrompt } from "./prompt.ts";
import type { Tool } from "./types.ts";

const started: { stop: () => void }[] = [];
afterAll(() => {
  for (const s of started) s.stop();
});

/** A vendor's OpenAI-style chat endpoint on an ephemeral port, behind the real gateway. */
function gatewayWith(answer: (body: Record<string, unknown>) => Response) {
  const seen: Record<string, unknown>[] = [];
  const vendor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      seen.push(body);
      return answer(body);
    },
  });
  started.push({ stop: () => vendor.stop(true) });
  const { config } = parseGatewayYaml(`providers:\n  gem: { openai: 'http://127.0.0.1:${vendor.port}/v1beta/openai', apiKeyEnv: K, models: [flash-lite] }\n`, { K: "sk-test" });
  const gateway = new ModelGateway({ config, log: () => {} });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createGatewayRoutes(gateway), fetch: () => new Response("nope", { status: 404 }) });
  started.push({ stop: () => server.stop(true) });
  gateway.listen(`http://127.0.0.1:${server.port}${GATEWAY_PREFIX}`);
  return { gateway, seen };
}

const chat = (message: Record<string, unknown>, usage = { prompt_tokens: 1300, completion_tokens: 25 }) =>
  new Response(JSON.stringify({ choices: [{ message }], usage }), { headers: { "content-type": "application/json" } });

describe("the Operator's model through the built-in gateway", () => {
  test("one request: the tools as functions, tool_choice required, the effort; its call back with Gemini's thought signature kept; one ledger row with the gateway's figures", async () => {
    const { gateway, seen } = gatewayWith(() =>
      chat({ role: "assistant", content: null, tool_calls: [{ id: "f1", type: "function", function: { name: "computer", arguments: '{"commands":"click 500 500 \\"OK\\""}' }, extra_content: { google: { thought_signature: "sig==" } } }] }),
    );
    const rows: OperatorRow[] = [];
    const m = gatewayOperatorModel({ link: gateway.link, model: "gem/flash-lite", effort: "minimal", record: (r) => rows.push(r) });
    const tool = { name: "computer", description: "d", parameters: { type: "object" } };
    const reply = await m.step({ messages: [{ role: "user", content: "hi" }], tools: [tool], signal: new AbortController().signal });
    expect(seen[0]).toMatchObject({ model: "flash-lite", tool_choice: "required", reasoning_effort: "minimal", tools: [{ type: "function", function: tool }] });
    expect(reply.calls).toEqual([{ id: "f1", name: "computer", args: { commands: 'click 500 500 "OK"' } }]);
    expect(reply.usage).toEqual({ inputTokens: 1300, outputTokens: 25 });
    expect(JSON.stringify((reply as { raw?: unknown }).raw)).toContain("thought_signature");
    m.finish?.({ ok: true, startedAt: 1, durationMs: 2000, steps: 1 });
    expect(rows).toEqual([expect.objectContaining({ model: "gem/flash-lite", ok: true, durationMs: 2000, usage: expect.objectContaining({ inputTokens: 1300, outputTokens: 25 }) })]);
  });

  test("a refusal is an error with the vendor's words; a rate limit carries its wait", async () => {
    const { gateway } = gatewayWith(() => new Response(JSON.stringify([{ error: { message: "quota", code: 429 } }]), { status: 429, headers: { "content-type": "application/json", "retry-after": "3" } }));
    const m = gatewayOperatorModel({ link: gateway.link, model: "gem/flash-lite" });
    const e = await m.step({ messages: [], tools: [], signal: new AbortController().signal }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OperatorModelError);
    expect((e as OperatorModelError).message).toContain("quota");
    expect((e as OperatorModelError).retryAfterMs).toBe(3000);
  });

  test("parseChat: words without calls, arguments that do not parse, missing ids", () => {
    expect(parseChat(JSON.stringify({ choices: [{ message: { content: "hm" } }] }))).toMatchObject({ calls: [], text: "hm" });
    expect(parseChat(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: "finish", arguments: "{bad" } }] } }] })).calls).toEqual([{ id: "call1", name: "finish", args: {} }]);
    expect(() => parseChat("<html>")).toThrow("not JSON");
  });
});

describe("OperatorRun", () => {
  const tool = (name: string): Tool => ({ decl: { name, description: name, parameters: { type: "object" } }, lane: "serial", scheduling: "when_idle", effect: "screen", run: async () => ({ ok: true }) });
  const deps = (model: FakeOperatorModel, act: OperatorDeps["act"]): OperatorDeps => ({
    model,
    tools: [tool("computer")],
    system: "s",
    screenshot: async () => new Uint8Array([1]),
    act,
    status: () => {},
    trace: () => {},
    now: () => Date.now(),
  });

  test("a short rate limit is waited out once, then the run goes on", async () => {
    let n = 0;
    const model = new FakeOperatorModel(() => {
      if (++n === 1) throw new OperatorModelError("API 429: slow down", 10);
      return { calls: [{ id: "f", name: "finish", args: { outcome: "failed", summary: "No." } }] };
    });
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: {} }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", summary: "No." });
    expect(n).toBe(2);
  });

  test("a model that keeps failing ends the run as failed, with its words", async () => {
    const model = new FakeOperatorModel(() => {
      throw new Error("API 400: bad tools");
    });
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: {} }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", summary: expect.stringContaining("bad tools") });
    expect(model.finished).toMatchObject({ ok: false });
  });

  test("actions in a row that change nothing visible end it: it is stuck", async () => {
    const model = new FakeOperatorModel((n) => ({ calls: [{ id: `f${n}`, name: "computer", args: { commands: `click ${n} 1 "A"` } }] }));
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: { screen: "no visible change" } }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", steps: 4, summary: expect.stringContaining("changed nothing visible") });
  });

  test("a queued result is not counted as stuck: the run goes on to the next part", async () => {
    const model = new FakeOperatorModel((n) => (n <= 5 ? { calls: [{ id: `f${n}`, name: "computer", args: { commands: "scroll 1 1 0 300" } }] } : { calls: [{ id: "x", name: "finish", args: { outcome: "failed", summary: "No." } }] }));
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: {} }, result: { queued: true }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", summary: "No." });
  });

  test("a task in one window: open_app with that window first, then every step sees that window's picture and is told it is not in front", async () => {
    const model = new FakeOperatorModel((n) => (n === 1 ? { calls: [{ id: "c", name: "computer", args: { commands: 'click 500 500 "OK"' } }] } : { calls: [{ id: "x", name: "finish", args: { outcome: "done", summary: "Clicked." } }] }));
    const acted: { name: string; args: unknown }[] = [];
    const d = deps(model, async (call) => (acted.push({ name: call.name, args: call.args }), { outcome: { kind: "ok", result: { ok: true } }, changed: true, toolMs: 0 }));
    d.tools = [tool("computer"), tool("open_app")];
    d.screenshot = async () => ({ jpeg: new Uint8Array([9]), window: "LD|b0", inFront: false, undrawn: true });
    const r = await new OperatorRun("click OK", "Google Chrome", d, "LD|").run();
    expect(r).toMatchObject({ outcome: "done" });
    expect(acted[0]).toEqual({ name: "open_app", args: { name: "Google Chrome", window: "LD|" } });
    expect(acted[1]?.name).toBe("computer");
    const said = JSON.stringify(model.requests[0]!.messages);
    expect(said).toContain('The window now: \\"LD|b0\\" (not in front), a picture of that window alone');
    expect(said).toContain("this picture may be older than your last steps");
    // The opener is not a step.
    expect(r.steps).toBe(1);
  });

  test("only the first call of an answer runs; the others are answered not run", async () => {
    let acted = 0;
    const model = new FakeOperatorModel((n) =>
      n === 1
        ? { calls: [{ id: "a", name: "computer", args: { commands: 'click 1 1 "A"' } }, { id: "b", name: "computer", args: { commands: 'click 2 2 "B"' } }] }
        : { calls: [{ id: "f", name: "finish", args: { outcome: "done", summary: "A." } }] },
    );
    const r = await new OperatorRun("t", undefined, deps(model, async () => (acted++, { outcome: { kind: "ok", result: {} }, changed: true, toolMs: 0 }))).run();
    expect(acted).toBe(1);
    expect(r).toMatchObject({ outcome: "done", changed: ['computer click 1 1 "A"'] });
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("one action per step");
  });

  test("the step label redacts typed text", () => {
    expect(stepLabel({ id: "x", name: "computer", args: { commands: 'click 1 2 "F"\ntype "secret"' } })).toBe('computer click 1 2 "F"; type <6 chars>');
  });

  test("its prompt: one action per step, names what it clicks, finish checked against the screen", () => {
    const p = operatorPrompt({ tools: ["computer", "desk", "confirm", "ui_snapshot"] });
    expect(p).toContain("Call exactly one tool per step");
    expect(p).toContain('computer click 470 175 "Show 70 posts"');
    expect(p).toContain("done is refused when no step changed anything");
    expect(p).toContain("desk");
  });
});

describe("configuration and the choice of model", () => {
  test("SPACE_LIVEDESK_OPERATOR_MODEL, SPACE_LIVEDESK_OPERATOR, SPACE_LIVEDESK_OPERATOR_EFFORT", () => {
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_OPERATOR_MODEL: "gem/flash-lite", SPACE_LIVEDESK_OPERATOR_EFFORT: "Minimal" }).config).toMatchObject({ operatorModel: "gem/flash-lite", operator: true, operatorEffort: "minimal" });
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_OPERATOR_MODEL: "gem/flash-lite", SPACE_LIVEDESK_OPERATOR: "0" }).config.operator).toBe(false);
    const bad = loadLivedeskConfig({ SPACE_LIVEDESK_OPERATOR_MODEL: "flash", SPACE_LIVEDESK_OPERATOR_EFFORT: "max" });
    expect(bad.config).toMatchObject({ operatorModel: "", operatorEffort: "" });
    expect(bad.warnings.length).toBe(2);
  });

  test("resolveOperator: unset or switched off is single-model mode with a note; set but unusable is an error", () => {
    const { gateway } = gatewayWith(() => chat({}));
    const g = { ...gateway, link: gateway.link, providerOff: (n: string) => gateway.providerOff(n), realtime: gateway.realtime.bind(gateway), realtimeModels: () => [], realtimeFailed: () => {}, priceOf: () => undefined };
    const cfg = (operatorModel: string, operator = true) => ({ operatorModel, operator, operatorEffort: "" });
    expect(resolveOperator(g, cfg(""))).toEqual({ off: expect.stringContaining("SPACE_LIVEDESK_OPERATOR_MODEL is not set") });
    expect(resolveOperator(g, cfg("gem/flash-lite", false))).toEqual({ off: expect.stringContaining("SPACE_LIVEDESK_OPERATOR=0") });
    expect(resolveOperator(g, cfg("nope/x"))).toEqual({ error: expect.stringContaining("no provider nope") });
    expect(resolveOperator(undefined, cfg("gem/flash-lite"))).toEqual({ error: expect.stringContaining("needs the built-in model gateway") });
    const ok = resolveOperator(g, cfg("gem/flash-lite"));
    expect(ok).toMatchObject({ model: "gem/flash-lite" });
    expect("make" in ok && ok.make().model).toBe("gem/flash-lite");
  });
});
