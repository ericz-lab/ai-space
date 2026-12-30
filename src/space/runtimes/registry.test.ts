import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIMES_FILE, loadRuntimes, parseRuntimesYaml, runtimesFromEnv } from "./config.ts";
import { RuntimeRegistry, claudeOnly } from "./registry.ts";

describe("runtimesFromEnv", () => {
  test("no variables: one local claude runtime, the default", () => {
    expect(runtimesFromEnv({})).toEqual({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: [], chatArgs: [] }] });
  });

  test("the model and chat variables describe that one runtime; a key adds the API as the default for answers", () => {
    expect(runtimesFromEnv({ SPACE_MODEL_SSH_HOST: " box ", SPACE_MODEL_BIN: "bun fake.ts", SPACE_CHAT_ARGS: "--a --b" })).toEqual({
      default: "claude",
      runtimes: [{ name: "claude", kind: "claude-code", bin: ["bun", "fake.ts"], sshHost: "box", chatArgs: ["--a", "--b"] }],
    });
    // The chat command stands in for the CLI when the model one is not set (one login, one binary).
    expect(runtimesFromEnv({ SPACE_CHAT_BIN: "/opt/claude" }).runtimes[0]).toMatchObject({ bin: ["/opt/claude"] });
    const withKey = runtimesFromEnv({ SPACE_MODEL_API_KEY: "sk" });
    expect(withKey.default).toBe("api");
    expect(withKey.runtimes.map((r) => r.name)).toEqual(["claude", "api"]);
  });
});

