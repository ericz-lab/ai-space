import { afterAll, describe, expect, test } from "bun:test";
import { GATEWAY_PREFIX, createGatewayRoutes } from "../gateway/api.ts";
import { parseGatewayYaml } from "../gateway/config.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PriceBook, PRICES_FILE } from "../prices/index.ts";
import { ModelGateway } from "../gateway/service.ts";
import { checkGatewayProviders, parseProvidersYaml } from "./config.ts";
import { GeminiAdapter } from "./gemini.ts";
import { OpenAiAdapter } from "./openai.ts";
import type { GeminiSpec, OpenAiSpec } from "./types.ts";

/**
 * Speech through a model gateway (docs/model-gateway.md#speech): the `gateway:` shorthand on an
 * openai-compatible provider, and the built-in gateway's `/v1/audio/*` passthrough against a
 * provider stand-in on a loopback port. No request leaves the machine.
 */

const stops: (() => void)[] = [];
afterAll(() => {
  for (const s of stops) s();
});

type Seen = { path: string; auth: string | null; form?: Record<string, string>; json?: Record<string, unknown> };

function audioVendor() {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const s: Seen = { path: url.pathname, auth: req.headers.get("authorization") };
      if (req.headers.get("content-type")?.startsWith("multipart/")) {
        const form = await req.formData();
        s.form = Object.fromEntries([...form.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `<file ${(v as File).name} ${(v as File).size}>`]));
      } else s.json = (await req.json()) as Record<string, unknown>;
      seen.push(s);
      if (url.pathname.endsWith("/audio/speech")) return new Response(new Uint8Array([82, 73, 70, 70, 1, 2, 3]), { headers: { "content-type": "audio/wav" } });
      return Response.json({ text: " hello ", usage: { type: "tokens", input_tokens: 12, output_tokens: 3 } });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/v1`, seen };
}

function gatewayOver(openaiBase: string, prices?: PriceBook) {
  const { config } = parseGatewayYaml(`providers:\n  openai: { openai: '${openaiBase}', apiKeyEnv: OA }\n  ds: { messages: 'http://127.0.0.1:9' }\n`, { OA: "sk-openai" });
  const gateway = new ModelGateway({ config, log: () => {}, ...(prices ? { prices } : {}) });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createGatewayRoutes(gateway), fetch: () => new Response("", { status: 404 }) });
  stops.push(() => server.stop(true));
  gateway.listen(`http://127.0.0.1:${server.port}${GATEWAY_PREFIX}`);
  return gateway;
}

describe("providers.yaml: gateway: on an openai-compatible provider", () => {
  test("space: no url or key of its own, the models as the gateway names them", () => {
    const { config } = parseProvidersYaml("speech:\n  providers:\n    gw: { kind: openai-compatible, gateway: space, provider: openai, asrModel: gpt-4o-transcribe, voice: alloy }\n", {});
    expect(config.providers[0]).toEqual({ name: "gw", kind: "openai-compatible", url: "", asrModel: "openai/gpt-4o-transcribe", ttsModel: "openai/tts-1", selfHosted: false, voice: "alloy", gateway: { via: "space", provider: "openai" } });
    expect(config.off).toEqual({});
  });

  test("gateway: magpie from an older file: that provider is off and says what to write; the others answer", () => {
    const { config, warnings } = parseProvidersYaml("speech:\n  default: { asr: mp, tts: own }\n  fallback: { asr: [own] }\n  providers:\n    mp: { kind: openai-compatible, gateway: magpie, provider: openai }\n    own: { kind: openai-compatible, url: 'http://127.0.0.1:4000/v1', voice: alloy }\n", {});
    expect(config.providers.map((p) => p.name)).toEqual(["mp", "own"]);
    expect(Object.keys(config.off)).toEqual(["mp"]);
    expect(config.off.mp).toContain("write the gateway's address instead, such as url: http://127.0.0.1:3425/v1");
    expect(warnings).toEqual([`speech provider mp is off: ${config.off.mp}`]);
    // As the file's only provider it still loads.
    expect(Object.keys(parseProvidersYaml("speech:\n  providers:\n    mp: { kind: openai-compatible, gateway: magpie, provider: openai }\n", {}).config.off)).toEqual(["mp"]);
  });

  test("strict", () => {
    const bad = (p: string, msg: RegExp) => expect(() => parseProvidersYaml(`speech:\n  providers:\n    gw: { kind: openai-compatible, ${p} }\n`, {})).toThrow(msg);
    bad("gateway: space", /needs provider/);
    bad("provider: openai", /add gateway: space/);
    bad("gateway: other, provider: openai", /gateway must be space \(for another gateway, give its url\)/);
    bad("gateway: space, provider: openai, url: 'https://x'", /drop url and apiKeyEnv/);
    bad("gateway: space, provider: openai, apiKeyEnv: K", /drop url and apiKeyEnv/);
  });

  test("a provider the built-in gateway cannot serve is off, with the reason", () => {
    const yaml = "speech:\n  default: { asr: a, tts: a }\n  providers:\n    a: { kind: openai-compatible, gateway: space, provider: openai, voice: alloy }\n    b: { kind: openai-compatible, gateway: space, provider: ds, voice: alloy }\n    c: { kind: openai-compatible, gateway: space, provider: nope, voice: alloy }\n";
    const { config } = parseProvidersYaml(yaml, {});
    const has = (name: string) => (name === "openai" ? { openai: true } : name === "ds" ? { openai: false } : undefined);
    expect(checkGatewayProviders(config, has, true)).toEqual([
      "speech provider b is off: the model gateway's provider ds has no openai base",
      "speech provider c is off: nope is not a provider of gateway.yaml",
    ]);
    expect(Object.keys(config.off)).toEqual(["b", "c"]);
    const again = parseProvidersYaml(yaml, {}).config;
    expect(checkGatewayProviders(again, has, false)[0]).toMatch(/built-in model gateway is off/);
  });
});

