import { describe, expect, test } from "bun:test";
import { GATEWAY_PRESETS, parseGatewayYaml } from "./config.ts";
import { forwardsOf, kindOf, realtimeServes } from "./kinds.ts";
import { ModelGateway } from "./service.ts";
import { presetList } from "./vendors.ts";

const GEMINI_WS = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const yaml = `
providers:
  gem:
    preset: gemini
    apiKeyEnv: GEMINI_API_KEY
    models: [gemini-4-live, gemini-3.1-flash-live-preview, gemini-chat]
  own:
    realtime: ws://127.0.0.1:9999/live
    models: [my-live]
    kinds: { my-live: realtime }
  text:
    preset: deepseek
    apiKeyEnv: DS_KEY
    models: [deepseek-chat]
  cold:
    preset: gemini
    apiKeyEnv: COLD_KEY
    models: [gemini-4-live]
groups:
  live: [cold/gemini-4-live, gem/gemini-4-live]
`;

const load = (env: Record<string, string> = { GEMINI_API_KEY: "g-key", DS_KEY: "d" }) => parseGatewayYaml(yaml, env).config;

describe("gateway.yaml: realtime", () => {
  test("the gemini preset gives the Live API socket and its documented models are realtime", () => {
    const c = load();
    const gem = c.providers.find((p) => p.name === "gem")!;
    expect(gem.realtime).toBe(GEMINI_WS);
    expect(GATEWAY_PRESETS.gemini!.realtime).toBe(GEMINI_WS);
    // Its OpenAI-compatible base, for chat with images and tools (Live Desk's Operator); not for speech.
    expect(GATEWAY_PRESETS.gemini!.openai).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(kindOf(gem, "gemini-4-live")).toBe("realtime");
    expect(kindOf(gem, "gemini-chat")).toBe("text");
    expect(c.providers.find((p) => p.name === "own")!.realtime).toBe("ws://127.0.0.1:9999/live");
    expect(c.off.cold).toBe("COLD_KEY is not set");
  });

  test("a realtime base alone is enough; it must be a ws(s) URL without a query or credentials", () => {
    expect(() => parseGatewayYaml("providers:\n  a:\n    realtime: https://x.test/live\n")).toThrow(/wss URL/);
    expect(() => parseGatewayYaml("providers:\n  a:\n    realtime: wss://x.test/live?key=abc\n")).toThrow(/without a query/);
    expect(() => parseGatewayYaml("providers:\n  a:\n    realtime: wss://u:p@x.test/live\n")).toThrow(/credentials/);
    expect(() => parseGatewayYaml("providers:\n  a:\n    models: [m]\n")).toThrow(/messages, an openai or a realtime base/);
    expect(parseGatewayYaml("providers:\n  a:\n    realtime: wss://x.test/live/\n").config.providers[0]!.realtime).toBe("wss://x.test/live");
    expect(() => parseGatewayYaml("providers:\n  a:\n    realtime: wss://x.test\n    models: [m]\n    kinds: { m: realtime }\n")).not.toThrow();
  });

  test("realtime is not a forwarded kind; whether a provider serves it is its socket", () => {
    const gem = load().providers.find((p) => p.name === "gem")!;
    expect(Object.keys(forwardsOf(gem)).sort()).toEqual(["asr", "image", "text", "tts"]);
    expect(forwardsOf(gem).text).toBe("no messages base");
    expect(realtimeServes(gem)).toBe(true);
    expect(realtimeServes({})).toBe("no realtime base");
  });

  test("the presets list carries the realtime base", () => {
    expect(presetList().find((p) => p.name === "gemini")).toMatchObject({ realtime: GEMINI_WS, hasList: false, defaults: expect.arrayContaining(["gemini-4-live"]) });
  });
});

describe("ModelGateway.realtime", () => {
  const gw = () => new ModelGateway({ config: load(), log: () => {} });

  test("provider/model: the socket, the key in its header, the vendor's model name", () => {
    expect(gw().realtime("gem/gemini-4-live")).toEqual({ id: "gem/gemini-4-live", provider: "gem", model: "gemini-4-live", protocol: "gemini", url: GEMINI_WS, headers: { "x-goog-api-key": "g-key" } });
    // A local stand-in without apiKeyEnv: no key header.
    expect(gw().realtime("own/my-live")).toMatchObject({ url: "ws://127.0.0.1:9999/live", headers: {} });
  });

  test("it does not need the gateway to listen (nothing is forwarded)", () => {
    const g = gw();
    expect(g.problem()).toMatch(/not listening/);
    expect("error" in g.realtime("gem/gemini-4-live")).toBe(false);
  });

  test("refusals name why: unknown, not realtime, no socket, off, no gateway", () => {
    const g = gw();
    expect(g.realtime("nope")).toEqual({ error: expect.stringMatching(/unknown model nope/) });
    expect(g.realtime("gem/gemini-chat")).toEqual({ error: expect.stringMatching(/text model, not realtime.*kinds: \{ gemini-chat: realtime \}/) });
    expect(g.realtime("text/deepseek-chat")).toEqual({ error: expect.stringMatching(/no realtime base/) });
    expect(g.realtime("cold/gemini-4-live")).toEqual({ error: expect.stringMatching(/cold is off \(COLD_KEY is not set\)/) });
    expect(g.realtime("ghost/x")).toEqual({ error: expect.stringMatching(/no provider ghost/) });
    expect(new ModelGateway({ log: () => {} }).realtime("gem/gemini-4-live")).toEqual({ error: expect.stringMatching(/no gateway.yaml/) });
  });

  test("a group: its first member that can take a session; a resting one goes last", () => {
    const g = new ModelGateway({ config: load({ GEMINI_API_KEY: "g-key", DS_KEY: "d", COLD_KEY: "c" }), log: () => {} });
    expect(g.realtime("live")).toMatchObject({ id: "cold/gemini-4-live", headers: { "x-goog-api-key": "c" } });
    g.realtimeFailed("cold", "API 429: rate limit exceeded");
    expect(g.realtime("live")).toMatchObject({ id: "gem/gemini-4-live" });
    // Only the off member left would answer: off members are skipped.
    expect(gw().realtime("live")).toMatchObject({ id: "gem/gemini-4-live" });
  });

  test("realtimeModels: on providers with a socket, in file order; the view and the model list carry them", () => {
    const g = gw();
    expect(g.realtimeModels()).toEqual(["gem/gemini-4-live", "gem/gemini-3.1-flash-live-preview", "own/my-live"]);
    g.listen("http://127.0.0.1:1/api/model-gateway");
    const v = g.view();
    expect(v.realtimeModels).toEqual(["gem/gemini-4-live", "gem/gemini-3.1-flash-live-preview", "own/my-live"]);
    // A text model on a provider with no messages base is not offered for text either.
    expect(v.textModels).toEqual(["text/deepseek-chat"]);
    expect(g.models().data.find((m) => m.id === "gem/gemini-4-live")).toMatchObject({ kind: "realtime", bases: ["openai", "realtime"] });
    expect(g.kindsOf("gem/gemini-4-live")).toEqual(["realtime"]);
  });
});