describe("parseRuntimesYaml", () => {
  test("reads runtimes with their options; keys come from the environment", () => {
    const { config, warnings } = parseRuntimesYaml(
      `default: claude
runtimes:
  claude: { kind: claude-code, ssh: box, bin: /usr/local/bin/claude, chatArgs: [--x] }
  api: { kind: anthropic-api, apiKeyEnv: MY_KEY, url: https://proxy.example/v1/messages }
`,
      { MY_KEY: "sk-1" },
    );
    // A runtime's own ssh still works and points at machines: (docs/model-machines.md).
    expect(warnings).toEqual(["runtime claude: ssh is deprecated; name the machine under machines: and call it as <machine>:claude/<model> (docs/model-machines.md)"]);
    expect(config).toEqual({
      default: "claude",
      runtimes: [
        { name: "claude", kind: "claude-code", bin: ["/usr/local/bin/claude"], sshHost: "box", chatArgs: ["--x"] },
        { name: "api", kind: "anthropic-api", apiKey: "sk-1", apiUrl: "https://proxy.example/v1/messages" },
      ],
    });
  });

  test("a runtime whose key is missing is skipped with a warning; no default unless one is named", () => {
    const { config, warnings } = parseRuntimesYaml("runtimes:\n  claude: { kind: claude-code }\n  api: { kind: anthropic-api }\n", {});
    expect(config.default).toBeUndefined();
    expect(config.runtimes.map((r) => r.name)).toEqual(["claude"]);
    expect(warnings).toEqual(["runtime api skipped: ANTHROPIC_API_KEY is not set"]);
  });

  test("rejects malformed files with the reason", () => {
    expect(() => parseRuntimesYaml("- a", {})).toThrow(/must be a mapping/);
    expect(() => parseRuntimesYaml("runtimes: {}", {})).toThrow(/non-empty/);
    expect(() => parseRuntimesYaml("runtimes:\n  Bad: { kind: claude-code }", {})).toThrow(/invalid runtime name/);
    expect(() => parseRuntimesYaml("runtimes:\n  x: { kind: gpt }", {})).toThrow(/kind must be one of/);
    expect(() => parseRuntimesYaml("runtimes:\n  x: { kind: claude-code, foo: 1 }", {})).toThrow(/unknown key "foo"/);
    expect(() => parseRuntimesYaml("runtimes:\n  x: { kind: claude-code, ssh: 'a b' }", {})).toThrow(/not a host name/);
    // A leading "-" would be read by ssh as an option.
    for (const kind of ["claude-code", "deepseek-harness", "codex-cli"]) expect(() => parseRuntimesYaml(`runtimes:\n  x: { kind: ${kind}, ssh: '-oProxyCommand=x' }`, {})).toThrow(/not a host name/);
    expect(() => parseRuntimesYaml("default: nope\nruntimes:\n  x: { kind: claude-code }", {})).toThrow(/default must name/);
    expect(() => parseRuntimesYaml("runtimes:\n  api: { kind: anthropic-api }", {})).toThrow(/no usable runtime/);
    expect(() => parseRuntimesYaml("runtimes: [", {})).toThrow(/invalid YAML/);
    expect(() => parseRuntimesYaml("runtimes:\n  d: { kind: deepseek-harness, profile: 'Bad Profile' }", {})).toThrow(/profile must be/);
  });

  test("a deepseek-harness runtime takes its command, home, profile and ssh host", () => {
    const { config } = parseRuntimesYaml("runtimes:\n  claude: { kind: claude-code }\n  dsh: { kind: deepseek-harness, ssh: box, bin: /opt/dsh, home: /home/me/.dsh }\n", {});
    expect(config.runtimes[1]).toEqual({ name: "dsh", kind: "deepseek-harness", bin: ["/opt/dsh"], profile: "headless", liveProfile: "acp", provider: "deepseek-official", home: "/home/me/.dsh", sshHost: "box" });
    expect(parseRuntimesYaml("runtimes:\n  dsh: { kind: deepseek-harness }\n", {}).config.runtimes[0]).toEqual({ name: "dsh", kind: "deepseek-harness", bin: [], profile: "headless", liveProfile: "acp", provider: "deepseek-official" });
  });

  test("an agy-cli runtime is local-only, has chat and agent capabilities, and cannot appear in fallback lists", () => {
    const { config } = parseRuntimesYaml("runtimes:\n  agy: { kind: agy-cli, bin: /opt/agy }\n", {});
    expect(config.runtimes[0]).toEqual({ name: "agy", kind: "agy-cli", bin: ["/opt/agy"] });
    expect(() => parseRuntimesYaml("runtimes:\n  agy: { kind: agy-cli, ssh: box }\n", {})).toThrow(/unknown key "ssh"/);
    expect(() => parseRuntimesYaml("runtimes:\n  codex: { kind: codex-cli }\n  agy: { kind: agy-cli }\nfallback:\n  codex/basic: [agy/basic]\n", {})).toThrow(/does not support completions/);
    const reg = new RuntimeRegistry(config);
    expect(reg.resolve("agy/basic")).toMatchObject({ model: "gemini-4-hydrogen-medium", runtime: { name: "agy", kind: "agy-cli", backend: "local", capabilities: { complete: false, agent: true, chat: true } } });
    expect(reg.resolve("agy/junior").model).toBe("gemini-4-carbon-medium");
    expect(reg.resolve("agy/intermediate").model).toBe("gemini-4-neon-high");
    expect(reg.resolve("agy/advanced").model).toBe("gemini-4-neon-xhigh");
  });
});

describe("loadRuntimes", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "space-runtimes-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test("uses the file when present, else the environment", async () => {
    expect(await loadRuntimes(dir, { SPACE_MODEL_SSH_HOST: "box" })).toMatchObject({ source: "env", config: { runtimes: [{ sshHost: "box" }] } });
    await writeFile(join(dir, RUNTIMES_FILE), "runtimes:\n  local: { kind: claude-code }\n");
    expect(await loadRuntimes(dir, { SPACE_MODEL_SSH_HOST: "box" })).toMatchObject({ source: "file", config: { runtimes: [{ name: "local", kind: "claude-code" }] } });
  });
});

