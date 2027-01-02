import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { managerGuard } from "../auth/manager.ts";
import { Database } from "bun:sqlite";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markOwner } from "../auth/caller.ts";
import { composeRoutes, gateRoutes } from "../auth/gate.ts";
import { AuthService } from "../auth/service.ts";
import { AuthStore } from "../auth/store.ts";
import { parseRuntimesYaml } from "../runtimes/config.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { GATEWAY_PREFIX, createGatewayRoutes } from "./api.ts";
import { parseGatewayYaml, runtimeClash } from "./config.ts";
import { setProviderText } from "./edit.ts";
import { ModelGateway } from "./service.ts";
import { createGatewaySettingsRoutes } from "./settings.ts";

/** Settings → Model gateway (docs/model-gateway.md#settings): every route against temp files, fake vendors on loopback, no real key. */

const KEY = "sk-fake-test-key-0000-abcd";
const KEY2 = "sk-fake-second-key-9999-wxyz";

const stops: (() => void)[] = [];
afterAll(() => {
  for (const s of stops) s();
});

/** A vendor stand-in: Messages, an OpenAI-style list at /models and /v1/models; it echoes the key it got in its errors, as some vendors do. */
function vendor(opts: { lists?: boolean; revoked?: Set<string> } = {}) {
  const seen: { path: string; auth: string | null; xkey: string | null; body?: Record<string, unknown> }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const auth = req.headers.get("authorization");
      const xkey = req.headers.get("x-api-key");
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
      seen.push({ path, auth, xkey, ...(body ? { body } : {}) });
      const presented = auth?.replace(/^Bearer /, "") ?? xkey ?? "";
      if ((presented !== KEY && presented !== KEY2) || opts.revoked?.has(presented)) return Response.json({ error: { message: `Incorrect API key provided: ${presented}` } }, { status: 401 });
      if (path.endsWith("/v1/messages")) return Response.json({ type: "message", role: "assistant", content: [{ type: "text", text: `ok from ${String(body?.model)}` }], usage: { input_tokens: 1, output_tokens: 1 } });
      if (opts.lists !== false && (path.endsWith("/models"))) return Response.json({ object: "list", data: [{ id: "chat-b" }, { id: "chat-a" }, { id: "gpt-image-1" }] });
      return new Response("not here", { status: 404 });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "space-gw-settings-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function setup(o: { token?: string; env?: Record<string, string | undefined>; runtimes?: string; claude?: string; unavailable?: string } = {}) {
  const env: Record<string, string | undefined> = { ...o.env };
  const lines: string[] = [];
  const gateway = new ModelGateway({ log: (l) => lines.push(l) });
  const gwServer = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createGatewayRoutes(gateway), fetch: () => new Response("", { status: 404 }) });
  stops.push(() => gwServer.stop(true));
  gateway.listen(`http://127.0.0.1:${gwServer.port}${GATEWAY_PREFIX}`);
  const runtimesYaml = o.runtimes ?? "# my runtimes\nruntimes:\n  claude:\n    kind: claude-code\n";
  await writeFile(join(home, "runtimes.yaml"), runtimesYaml);
  const runtimes = new RuntimeRegistry(parseRuntimesYaml(runtimesYaml, env).config, { gateway: gateway.link });
  const added: string[] = [];
  const routes = createGatewaySettingsRoutes({
    gateway,
    runtimes,
    home,
    envFile: join(home, ".env"),
    env,
    manager: managerGuard({ token: o.token ?? "op", isOther: (t) => t === "app-token" || t === "consumer-key" }),
    claude: () => o.claude,
    ...(o.unavailable ? { unavailable: o.unavailable } : {}),
    log: (l) => lines.push(l),
    onRuntimeAdded: (n) => added.push(n),
  });
  type Handler = (r: Request) => Promise<Response>;
  const call = async (method: string, path: string, body?: unknown, token: string | null = "op", params?: Record<string, string>) => {
    const route = Object.entries(routes).find(([k]) => {
      const re = new RegExp(`^${k.replace(/:name/g, "[^/]+")}$`);
      return re.test(path.split("?")[0]!);
    });
    if (!route) throw new Error(`no route ${path}`);
    const req = new Request(`http://127.0.0.1${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const name = /providers\/([^/?]+)/.exec(path)?.[1];
    Object.assign(req, { params: { ...(name ? { name } : {}), ...params } });
    const res = await ((route[1] as Record<string, Handler>)[method]!)(req);
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as Record<string, any> };
  };
  return { routes, call, env, gateway, runtimes, lines, added };
}

describe("who may use it", () => {
  test("SPACE_AUTH=external with an operator token: the token or the owner's session; an app's or a consumer's credential is refused", async () => {
    const { routes, call } = await setup();
    expect((await call("GET", "/api/model/gateway", undefined, null)).status).toBe(401);
    expect((await call("GET", "/api/model/gateway", undefined, "wrong")).status).toBe(401);
    expect((await call("GET", "/api/model/gateway", undefined, "app-token")).status).toBe(403);
    expect((await call("POST", "/api/model/gateway/providers", { name: "x", messages: "http://127.0.0.1:9" }, "consumer-key")).status).toBe(403);
    expect((await call("GET", "/api/model/gateway")).status).toBe(200);
    const req = new Request("http://127.0.0.1/api/model/gateway");
    markOwner(req);
    expect((await (routes["/api/model/gateway"].GET as (r: Request) => Promise<Response>)(req)).status).toBe(200);
  });

  test("SPACE_AUTH=external with no operator token (every request is the operator): an app is still refused", async () => {
    const { call } = await setup({ token: "" });
    expect((await call("GET", "/api/model/gateway", undefined, null)).status).toBe(200);
    expect((await call("GET", "/api/model/gateway", undefined, "app-token")).status).toBe(403);
    expect((await call("PUT", "/api/model/gateway/tiers", { tiers: {} }, "app-token")).status).toBe(403);
  });

  test("SPACE_AUTH=builtin: the gate lets only the owner through; from loopback without a credential is refused", async () => {
    const { routes } = await setup();
    const auth = new AuthService(new AuthStore(new Database(":memory:")), { hashCost: { memoryCost: 1024, timeCost: 1 } });
    const { routes: all, policies } = composeRoutes([["owner", routes]]);
    const gated = gateRoutes(all, policies, { mode: "builtin", auth, operatorToken: "op", isAppCredential: async (t) => t === "app-token" });
    const get = (headers: Record<string, string>) => ((gated["/api/model/gateway"] as Record<string, (r: Request) => Promise<Response>>).GET!)(new Request("http://127.0.0.1/api/model/gateway", { headers }));
    expect((await get({})).status).toBe(401);
    expect((await get({ authorization: "Bearer app-token" })).status).toBe(401);
    expect((await get({ authorization: "Bearer op" })).status).toBe(200);
  });
});

describe("providers from the page", () => {
  test("the first provider creates gateway.yaml; its key goes to .env (other lines and the mode kept) and applies at once; no answer or log line carries it", async () => {
    const v = vendor();
    const { call, env, gateway, lines } = await setup();
    await writeFile(join(home, ".env"), "# my env\nSPACE_NAME=box\n");
    await chmod(join(home, ".env"), 0o600);
    expect((await call("GET", "/api/model/gateway")).json).toMatchObject({ exists: false, providers: [] });
    const added = await call("POST", "/api/model/gateway/providers", { name: "ds", preset: "deepseek", messages: v.url, key: KEY, models: ["chat-a"] });
    expect(added.json).toEqual({ ok: true, provider: "ds", created: true });
    const yaml = await Bun.file(join(home, "gateway.yaml")).text();
    expect(yaml).toContain("apiKeyEnv: SPACE_GATEWAY_DS_KEY");
    expect(yaml).not.toContain(KEY);
    const dotenv = await Bun.file(join(home, ".env")).text();
    expect(dotenv).toStartWith("# my env\nSPACE_NAME=box\n");
    expect(dotenv).toContain(`SPACE_GATEWAY_DS_KEY=${KEY}`);
    // Windows has no permission bits to set or read back.
    if (process.platform !== "win32") expect((await stat(join(home, ".env"))).mode & 0o777).toBe(0o600);
    expect(env.SPACE_GATEWAY_DS_KEY).toBe(KEY);
    // Hot: the gateway answers through the new provider at once.
    expect(gateway.problem()).toBeUndefined();
    const grant = gateway.tokens.issue();
    const r = await fetch(`${gateway.link.base()}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" }, body: JSON.stringify({ model: "ds/chat-a", max_tokens: 5, messages: [] }) });
    expect(((await r.json()) as { content: { text: string }[] }).content[0]!.text).toBe("ok from chat-a");
    const shown = await call("GET", "/api/model/gateway");
    expect(shown.json.providers[0]).toMatchObject({ name: "ds", preset: "deepseek", messages: v.url, key: { state: "workspace", last4: "abcd", page: true, variable: "SPACE_GATEWAY_DS_KEY" }, models: ["chat-a"] });
    for (const text of [added.text, shown.text, ...lines]) expect(text).not.toContain(KEY);
    expect((await call("POST", "/api/model/gateway/providers", { name: "ds", preset: "deepseek", key: KEY })).status).toBe(409);
    expect((await call("POST", "/api/model/gateway/providers", { name: "x", preset: "deepseek" })).json.error).toContain("API key");
  });

  test("a provider that can draw offers its vendor's documented picture models; adding one makes it a picture model", async () => {
    const v = vendor();
    const { call } = await setup();
    await call("POST", "/api/model/gateway/providers", { name: "minimax", preset: "minimax", messages: v.url, key: KEY, models: ["MiniMax-M3"] });
    const before = ((await call("GET", "/api/model/gateway")).json as { providers: { imageOffer?: string[] }[] }).providers[0]!;
    // No openai base yet: it cannot draw, so nothing is offered.
    expect(before.imageOffer).toBeUndefined();
    await call("PUT", "/api/model/gateway/providers/minimax", { openai: `${v.url}/v1` });
    const based = (await call("GET", "/api/model/gateway")).json as { imageModels: string[]; providers: { imageOffer?: string[] }[] };
    expect(based.providers[0]!.imageOffer).toEqual(["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"]);
    expect(based.imageModels).toEqual([]);
    // What the Pictures group sends: the model added to the list, marked as a picture model.
    expect((await call("PUT", "/api/model/gateway/providers/minimax", { models: ["MiniMax-M3", "MiniMax-H3-Image"], kinds: { "MiniMax-H3-Image": "image" } })).status).toBe(200);
    const after = (await call("GET", "/api/model/gateway")).json as { imageModels: string[]; textModels: string[]; providers: { imageOffer?: string[] }[] };
    expect(after.imageModels).toEqual(["minimax/MiniMax-H3-Image"]);
    expect(after.textModels).toEqual(["minimax/MiniMax-M3"]);
    expect(after.providers[0]!.imageOffer).toEqual(["MiniMax-H3-Image-Highspeed"]);
    // There is no picture tier to set: a picture call names its model.
    expect((await call("PUT", "/api/model/gateway/tiers", { tiers: { image: "minimax/MiniMax-H3-Image" } })).json).toMatchObject({ ok: false, error: expect.stringContaining("image is not a tier any more") });
  });

  test("a key the environment sets is shown so and never overwritten; replacing a workspace key applies at once", async () => {
    const v = vendor();
    const { call, env } = await setup({ env: { SPACE_GATEWAY_KM_KEY: KEY } });
    expect((await call("POST", "/api/model/gateway/providers", { name: "km", preset: "kimi", messages: v.url, key: KEY2 })).status).toBe(409);
    await call("POST", "/api/model/gateway/providers", { name: "ds", preset: "deepseek", messages: v.url, key: KEY });
    // A provider naming the environment's variable.
    await call("POST", "/api/model/gateway/providers", { name: "km", preset: "kimi", messages: v.url, apiKeyEnv: "SPACE_GATEWAY_KM_KEY" });
    const shown = (await call("GET", "/api/model/gateway")).json;
    expect(shown.providers.find((p: { name: string }) => p.name === "km").key).toMatchObject({ state: "environment", last4: "abcd" });
    expect((await call("PUT", "/api/model/gateway/providers/km/key", { key: KEY2 })).status).toBe(409);
    expect(env.SPACE_GATEWAY_KM_KEY).toBe(KEY);
    const replaced = await call("PUT", "/api/model/gateway/providers/ds/key", { key: KEY2 });
    expect(replaced.json.key).toMatchObject({ state: "workspace", last4: "wxyz" });
    expect(replaced.text).not.toContain(KEY2);
    expect(env.SPACE_GATEWAY_DS_KEY).toBe(KEY2);
    expect(await Bun.file(join(home, ".env")).text()).not.toContain(KEY);
  });

  test("a key the provider refuses is not saved, and the one that worked stays; one that cannot be tried is saved", async () => {
    const v = vendor();
    const { call, env } = await setup();
    const typo = "sk-fake-typo-key-0000-oops";
    const added = await call("POST", "/api/model/gateway/providers", { name: "ds", preset: "deepseek", messages: v.url, key: typo, models: ["chat-a"] });
    expect(added.status).toBe(400);
    expect(added.json).toMatchObject({ ok: false, code: "key-refused", error: expect.stringContaining("HTTP 401") });
    expect(added.text).not.toContain(typo);
    expect(env.SPACE_GATEWAY_DS_KEY).toBeUndefined();
    expect(await Bun.file(join(home, "gateway.yaml")).exists()).toBe(false);

    expect((await call("POST", "/api/model/gateway/providers", { name: "ds", preset: "deepseek", messages: v.url, key: KEY, models: ["chat-a"] })).status).toBe(200);
    expect((await call("PUT", "/api/model/gateway/providers/ds/key", { key: typo })).json).toMatchObject({ ok: false, code: "key-refused" });
    expect(env.SPACE_GATEWAY_DS_KEY).toBe(KEY);
    // Nothing listens there: that says nothing of the key.
    expect((await call("POST", "/api/model/gateway/providers", { name: "away", messages: "http://127.0.0.1:1", key: typo, models: ["x"] })).status).toBe(200);
  });

  test("a key one address takes is saved, and the answer names the one that refuses it", async () => {
    const takes = vendor(), refuses = vendor({ revoked: new Set([KEY, KEY2]) });
    const { call, env, gateway } = await setup();
    const at = () => gateway.link.chatModels().find((m) => m.id === "two/chat-a")?.refused;
    const added = await call("POST", "/api/model/gateway/providers", { name: "two", messages: takes.url, openai: refuses.url, key: KEY, models: ["chat-a"] });
    expect(added.status).toBe(200);
    expect(added.json).toMatchObject({ ok: true, refusedAt: ["openai"] });
    expect(env.SPACE_GATEWAY_TWO_KEY).toBe(KEY);
    // Conversations use the Messages address, which takes it.
    expect(at()).toBeUndefined();
    expect((await call("GET", "/api/model/gateway")).json.providers[0].refusedAt).toEqual(["openai"]);

    const other = await call("POST", "/api/model/gateway/providers", { name: "turned", messages: refuses.url, openai: takes.url, key: KEY, models: ["chat-a"] });
    expect(other.json).toMatchObject({ ok: true, refusedAt: ["messages"] });
    expect((await call("PUT", "/api/model/gateway/providers/turned/key", { key: KEY2 })).json).toMatchObject({ ok: true, refusedAt: ["messages"], key: { last4: "wxyz" } });
    // Refused by one and nothing heard from the other: no address takes it.
    const alone = await call("POST", "/api/model/gateway/providers", { name: "alone", messages: refuses.url, openai: "http://127.0.0.1:1", key: KEY, models: ["chat-a"] });
    expect(alone.json).toMatchObject({ ok: false, code: "key-refused" });
    expect(env.SPACE_GATEWAY_ALONE_KEY).toBeUndefined();
  });

  test("a key kept from an earlier provider of the name survives an add that fails", async () => {
    const v = vendor();
    const { call, env } = await setup();
    const add = { name: "ds", messages: v.url, models: ["chat-a"], kinds: { "chat-a": "no-such-kind" } };
    env.SPACE_GATEWAY_DS_KEY = KEY2;
    await writeFile(join(home, ".env"), `SPACE_GATEWAY_DS_KEY=${KEY2}\n`);
    expect((await call("POST", "/api/model/gateway/providers", { ...add, key: KEY })).status).toBe(400);
    expect(env.SPACE_GATEWAY_DS_KEY).toBe(KEY2);
    expect(await Bun.file(join(home, ".env")).text()).toContain(KEY2);
  });

  test("an edit keeps a hand-written realtime socket and the entry's own comment lines", async () => {
    const v = vendor();
    const { call, env } = await setup();
    const head = "providers:\n  # my server\n  mine:\n";
    const live = "    # the socket Live Desk opens\n    realtime: wss://live.example.com/ws   # Gemini Live\n";
    await writeFile(join(home, "gateway.yaml"), `${head}    messages: ${v.url}\n${live}    # one per line\n    models:\n      - chat-a\n      # - chat-old\n      - chat-b\n    # another socket\ngroups:\n  # cheap first\n  fast: [mine/chat-a]\n  # going away\n  slow: [mine/chat-b]\n`);
    expect((await call("PUT", "/api/model/gateway/providers/mine", { models: ["chat-a", "chat-c", "chat-b"] })).status).toBe(200);
    expect((await call("PUT", "/api/model/gateway/groups", { groups: { fast: ["mine/chat-c"] } })).status).toBe(200);
    const yaml = await Bun.file(join(home, "gateway.yaml")).text();
    expect(yaml).toBe(`${head}    messages: ${v.url}\n${live}    # one per line\n    # - chat-old\n    models: [chat-a, chat-c, chat-b]\n    # another socket\ngroups:\n  # cheap first\n  fast: [mine/chat-c]\n`);
    expect(parseGatewayYaml(yaml, env).config.providers[0]!.realtime).toBe("wss://live.example.com/ws");
    // A preset's own socket is not written into the file.
    await writeFile(join(home, "gateway.yaml"), "providers:\n  gem:\n    preset: gemini\n    models: [gemini-4-live]\n");
    expect((await call("PUT", "/api/model/gateway/providers/gem", { disabled: true })).status).toBe(200);
    expect(await Bun.file(join(home, "gateway.yaml")).text()).not.toContain("realtime");
  });

  test("an edit keeps the API a provider's models are asked in", async () => {
    const { call, env } = await setup();
    for (const [name, models, textApi] of [["one", "[a]", "responses"], ["two", "[a, 'b:c']", "{ a: responses, b:c: chat }"]]) {
      await writeFile(join(home, "gateway.yaml"), `providers:\n  ${name}:\n    messages: https://x.example\n    openai: https://x.example/v1\n    models: ${models}\n    textApi: ${textApi}\n`);
      const before = parseGatewayYaml(await Bun.file(join(home, "gateway.yaml")).text(), env).config.providers[0]!.textApi;
      expect(before).toBeDefined();
      expect((await call("PUT", `/api/model/gateway/providers/${name}`, { disabled: true })).status).toBe(200);
      expect(parseGatewayYaml(await Bun.file(join(home, "gateway.yaml")).text(), env).config.providers[0]).toMatchObject({ disabled: true, textApi: before });
    }
  });

  test("edit, turn off, groups, tiers and remove: the hand-written comments stay; removing clears what named it and deletes only the page's key", async () => {
    const v = vendor();
    const { call, env, gateway } = await setup({ env: { MINE_KEY: KEY2 } });
    await writeFile(join(home, "gateway.yaml"), `# written by hand\nproviders:\n  mine:                 # my own server\n    messages: ${v.url}\n    apiKeyEnv: MINE_KEY\n    models: [chat-a]    # the one I use\n`);
    await writeFile(join(home, ".env"), "OTHER=1\n");
    await call("POST", "/api/model/gateway/providers", { name: "ds", preset: "deepseek", messages: v.url, key: KEY, models: ["chat-a", "chat-b"] });
    expect((await call("PUT", "/api/model/gateway/groups", { groups: { fast: ["ds/chat-a", "mine/chat-a"] } })).status).toBe(200);
    expect((await call("PUT", "/api/model/gateway/groups", { groups: { fast: ["nope/x"] } })).status).toBe(400);
    expect((await call("PUT", "/api/model/gateway/tiers", { tiers: { basic: "fast", advanced: "ds/chat-b", intermediate: "mine/chat-a" } })).status).toBe(200);
    expect(gateway.link.tiers()).toEqual({ basic: "fast", intermediate: "mine/chat-a", advanced: "ds/chat-b" });
    // Turn mine off: kept in the file, off in the gateway, comments still there.
    expect((await call("PUT", "/api/model/gateway/providers/mine", { disabled: true })).status).toBe(200);
    let yaml = await Bun.file(join(home, "gateway.yaml")).text();
    expect(yaml).toStartWith("# written by hand\n");
    expect(yaml).toContain("mine:   # my own server");
    expect(yaml).toContain("disabled: true");
    expect(parseGatewayYaml(yaml, env).config.off).toEqual({ mine: "turned off" });
    expect((await call("PUT", "/api/model/gateway/providers/mine", { disabled: false, models: ["chat-a", "chat-c"] })).status).toBe(200);
    yaml = await Bun.file(join(home, "gateway.yaml")).text();
    expect(yaml).not.toContain("disabled");
    // A group a tier uses cannot just go.
    expect((await call("PUT", "/api/model/gateway/groups", { groups: {} })).status).toBe(409);
    // Where ds is used, before removing it.
    const ds = (await call("GET", "/api/model/gateway")).json.providers.find((p: { name: string }) => p.name === "ds");
    expect(ds.usedBy).toEqual({ groups: ["fast"], tiers: ["advanced"], emptied: [] });
    const removed = await call("DELETE", "/api/model/gateway/providers/ds");
    expect(removed.json).toEqual({ ok: true, provider: "ds", cleared: { groups: ["fast"], emptied: [], tiers: ["advanced"] }, keyDeleted: true });
    yaml = await Bun.file(join(home, "gateway.yaml")).text();
    const after = parseGatewayYaml(yaml, env).config;
    expect(after.providers.map((p) => p.name)).toEqual(["mine"]);
    expect(after.groups).toEqual({ fast: ["mine/chat-a"] });
    expect(after.tiers).toEqual({ basic: "fast", intermediate: "mine/chat-a" });
    expect(await Bun.file(join(home, ".env")).text()).toBe("OTHER=1\n");
    expect(env.SPACE_GATEWAY_DS_KEY).toBeUndefined();
    // A hand-made key is kept unless asked.
    const kept = await call("DELETE", "/api/model/gateway/providers/mine");
    expect(kept.json.keyDeleted).toBe(false);
    expect(env.MINE_KEY).toBe(KEY2);
    expect(gateway.problem()).toBe("gateway.yaml has no provider yet");
  });

  test("a file the page cannot edit is shown read-only with the reason, and no write touches it", async () => {
    const { call } = await setup();
    const text = "providers: { a: { messages: 'http://127.0.0.1:9' } }\n";
    await writeFile(join(home, "gateway.yaml"), text);
    const shown = (await call("GET", "/api/model/gateway")).json;
    expect(shown.readOnly).toContain("on one line");
    expect(shown.text).toBe(text);
    expect((await call("POST", "/api/model/gateway/providers", { name: "b", messages: "http://127.0.0.1:9" })).status).toBe(409);
    expect((await call("PUT", "/api/model/gateway/tiers", { tiers: { basic: "a/x" } })).status).toBe(409);
    expect(await Bun.file(join(home, "gateway.yaml")).text()).toBe(text);
  });

  test("a file that does not parse is said so by the model list and the test, and a key that could not be put to use is taken back", async () => {
    const { call, env } = await setup();
    await writeFile(join(home, "gateway.yaml"), "providers: [\n");
    expect((await call("POST", "/api/model/gateway/models", { provider: "a" })).status).toBe(409);
    expect((await call("POST", "/api/model/gateway/providers/a/test", {})).status).toBe(409);
    // A provider named like a runtime is refused when the file is written, after the key was.
    await writeFile(join(home, "gateway.yaml"), "providers:\n  claude:\n    messages: http://127.0.0.1:9\n    models: [x]\n");
    expect((await call("PUT", "/api/model/gateway/providers/claude/key", { key: KEY })).status).toBe(400);
    expect(env.SPACE_GATEWAY_CLAUDE_KEY).toBeUndefined();
    expect(await Bun.file(join(home, ".env")).text().catch(() => "")).not.toContain(KEY);
  });

  test("the editor writes a provider as asked and refuses what it cannot write safely", () => {
    const created = setProviderText(undefined, "oa", { preset: "openai", apiKeyEnv: "K", models: ["gpt-image-1"] }, {});
    expect(parseGatewayYaml(created, {}).config.providers[0]).toMatchObject({ name: "oa", preset: "openai", openai: "https://api.openai.com/v1", apiKeyEnv: "K", models: ["gpt-image-1"] });
    expect(() => setProviderText(created, "nope", null, {})).toThrow(/has no provider nope/);
  });
});

