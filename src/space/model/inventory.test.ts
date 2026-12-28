import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { managerGuard } from "../auth/manager.ts";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markOwner } from "../auth/caller.ts";
import { parseRuntimesYaml } from "../runtimes/config.ts";
import { RuntimeRegistry, type OptionAvailability } from "../runtimes/registry.ts";
import { WINDOWS } from "../testing.ts";
import { AGENT_CLIS, RuntimeHealth, availabilityOf, probeRuntime, readStatus, readVersion, splitVersion, type ProbeResult, type ProbeTarget } from "./health.ts";
import { fakeAgyBin } from "../runtimes/testing-agy.ts";
import { createInventoryRoutes, inventory, machineRow, peerRow, withPending } from "./inventory.ts";

/** Which CLIs each machine has, and the choices that follow from it: docs/model-machines.md#inventory. */

const registry = () =>
  new RuntimeRegistry(
    parseRuntimesYaml(
      ["runtimes:", "  claude:", "    kind: claude-code", "  codex:", "    kind: codex-cli", "  dsh:", "    kind: deepseek-harness", "machines:", "  bare:", "    ssh: bare-alias"].join("\n"),
      {},
    ).config,
  );

/** A prober that answers from a table keyed `machine|runtime`; anything else is unknown. */
const table = (answers: Record<string, ProbeResult>) => async (t: ProbeTarget) => answers[`${t.machine}|${t.spec.name}`] ?? {};

