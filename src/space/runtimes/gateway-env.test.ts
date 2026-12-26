import { describe, expect, test } from "bun:test";
import { probeRuntime } from "../model/health.ts";
import { createClaudeCode } from "./claude-code.ts";
import { parseRuntimesYaml } from "./config.ts";
import { GATEWAY_CALLER_KEY, gatewayClaudeEnv, gatewayClaudeSettings, gatewayModels, validGatewayUrl } from "./gateway-env.ts";
import { RuntimeRegistry } from "./registry.ts";
import { fakeModelBin } from "./testing.ts";
import type { ClaudeCodeSpec, CompleteInput } from "./types.ts";

/** A gateway as a stand-in: its model list, or nothing answering. */
function gateway(models: string[] | "down" | "junk", seen: string[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push(`${String(url)} ${new Headers(init?.headers).get("authorization") ?? ""}`);
    if (models === "down") throw new TypeError("fetch failed");
    if (models === "junk") return new Response("<html>", { status: 200 });
    return Response.json({ object: "list", data: models.map((id) => ({ id, object: "model" })), has_more: false });
  }) as unknown as typeof fetch;
}

describe("a gateway's address and its models", () => {
  test("its model list, each id once, asked with ai-space's caller key", async () => {
    const seen: string[] = [];
    expect(await gatewayModels("http://127.0.0.1:4000", { fetch: gateway(["zhipu/glm-4.6", "group/cheap", "zhipu/glm-4.6", "-x"], seen) })).toEqual({ models: ["zhipu/glm-4.6", "group/cheap"] });
    expect(seen).toEqual([`http://127.0.0.1:4000/v1/models Bearer ${GATEWAY_CALLER_KEY}`]);
  });

  test("not answering, or answering something else, says so", async () => {
    expect(await gatewayModels("http://127.0.0.1:4000", { fetch: gateway("down") })).toEqual({ error: "nothing answers at http://127.0.0.1:4000" });
    expect(await gatewayModels("http://127.0.0.1:4000", { fetch: gateway("junk") })).toEqual({ error: "http://127.0.0.1:4000/v1/models is not a model list" });
  });

  test("an address is http(s), a host and no path", () => {
    expect(validGatewayUrl("http://127.0.0.1:4000")).toBe(true);
    expect(validGatewayUrl("https://gateway.example.com")).toBe(true);
    expect(validGatewayUrl("http://127.0.0.1:4000/v1/messages")).toBe(false);
    expect(validGatewayUrl("ftp://x")).toBe(false);
    expect(validGatewayUrl("http://u:p@127.0.0.1:4000")).toBe(false);
  });
});

