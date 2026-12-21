import { describe, expect, test } from "bun:test";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import { GeminiLive } from "./gemini.ts";
import { Cascade } from "./cascade.ts";
import { FakeModel } from "./fake_model.ts";
import { resolveCascade } from "./index.ts";
import { resolveRealtime, resolveVoice } from "./model.ts";

const gateway = (yaml: string, env: Record<string, string> = { K: "key" }) => new ModelGateway({ config: parseGatewayYaml(yaml, env).config, log: () => {} });

const YAML = "providers:\n  gem:\n    preset: gemini\n    apiKeyEnv: K\n    models: [gemini-chat, gemini-3.8-live, gemini-4-live]\n";

test("no model named: the first realtime model of gateway.yaml", () => {
  const r = resolveRealtime(gateway(YAML));
  if ("error" in r) throw new Error(r.error);
  expect(r).toMatchObject({ model: "gem/gemini-3.8-live", provider: "gem" });
  expect(r.adapter).toBeInstanceOf(GeminiLive);
  // The key stays inside the adapter: the answer itself carries none.
  expect(JSON.stringify({ model: r.model, provider: r.provider })).not.toContain("key");
});

test("a named model; a blank name is none", () => {
  expect(resolveRealtime(gateway(YAML), "gem/gemini-4-live")).toMatchObject({ model: "gem/gemini-4-live" });
  expect(resolveRealtime(gateway(YAML), "  ")).toMatchObject({ model: "gem/gemini-3.8-live" });
});

test("refusals: no gateway, no realtime model, a model that is not one", () => {
  expect(resolveRealtime(undefined)).toEqual({ error: expect.stringMatching(/no built-in model gateway/) });
  expect(resolveRealtime(gateway("providers:\n  d:\n    preset: deepseek\n    models: [deepseek-chat]\n"))).toEqual({ error: expect.stringMatching(/no realtime model/) });
  expect(resolveRealtime(gateway(YAML), "gem/gemini-chat")).toEqual({ error: expect.stringMatching(/not realtime/) });
});

test("the adapter opens the gateway's socket with its key, and sets up the vendor's model name", async () => {
  const seen: { url: string; headers: Record<string, string>; sent: string[] }[] = [];
  const connect = (url: string, headers: Record<string, string>) => {
    const s = { url, headers, sent: [] as string[], readyState: 0, binaryType: "", onopen: null as null | (() => void), onmessage: null as null | ((e: { data: unknown }) => void), onclose: null, onerror: null, send(d: string) { this.sent.push(d); }, close() {} };
    seen.push(s);
    queueMicrotask(() => {
      s.readyState = 1;
      s.onopen?.();
      s.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    });
    return s as unknown as WebSocket;
  };
  const r = resolveRealtime(gateway(YAML), "gem/gemini-4-live", { connect });
  if ("error" in r) throw new Error(r.error);
  const session = await r.adapter.open({ model: r.model, system: "", tools: [], onEvent: () => {} });
  expect(seen[0]!.url).toStartWith("wss://generativelanguage.googleapis.com/");
  expect(seen[0]!.headers).toEqual({ "x-goog-api-key": "key" });
  expect(JSON.parse(seen[0]!.sent[0]!).setup.model).toBe("models/gemini-4-live");
  session.close();
});

describe("the voice (docs/livedesk.md#cascade)", () => {
  const adapter = new FakeModel();
  const rt = () => ({ adapter, model: "gem/gemini-4-live", provider: "gem" });
  const noRt = () => ({ error: "gateway.yaml has no realtime model" });
  const cas = () => ({ adapter, model: "ds/deepseek-chat" });
  const noCas = () => ({ error: "the cascade cannot hear the person" });

  test("auto: the realtime model when one resolves, else the cascade when its model is set, else both named", () => {
    expect(resolveVoice({ mode: "auto", cascadeSet: true, realtime: rt, cascade: cas })).toMatchObject({ voice: "realtime", model: "gem/gemini-4-live", provider: "gem" });
    expect(resolveVoice({ mode: "auto", cascadeSet: true, realtime: noRt, cascade: cas })).toMatchObject({ voice: "cascade", model: "ds/deepseek-chat" });
    expect(resolveVoice({ mode: "auto", cascadeSet: true, realtime: noRt, cascade: noCas })).toEqual({ error: "the cascade cannot hear the person" });
    const none = resolveVoice({ mode: "auto", cascadeSet: false, realtime: noRt, cascade: cas });
    expect(none).toEqual({ error: expect.stringContaining("gateway.yaml has no realtime model; or, with no realtime model, set SPACE_LIVEDESK_CASCADE_MODEL") });
  });

  test("forced: each answers its own error", () => {
    expect(resolveVoice({ mode: "realtime", cascadeSet: true, realtime: noRt, cascade: cas })).toEqual(noRt());
    expect(resolveVoice({ mode: "cascade", cascadeSet: false, realtime: rt, cascade: noCas })).toEqual(noCas());
    expect(resolveVoice({ mode: "cascade", cascadeSet: true, realtime: rt, cascade: cas })).toMatchObject({ voice: "cascade" });
  });
});

describe("resolveCascade", () => {
  const yaml = "providers:\n  ds:\n    openai: 'http://127.0.0.1:9/v1'\n    apiKeyEnv: K\n    models: [deepseek-chat]\n  claude:\n    messages: 'http://127.0.0.1:9'\n    apiKeyEnv: K\n    models: [sonnet]\n";
  const g = gateway(yaml);
  const gw = { link: g.link, providerOff: (n: string) => g.providerOff(n), realtime: g.realtime.bind(g), realtimeModels: () => [], realtimeFailed: () => {}, priceOf: () => undefined };
  const cfg = (cascadeModel: string) => ({ cascadeModel, cascadeVision: true, cascadeSpeak: true, cascadeEffort: "", endSilenceMs: 1200, cascadeLive: true });
  const speech = (deaf?: string) => ({ transcribe: async () => ({ result: { text: "", language: "", segments: [] }, call: {} }), speak: async () => ({ audio: new ArrayBuffer(0), contentType: "audio/wav", voices: [], call: {} }), transcribeUnavailable: () => deaf }) as unknown as Parameters<typeof resolveCascade>[2];

  test("a usable chat model and a speech layer that hears: the cascade", () => {
    const r = resolveCascade(gw, cfg("ds/deepseek-chat"), speech());
    if ("error" in r) throw new Error(r.error);
    expect(r.model).toBe("ds/deepseek-chat");
    expect(r.adapter).toBeInstanceOf(Cascade);
  });

  test("refusals: unset, no gateway, no provider, no openai base, no speech, speech that cannot hear", () => {
    expect(resolveCascade(gw, cfg(""), speech())).toEqual({ error: expect.stringContaining("SPACE_LIVEDESK_CASCADE_MODEL is not set") });
    expect(resolveCascade(undefined, cfg("ds/deepseek-chat"), speech())).toEqual({ error: expect.stringContaining("needs the built-in model gateway") });
    expect(resolveCascade(gw, cfg("nope/x"), speech())).toEqual({ error: expect.stringContaining("no provider nope") });
    expect(resolveCascade(gw, cfg("claude/sonnet"), speech())).toEqual({ error: expect.stringContaining("has no openai base, which the cascade's chat requests need") });
    expect(resolveCascade(gw, cfg("ds/deepseek-chat"), undefined)).toEqual({ error: expect.stringContaining("needs the speech layer") });
    expect(resolveCascade(gw, cfg("ds/deepseek-chat"), speech("no transcription provider can be reached: gpu"))).toEqual({ error: expect.stringContaining("cannot hear the person: no transcription provider") });
  });
});