describe("models and the test", () => {
  test("the vendor's list at the configured base; a vendor without one gets its documented ids; a failed list falls back, its error without the key", async () => {
    const v = vendor();
    const { call } = await setup();
    const listed = await call("POST", "/api/model/gateway/models", { preset: "deepseek", messages: `${v.url}/anthropic`, key: KEY });
    expect(listed.json).toMatchObject({ ok: true, source: "vendor", models: ["chat-a", "chat-b", "gpt-image-1"] });
    expect(v.seen.at(-1)).toMatchObject({ path: "/models", auth: `Bearer ${KEY}` });
    await call("POST", "/api/model/gateway/models", { preset: "minimax", messages: v.url, key: KEY });
    expect(v.seen.at(-1)).toMatchObject({ path: "/v1/models", xkey: KEY });
    const none = await call("POST", "/api/model/gateway/models", { preset: "zai", key: KEY });
    expect(none.json).toMatchObject({ source: "defaults", models: ["glm-5.4", "glm-5.3", "glm-5.3-flash"] });
    const bad = await call("POST", "/api/model/gateway/models", { preset: "kimi", messages: v.url, key: "sk-wrong-key-123456" });
    expect(bad.json).toMatchObject({ ok: true, source: "defaults", models: ["kimi-k3", "kimi-k3.1-pro"] });
    expect(bad.json.error).toContain("HTTP 401");
    expect(bad.text).not.toContain("sk-wrong-key-123456");
    // A saved provider: its own key from the environment.
    await call("POST", "/api/model/gateway/providers", { name: "c", openai: `${v.url}/v1`, key: KEY });
    expect((await call("POST", "/api/model/gateway/models", { provider: "c" })).json.models).toEqual(["chat-a", "chat-b", "gpt-image-1"]);
  });

  test("Test: one token on messages, the free list on openai, with latency; a refusal shows the vendor's error without the key", async () => {
    const revoked = new Set<string>();
    const v = vendor({ revoked });
    const { call, gateway } = await setup();
    await call("POST", "/api/model/gateway/providers", { name: "both", messages: v.url, openai: `${v.url}/v1`, key: KEY, models: ["chat-a"] });
    const seenBefore = v.seen.length;
    const ok = await call("POST", "/api/model/gateway/providers/both/test", {});
    expect(ok.json.results).toMatchObject([{ base: "messages", ok: true, detail: "chat-a" }, { base: "openai", ok: true, detail: "3 models" }]);
    for (const r of ok.json.results) expect(typeof r.ms).toBe("number");
    const calls = v.seen.slice(seenBefore);
    expect(calls.map((c) => c.path)).toEqual(["/v1/messages", "/v1/models"]);
    expect(calls[0]!.body).toEqual({ model: "chat-a", max_tokens: 1, messages: [{ role: "user", content: "Hi" }] });
    revoked.add(KEY);
    const refused = await call("POST", "/api/model/gateway/providers/both/test", {});
    expect(refused.json.results[0]).toMatchObject({ base: "messages", ok: false, status: 401 });
    expect(refused.json.results[0].error).toContain("Incorrect API key provided: [key]");
    expect(refused.text).not.toContain(KEY);
    // The refusal is kept: the page and the model choices say so until the key is taken.
    expect(gateway.view().providers[0]!.refused).toBeString();
    expect((await call("GET", "/api/model/gateway")).json.providers[0].refused).toBeString();
    revoked.delete(KEY);
    await call("POST", "/api/model/gateway/providers/both/test", {});
    expect(gateway.view().providers[0]!.refused).toBeUndefined();
  });
});