describe("Claude Code through a gateway named by its address", () => {
  const yaml = (extra = "") => `runtimes:\n  claude:\n    kind: claude-code\n  glm:\n    kind: claude-code\n    gateway: http://127.0.0.1:4000/\n    models:\n      basic: zhipu/glm-4.5-air\n      intermediate: zhipu/glm-4.6\n${extra}`;

  test("runtimes.yaml: its pins may be the gateway's provider/model ids", () => {
    const { config } = parseRuntimesYaml(yaml(), {});
    expect(config.runtimes.find((r) => r.name === "glm")).toEqual({ name: "glm", kind: "claude-code", bin: [], chatArgs: [], gatewayUrl: "http://127.0.0.1:4000", models: { basic: "zhipu/glm-4.5-air", intermediate: "zhipu/glm-4.6" } });
    expect(() => parseRuntimesYaml("runtimes:\n  c:\n    kind: claude-code\n    models: { basic: zhipu/glm-4.6 }\n", {})).toThrow("basic must name a concrete model");
    expect(() => parseRuntimesYaml("runtimes:\n  c:\n    kind: claude-code\n    gateway: http://127.0.0.1:4000/v1/messages\n", {})).toThrow("gateway must be space or a gateway's address");
    expect(() => parseRuntimesYaml("runtimes:\n  c:\n    kind: claude-code\n    ssh: box\n    gateway: http://127.0.0.1:4000\n", {})).toThrow("drop ssh");
  });

  test("a pinned tier is the gateway's id, an unpinned one Claude Code's own; it never runs on another machine", () => {
    const { config } = parseRuntimesYaml(yaml("machines:\n  bare: { ssh: bare-alias }\n"), {});
    const reg = new RuntimeRegistry(config);
    expect(reg.resolve("glm/basic").model).toBe("zhipu/glm-4.5-air");
    expect(reg.resolve("glm/moonshot/kimi-k2.5").model).toBe("moonshot/kimi-k2.5");
    expect(reg.resolve("glm/junior").model).toBe("sonnet");
    expect(reg.tierOptions().filter((o) => o.runtime === "glm").map((o) => o.value)).toEqual(["glm/basic", "glm/junior", "glm/intermediate", "glm/advanced"]);
    expect(() => reg.resolve("bare:glm/basic")).toThrow("cannot run on another machine");
    expect(reg.machineTierOptions().some((o) => o.runtime === "glm")).toBe(false);
    expect(reg.machineTierOptions().some((o) => o.runtime === "claude")).toBe(true);
    expect(() => parseRuntimesYaml(yaml("machines:\n  bare: { ssh: bare-alias }\nfallback:\n  claude/basic: [bare:glm/basic]\n"), {})).toThrow("cannot run on another");
  });

  test("the process gets the gateway, the caller key and the pinned models, never the Anthropic key", async () => {
    const env = gatewayClaudeEnv("http://127.0.0.1:4000", GATEWAY_CALLER_KEY, { basic: "zhipu/glm-4.5-air", intermediate: "zhipu/glm-4.6" }, { PATH: "/bin", ANTHROPIC_API_KEY: "sk-real" });
    expect(env).toEqual({
      PATH: "/bin",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:4000",
      ANTHROPIC_AUTH_TOKEN: GATEWAY_CALLER_KEY,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "zhipu/glm-4.5-air",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "zhipu/glm-4.6",
      ANTHROPIC_SMALL_FAST_MODEL: "zhipu/glm-4.5-air",
    });

    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-real";
    try {
      const adapter = createClaudeCode({ name: "glm", kind: "claude-code", bin: fakeModelBin(), chatArgs: [], gatewayUrl: "http://127.0.0.1:4000", models: { basic: "zhipu/glm-4.5-air", intermediate: "zhipu/glm-4.6" } });
      const input: CompleteInput = { prompt: "hi", system: "", model: "zhipu/glm-4.6", tag: "other", tools: [], timeoutMs: 30_000, maxTokens: 0 };
      const r = await adapter.complete!(input);
      if (!r.ok) throw new Error(r.error);
      expect(r.text).toContain("--model zhipu/glm-4.6");
      expect(r.text).toContain(`[gateway: http://127.0.0.1:4000 token=${GATEWAY_CALLER_KEY} haiku=zhipu/glm-4.5-air opus=zhipu/glm-4.6 apikey=unset]`);
      // The pins also go as --settings, which outranks the user's ~/.claude/settings.json env.
      expect(r.text).toContain(`--settings ${gatewayClaudeSettings("http://127.0.0.1:4000", GATEWAY_CALLER_KEY, { basic: "zhipu/glm-4.5-air", intermediate: "zhipu/glm-4.6" })}`);

      // Agent runs and chat turns get the same environment.
      const run = await adapter.runAgent!({ cwd: process.cwd(), prompt: "task", model: "zhipu/glm-4.6", env: { ...process.env } } as never);
      expect(run.text).toContain("[gateway: http://127.0.0.1:4000");
      const plain = await createClaudeCode({ name: "claude", kind: "claude-code", bin: fakeModelBin(), chatArgs: [] }).complete!(input);
      if (!plain.ok) throw new Error(plain.error);
      expect(plain.text).not.toContain("[gateway:");
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
    }
  });

  test("--settings carries the gateway and the pinned tiers only", () => {
    expect(JSON.parse(gatewayClaudeSettings("http://127.0.0.1:4000", GATEWAY_CALLER_KEY, { junior: "group/fast" }))).toEqual({
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:4000", ANTHROPIC_AUTH_TOKEN: GATEWAY_CALLER_KEY, ANTHROPIC_DEFAULT_SONNET_MODEL: "group/fast" },
    });
  });

  test("its status cell: signed in while the gateway answers with models, the CLI's own login not asked", async () => {
    const spec: ClaudeCodeSpec = { name: "glm", kind: "claude-code", bin: [process.execPath], chatArgs: [], gatewayUrl: "http://127.0.0.1:4000" };
    const spawned: string[][] = [];
    const spawn = (async (cmd: string[]) => (spawned.push(cmd), { code: 0, stdout: "1.3.0\n", stderr: "", timedOut: false, aborted: false })) as never;
    const up = await probeRuntime(spawn, { PATH: "/usr/bin:/bin" }, "/h", gateway(["zhipu/glm-4.6"]))({ machine: "", spec });
    expect(up).toMatchObject({ installed: true, signedIn: true });
    expect(spawned.some((c) => c.includes("auth"))).toBe(false);
    const empty = await probeRuntime(spawn, { PATH: "/usr/bin:/bin" }, "/h", gateway([]))({ machine: "", spec });
    expect(empty).toMatchObject({ installed: true, signedIn: false, detail: "the model gateway at http://127.0.0.1:4000 offers no model yet" });
    const down = await probeRuntime(spawn, { PATH: "/usr/bin:/bin" }, "/h", gateway("down"))({ machine: "", spec });
    expect(down).toMatchObject({ installed: true, signedIn: false, detail: "model gateway: nothing answers at http://127.0.0.1:4000" });
  });
});
