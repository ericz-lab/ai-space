import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeRuntime } from "../model/health.ts";
import { hasOwnAccess, ownAccessScript } from "./own-access.ts";
import type { RuntimeKind, RuntimeSpec } from "./types.ts";

let root: string;
beforeAll(() => void (root = mkdtempSync(join(tmpdir(), "own-access-"))));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A home with these files, and a CLI in it that says it is not signed in. */
function home(files: Record<string, string> = {}, cli = "#!/usr/bin/env node\n"): { dir: string; bin: string } {
  const dir = mkdtempSync(join(root, "h-"));
  for (const [path, text] of Object.entries({ "bin/cli": cli, ...files })) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  chmodSync(join(dir, "bin/cli"), 0o755);
  return { dir, bin: join(dir, "bin/cli") };
}
const SETTINGS = ".claude/settings.json", CONFIG = ".codex/config.toml";
type Case = [what: string, kind: RuntimeKind, set: { env?: Record<string, string>; files?: Record<string, string>; cli?: string }, own: boolean];
const cases: Case[] = [
  ["nothing", "claude-code", {}, false],
  ["an address and a token in the environment", "claude-code", { env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_AUTH_TOKEN: "t" } }, true],
  ["the same in settings.json", "claude-code", { files: { [SETTINGS]: JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_AUTH_TOKEN: "t" } }) } }, true],
  ["an API key", "claude-code", { env: { ANTHROPIC_API_KEY: "k" } }, true],
  ["a helper that hands out a key", "claude-code", { files: { [SETTINGS]: JSON.stringify({ apiKeyHelper: "/x/key.sh" }) } }, true],
  ["Bedrock", "claude-code", { env: { CLAUDE_CODE_USE_BEDROCK: "1" } }, true],
  ["Bedrock switched off, and an empty key", "claude-code", { env: { CLAUDE_CODE_USE_BEDROCK: "0", ANTHROPIC_API_KEY: "" } }, false],
  ["settings about other things", "claude-code", { files: { [SETTINGS]: JSON.stringify({ model: "opus", env: { ANTHROPIC_MODEL: "x", EDITOR: "vi" } }) } }, false],
  ["settings nobody can read", "claude-code", { files: { [SETTINGS]: "{ oops" } }, true],
  ["another settings directory", "claude-code", { env: { CLAUDE_CONFIG_DIR: "/nowhere" }, files: { [SETTINGS]: JSON.stringify({ apiKeyHelper: "x" }) } }, false],
  ["a script that sets them first", "claude-code", { cli: "#!/bin/sh\nexport ANTHROPIC_BASE_URL=https://relay.example\nexec claude \"$@\"\n" }, true],
  ["a package manager's script", "claude-code", { cli: "#!/bin/sh\nexec node cli.js \"$@\"\n" }, false],
  ["Claude's variables, for Codex", "codex-cli", { env: { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k" } }, false],
  ["a provider with a key of its own", "codex-cli", { files: { [CONFIG]: 'model_provider = "relay"\n[model_providers.relay]\nbase_url = "https://relay.example/v1"\nenv_key = "RELAY_KEY"\n' } }, true],
  ["a provider in a profile", "codex-cli", { files: { [CONFIG]: '[profiles.work]\nmodel_provider = "azure"\n' } }, true],
  ["OpenAI named as the provider", "codex-cli", { files: { [CONFIG]: 'model = "gpt"\nmodel_provider = "openai"\n' } }, false],
  ["a config that does not parse", "codex-cli", { files: { [CONFIG]: "model_provider = " } }, true],
  ["another kind", "agy-cli", { env: { ANTHROPIC_API_KEY: "k" } }, false],
];

describe("a CLI that is not signed in", () => {
  test.each(cases)("%s", async (_, kind, set, own) => {
    const { dir, bin } = home(set.files, set.cli);
    expect(await hasOwnAccess(kind, [bin], set.env ?? {}, dir)).toBe(own);
  });

  test("a probe leaves it open where it is set up otherwise, says so, and tells no value", async () => {
    const says = async (spec: Partial<RuntimeSpec>, stdout: string, set: { env?: Record<string, string>; files?: Record<string, string> }) => {
      const { dir, bin } = home(set.files);
      const spawn = async () => ({ code: 1, stdout, stderr: "" });
      return probeRuntime(spawn as never, { PATH: "", ...set.env }, dir)({ machine: "", spec: { name: "x", bin: [bin], ...spec } as RuntimeSpec });
    };
    const out = '{"loggedIn": false, "authMethod": "none"}';
    expect(await says({ kind: "claude-code" }, out, {})).toMatchObject({ installed: true, signedIn: false });
    const relay = await says({ kind: "claude-code" }, out, { env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_AUTH_TOKEN: "s3cret-token" } });
    expect(relay).toMatchObject({ installed: true, detail: expect.stringContaining("set up with") });
    expect(relay.signedIn).toBeUndefined();
    expect(JSON.stringify(relay)).not.toMatch(/s3cret|relay\.example/);
    expect((await says({ kind: "codex-cli" }, "Not logged in", { files: { [CONFIG]: 'model_provider = "x"' } })).signedIn).toBeUndefined();
    // Signed in is signed in, whatever else is set.
    expect(await says({ kind: "claude-code" }, '{"loggedIn": true}', { env: { ANTHROPIC_API_KEY: "k" } })).toMatchObject({ signedIn: true });
  });
});

test.skipIf(process.platform === "win32")("over ssh the same is asked by a command that prints nothing", async () => {
  const ask = async (kind: RuntimeKind, dir: string, env: Record<string, string> = {}) => {
    const p = Bun.spawn(["bash", "-c", ownAccessScript(kind)!], { env: { PATH: "/usr/bin:/bin", HOME: dir, ...env }, stdout: "pipe", stderr: "pipe" });
    const code = await p.exited;
    expect((await new Response(p.stdout).text()) + (await new Response(p.stderr).text())).toBe("");
    return code === 0;
  };
  for (const [what, kind, set, own] of cases) {
    if (kind === "agy-cli" || set.cli || /nobody can read|does not parse|switched off/.test(what)) continue;
    expect([what, await ask(kind, home(set.files).dir, set.env)]).toEqual([what, own]);
  }
  expect(ownAccessScript("agy-cli")).toBeUndefined();
});