describe("a runtime through it", () => {
  test("the Messages API runtime is no longer offered; an old one with gateway: space still answers and is not listed", async () => {
    const v = vendor();
    const old = "# my runtimes\nruntimes:\n  claude:\n    kind: claude-code\n  gateway-api:\n    kind: anthropic-api\n    gateway: space\n";
    const { call, runtimes, added } = await setup({ runtimes: old });
    await call("POST", "/api/model/gateway/providers", { name: "ds", preset: "deepseek", messages: v.url, key: KEY, models: ["chat-a"] });
    await call("PUT", "/api/model/gateway/tiers", { tiers: { basic: "ds/chat-a" } });
    const r = await call("POST", "/api/model/gateway/runtimes", { kind: "anthropic-api" });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("no longer added here");
    expect(added).toEqual([]);
    expect(await Bun.file(join(home, "runtimes.yaml")).text()).toBe(old);
    // Deprecated, it loads and answers through the gateway's tiers as before.
    const target = runtimes.resolve("gateway-api/basic");
    expect(target.model).toBe("ds/chat-a");
    const out = await target.runtime.complete({ prompt: "hi", system: "", model: target.model, tag: "t", tools: [], timeoutMs: 10_000, maxTokens: 5 });
    expect(out).toMatchObject({ ok: true, text: "ok from chat-a", served: "ds/chat-a" });
    // The card lists only Claude Code through the gateway.
    expect((await call("GET", "/api/model/gateway")).json.runtimes).toEqual([]);
  });

  test("a provider named like a runtime is refused, from the page and in the file", async () => {
    const v = vendor();
    const { call } = await setup();
    const r = await call("POST", "/api/model/gateway/providers", { name: "claude", preset: "deepseek", messages: v.url, key: KEY, models: ["chat-a"] });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe(runtimeClash("claude"));
    expect(await Bun.file(join(home, "gateway.yaml")).exists()).toBe(false);
    expect(() => parseGatewayYaml(`providers:\n  claude: { messages: '${v.url}' }\n`, {}, { runtimes: ["claude", "codex"] })).toThrow(/provider claude is named like the runtime claude/);
    expect(parseGatewayYaml(`providers:\n  claude: { messages: '${v.url}' }\n`, {}).config.providers.map((p) => p.name)).toEqual(["claude"]);
  });

  test("Claude Code needs the CLI found here; the path never comes from the request; refused when the gateway cannot exist", async () => {
    const none = await setup();
    expect((await none.call("POST", "/api/model/gateway/runtimes", { kind: "claude-code", bin: "/tmp/evil" })).status).toBe(409);
    const found = await setup({ claude: "/opt/bin/claude" });
    const r = await found.call("POST", "/api/model/gateway/runtimes", { kind: "claude-code" });
    expect(r.json).toMatchObject({ ok: true, runtime: "gateway", applied: true });
    expect(await Bun.file(join(home, "runtimes.yaml")).text()).toContain('bin: ["/opt/bin/claude"]');
    const off = await setup({ unavailable: "ai-space listens on 10.0.0.2 only" });
    expect((await off.call("GET", "/api/model/gateway")).json.unavailable).toContain("10.0.0.2");
    expect((await off.call("POST", "/api/model/gateway/runtimes", { kind: "claude-code" })).status).toBe(409);
  });
});
