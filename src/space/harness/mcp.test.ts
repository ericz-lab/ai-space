import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectMcp, loadMcpConfigs, type McpConfig, type McpOptions, type McpServers, toolName } from "./mcp.ts";
import { loadSettings } from "./settings.ts";
import { type FakeOptions, fakeMcp, PNG, tool } from "./testing-mcp.ts";
import type { ToolContext } from "./types.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-mcp-")));
const open: McpServers[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
  for (const stop of stops.splice(0)) stop();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const stdio = (...args: string[]): McpConfig => ({ type: "stdio", command: process.execPath, args: [join(import.meta.dir, "testing-mcp.ts"), ...args], env: { OWN: "yes" } });
const connect = async (configs: Record<string, McpConfig>, more: Partial<McpOptions> = {}) => {
  const servers = connectMcp(configs, { cwd: base, env: { PATH: process.env.PATH, ANTHROPIC_AUTH_TOKEN: "k" }, startMs: 4000, ...more });
  open.push(servers);
  await servers.ready;
  return servers;
};
const call = (servers: McpServers, name: string, input: unknown = {}, signal = new AbortController().signal) => {
  const tool = servers.tools.find((t) => t.name === name)!;
  const parsed = tool.parse(input);
  if (!parsed.ok) throw new Error(parsed.error);
  return tool.run(parsed.input, { signal, home: base, sessionId: "s", toolUseId: "t" } as ToolContext);
};

/** The fake server over HTTP: answers as JSON or as an event stream, with a session it may forget. */
function web(kind: "json" | "sse", o: FakeOptions & { port?: number; /** To a session it does not know. */ unknown?: () => Response; /** Answers in its place. */ before?: (method: string, req: Request, id?: number) => Response | Promise<Response> | undefined } = {}) {
  const fake = fakeMcp(o);
  const seen: { method: string; session: string | null; auth: string | null }[] = [];
  const state = { session: "s1", deleted: 0 };
  let push: ((m: object) => void) | undefined;
  const server = Bun.serve({
    port: o.port ?? 0,
    idleTimeout: 0,
    async fetch(req) {
      const session = req.headers.get("mcp-session-id");
      seen.push({ method: req.method, session, auth: req.headers.get("authorization") });
      if (req.method === "DELETE") return state.deleted++, new Response();
      if (req.method === "GET") {
        if (kind === "json") return new Response(null, { status: 405 });
        return new Response(new ReadableStream({ start: (c) => void ((push = (m) => c.enqueue(`event: message\ndata: ${JSON.stringify(m)}\n\n`)), c.enqueue(": hello\n\n")) }), { headers: { "content-type": "text/event-stream" } });
      }
      const m = (await req.json()) as { id?: number; method: string };
      const instead = o.before?.(m.method, req, m.id);
      if (instead) return instead;
      if (m.method !== "initialize" && session !== state.session) return o.unknown?.() ?? new Response("unknown session", { status: 404 });
      const said: object[] = [];
      fake.take(m, (x) => said.push(x));
      const own = said.filter((x) => "id" in x);
      for (const x of said) if (!("id" in x)) push?.(x);
      if (m.id === undefined) return new Response(null, { status: 202 });
      const headers = { "mcp-session-id": state.session };
      return kind === "json" ? Response.json(own[0] ?? {}, { headers }) : new Response(own.map((x) => `data: ${JSON.stringify(x)}\n\n`).join(""), { headers: { ...headers, "content-type": "text/event-stream" } });
    },
  });
  stops.push(() => void server.stop(true));
  return { config: { type: "http", url: `${server.url}mcp`, headers: { Authorization: "Bearer x" } } satisfies McpConfig, seen, state };
}

describe("over stdio", () => {
  test("lists every page of tools and calls them", async () => {
    const s = await connect({ "my server": stdio() });
    expect(s.servers).toMatchObject([{ name: "my server", status: "connected", instructions: "Say please." }]);
    expect(s.tools.map((t) => t.name)).toEqual(["echo", "grow", "fail", "slow", "die", "big", "picture", "env", "need"].map((n) => `mcp__my_server__${n}`));
    const echo = s.tools[0]!;
    expect(echo.access({}, {} as ToolContext)).toEqual({ kind: "mcp", server: "my server", readOnly: true });
    expect(await call(s, "mcp__my_server__echo", { n: "5", list: "[1]", text: "5" })).toEqual({ content: '{"n":5,"list":[1],"text":"5"}' });
    expect(await call(s, "mcp__my_server__fail")).toEqual({ content: "it went wrong", isError: true });
    expect(s.tools.find((t) => t.name.endsWith("need"))!.parse({})).toEqual({ ok: false, error: "a is missing" });
    expect(JSON.parse(String((await call(s, "mcp__my_server__env")).content))).toEqual({ cwd: base, key: null, own: "yes", cancelled: [] });
    expect((await call(s, "mcp__my_server__picture")).content).toEqual([{ type: "text", text: "[audio: audio/wav that cannot be shown here]\ninside" }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]);
  });

  test("keeps a long answer in a file", async () => {
    const { content } = await call(await connect({ s: stdio() }), "mcp__s__big");
    expect(String(content).length).toBeLessThan(31_000);
    expect(readFileSync(/is in (\S+):/.exec(String(content))![1]!, "utf8")).toHaveLength(100_008);
  });

  test("takes the tools anew when the server says they changed", async () => {
    let changes = 0;
    const s = await connect({ s: stdio() }, { onChange: () => changes++ });
    const before = changes;
    await call(s, "mcp__s__grow");
    for (let i = 0; i < 100 && changes === before; i++) await Bun.sleep(10);
    expect(s.tools.map((t) => t.name)).toContain("mcp__s__late");
  });

  test("a call without an answer ends in time or when the person stops it, and the server is told", async () => {
    const s = await connect({ s: { ...stdio(), timeout: 80 } });
    expect(await call(s, "mcp__s__slow")).toEqual({ isError: true, content: "slow of the MCP server s failed: no answer to tools/call within 0.1 seconds" });
    expect((await call(s, "mcp__s__slow", {}, AbortSignal.timeout(20))).isError).toBe(true);
    expect(JSON.parse(String((await call(s, "mcp__s__env")).content)).cancelled).toHaveLength(2);
  });

  test("a server that dies is an error with its last words, and the next call starts it again", async () => {
    const s = await connect({ s: stdio() });
    const died = await call(s, "mcp__s__die");
    expect(died.isError).toBe(true);
    expect(died.content).toContain("exit code 3");
    expect(died.content).toContain("Segmentation something");
    expect(s.servers[0]!.status).toBe("failed");
    expect(await call(s, "mcp__s__echo", { n: 1 })).toEqual({ content: '{"n":1}' });
    expect(s.servers[0]!.status).toBe("connected");
  });

  test("servers that cannot start say why and do not hold up the others", async () => {
    const s = await connect({ dead: stdio("die"), none: { type: "stdio", command: "/no/such/program", args: [], env: {} }, mute: stdio("mute"), ok: stdio() }, { startMs: 1500 });
    const error = Object.fromEntries(s.servers.map((v) => [v.name, v.error]));
    expect(error.dead).toContain("no licence found");
    expect(error.none).toContain("could not be started");
    expect(error.mute).toContain("no answer to initialize");
    expect(error.ok).toBeUndefined();
    expect(s.tools.length).toBe(9);
  });

  test("closing ends the program", async () => {
    const s = await connect({ s: stdio() });
    await s.close();
    expect((await call(s, "mcp__s__echo")).content).toContain("not available");
  });
});

test.skipIf(process.platform === "win32")("what a server started ends with it, whether it died or was closed", async () => {
  const s = await connect({ dies: stdio("helpers"), closes: stdio("helpers") });
  const helpers = await Promise.all(["dies", "closes"].map(async (n) => Number(await said(s, `mcp__${n}__helper`))));
  const run = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  expect(helpers.map(run)).toEqual([true, true]);
  expect(await said(s, "mcp__dies__die")).toContain("exit code 3");
  await s.close();
  for (let i = 0; i < 100 && helpers.some(run); i++) await Bun.sleep(10);
  expect(helpers.map(run)).toEqual([false, false]);
});

describe("over HTTP", () => {
  for (const kind of ["json", "sse"] as const) {
    test(`answers as ${kind}, with the session and the headers of its entry`, async () => {
      const { config, seen, state } = web(kind);
      const s = await connect({ s: config });
      expect(s.tools.length).toBe(9);
      expect(await call(s, "mcp__s__echo", { n: 1 })).toEqual({ content: '{"n":1}' });
      expect(seen[0]).toEqual({ method: "POST", session: null, auth: "Bearer x" });
      expect(seen.at(-1)).toEqual({ method: "POST", session: "s1", auth: "Bearer x" });
      expect((await call(s, "mcp__s__slow")).content).toContain("without a result");
      await s.close();
      expect(state.deleted).toBe(1);
    });
  }
  test("hears of changed tools on the server's own stream", async () => {
    const s = await connect({ s: web("sse").config });
    await Bun.sleep(50);
    await call(s, "mcp__s__grow");
    for (let i = 0; i < 100 && s.tools.length === 9; i++) await Bun.sleep(10);
    expect(s.tools.length).toBe(10);
  });
  test("speaks the version the server agreed to, and names none when it named none", async () => {
    for (const version of ["2025-03-26", ""]) {
      const sent: (string | null)[] = [];
      const before = (method: string, req: Request) => {
        const v = req.headers.get("mcp-protocol-version");
        if (method !== "initialize") sent.push(v);
        return v && v !== version ? new Response(`Unsupported protocol version: ${v}`, { status: 400 }) : undefined;
      };
      const s = await connect({ s: web("json", { version, before }).config });
      expect(s.servers[0]).toMatchObject({ status: "connected" });
      expect(new Set(sent)).toEqual(new Set([version || null]));
    }
  });
  test("opens another session when the server forgot this one, and the call goes on in it", async () => {
    // As the specification has it, and as the TypeScript SDK's own example answers.
    for (const unknown of [() => new Response("unknown session", { status: 404 }), () => Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: No valid session ID provided" }, id: null }, { status: 400 })]) {
      const { config, state, seen } = web("json", { unknown });
      const s = await connect({ s: config });
      state.session = "s2";
      // Side by side: each hears of it for itself, and none is lost.
      expect(await Promise.all([1, 2, 3].map((n) => said(s, "mcp__s__echo", { n })))).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
      expect(s.servers[0]!.status).toBe("connected");
      expect(seen.filter((x) => x.method === "POST" && x.session === null)).toHaveLength(2);
    }
  });
  test("opens another session also when the notice of a stopped call finds out", async () => {
    let told = 0;
    const before = (method: string) => (method === "tools/call" && !told ? new Promise<Response>(() => {}) : method === "notifications/cancelled" ? void told++ : undefined);
    const { config, state } = web("json", { before });
    const s = await connect({ s: config });
    const stop = new AbortController();
    const slow = call(s, "mcp__s__slow", {}, stop.signal);
    await Bun.sleep(20);
    state.session = "s2";
    stop.abort();
    expect((await slow).content).toContain("the person stopped it");
    for (let i = 0; i < 100 && s.servers[0]!.status === "connected"; i++) await Bun.sleep(5);
    expect([told, s.servers[0]!.status]).toEqual([1, "failed"]);
    expect(await said(s, "mcp__s__echo", { n: 1 })).toBe('{"n":1}');
    expect(s.servers[0]!.status).toBe("connected");
  });
  for (const [then, reopens] of [["another is open", true], ["no other could be opened", false]] as const) {
    test(`the answer of a call in the old session counts when ${then}`, async () => {
      const done = Promise.withResolvers<void>();
      let calls = 0, opened = 0;
      const before = (method: string, _: Request, id?: number) => {
        if (method === "initialize" && opened++ && !reopens) return new Response("starting", { status: 503 });
        if (method === "tools/call" && !calls++) return done.promise.then(() => Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "slow is done" }] } }));
      };
      const { config, state } = web("json", { before });
      const s = await connect({ s: config });
      const slow = said(s, "mcp__s__slow");
      await Bun.sleep(20);
      state.session = "s2";
      expect(await said(s, "mcp__s__echo", { n: 1 })).toContain(reopens ? '{"n":1}' : "HTTP 503: starting");
      done.resolve();
      expect(await slow).toBe("slow is done");
      expect(calls).toBe(reopens ? 3 : 2);
    });
  }
  test("a server that never knows its session is asked twice, not for ever", async () => {
    let calls = 0;
    const before = (method: string) => (method === "tools/call" ? (calls++, new Response("Session not found", { status: 404 })) : undefined);
    const s = await connect({ s: web("json", { before }).config });
    expect(await said(s, "mcp__s__echo")).toContain("Session not found");
    expect(calls).toBe(2);
  });
  test("another refusal stays the answer of its call", async () => {
    let calls = 0;
    const before = (method: string) => (method === "tools/call" ? (calls++, new Response("n is too large", { status: 400 })) : undefined);
    const s = await connect({ s: web("json", { before }).config });
    expect(await said(s, "mcp__s__echo")).toBe("echo of the MCP server s failed: it answered HTTP 400: n is too large");
    expect(calls).toBe(1);
  });
  test("a server that comes up later is found without a call, one that never does is left at last", async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    const failed: string[] = [];
    const s = await connect({ late: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: {} } }, { retryMs: Array(200).fill(10), onFail: (name, why) => failed.push(`${name}: ${why}`) });
    expect(s.tools).toEqual([]);
    web("json", { port });
    for (let i = 0; i < 200 && !s.tools.length; i++) await Bun.sleep(10);
    expect(s.servers[0]).toMatchObject({ status: "connected" });
    expect(s.tools).toHaveLength(9);
    expect(failed).toEqual([expect.stringContaining("late: ")]);

    let asked = 0;
    const never = web("json", { before: () => (asked++, new Response("no", { status: 500 })) });
    const n = await connect({ never: never.config }, { retryMs: [1, 1] });
    for (let i = 0; i < 100 && asked < 3; i++) await Bun.sleep(5);
    await Bun.sleep(30);
    expect([asked, n.servers[0]!.status]).toEqual([3, "failed"]);
    const closed = await connect({ never: never.config }, { retryMs: [20] });
    await closed.close();
    await Bun.sleep(40);
    expect(asked).toBe(4);
  });
  test("a refused access and a dead address are errors", async () => {
    const no = Bun.serve({ port: 0, fetch: () => new Response("who?", { status: 401 }) });
    stops.push(() => void no.stop(true));
    const s = await connect({ a: { type: "http", url: String(no.url), headers: {} }, b: { type: "http", url: "http://127.0.0.1:1/", headers: {} } });
    expect(s.servers.map((v) => v.status)).toEqual(["failed", "failed"]);
    expect(s.servers[0]!.error).toContain("HTTP 401");
    expect(s.servers[1]!.error).toContain("cannot be reached");
  });
});

