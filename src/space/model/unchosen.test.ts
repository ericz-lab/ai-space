import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import { parseRuntimesYaml, runtimesFromEnv } from "../runtimes/config.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import type { RuntimesConfig } from "../runtimes/types.ts";
import { type ProbeResult, type ProbeTarget, RuntimeHealth, availabilityOf } from "./health.ts";
import { RuntimeWorked, adoptFound, appDefault, standIn } from "./unchosen.ts";

/** What stands in where nobody chose: docs/runtimes.md#when-nobody-chose. */

const IN: ProbeResult = { installed: true, signedIn: true };
const OUT: ProbeResult = { installed: true, signedIn: false };
const BOTH = "default: claude\nruntimes:\n  claude:\n    kind: claude-code\n  codex:\n    kind: codex-cli\n";
const file = (text: string) => parseRuntimesYaml(text, {}).config;

/** A Space whose CLIs answer from `used` when a runtime starts them, and from `there` when the machine is searched. */
async function space(config: RuntimesConfig, used: Record<string, ProbeResult>, opts: { there?: Record<string, ProbeResult>; gateway?: string } = {}) {
  const gateway = new ModelGateway({ ...(opts.gateway ? { config: parseGatewayYaml(opts.gateway, { DS_KEY: "sk-x" }).config } : {}), log: () => {} });
  gateway.listen("http://127.0.0.1:1/gw");
  const runtimes = new RuntimeRegistry(config, { gateway: gateway.link });
  const health = new RuntimeHealth({ prober: async (t: ProbeTarget) => (t.discover ? opts.there : used)?.[t.spec.name] ?? { installed: false } });
  runtimes.setAvailability((m, r) => availabilityOf(health.get(m, r)));
  runtimes.setClaude(() => (opts.there?.claude?.installed ? "/opt/claude" : undefined));
  const probe = async () => {
    await health.probe(runtimes.list().map((r) => ({ machine: "", spec: runtimes.spec(r.name)! })));
    await health.discover([{ machine: "" }]);
  };
  return { runtimes, health, probe };
}

describe("what a person's new conversation runs on while the default is signed out", () => {
  test("nothing stands in while Claude answers, before anything was probed, or when that cannot be told", async () => {
    const used: Record<string, ProbeResult> = { claude: IN, codex: IN };
    const s = await space(file(BOTH), used);
    expect(standIn(s.runtimes, "sonnet")).toBeUndefined();
    await s.probe();
    expect(standIn(s.runtimes, "sonnet")).toBeUndefined();
    // Not signed in, with an address or a key of its own.
    used.claude = { installed: true };
    await s.probe();
    expect(standIn(s.runtimes, "sonnet")).toBeUndefined();
    // Not signed in, says the probe; it has answered all the same.
    used.claude = OUT;
    s.health.note("", "claude");
    await s.probe();
    expect(standIn(s.runtimes, "sonnet")).toBeUndefined();
  });

  test("the runtime that is signed in, while Claude Code is not; none again once it is", async () => {
    const used = { claude: OUT, codex: IN };
    const s = await space(file(BOTH), used);
    await s.probe();
    expect(standIn(s.runtimes, "sonnet")).toBe("codex/intermediate");
    used.claude = IN;
    await s.probe();
    expect(standIn(s.runtimes, "sonnet")).toBeUndefined();
  });

  test("a model written with its runtime was chosen: nothing takes its place", async () => {
    const s = await space(file(BOTH), { claude: OUT, codex: IN });
    await s.probe();
    expect(standIn(s.runtimes, "claude/advanced")).toBeUndefined();
  });

  test("a key's model when no account answers: the one of the gateway's own tier, else its first", async () => {
    const providers = "providers:\n  ds: { preset: deepseek, apiKeyEnv: DS_KEY, models: [deepseek-v4-pro, deepseek-flash] }\n";
    const plain = await space(file(BOTH), { claude: OUT }, { there: { claude: OUT }, gateway: providers });
    await plain.probe();
    expect(standIn(plain.runtimes, "sonnet")).toBe("model_gateway/ds/deepseek-v4-pro");
    const tiers = await space(file(BOTH), { claude: OUT }, { there: { claude: OUT }, gateway: `${providers}tiers: { intermediate: ds/deepseek-flash }\n` });
    await tiers.probe();
    expect(standIn(tiers.runtimes, "sonnet")).toBe("model_gateway/ds/deepseek-flash");
  });

  test("nothing answers: nothing stands in", async () => {
    const s = await space(file(BOTH), { claude: OUT, codex: OUT });
    await s.probe();
    expect(standIn(s.runtimes, "sonnet")).toBeUndefined();
  });
});

test("an app's call that names no model: Claude's built-in name is a tier where the default is another runtime", () => {
  const codex = new RuntimeRegistry(file(BOTH.replace("default: claude", "default: codex")));
  expect(appDefault(codex, "sonnet")).toBe("junior");
  expect(appDefault(codex, "gpt-6-luna")).toBe("gpt-6-luna");
  expect(appDefault(new RuntimeRegistry(file(BOTH)), "sonnet")).toBe("sonnet");
});