describe("RuntimeRegistry", () => {
  test("resolves runtime/model strings and lists what it has", () => {
    const reg = new RuntimeRegistry({
      default: "claude",
      runtimes: [
        { name: "claude", kind: "claude-code", bin: [], sshHost: "box", chatArgs: [] },
        { name: "api", kind: "anthropic-api", apiKey: "k", apiUrl: "" },
      ],
    });
    expect(reg.resolve("haiku")).toMatchObject({ runtime: { name: "claude" }, model: "haiku" });
    expect(reg.resolve("api/claude-haiku-4-5")).toMatchObject({ runtime: { name: "api" }, model: "claude-haiku-4-5" });
    const withDsh = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: [], chatArgs: [] }, { name: "dsh", kind: "deepseek-harness", bin: [], profile: "headless", sshHost: "box" }] });
    expect(withDsh.resolve("dsh/deepseek-flash")).toMatchObject({ runtime: { name: "dsh", kind: "deepseek-harness", backend: "ssh:box" }, model: "deepseek-flash" });
    expect(() => reg.resolve("dsh/x")).toThrow(/unknown runtime: dsh/);
    expect(() => reg.resolve("api/")).toThrow(/invalid model/);
    expect(reg.get("nope")).toBeUndefined();
    expect(reg.list()).toEqual([
      { name: "claude", kind: "claude-code", backend: "ssh:box", capabilities: { complete: true, agent: true, chat: true }, default: true },
      { name: "api", kind: "anthropic-api", backend: "api", capabilities: { complete: true, agent: false, chat: false }, default: false },
    ]);
    expect(reg.describe()).toBe("claude (claude-code, ssh:box)*, api (anthropic-api, api)");
  });

  test("refuses duplicate names and a default that is not configured", () => {
    expect(() => new RuntimeRegistry({ default: "a", runtimes: [{ name: "a", kind: "claude-code", bin: [], chatArgs: [] }, { name: "a", kind: "claude-code", bin: [], chatArgs: [] }] })).toThrow(/duplicate/);
    expect(() => new RuntimeRegistry({ default: "b", runtimes: [{ name: "a", kind: "claude-code", bin: [], chatArgs: [] }] })).toThrow(/default runtime is not configured/);
    expect(claudeOnly().default!.name).toBe("claude");
  });

  test("without a default, a bare model is an error that says which runtime to name", () => {
    const r = new RuntimeRegistry({ runtimes: [{ name: "claude", kind: "claude-code", bin: [], chatArgs: [] }, { name: "codex", kind: "codex-cli", bin: [] }] });
    expect(r.default).toBeUndefined();
    expect(() => r.resolve("opus")).toThrow("model opus names no runtime: write it as claude/opus or codex/opus");
    expect(() => r.resolve("intermediate")).toThrow(/names no runtime/);
    expect(r.resolve("claude/intermediate").model).toBe("opus");
    expect(r.resolve("codex/gpt-6.1-sol").runtime.name).toBe("codex");
    expect(r.list().every((v) => !v.default)).toBe(true);
  });
});

describe("model tiers", () => {
  test("resolves all four tiers by provider and allows version overrides", () => {
    const { config } = parseRuntimesYaml(`default: claude
runtimes:
  claude: { kind: claude-code }
  codex:
    kind: codex-cli
    ssh: box
    bin: /opt/codex
    models: { junior: gpt-5.6-terra }
`);
    const registry = new RuntimeRegistry(config);
    expect(config.runtimes[1]).toMatchObject({ kind: "codex-cli", sshHost: "box", bin: ["/opt/codex"] });
    for (const [tier, claude, codex] of [
      ["basic", "haiku", "gpt-6-luna"], ["junior", "sonnet", "gpt-5.6-terra"],
      ["intermediate", "opus", "gpt-6.1-sol"], ["advanced", "fable", "gpt-6-astra"],
    ]) {
      expect(registry.resolve(tier!).model).toBe(claude!);
      expect(registry.resolve(`codex/${tier}`)).toMatchObject({ model: codex, runtime: { name: "codex", capabilities: { complete: true, agent: true, chat: true } } });
    }
    const overridden = new RuntimeRegistry(parseRuntimesYaml("default: codex\nruntimes:\n  codex: { kind: codex-cli, models: { basic: my-luna-version } }").config);
    expect(overridden.resolve("basic").model).toBe("my-luna-version");
    expect(overridden.resolve("gpt-6-sol").model).toBe("gpt-6-sol");
  });
  test("rejects invalid tier mappings, unsupported tiers and option-like SSH hosts", () => {
    for (const models of ["[]", "{ premium: x }", "{ basic: codex/x }", "{ basic: advanced }", "{ basic: 4 }"]) {
      expect(() => parseRuntimesYaml(`runtimes:\n  codex: { kind: codex-cli, models: ${models} }`)).toThrow();
    }
    expect(() => parseRuntimesYaml("runtimes:\n  codex: { kind: codex-cli, ssh: '-bad' }")).toThrow();
    const dsh = new RuntimeRegistry({ default: "dsh", runtimes: [{ name: "dsh", kind: "deepseek-harness", bin: [], profile: "headless" }] });
    expect(dsh.resolve("basic").model).toBe("deepseek-flash");
    expect(dsh.resolve("junior").model).toBe("deepseek-flash");
    expect(dsh.resolve("intermediate").model).toBe("deepseek-flash");
    expect(dsh.resolve("advanced").model).toBe("deepseek-v4-pro");
    const api = new RuntimeRegistry({ default: "api", runtimes: [{ name: "api", kind: "anthropic-api", apiKey: "k", apiUrl: "" }] });
    expect(() => api.resolve("advanced")).toThrow(/no model for tier/);
  });
});

