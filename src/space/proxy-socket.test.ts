import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { GeminiLive } from "./livedesk/gemini.ts";
import { FeishuSocket } from "./messengers/feishu-socket.ts";
import { Connections } from "./packages/connections.ts";
import { PackageLinks } from "./packages/links.ts";
import { PeerClient } from "./peers/client.ts";
import { createGatewayRoutes, GATEWAY_PREFIX } from "./gateway/api.ts";
import { parseGatewayYaml } from "./gateway/config.ts";
import { ModelGateway } from "./gateway/service.ts";
import { fetchModelList } from "./gateway/vendors.ts";
import { fetchConfigured, goesDirect, openSocket } from "./proxy-env.ts";
import { createAnthropicApi } from "./runtimes/anthropic-api.ts";
import { gatewayClaudeEnv, gatewayModels } from "./runtimes/gateway-env.ts";
import { MinimaxAdapter } from "./speech/minimax.ts";
import { OpenAiAdapter } from "./speech/openai.ts";
import { GeminiAdapter } from "./speech/gemini.ts";

const KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SPACE_PROXY_PRIVATE"];
const before = KEYS.map((k) => process.env[k]);
const stops: (() => void)[] = [];
afterEach(() => {
  for (const f of stops.splice(0)) f();
  KEYS.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
});

/** A stand-in proxy on loopback that lets nothing through and keeps the first line of what it was asked. */
function proxy() {
  const asked: string[] = [];
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(s, d) { asked.push(d.toString().split("\r\n")[0]!); s.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"); } } });
  stops.push(() => server.stop(true));
  return { asked, url: `http://127.0.0.1:${server.port}` };
}
const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10); };
const over = (ws: WebSocket) => new Promise<void>((done) => { ws.onclose = ws.onerror = () => done(); });

test("an encrypted socket goes through the proxy, not one NO_PROXY lists, a plain one or this machine", async () => {
  const p = proxy();
  const env = { HTTPS_PROXY: p.url };
  await over(openSocket("wss://far.invalid/live", { headers: { a: "b" } }, env));
  await over(openSocket("wss://far.invalid:8443/live", {}, env));
  expect(p.asked.splice(0)).toEqual(["CONNECT far.invalid:443 HTTP/1.1", "CONNECT far.invalid:8443 HTTP/1.1"]);
  await over(openSocket("wss://far.invalid/", {}, { ...env, NO_PROXY: "far.invalid" }));
  await over(openSocket("ws://far.invalid/", {}, env));
  // Without loopback in NO_PROXY too.
  for (const host of ["127.0.0.1", "localhost", "[::1]", "a.localhost"]) await over(openSocket(`wss://${host}:1/`, {}, env));
  expect(p.asked).toEqual([]);
  expect(() => openSocket("not an address", {}, env)).toThrow();
});

test("every connection outwards asks the proxy the environment names", async () => {
  const p = proxy();
  // Cleared first: on Windows a variable's name has no case, so https_proxy is HTTPS_PROXY.
  for (const k of KEYS) delete process.env[k];
  process.env.HTTPS_PROXY = p.url;
  const asks = async (host: string) => { await until(() => p.asked.length > 0); expect(p.asked.splice(0)[0]).toBe(`CONNECT ${host}:443 HTTP/1.1`); };

  const heard = new GeminiAdapter({ name: "gemini", kind: "gemini", apiKeyEnv: "K", apiKey: "k", model: "m", url: "wss://speech.invalid/x" }).live().open!();
  await asks("speech.invalid");
  heard.close();

  const desk = new GeminiLive({ target: { url: "wss://desk.invalid/x", headers: {}, model: "m" } }).open({ model: "g/m", system: "", tools: [], onEvent: () => {} }).catch(() => {});
  await asks("desk.invalid");
  await desk;

  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ code: 0, data: { URL: "wss://feishu.invalid/ws?service_id=1" } }) });
  const feishu = new FeishuSocket({ appId: "a", appSecret: "s", api: `http://127.0.0.1:${api.port}`, onEvent: () => {}, onState: () => {} });
  stops.push(() => void api.stop(true), () => feishu.stop());
  feishu.start();
  await asks("feishu.invalid");

  const peer = new PeerClient({ name: "far", url: "https://peer.invalid", token: "t" } as ConstructorParameters<typeof PeerClient>[0]).socket("/api/peer/terminal/ws");
  await asks("peer.invalid");
  peer.close();

  const db = new Database(":memory:");
  const connections = new Connections(db, crypto.randomUUID());
  connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "https://space.invalid", tokenEnv: "T" });
  const links = new PackageLinks(connections, { env: { T: "x".repeat(43) }, apps: () => [] });
  stops.push(() => links.close(), () => db.close());
  links.refresh();
  await asks("space.invalid");
});

test("an address of this machine or a private network goes direct, unless the person says the proxy leads there", () => {
  for (const host of ["127.0.0.1", "localhost", "a.localhost", "[::1]"]) for (const env of [{}, { SPACE_PROXY_PRIVATE: "1" }]) expect([host, goesDirect(`http://${host}:1/v1`, env)]).toEqual([host, true]);
  for (const host of ["10.1.2.3", "172.16.0.1", "172.31.9.9", "192.168.3.48", "169.254.1.1", "[fd00::1]", "[fe80::1]", "david.local", "DAVID.local", "nas.home.arpa"]) {
    expect([host, goesDirect(`https://${host}/v1`, {})]).toEqual([host, true]);
    expect([host, goesDirect(`https://${host}/v1`, { SPACE_PROXY_PRIVATE: "1" })]).toEqual([host, false]);
  }
  for (const host of ["172.32.0.1", "11.0.0.1", "192.169.0.1", "100.64.0.1", "10.example.com", "[2001:db8::1]", "local", "api.example.com"]) expect([host, goesDirect(`https://${host}/`, {})]).toEqual([host, false]);
  expect(goesDirect("not an address", {})).toBe(false);
});