describe("a workspace without a runtimes.yaml", () => {
  const homes: string[] = [];
  afterEach(async () => {
    await Promise.all(homes.splice(0).map((h) => rm(h, { recursive: true, force: true })));
  });
  const guess = () => runtimesFromEnv({});
  const at = (path: string, r: ProbeResult): ProbeResult => ({ ...r, path });
  async function run(used: Record<string, ProbeResult>, there: Record<string, ProbeResult>, opts: { env?: Record<string, string>; yaml?: string; probed?: boolean; before?: (health: RuntimeHealth) => unknown; db?: Database } = {}) {
    const home = await mkdtemp(join(tmpdir(), "space-adopt-"));
    homes.push(home);
    const yaml = Bun.file(join(home, "runtimes.yaml"));
    if (opts.yaml) await Bun.write(yaml, opts.yaml);
    const s = await space(opts.yaml ? file(opts.yaml) : guess(), used, { there });
    await opts.before?.(s.health);
    if (opts.probed !== false) await s.probe();
    const adopt = () => adoptFound({ home, env: opts.env ?? {}, health: s.health, runtimes: s.runtimes, worked: new RuntimeWorked(opts.db ?? new Database(":memory:")) });
    const names = (await adopt())?.runs;
    return { ...s, names, text: (await yaml.exists()) ? await yaml.text() : undefined };
  }

  test("runs a CLI installed and signed in later, at once, and keeps it", async () => {
    const r = await run({}, { codex: at("/opt/codex", IN), claude: at("/opt/claude", OUT) });
    expect(r.names).toEqual(["claude", "codex"]);
    expect(r.runtimes.default?.name).toBe("codex");
    const { config } = parseRuntimesYaml(r.text!, {});
    expect(config.default).toBe("codex");
    expect(config.runtimes.map((x) => ("bin" in x ? x.bin : []))).toEqual([["/opt/claude"], ["/opt/codex"]]);
  });

  test("finds Claude Code where the service's own PATH does not", async () => {
    const r = await run({}, { claude: at("/home/me/.local/bin/claude", IN) });
    expect(r.names).toEqual(["claude"]);
    expect(r.text).toContain('"/home/me/.local/bin/claude"');
  });

  test("a Claude Code off the service's PATH and signed out runs by its path, with no choice written down", async () => {
    const r = await run({}, { claude: at("/home/me/.local/bin/claude", OUT), codex: at("/opt/codex", OUT) });
    expect(r.names).toEqual(["claude"]);
    expect(r.runtimes.spec("claude")).toMatchObject({ bin: ["/home/me/.local/bin/claude"] });
    expect(r.text).toBeUndefined();
  });

  test("changes nothing while the guess answers, before it was asked, or with nothing signed in", async () => {
    const codex = { codex: at("/opt/codex", IN) };
    expect((await run({ claude: IN }, codex)).text).toBeUndefined();
    expect((await run({}, codex, { probed: false })).text).toBeUndefined();
    expect((await run({ claude: OUT }, { claude: at("/opt/claude", OUT) })).text).toBeUndefined();
  });

  test("a sign-out of a runtime that worked changes nothing, after a restart either", async () => {
    const codex = { claude: at("/opt/claude", OUT), codex: at("/opt/codex", IN) };
    const db = new Database(":memory:");
    // It was signed in once; then, in another process, it is not.
    expect((await run({ claude: IN }, codex, { db })).names).toBeUndefined();
    expect((await run({ claude: OUT }, codex, { db })).text).toBeUndefined();
    // Installed again at another place, Claude Code is run there, and Codex is still not chosen over it.
    const moved = await run({}, codex, { db });
    expect([moved.names, moved.text]).toEqual([["claude"], undefined]);
    // It answered before this version kept that: the ledger or a conversation says so.
    expect((await run({ claude: OUT }, codex, { before: (h) => h.seed(new Map([["|claude", Date.now() - 30 * 86_400_000]])) })).text).toBeUndefined();
    // Another machine's says nothing of this one, and nor does a CLI no runtime uses.
    expect((await run({ claude: OUT }, codex, { before: (h) => h.seed(new Map([["box|claude", Date.now()]])) })).names).toEqual(["claude", "codex"]);
  });

  test("a runtimes.yaml, or a runtime in the environment, is a choice: never replaced", async () => {
    const codex = { codex: at("/opt/codex", IN) };
    const yaml = "default: claude\nruntimes:\n  claude:\n    kind: claude-code\n";
    const kept = await run({}, codex, { yaml });
    expect(kept.names).toBeUndefined();
    expect(kept.text).toBe(yaml);
    expect(kept.runtimes.list().map((x) => x.name)).toEqual(["claude"]);
    expect((await run({}, codex, { env: { SPACE_MODEL_BIN: "/opt/wrapper" } })).text).toBeUndefined();
  });
});