const names = (s: McpServers) => s.tools.map((t) => t.name);
const said = async (s: McpServers, name: string, input?: unknown) => (await call(s, name, input)).content;

describe("two tools of one name", () => {
  const saying = (word: string, ...tools: string[]) => web("json", { tools: tools.map((t) => tool(t)), call: (name) => ({ content: [{ type: "text", text: `${word} ${name}` }] }) }).config;

  test("of two servers: each has its own, whichever connects first, and calls reach the right one", async () => {
    const a = saying("weather", "search", "rain"), b = saying("calendar", "search", "day");
    const one = await connect({ 天气: a, 日历: b });
    expect(new Set(names(one)).size).toBe(4);
    const [weather, rain, calendar, day] = names(one);
    expect([rain, day]).toEqual(["mcp______rain", "mcp______day"]);
    expect([await said(one, weather!), await said(one, calendar!)]).toEqual(["weather search", "calendar search"]);
    expect(one.servers.flatMap((v) => v.tools)).toEqual(names(one));
    expect(names(await connect({ 日历: b, 天气: a })).sort()).toEqual(names(one).sort());
    for (const name of names(one)) expect(name).toMatch(/^[\w-]{1,64}$/);
  });

  test("the one whose own name it is keeps it", async () => {
    const s = await connect({ "my.db": saying("other", "search"), my_db: saying("own", "search") });
    expect(await said(s, "mcp__my_db__search")).toBe("own search");
    expect(names(s)[0]).toMatch(/^mcp__my_db__search_[0-9a-f]{8}$/);
    // Both read "a", "b", "c": nobody's, then.
    const both = await connect({ a: saying("a", "b__c"), a__b: saying("a__b", "c") });
    expect(names(both).map((n) => n.slice(0, -8))).toEqual(["mcp__a__b__c_", "mcp__a__b__c_"]);
  });

  test("of one server: all are listed", async () => {
    const s = await connect({ s: saying("s", "查询天气", "查询日历", "get.user", "get_user", "get_user") });
    expect(new Set(names(s)).size).toBe(4);
    expect(await said(s, "mcp__s__get_user")).toBe("s get_user");
    expect(await Promise.all(names(s).map((n) => said(s, n)))).toEqual(["s 查询天气", "s 查询日历", "s get.user", "s get_user"]);
    const long = "很长的工具名称".repeat(10);
    expect(new Set(names(await connect({ s: saying("s", `${long}甲`, `${long}乙`) }))).size).toBe(2);
  });
});

