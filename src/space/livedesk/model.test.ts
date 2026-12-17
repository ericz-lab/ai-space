import { expect, test } from "bun:test";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import { GeminiLive } from "./gemini.ts";
import { resolveRealtime } from "./model.ts";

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