describe("gemini with a gateway provider's key", () => {
  const yaml = "speech:\n  providers:\n    g: { kind: gemini, gateway: space, provider: gem }\n";

  test("the key and the socket are that provider's, read when a session starts", () => {
    const { config } = parseProvidersYaml(yaml, {});
    expect(checkGatewayProviders(config, () => ({ openai: true, realtime: true }), true)).toEqual([]);
    const opened: [string, Record<string, string>][] = [];
    let provider: Record<string, unknown> | undefined = { realtime: "wss://gem.test/live", apiKey: "one" };
    const adapter = new GeminiAdapter(config.providers[0] as GeminiSpec, {
      gateway: { provider: () => provider as never },
      connect: (url, headers) => (opened.push([url, headers]), { close() {} } as unknown as WebSocket),
    });
    adapter.live().open!();
    provider = { ...provider, apiKey: "two" };
    adapter.live().open!();
    expect(opened).toEqual([["wss://gem.test/live", { "x-goog-api-key": "one" }], ["wss://gem.test/live", { "x-goog-api-key": "two" }]]);
    expect(adapter.state()).toMatchObject({ where: "gem.test", signedIn: true });
    provider = { ...provider, apiKey: undefined, apiKeyEnv: "GEM" };
    expect(() => adapter.live()).toThrow("has no key (GEM)");
  });

  test("a url or a key of its own next to it is refused; a provider without the socket is off", () => {
    expect(() => parseProvidersYaml(yaml.replace("provider: gem", "provider: gem, apiKeyEnv: K"), {})).toThrow("drop url and apiKeyEnv");
    const { config } = parseProvidersYaml(yaml, {});
    expect(checkGatewayProviders(config, () => ({ openai: true }), true)[0]).toContain("has no realtime socket");
  });
});

describe("speech through the built-in gateway", () => {
  const spec: OpenAiSpec = { name: "gw", kind: "openai-compatible", url: "", asrModel: "openai/whisper-1", ttsModel: "openai/tts-1", selfHosted: false, voice: "alloy", gateway: { via: "space", provider: "openai" } };
  const file = { file: new File(["abc"], "voice.m4a"), filename: "voice.m4a", language: "en", context: "" };

  test("transcribe: the multipart form as sent, only the model rewritten, the provider's key in place of the token", async () => {
    const v = audioVendor();
    const gateway = gatewayOver(v.url);
    const a = new OpenAiAdapter(spec, { gateway: gateway.link });
    expect(await a.transcribe(file)).toMatchObject({ text: "hello", language: "en" });
    expect(v.seen[0]).toEqual({ path: "/v1/audio/transcriptions", auth: "Bearer sk-openai", form: { file: "<file voice.m4a 3>", model: "whisper-1", response_format: "verbose_json", language: "en" } });
    expect(a.state()).toMatchObject({ where: "model gateway → openai", signedIn: true });
  });

  test("speak: the provider's audio back unchanged", async () => {
    const v = audioVendor();
    const gateway = gatewayOver(v.url);
    const a = new OpenAiAdapter(spec, { gateway: gateway.link });
    const r = await a.speak({ text: "hi", voices: [], language: "en" } as never);
    expect(new Uint8Array(r.audio)).toEqual(new Uint8Array([82, 73, 70, 70, 1, 2, 3]));
    expect(v.seen[0]!.json).toEqual({ model: "tts-1", input: "hi", voice: "alloy", response_format: "wav" });
  });

  test("priced at the gateway's prices, with the answer kept to price again; no gateway price: kept unpriced", async () => {
    const home = await mkdtemp(join(tmpdir(), "speech-prices-"));
    await Bun.write(join(home, PRICES_FILE), "openai/whisper-1: [2, 8]\nopenai/tts-1: { perMillionChars: 15 }\n");
    const prices = new PriceBook({ home, fetch: (async () => new Response("offline", { status: 503 })) as unknown as typeof fetch, log: () => {} });
    await prices.load();
    const a = new OpenAiAdapter(spec, { gateway: gatewayOver(audioVendor().url, prices).link });
    // The stand-in reports 12 input and 3 output tokens and no duration.
    const t = await a.transcribe(file);
    expect(t.priced?.costUsd).toBeCloseTo((12 * 2 + 3 * 8) / 1e6, 12);
    expect(t.priced?.basis).toEqual([{ m: "openai/whisper-1", i: 12, o: 3 }]);
    const s = await a.speak({ text: "hi", voices: [], language: "en" } as never);
    expect(s.priced).toEqual({ costUsd: (2 / 1e6) * 15, basis: [{ m: "openai/tts-1", ch: 2 }] });
    await Bun.sleep(5);
    await Bun.write(join(home, PRICES_FILE), "");
    await prices.reload();
    expect((await a.speak({ text: "hi", voices: [], language: "en" } as never)).priced).toEqual({ basis: [{ m: "openai/tts-1", ch: 2 }] });
  });

  test("with the gateway off a call fails with 503 and the reason", async () => {
    const a = new OpenAiAdapter(spec, { gateway: new ModelGateway({ log: () => {} }).link });
    await expect(a.transcribe(file)).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/built-in model gateway is off/) });
    expect(a.state()).toMatchObject({ signedIn: false });
  });
});