test("what vendors refuse at the top of a schema is said in the description", async () => {
  const either = [{ required: ["id"] }, { required: ["name"] }];
  const inputSchema = { type: "object", properties: { id: { type: "string" }, name: { anyOf: [{ type: "string" }, { type: "null" }] } }, $defs: { A: { type: "string" } }, anyOf: either, not: { required: ["x"] } };
  const s = await connect({ s: web("json", { tools: [tool("get", {}, { inputSchema }), tool("plain")], call: () => ({ content: [] }) }).config });
  const [get, plain] = s.tools;
  const { anyOf: _, not: __, ...kept } = inputSchema;
  expect(get!.schema as object).toEqual({ ...kept, required: [] });
  expect(get!.description).toBe(`Does get\nThe input must also fit this JSON schema: ${JSON.stringify({ anyOf: either, not: { required: ["x"] } })}`);
  expect(plain!.description).toBe("Does plain");
});

test("a value sent as text becomes what the parameter takes, unless it takes text", async () => {
  const R = { type: "object" };
  const properties = {
    limit: { anyOf: [{ type: "integer" }, { type: "null" }] },
    ids: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
    n: { type: ["number", "null"] },
    on: { type: "boolean" },
    r: { $ref: "#/$defs/R" },
    maybe: { oneOf: [{ $ref: "#/$defs/R" }, { type: "null" }] },
    one: { allOf: [{ $ref: "#/$defs/R" }] },
    none: { type: ["number", "null"] },
    text: { type: ["string", "integer"] },
    word: { anyOf: [{ type: "integer" }, { enum: ["all"] }] },
    any: {},
    lost: { $ref: "#/$defs/Gone" },
    bad: { type: "integer" },
  };
  const s = await connect({ s: web("json", { tools: [tool("q", {}, { inputSchema: { type: "object", properties, $defs: { R } } })], call: (_, input) => ({ content: [{ type: "text", text: JSON.stringify(input) }] }) }).config });
  const input = { limit: "5", ids: '["a"]', n: "5", on: "true", r: '{"a":1}', maybe: '{"a":1}', one: '{"a":1}', none: "null", text: "5", word: "5", any: "5", lost: "5", bad: "five" };
  expect(JSON.parse(String(await said(s, "mcp__s__q", input)))).toEqual({ ...input, limit: 5, ids: ["a"], n: 5, on: true, r: { a: 1 }, maybe: { a: 1 }, one: { a: 1 }, none: null });
});

