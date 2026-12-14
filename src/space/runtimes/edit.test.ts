import { describe, expect, test } from "bun:test";
import { parseRuntimesYaml } from "./config.ts";
import { addGatewayRuntimeText, addMagpieRuntimeText, addRuntimeText, setTierPinsText } from "./edit.ts";

/** The edits ai-space makes to runtimes.yaml: comments kept, every result parsed (docs/runtimes.md). */

describe("adding a CLI to runtimes.yaml", () => {
  test("the text gains the runtime under the CLI's name, comments kept; a taken name gets a suffix", () => {
    const current = "# mine\nruntimes:\n  claude:\n    kind: claude-code # here\n";
    const { text, name } = addRuntimeText(current, { cli: "codex", kind: "codex-cli", path: "/opt/codex" }, {});
    expect(name).toBe("codex");
    expect(text).toContain("# mine");
    expect(text).toContain("# here");
    const parsed = parseRuntimesYaml(text, {}).config.runtimes;
    expect(parsed.find((x) => x.name === "codex")).toMatchObject({ kind: "codex-cli", bin: ["/opt/codex"] });
    // Added before, not running yet: not added twice.
    expect(() => addRuntimeText(text, { cli: "codex", kind: "codex-cli", path: "/opt/codex" }, {})).toThrow(/restart/);
    const again = addRuntimeText("runtimes:\n    codex:\n        kind: claude-code\n", { cli: "codex", kind: "codex-cli", path: "/opt/codex" }, {});
    expect(again.name).toBe("codex-2");
    expect(parseRuntimesYaml(again.text, {}).config.runtimes.map((x) => x.name).sort()).toEqual(["codex", "codex-2"]);
  });

  test("no file: the environment's runtime is kept, its key left in the environment", () => {
    const { text } = addRuntimeText(undefined, { cli: "codex", kind: "codex-cli", path: "/opt/codex" }, { SPACE_MODEL_API_KEY: "sk-test", SPACE_MODEL_BIN: "/bin/claude" });
    expect(text).not.toContain("sk-test");
    const cfg = parseRuntimesYaml(text, { SPACE_MODEL_API_KEY: "sk-test" }).config;
    expect(cfg.default).toBe("api");
    expect(cfg.runtimes.map((x) => x.name)).toEqual(["codex", "claude", "api"]);
  });

  test("a flow-style runtimes mapping is refused rather than rewritten", () => {
    expect(() => addRuntimeText("runtimes: { claude: { kind: claude-code } }\n", { cli: "codex", kind: "codex-cli", path: "/opt/codex" }, {})).toThrow(/by hand/);
  });
});

describe("adding magpie to runtimes.yaml", () => {
  test("Claude Code through it, every tier pinned; a taken name gets a suffix; comments kept", () => {
    const current = "# mine\nruntimes:\n  magpie:\n    kind: codex-cli\n";
    const r = addMagpieRuntimeText(current, { url: "http://127.0.0.1:3425", models: { basic: "a/b", junior: "c/d", intermediate: "c/d", advanced: "c/d" }, claude: "/opt/claude" }, {});
    expect(r.name).toBe("magpie-2");
    expect(r.envUpdates).toEqual({});
    expect(r.text.startsWith("# mine\n")).toBe(true);
    const spec = parseRuntimesYaml(r.text, {}).config.runtimes.find((x) => x.name === "magpie-2");
    expect(spec).toMatchObject({ kind: "claude-code", bin: ["/opt/claude"], magpie: "http://127.0.0.1:3425", models: { basic: "a/b", advanced: "c/d" } });
  });

  test("no Claude Code: the Messages API, its caller key for .env unless already set", () => {
    const r = addMagpieRuntimeText(undefined, { url: "http://127.0.0.1:3425", models: { basic: "a/b" } }, {});
    expect(r.envUpdates).toEqual({ MAGPIE_API_KEY: "magpie-ai-space" });
    expect(parseRuntimesYaml(r.text, { MAGPIE_API_KEY: "magpie-ai-space" }).config.runtimes.map((x) => x.name)).toEqual(["magpie", "claude"]);
    expect(addMagpieRuntimeText(undefined, { url: "http://127.0.0.1:3425", models: { basic: "a/b" } }, { MAGPIE_API_KEY: "k" }).envUpdates).toEqual({});
  });

  test("a runtime's tier pins in runtimes.yaml: block or inline models replaced, removed when empty, comments kept", () => {
    const text = "# mine\nruntimes:\n  claude:\n    kind: claude-code\n  magpie:\n    # gateway\n    kind: claude-code\n    magpie: http://127.0.0.1:3425\n    models:\n      basic: a/b\n      junior: c/d\n  other:\n    kind: claude-code\n";
    const next = setTierPinsText(text, "magpie", { intermediate: "group/fast" }, {});
    expect(next).toContain("# mine");
    expect(next).toContain("    # gateway");
    const runtimes = parseRuntimesYaml(next, {}).config.runtimes;
    expect(runtimes.find((r) => r.name === "magpie")?.models).toEqual({ intermediate: "group/fast" });
    expect(runtimes.map((r) => r.name)).toEqual(["claude", "magpie", "other"]);
    const cleared = setTierPinsText(next, "magpie", {}, {});
    expect(cleared).not.toContain("models:");
    expect(parseRuntimesYaml(cleared, {}).config.runtimes.find((r) => r.name === "magpie")?.models).toBeUndefined();
    const inline = "runtimes:\n  magpie:\n    kind: claude-code\n    models: { basic: a/b }\n    magpie: http://127.0.0.1:3425\n";
    expect(parseRuntimesYaml(setTierPinsText(inline, "magpie", { basic: "x/y" }, {}), {}).config.runtimes[0]!.models).toEqual({ basic: "x/y" });
    // Added to a runtime that had none: at the end of its block.
    expect(parseRuntimesYaml(setTierPinsText("runtimes:\n  magpie:\n    kind: claude-code\n    magpie: http://127.0.0.1:3425\n", "magpie", { advanced: "x/y" }, {}), {}).config.runtimes[0]!.models).toEqual({ advanced: "x/y" });
    expect(() => setTierPinsText("runtimes:\n  magpie: { kind: claude-code }\n", "magpie", { basic: "x/y" }, {})).toThrow("by hand");
  });

});

describe("adding the built-in model gateway to runtimes.yaml", () => {
  test("Claude Code through it as gateway, the Messages API as gateway-api; a taken name gets a suffix; comments kept", () => {
    const current = "# mine\nruntimes:\n  gateway:\n    kind: codex-cli\n";
    const cc = addGatewayRuntimeText(current, { kind: "claude-code", claude: "/opt/claude" }, {});
    expect(cc.name).toBe("gateway-2");
    expect(cc.text.startsWith("# mine\n")).toBe(true);
    expect(parseRuntimesYaml(cc.text, {}).config.runtimes.find((x) => x.name === "gateway-2")).toMatchObject({ kind: "claude-code", bin: ["/opt/claude"], gateway: "space" });
    const api = addGatewayRuntimeText(current, { kind: "anthropic-api" }, {});
    expect(api.name).toBe("gateway-api");
    expect(parseRuntimesYaml(api.text, {}).config.runtimes.find((x) => x.name === "gateway-api")).toMatchObject({ kind: "anthropic-api", gateway: "space" });
    expect(() => addGatewayRuntimeText(current, { kind: "claude-code" }, {})).toThrow("Claude Code was not found");
  });
});