/** `p` as the way out for everything, loopback not left out: what still reaches a service here chose to go direct. */
function everythingThrough(p: { url: string }) {
  for (const k of KEYS) delete process.env[k];
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = p.url;
}

test("a private address is not asked of the proxy, a public one is", async () => {
  const p = proxy();
  everythingThrough(p);
  const real = globalThis.fetch;
  const inits: unknown[] = [];
  stops.push(() => void (globalThis.fetch = real));
  globalThis.fetch = (async (_url: unknown, init: unknown) => (inits.push(init), new Response())) as unknown as typeof fetch;
  await fetchConfigured("http://192.168.3.48:5566/v1", { method: "POST" });
  await fetchConfigured(new URL("https://api.example.com/v1"), { method: "POST" });
  process.env.SPACE_PROXY_PRIVATE = "1";
  await fetchConfigured("http://192.168.3.48:5566/v1");
  expect(inits).toEqual([{ method: "POST", proxy: false }, { method: "POST" }, undefined]);
  globalThis.fetch = real;
  delete process.env.SPACE_PROXY_PRIVATE;
  // An address nothing has: the socket is closed again before it could connect.
  const ws = openSocket("wss://10.255.255.1/", {}, { HTTPS_PROXY: p.url });
  await Bun.sleep(50);
  ws.close();
  expect(p.asked).toEqual([]);
  await over(openSocket("wss://10.255.255.1/", {}, { HTTPS_PROXY: p.url, SPACE_PROXY_PRIVATE: "1" }));
  expect(p.asked).toEqual(["CONNECT 10.255.255.1:443 HTTP/1.1"]);
});

test("models, speech and other machines configured here are reached past the proxy", async () => {
  const p = proxy();
  const paths: string[] = [];
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => (paths.push(new URL(r.url).pathname), Response.json({ data: [{ id: "a/b" }], text: "hi" })) });
  stops.push(() => void service.stop(true));
  everythingThrough(p);
  const at = `http://127.0.0.1:${service.port}`;
  expect(await gatewayModels(at)).toEqual({ models: ["a/b"] });
  expect(await fetchModelList({ url: `${at}/list`, auth: "bearer" } as Parameters<typeof fetchModelList>[0], "k")).toMatchObject({ ok: true, models: ["a/b"] });
  await new PeerClient({ name: "far", url: at, token: "t" } as ConstructorParameters<typeof PeerClient>[0]).request("/api/peer/x");
  await createAnthropicApi({ name: "api", kind: "anthropic-api", apiKey: "k", apiUrl: `${at}/v1/messages` }).complete!({ prompt: "x", model: "m", maxTokens: 5, tools: [], images: [], timeoutMs: 5000 } as never);
  const file = { file: new File(["abc"], "voice.m4a"), filename: "voice.m4a", language: "en", context: "" };
  await new OpenAiAdapter({ name: "o", kind: "openai-compatible", apiKey: "k", url: `${at}/openai`, asrModel: "m", ttsModel: "m", selfHosted: false }).transcribe(file).catch(() => {});
  await new MinimaxAdapter({ name: "m", kind: "minimax", apiKey: "k", url: `${at}/minimax`, asrModel: "m", ttsModel: "m", voice: "v" }).speak({ text: "hi", voices: [] } as never).catch(() => {});
  const gateway = new ModelGateway({ config: parseGatewayYaml(`providers:\n  own: { openai: "${at}/own", apiKeyEnv: K, models: [m] }\n`, { K: "k" }).config, log: () => {} });
  const own = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createGatewayRoutes(gateway), fetch: () => new Response("no", { status: 404 }) });
  stops.push(() => void own.stop(true));
  const url = `http://127.0.0.1:${own.port}${GATEWAY_PREFIX}`;
  gateway.listen(url);
  await fetchConfigured(`${url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gateway.tokens.issue().token}`, "content-type": "application/json" }, body: JSON.stringify({ model: "own/m", messages: [] }) });
  expect(p.asked).toEqual([]);
  expect(paths).toEqual(["/v1/models", "/list", "/api/peer/x", "/v1/messages", "/openai/audio/transcriptions", "/minimax/v1/t2a_v2", "/own/chat/completions"]);
});

test("Claude Code on a gateway of a private network leaves that one host out of its proxy", () => {
  const env = (url: string, more = {}) => gatewayClaudeEnv(url, "t", undefined, { HTTPS_PROXY: "http://p", NO_PROXY: "corp.example", ...more }).NO_PROXY;
  const loop = "corp.example,127.0.0.1,localhost,::1";
  expect(env("http://192.168.3.48:4000")).toBe(`${loop},192.168.3.48`);
  expect(env("http://[fd00::1]:4000")).toBe(`${loop},fd00::1`);
  expect(env("https://gateway.example.com")).toBe(loop);
  expect(env("http://192.168.3.48:4000", { SPACE_PROXY_PRIVATE: "1" })).toBe(loop);
  expect(gatewayClaudeEnv("http://192.168.3.48:4000", "t", undefined, {}).NO_PROXY).toBeUndefined();
});