test("a picture has the type of its bytes, and what is none or too large is said", async () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]).toString("base64");
  const large = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3_800_000)]).toString("base64");
  const image = (data: string, mimeType?: string) => ({ type: "image", data, mimeType });
  const content = [image(jpeg, "image/png"), image(jpeg, "image/jpg"), image(jpeg), image(`data:image/png;base64,${jpeg}`), image(`${jpeg.slice(0, 8)}\n${jpeg.slice(8)}`), image(large, "image/jpeg"), image("aGk=", "image/png"), image("<svg/>", "image/svg+xml")];
  const s = await connect({ s: web("json", { tools: [tool("shot")], call: () => ({ content }) }).config });
  const good = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpeg } };
  expect(await said(s, "mcp__s__shot")).toEqual([
    { type: "text", text: "[image: 3.8 MB, and at most 3.75 MB can be shown; ask for a smaller one]\n[image: image/png that cannot be shown here]\n[image: image/svg+xml that cannot be shown here]" },
    ...Array(5).fill(good),
  ] as never);
});

test("names fit the model's API", () => {
  expect(toolName("a.b c", "d/e")).toBe("mcp__a_b_c__d_e");
  const long = toolName("server", "x".repeat(80));
  expect(long).toHaveLength(64);
  expect(long).not.toBe(toolName("server", "x".repeat(81)));
});