describe("probing", () => {
  test("a CLI's version line becomes its number", () => {
    expect(readVersion("2.1.3 (Claude Code)\n")).toBe("2.1.3");
    expect(readVersion("codex-cli 0.50.0")).toBe("0.50.0");
    expect(readVersion("0.9.1-beta.2")).toBe("0.9.1-beta.2");
    expect(readVersion("{\"loggedIn\": true}")).toBeUndefined();
    expect(readVersion("")).toBeUndefined();
  });

  test("a remote probe's version marker is read and left out of the status output", () => {
    expect(splitVersion('@@space-version:codex-cli 0.50.0\n{"loggedIn": true}')).toEqual({ version: "0.50.0", rest: '{"loggedIn": true}' });
    expect(splitVersion("Logged in")).toEqual({ rest: "Logged in" });
  });

  test("over ssh, one round trip says installed, version and signed in", async () => {
    const calls: string[][] = [];
    const spawn = (async (cmd: string[]) => {
      calls.push(cmd);
      return { code: 0, stdout: "@@space-version:2.1.3 (Claude Code)\n{\"loggedIn\": true}", stderr: "", timedOut: false, aborted: false };
    }) as unknown as Parameters<typeof probeRuntime>[0];
    const r = await probeRuntime(spawn)({ machine: "bare", spec: { name: "claude", kind: "claude-code", bin: [], chatArgs: [] }, ssh: "bare-alias" });
    expect(r).toEqual({ installed: true, version: "2.1.3", signedIn: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.at(-1)).toContain("--version");
  });

  test("discovery looks in the user's tool directories and reports where the CLI is", async () => {
    const home = await mkdtemp(join(tmpdir(), "space-inv-home-"));
    try {
      await mkdir(join(home, ".local", "bin"), { recursive: true });
      // Windows finds a program by its extension, not by a mode bit.
      const codex = join(home, ".local", "bin", WINDOWS ? "codex.cmd" : "codex");
      await writeFile(codex, "#!/bin/sh\nexit 0\n");
      await chmod(codex, 0o755);
      const spawn = (async (cmd: string[]) => ({ code: 0, stdout: cmd[1] === "--version" ? "codex-cli 0.50.0" : "Logged in", stderr: "", timedOut: false, aborted: false })) as unknown as Parameters<typeof probeRuntime>[0];
      const probe = probeRuntime(spawn, { PATH: "/nonexistent" }, home);
      const spec = { name: "codex", kind: "codex-cli" as const, bin: [] };
      // The runtime's own probe searches only the service's PATH; discovery finds it.
      expect(await probe({ machine: "", spec })).toMatchObject({ installed: false });
      expect(await probe({ machine: "", spec, discover: true })).toEqual({ installed: true, version: "0.50.0", path: codex, signedIn: true });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("availability: missing hidden, signed out or offline greyed, unknown kept", () => {
    expect(availabilityOf(undefined)).toEqual({ state: "ok" });
    expect(availabilityOf({})).toEqual({ state: "ok" });
    expect(availabilityOf({ installed: true, signedIn: true })).toEqual({ state: "ok" });
    expect(availabilityOf({ installed: false })).toEqual({ state: "missing" });
    expect(availabilityOf({ reachable: false })).toEqual({ state: "missing" });
    expect(availabilityOf({ installed: true, signedIn: false })).toEqual({ state: "disabled", reason: "signed-out" });
    expect(availabilityOf({ installed: true, signedIn: true }, true)).toEqual({ state: "disabled", reason: "offline" });
  });

  test("agy-cli probes version and login via agy models without spending tokens", async () => {
    expect(readStatus("agy-cli", 0, "gemini-4-neon-high\tGemini 4 Neon (High)\n", "Fetching available models...\n")).toEqual({ signedIn: true });
    expect(readStatus("agy-cli", 1, "", "Fetching available models...\nError: Please sign in to view available models.\n")).toEqual({
      signedIn: false,
      detail: "Error: Please sign in to view available models.",
    });
    const spec = { name: "agy", kind: "agy-cli" as const, bin: fakeAgyBin() };
    const signedIn = await probeRuntime(undefined, process.env)({ machine: "", spec });
    expect(signedIn).toEqual({ installed: true, version: "1.5.25", signedIn: true });
    const signedOut = await probeRuntime(undefined, { ...process.env, FAKE_AGY_SIGNED_OUT: "1" })({ machine: "", spec });
    expect(signedOut).toMatchObject({ installed: true, version: "1.5.25", signedIn: false });
    expect(signedOut.detail).toContain("Please sign in");
  });
});

describe("choices", () => {
  test("a missing CLI is left out, a signed-out one greyed, an unprobed one kept", () => {
    const r = registry();
    const states: Record<string, OptionAvailability> = { "|claude": { state: "missing" }, "|codex": { state: "disabled", reason: "signed-out" } };
    r.setAvailability((machine, runtime) => states[`${machine}|${runtime}`] ?? { state: "ok" });
    const opts = r.tierOptions();
    expect(opts.some((o) => o.runtime === "claude")).toBe(false);
    expect(opts.filter((o) => o.runtime === "codex").every((o) => o.unavailable === "signed-out")).toBe(true);
    expect(opts.filter((o) => o.runtime === "dsh").length).toBeGreaterThan(0);
    expect(opts.filter((o) => o.runtime === "dsh").some((o) => o.unavailable)).toBe(false);
    // Checking a value still sees every configured runtime.
    expect(r.tierOptions({ all: true }).some((o) => o.runtime === "claude")).toBe(true);
    // A saved choice still resolves: only the offer changes.
    expect(r.resolve("claude/basic").runtime.name).toBe("claude");
  });

  test("on other machines: a login without the CLI is left out; a peer's own probe and its link decide", () => {
    const r = registry();
    r.setAvailability((machine, runtime) => (machine === "bare" && runtime === "codex" ? { state: "missing" } : { state: "ok" }));
    r.attachRemote({
      names: () => ["david", "eric"],
      adapter: () => ({ error: "unused" }),
      offered: () => [
        { machine: "david", runtime: "claude", kind: "claude-code", image: false, tiers: { basic: "haiku" }, availability: { state: "disabled", reason: "offline" } },
        { machine: "eric", runtime: "codex", kind: "codex-cli", image: true, tiers: { basic: "luna" }, availability: { state: "missing" } },
      ],
    });
    const values = r.machineTierOptions();
    expect(values.some((o) => o.value.startsWith("bare:codex/"))).toBe(false);
    expect(values.some((o) => o.value.startsWith("bare:claude/"))).toBe(true);
    expect(values.find((o) => o.value === "david:claude/basic")).toMatchObject({ unavailable: "offline" });
    expect(values.some((o) => o.machine === "eric")).toBe(false);
  });
});

describe("inventory", () => {
  test("each machine lists every agent CLI, configured or not, with the runtime's own probe first", async () => {
    const r = registry();
    const health = new RuntimeHealth({
      prober: table({
        "|claude": { installed: true, signedIn: true, version: "2.1.3" },
        "|codex": { installed: false },
        "|dsh": { installed: true, signedIn: false },
        "bare|claude": { reachable: false },
      }),
    });
    await health.probe([{ machine: "", spec: r.spec("claude")! }, { machine: "", spec: r.spec("codex")! }, { machine: "", spec: r.spec("dsh")! }]);
    // Discovery: the CLI by its default name; codex is found here though the runtime's own command is not there.
    const discover = new RuntimeHealth({ prober: table({ "|codex": { installed: true, version: "0.50.0", path: "/opt/codex" } }) });
    await discover.discover([{ machine: "" }]);
    (health as unknown as { found: Map<string, unknown> }).found = (discover as unknown as { found: Map<string, unknown> }).found;
    const row = machineRow(health, r, "", "local");
    expect(row.clis.map((c) => c.cli)).toEqual(AGENT_CLIS.map((c) => c.cli));
    expect(row.clis[0]).toMatchObject({ cli: "claude", installed: true, signedIn: true, version: "2.1.3", configured: true, runtimes: ["claude"] });
    expect(row.clis[1]).toEqual({ cli: "codex", kind: "codex-cli", installed: true, version: "0.50.0", path: "/opt/codex", configured: false, runtimes: [], misplaced: ["codex"], checkedAt: expect.any(String) });
    expect(row.clis[2]).toMatchObject({ cli: "dsh", installed: true, signedIn: false });
    // The peer's own row leaves out where things are.
    expect(peerRow(health, r).clis.every((c) => !("path" in c))).toBe(true);
  });

  test("rows for this space, each machines: login and each peer; an older peer shows as such", async () => {
    const r = registry();
    const health = new RuntimeHealth({ prober: table({}) });
    const rows = inventory({
      health,
      runtimes: r,
      peers: () => [
        { machine: "david", stale: true, inventory: { machine: "", via: "local", clis: [{ cli: "claude", kind: "claude-code", installed: true, configured: true, runtimes: ["claude"], path: "/secret" }] } },
        { machine: "old", stale: false },
      ],
    });
    expect(rows.map((x) => [x.machine, x.via])).toEqual([["", "local"], ["bare", "ssh"], ["david", "peer"], ["old", "peer"]]);
    expect(rows[2]).toMatchObject({ stale: true, clis: [{ cli: "claude", installed: true }] });
    expect(rows[2]!.clis[0]).not.toHaveProperty("path");
    expect(rows[3]).toMatchObject({ old: true, clis: [] });
  });
});

describe("routes", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "space-inv-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const setup = async (answers: Record<string, ProbeResult>, yaml = "runtimes:\n  claude:\n    kind: claude-code\n") => {
    await writeFile(join(home, "runtimes.yaml"), yaml);
    const runtimes = new RuntimeRegistry(parseRuntimesYaml(yaml, {}).config);
    const health = new RuntimeHealth({ prober: table(answers) });
    let probes = 0;
    const added: string[] = [];
    const routes = createInventoryRoutes({
      health,
      runtimes,
      peers: () => [],
      probe: async () => {
        probes++;
        await health.discover([{ machine: "" }]);
      },
      onRuntimeAdded: async (spec) => void added.push(spec.name),
      home,
      manager: managerGuard({ token: "op", isOther: () => false }),
      env: {},
    });
    return { routes, runtimes, health, added, probes: () => probes };
  };
  const call = (h: { GET?: unknown; POST?: unknown; PUT?: unknown }, method: "GET" | "POST" | "PUT", body?: unknown, token = "op") =>
    (h[method] as (r: Request) => Promise<Response>)(new Request("http://x/", { method, headers: token ? { authorization: `Bearer ${token}`, "content-type": "application/json" } : {}, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));

  test("probe again: operator only, then the fresh table", async () => {
    const { routes, probes } = await setup({ "|codex": { installed: true, path: "/opt/codex", version: "0.50.0" } });
    expect((await call(routes["/api/model/status/probe"], "POST", undefined, "wrong")).status).toBe(401);
    const r = await call(routes["/api/model/status/probe"], "POST");
    expect(probes()).toBe(1);
    const j = (await r.json()) as { machines: { clis: { cli: string; version?: string }[] }[] };
    expect(j.machines[0]!.clis.find((c) => c.cli === "codex")).toMatchObject({ version: "0.50.0" });
  });

  test("add to runtimes.yaml: operator only, a known kind, found here and not configured; the path is this side's own", async () => {
    const { routes, runtimes, added } = await setup({ "|codex": { installed: true, path: "/opt/codex" }, "|dsh": { installed: false } });
    await call(routes["/api/model/status/probe"], "POST");
    const add = routes["/api/model/runtimes"];
    expect((await call(add, "POST", { kind: "codex-cli" }, "wrong")).status).toBe(401);
    expect((await call(add, "POST", { kind: "anthropic-api" })).status).toBe(400);
    expect((await call(add, "POST", { kind: "../etc" })).status).toBe(400);
    expect((await call(add, "POST", { kind: "claude-code" })).status).toBe(409); // already configured
    expect((await call(add, "POST", { kind: "deepseek-harness" })).status).toBe(409); // not found here
    const ok = await call(add, "POST", { kind: "codex-cli", path: "/tmp/evil" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, runtime: "codex" });
    const text = await Bun.file(join(home, "runtimes.yaml")).text();
    expect(text).toContain('"/opt/codex"');
    expect(text).not.toContain("evil");
    expect(parseRuntimesYaml(text, {}).config.runtimes.map((x) => x.name)).toEqual(["codex", "claude"]);
    // It runs at once, beside what there was, and is not offered again.
    expect(runtimes.list().map((x) => x.name)).toEqual(["claude", "codex"]);
    expect(added).toEqual(["codex"]);
    const shown = (await (await call(routes["/api/model/inventory"], "GET")).json()) as { machines: { clis: { cli: string; configured: boolean; pending?: string[] }[] }[] };
    expect(shown.machines[0]!.clis.find((c) => c.cli === "codex")).toMatchObject({ configured: true, runtimes: ["codex"] });
    expect(shown.machines[0]!.clis.find((c) => c.cli === "codex")).not.toHaveProperty("pending");
  });

  test("a runtimes.yaml whose path is gone: the CLI that is here is told, and added beside it only when asked", async () => {
    const yaml = "# mine\ndefault: codex\nruntimes:\n  codex:\n    kind: codex-cli\n    bin: [/gone/codex] # by hand\n";
    const answers: Record<string, ProbeResult> = { "|codex": { installed: false } };
    const { routes, runtimes, health } = await setup(answers, yaml);
    await health.probe([{ machine: "", spec: runtimes.spec("codex")! }]);
    const codex = async () => ((await (await call(routes["/api/model/inventory"], "GET")).json()) as { machines: { clis: { cli: string }[] }[] }).machines[0]!.clis.find((c) => c.cli === "codex");
    // Nowhere yet: it can be installed.
    await call(routes["/api/model/status/probe"], "POST");
    expect(await codex()).toMatchObject({ installed: false, configured: true });
    answers["|codex"] = { installed: true, signedIn: true, path: "/home/me/.local/bin/codex" };
    await call(routes["/api/model/status/probe"], "POST");
    expect(await codex()).toMatchObject({ installed: true, signedIn: true, configured: false, misplaced: ["codex"], path: "/home/me/.local/bin/codex" });
    const file = () => Bun.file(join(home, "runtimes.yaml")).text();
    expect(await file()).toBe(yaml);
    expect(await (await call(routes["/api/model/runtimes"], "POST", { kind: "codex-cli" })).json()).toEqual({ ok: true, runtime: "codex-2" });
    const text = await file();
    for (const line of yaml.trimEnd().split("\n")) expect(text).toContain(line);
    expect(text).toContain('"/home/me/.local/bin/codex"');
    // The new one answers for the kind from now on.
    answers["|codex-2"] = answers["|codex"]!;
    await health.probe([{ machine: "", spec: runtimes.spec("codex-2")! }]);
    expect(await codex()).toMatchObject({ installed: true, configured: true, runtimes: ["codex", "codex-2"] });
    expect(await codex()).not.toHaveProperty("misplaced");
  });

  test("pending: the file's runtimes of a kind the registry does not run; none once loaded, none without a file", () => {
    const file = parseRuntimesYaml("runtimes:\n  claude:\n    kind: claude-code\n  agy:\n    kind: agy-cli\n", {}).config;
    const row = { machine: "", via: "local" as const, clis: [{ cli: "claude", kind: "claude-code", configured: true, runtimes: ["claude"] }, { cli: "agy", kind: "agy-cli", configured: false, runtimes: [] }] };
    const before = new RuntimeRegistry(parseRuntimesYaml("runtimes:\n  claude:\n    kind: claude-code\n", {}).config);
    const waiting = withPending(row, before, file);
    expect(waiting.clis[0]).not.toHaveProperty("pending");
    expect(waiting.clis[1]).toMatchObject({ cli: "agy", pending: ["agy"] });
    const loaded = withPending(row, new RuntimeRegistry(file), file);
    expect(loaded.clis.some((c) => "pending" in c)).toBe(false);
    expect(withPending(row, before, undefined)).toBe(row);
  });

  test("an old client asking for magpie is refused as any unknown kind; the answer names only the built-in gateway's runtimes", async () => {
    const { routes } = await setup({}, "runtimes:\n  claude:\n    kind: claude-code\n  gw:\n    kind: claude-code\n    gateway: space\n  other:\n    kind: claude-code\n    gateway: http://127.0.0.1:4000\n");
    const refused = await call(routes["/api/model/runtimes"], "POST", { kind: "magpie", models: {} });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("kind must be one of");
    const shown = (await (await call(routes["/api/model/inventory"], "GET")).json()) as Record<string, unknown>;
    expect(Object.keys(shown).sort()).toEqual(["gatewayRuntimes", "machines", "ok"]);
    expect(shown.gatewayRuntimes).toEqual(["gw"]);
  });

  test("the owner's session counts as the operator", async () => {
    const { routes } = await setup({});
    const req = new Request("http://x/", { method: "POST" });
    markOwner(req);
    expect((await (routes["/api/model/status/probe"].POST as (r: Request) => Promise<Response>)(req)).status).toBe(200);
  });
});