describe("fallback lists (docs/model-machines.md#fallback)", () => {
  const base = "default: codex\nruntimes:\n  codex: { kind: codex-cli }\n  dsh: { kind: deepseek-harness }\n  api: { kind: anthropic-api, apiKeyEnv: K }\nmachines:\n  bare: { ssh: bare-alias }\n";

  test("are read as written: tiers, a machines: login and a peer machine checked when used", () => {
    const { config, warnings } = parseRuntimesYaml(`${base}fallback:\n  codex/basic: [bare:codex/basic, box:codex/basic, dsh/basic]\n  codex/advanced: [dsh/intermediate]\n`, { K: "k" });
    expect(warnings).toEqual([]);
    expect(config.fallback).toEqual({ "codex/basic": ["bare:codex/basic", "box:codex/basic", "dsh/basic"], "codex/advanced": ["dsh/intermediate"] });
    const reg = new RuntimeRegistry(config);
    // A bare tier is looked up on the default runtime; a concrete model or another runtime has no list.
    expect(reg.fallbackFor("basic")).toEqual({ key: "codex/basic", entries: ["bare:codex/basic", "box:codex/basic", "dsh/basic"] });
    expect(reg.fallbackFor("codex/basic")?.key).toBe("codex/basic");
    expect(reg.fallbackFor("codex/gpt-6-luna")).toBeUndefined();
    expect(reg.fallbackFor("dsh/basic")).toBeUndefined();
    expect(reg.fallbacks()).toEqual(config.fallback!);
    expect(reg.describe()).toContain("fallback codex/basic → bare:codex/basic, box:codex/basic, dsh/basic");
  });

  test("never raise cost, name only configured runtimes and tiers, and never list themselves twice", () => {
    const bad = (fallback: string) => () => parseRuntimesYaml(`${base}fallback:\n${fallback}\n`, { K: "k" });
    expect(bad("  codex/basic: [dsh/junior]")).toThrow(/higher tier .* never raises cost/);
    expect(bad("  codex/basic: [nope/basic]")).toThrow(/runtime nope is not configured/);
    expect(bad("  codex/basic: [bare:nope/basic]")).toThrow(/runtime nope is not configured/);
    expect(bad("  codex/basic: [bare:api/basic]")).toThrow(/cannot run on another machine/);
    expect(bad("  codex/basic: [dsh/deepseek-flash]")).toThrow(/runtime\/<tier>/);
    expect(bad("  codex/gpt-6-luna: [dsh/basic]")).toThrow(/runtime\/<tier>/);
    expect(bad("  codex/basic: [codex/basic]")).toThrow(/lists itself/);
    expect(bad("  codex/basic: [dsh/basic, dsh/basic]")).toThrow(/twice/);
    expect(bad("  codex/basic: []")).toThrow(/non-empty list/);
    expect(bad("  codex/basic: dsh/basic")).toThrow(/non-empty list/);
  });

  test("an entry on a runtime skipped for its missing key is dropped with a warning, like the runtime", () => {
    const { config, warnings } = parseRuntimesYaml(`${base}fallback:\n  codex/basic: [api/basic, dsh/basic]\n  api/basic: [dsh/basic]\n`, {});
    expect(config.fallback).toEqual({ "codex/basic": ["dsh/basic"] });
    expect(warnings).toContain("fallback codex/basic: api/basic dropped: its runtime was skipped");
    expect(warnings).toContain("fallback api/basic skipped: its runtime was skipped");
  });

  test("an API runtime's tier pins may be a gateway's provider/model id; a CLI's may not", () => {
    const { config } = parseRuntimesYaml("runtimes:\n  other: { kind: anthropic-api, apiKeyEnv: M, url: 'http://127.0.0.1:4000/v1/messages', models: { basic: anthropic/claude-haiku-4-5, junior: cheap-group } }\n", { M: "k" });
    const reg = new RuntimeRegistry(config);
    expect(reg.resolve("other/basic").model).toBe("anthropic/claude-haiku-4-5");
    expect(reg.resolve("other/junior").model).toBe("cheap-group");
    expect(() => parseRuntimesYaml("runtimes:\n  codex: { kind: codex-cli, models: { basic: openai/gpt-6-luna } }\n")).toThrow(/concrete model/);
  });
});