test("servers come from the person, from a trusted project and from the command line", async () => {
  const home = join(base, "home"), cwd = join(base, "project");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  await Bun.write(join(home, "settings.json"), JSON.stringify({ mcpServers: { mine: { command: "a", args: ["${X}", "${Y:-y}"] }, sse: { type: "sse", url: "http://a" }, unset: { command: "${NO_SUCH}" } } }));
  await Bun.write(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { theirs: { type: "http", url: "http://b", headers: { K: "${X}" } }, off: { command: "c", disabled: true } } }));
  const env = { HOME: base, X: "x" };
  const load = async (more: object = {}, flag?: string) => loadMcpConfigs({ home, cwd, env, settings: await loadSettings({ home, cwd, env, flag }), ...more });
  const mine = { type: "stdio", command: "a", args: ["x", "y"], env: {} };
  const first = await load();
  expect(first.configs).toEqual({ mine } as never);
  expect(first.notes.join("\n")).toMatch(/not trusted[\s\S]*trustedDirectories[\s\S]*"sse" is not supported[\s\S]*NO_SUCH is not set/);
  expect((await load({}, JSON.stringify({ trustedDirectories: [cwd] }))).configs).toEqual({ mine, theirs: { type: "http", url: "http://b", headers: { K: "x" } } } as never);
  expect(Object.keys((await load({ strict: true, files: ['{"mcpServers":{"f":{"command":"d"}}}'] })).configs)).toEqual(["f"]);
  expect(load({ files: ["nope.json"] })).rejects.toThrow("no file");
});
