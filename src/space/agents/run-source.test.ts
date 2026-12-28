import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseRuntimesYaml } from "../runtimes/config.ts";
import { GATEWAY_RUNTIME } from "../runtimes/gateway-models.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import type { RuntimeAdapter } from "../runtimes/types.ts";
import type { GatewayLink } from "../gateway/types.ts";
import { runSource } from "./run-source.ts";
import { RunRegistry } from "./runs.ts";

/** On whose account a turn runs, kept with its run. */

const YAML = `runtimes:
  claude: { kind: claude-code, gateway: space }
  work: { kind: claude-code }
  codex: { kind: codex-cli }
  other: { kind: claude-code, gateway: "http://127.0.0.1:4000" }
`;
const gateway = { chatModels: () => [{ id: "ds/chat", vendor: "DeepSeek" }], tiers: () => ({}) } as unknown as GatewayLink;
const runtimes = new RuntimeRegistry(parseRuntimesYaml(YAML, {}).config, { gateway });
const signedIn: Record<string, boolean | undefined> = { claude: true, work: true, codex: false, other: true };
const of = (runtime: string, model: string | null = null) => runSource({ runtimes, signedIn: (name) => signedIn[name] }, runtime, model);

test("by what the runtime is, not by its name", () => {
  expect(of("claude", "ds/chat")).toEqual({ by: "gateway", name: "DeepSeek" });
  // A model its list does not name; a group, which has several vendors; one not told.
  expect(of("claude", "ds/reasoner")).toEqual({ by: "gateway", name: "DeepSeek" });
  expect(of("claude", "cheap")).toEqual({ by: "gateway" });
  expect(of(GATEWAY_RUNTIME, "ds/chat")).toEqual({ by: "gateway", name: "DeepSeek" });
  expect(of("work", "sonnet")).toEqual({ by: "account", name: "Claude" });
  expect(of("codex")).toEqual({ by: "account", name: "ChatGPT" });
});

test("nobody, where it is not certain", () => {
  expect(of("other", "sonnet")).toBeUndefined();
  signedIn.work = undefined;
  expect(of("work", "sonnet")).toBeUndefined();
  expect(of("gone")).toBeUndefined();
});

test("a run keeps what was so when it began, through a sign-out, a new default and a restart", () => {
  const db = new Database(":memory:");
  let now: Record<string, string> = { claude: "Claude" };
  const make = () => new RunRegistry(db, { sourceOf: (runtime) => (now[runtime] ? { by: "account", name: now[runtime]! } : undefined) });
  const runs = make();
  let fail = (_: string) => {};
  const runtime = { name: "claude", kind: "claude-code", capabilities: { chat: true }, chat: (_: unknown, cb: { onFinish: (e: string) => void }) => ((fail = cb.onFinish), { kill: () => {} }) } as unknown as RuntimeAdapter;
  const { id } = runs.start({ agent: "space/developer", runtime, turn: { message: "hi", cwd: "/" } });
  now = { claude: "ChatGPT" };
  fail("Not logged in · Please run /login");
  expect(runs.get(id)).toMatchObject({ runtime: "claude", status: "error", source: { by: "account", name: "Claude" } });
  expect(make().get(id)?.source).toEqual({ by: "account", name: "Claude" });
  now = {};
  expect(runs.get(runs.start({ agent: "space/developer", runtime, turn: { message: "again", cwd: "/" } }).id)).not.toHaveProperty("source");
});