describe("an ACP agent", () => {
  const yaml = (body: string) => parseRuntimesYaml(`runtimes:\n  mine:\n    kind: acp\n${body.split("\n").map((l) => `    ${l}`).join("\n")}\n`, {}).config.runtimes[0]!;

  test("is declared with a command, or by a preset whose values the file's own win over", () => {
    expect(yaml("bin: /opt/agent\nargs: [serve, --stdio]\nenv: { REGION: eu, RETRIES: 3 }\nmodes: { ask: careful }\nmodels: { basic: acme/small-1, advanced: '[\"acme\",\"big\"]' }")).toEqual({
      name: "mine", kind: "acp", title: "mine", bin: ["/opt/agent"], args: ["serve", "--stdio"], env: { REGION: "eu", RETRIES: "3" }, modes: { ask: "careful" }, models: { basic: "acme/small-1", advanced: '["acme","big"]' },
    });
    expect(yaml("preset: gemini-cli")).toEqual({ name: "mine", kind: "acp", title: "Gemini CLI", bin: ["gemini"], args: ["--acp"], env: {}, modes: { ask: "default", edit: "autoEdit", plan: "plan", full: "yolo" } });
    expect(yaml("preset: gemini-cli\nbin: /opt/gemini\nargs: [--acp, --debug]\nmodes: { plan: look }")).toMatchObject({ bin: ["/opt/gemini"], args: ["--acp", "--debug"], modes: { ask: "default", plan: "look" } });
    // What asks nothing by itself, or does not say, is not called ask-first.
    for (const preset of ["opencode", "copilot-cli", "kiro-cli"]) expect(yaml(`preset: ${preset}`)).toMatchObject({ modes: {} });
    expect(yaml("preset: goose")).toMatchObject({ modes: { ask: "approve", full: "auto" } });
    expect(yaml("preset: opencode\nmodes: { ask: own }")).toMatchObject({ modes: { ask: "own" } });
  });

  test("is refused with what is wrong", () => {
    for (const [body, why] of [
      ["args: [acp]", "bin must name the agent's command"],
      ["preset: nobody", "preset must be one of gemini-cli"],
      ["preset: goose\nssh: box", 'unknown key "ssh"'],
      ["preset: goose\nenv: { OPENAI_API_KEY: x }", "looks like a secret"],
      ["preset: goose\nenv: { SPACE_RUN_TOKEN: x }", "ai-space's own"],
      ["preset: goose\nmodes: { careful: x }", 'unknown level "careful"'],
      ["preset: gemini-cli\nmodes: { ask: own }", "goes with no other mode"],
    ] as const) expect(() => yaml(body)).toThrow(why);
    expect(() => parseRuntimesYaml("runtimes: { a: { kind: acp, preset: goose }, c: { kind: codex-cli } }\nfallback: { c/basic: [a/basic] }", {})).toThrow("(acp) does not support completions");
  });

  test("offers its own model where none is named, for chat and not for answers", () => {
    const registry = new RuntimeRegistry(parseRuntimesYaml("runtimes: { a: { kind: acp, preset: goose, models: { advanced: x/big } } }", {}).config);
    expect(registry.tierOptions().map((o) => [o.value, o.model])).toEqual([["a/intermediate", "a"], ["a/advanced", "x/big"]]);
    expect(registry.list()[0]).toMatchObject({ kind: "acp", capabilities: { complete: false, agent: true, chat: true }, features: { plan: false, effort: false, fork: false } });
    expect(registry.resolve("a/x/other").model).toBe("x/other");
  });
});
