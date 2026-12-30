import { describe, expect, test } from "bun:test";
import { managerGuard } from "../auth/manager.ts";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import { parseRuntimesYaml } from "../runtimes/config.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { type ProbeResult, type ProbeTarget, RuntimeHealth, availabilityOf, readStatus } from "./health.ts";
import { type MachineInventory, machineRow } from "./inventory.ts";
import { createPeerReadinessRoutes, createReadinessRoutes, readinessHere, readinessOfPeer } from "./readiness.ts";

/** Whether a conversation gets an answer: docs/model-machines.md#readiness. */

const CLAUDE_CODEX = "default: claude\nruntimes:\n  claude:\n    kind: claude-code\n  codex:\n    kind: codex-cli\n";
const DEEPSEEK = "providers:\n  ds: { preset: deepseek, apiKeyEnv: DS_KEY, models: [deepseek-v4-pro] }\n";
const OUT: ProbeResult = { installed: true, signedIn: false };
const IN: ProbeResult = { installed: true, signedIn: true };
const NONE: ProbeResult = { installed: false };

/** A Space whose CLIs answer the probe from `cli`; `gateway` is its gateway.yaml. */
async function space(cli: Record<string, ProbeResult>, opts: { runtimes?: string; gateway?: string; probed?: boolean } = {}) {
  const gateway = new ModelGateway({ ...(opts.gateway ? { config: parseGatewayYaml(opts.gateway, { DS_KEY: "sk-x" }).config } : {}), log: () => {} });
  gateway.listen("http://127.0.0.1:1/gw");
  const runtimes = new RuntimeRegistry(parseRuntimesYaml(opts.runtimes ?? CLAUDE_CODEX, {}).config, { gateway: gateway.link });
  const health = new RuntimeHealth({ prober: async (t: ProbeTarget) => cli[t.spec.name] ?? NONE });
  runtimes.setAvailability((m, r) => availabilityOf(health.get(m, r)));
  runtimes.setClaude(() => {
    const c = machineRow(health, runtimes, "", "local").clis.find((x) => x.kind === "claude-code");
    return c?.installed ? "/usr/local/bin/claude" : undefined;
  });
  const probe = async () => {
    await health.probe(runtimes.list().map((r) => ({ machine: "", spec: runtimes.spec(r.name)! })));
    await health.discover([{ machine: "" }]);
  };
  if (opts.probed !== false) await probe();
  const here = () => readinessHere({ health, runtimes, resting: (p) => gateway.restOf(p) });
  return { gateway, health, runtimes, here, probe, said: () => (({ state, canSend }) => ({ state, canSend }))(here()) };
}

describe("this space", () => {
  test("one signed-in CLI is enough, whatever the others are", async () => {
    expect((await space({ claude: OUT, codex: IN })).said()).toEqual({ state: "ready", canSend: true });
  });

  test("CLIs that are there and signed out hold a message; so does a machine with none", async () => {
    const out = await space({ claude: OUT, codex: NONE });
    expect(out.said()).toEqual({ state: "signed-out", canSend: false });
    expect(out.here().clis.slice(0, 2)).toEqual([{ cli: "claude", kind: "claude-code", installed: true, signedIn: false, configured: true }, { cli: "codex", kind: "codex-cli", installed: false, configured: true }]);
    expect((await space({})).said()).toEqual({ state: "none", canSend: false });
  });

  test("before the first probe, and when a probe ran out of time, nothing is held", async () => {
    const early = await space({ claude: OUT }, { probed: false });
    expect(early.said()).toEqual({ state: "unknown", canSend: true });
    await early.probe();
    expect(early.said().state).toBe("signed-out");
    expect((await space({ claude: { installed: true, probeTimedOut: true } })).said()).toEqual({ state: "unknown", canSend: true });
    expect((await space({ claude: { installed: true, ...readStatus("claude-code", 1, "", "network error") } })).said()).toEqual({ state: "unknown", canSend: true });
  });

  test("one that answered while it is called signed out is not: until its sign-in is refused, or a probe has seen it signed in", async () => {
    const cli = { claude: OUT, codex: NONE };
    const s = await space(cli);
    s.health.noteTurn({ runtime: "claude", status: "done", error: null });
    expect(s.said()).toEqual({ state: "unknown", canSend: true });
    await s.probe();
    expect(s.said()).toEqual({ state: "unknown", canSend: true });
    expect(s.health.noteTurn({ runtime: "claude", status: "error", error: "Not logged in · Please run /login" })?.kind).toBe("auth");
    await s.probe();
    expect(s.said()).toEqual({ state: "signed-out", canSend: false });
    // Stopped or out of time: nothing is learned.
    s.health.noteTurn({ runtime: "claude", status: "stopped", error: null });
    await s.probe();
    expect(s.said().state).toBe("signed-out");
    // It was the sign-in that answered: once that is gone, it is.
    cli.claude = IN;
    await s.probe();
    s.health.noteTurn({ runtime: "claude", status: "done", error: null });
    cli.claude = OUT;
    await s.probe();
    expect(s.said().state).toBe("signed-out");
  });

  test("what answered before a restart counts, unless it is long ago or was refused since", async () => {
    const at = Date.now() - 3600_000;
    const after = async (seed: (h: RuntimeHealth) => void) => {
      const s = await space({ claude: OUT, codex: NONE }, { probed: false });
      seed(s.health);
      await s.probe();
      return s.said().state;
    };
    const refused = (when: number) => [{ machine: "", runtime: "claude", at: when, error: "Invalid API key · Please run /login" }];
    expect(await after((h) => h.seed(new Map([["|claude", at]])))).toBe("unknown");
    expect(await after((h) => h.seed(new Map([["|claude", at - 9 * 86400_000]])))).toBe("signed-out");
    expect(await after((h) => (h.seed(new Map([["|claude", at]])), h.seedRefusals(refused(at + 1))))).toBe("signed-out");
    expect(await after((h) => (h.seed(new Map([["|claude", at]])), h.seedRefusals(refused(at - 1))))).toBe("unknown");
  });

  test("a CLI that is signed in but no runtime uses is there, and does not answer yet", async () => {
    const s = await space({ claude: OUT, codex: IN }, { runtimes: "default: claude\nruntimes:\n  claude:\n    kind: claude-code\n" });
    expect(s.said()).toEqual({ state: "signed-out", canSend: false });
    expect(s.here().clis[1]).toMatchObject({ cli: "codex", signedIn: true, configured: false });
  });

  test("a limit is said and never holds: the account may be back before its time", async () => {
    const s = await space({ claude: IN, codex: OUT });
    s.health.note("", "claude", "You've hit your usage limit");
    expect(s.said()).toEqual({ state: "limited", canSend: true });
    expect(s.here().limited).toMatchObject({ name: "claude", kind: "quota" });
  });

  test("the gateway's models answer with a Claude Code that is not signed in, and need one to be there", async () => {
    expect((await space({ claude: OUT }, { gateway: DEEPSEEK })).said()).toEqual({ state: "ready", canSend: true });
    expect((await space({}, { gateway: DEEPSEEK })).said()).toEqual({ state: "needs-claude", canSend: false });
  });

  test("a refused key holds only when nothing else answers, and names the vendor", async () => {
    const s = await space({ claude: OUT }, { gateway: DEEPSEEK });
    s.gateway.keySaid("ds", "refused", "messages", "sk-x");
    expect(s.here()).toMatchObject({ state: "key-refused", canSend: false, refused: [{ provider: "ds", vendor: "DeepSeek" }] });
    s.gateway.keySaid("ds", "taken", "messages", "sk-x");
    expect(s.said().state).toBe("ready");
    const both = await space({ claude: IN }, { gateway: DEEPSEEK });
    both.gateway.keySaid("ds", "refused", "messages", "sk-x");
    expect(both.said().state).toBe("ready");
  });
});

describe("a peer", () => {
  const inventory = (installed: boolean, signedIn: boolean): MachineInventory => ({ machine: "", via: "local", clis: [{ cli: "claude", kind: "claude-code", installed, signedIn, configured: true, runtimes: ["claude"] }] });
  const option = (unavailable?: "signed-out") => ({ value: "claude/junior", runtime: "claude", tier: "junior" as const, model: "sonnet", ...(unavailable ? { unavailable } : {}) });

  test("its own answer stands, under the name this space gives it; one that does not answer holds nothing", async () => {
    const readiness = (await space({ claude: OUT })).here();
    expect(readinessOfPeer({ machine: "box", stale: false, readiness })).toEqual({ ...readiness, machine: "box" });
    expect(readinessOfPeer({ machine: "box", stale: true, readiness })).toMatchObject({ machine: "box", state: "unknown", canSend: true });
  });

  test("an older one is read from its choices and its inventory", () => {
    const of = (options: ReturnType<typeof option>[], inv = inventory(true, false)) => readinessOfPeer({ machine: "box", stale: false, inventory: inv, assistant: { modelOptions: options } });
    expect(of([option()])).toMatchObject({ state: "ready", canSend: true });
    // Worked out here, not said by it: told, and nothing is held for it.
    expect(of([option("signed-out")])).toMatchObject({ state: "signed-out", canSend: true });
    expect(of([], inventory(false, false))).toMatchObject({ state: "none", canSend: true });
    expect(readinessOfPeer({ machine: "box", stale: false })).toMatchObject({ state: "unknown", canSend: true });
  });
});

describe("the routes", () => {
  const post = (body: unknown, token?: string) => new Request("http://127.0.0.1/api/model/readiness", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });

  test("GET lists this space first; POST looks again here or on a peer, for the operator only", async () => {
    const s = await space({ claude: OUT });
    const done: string[] = [];
    const routes = createReadinessRoutes({
      name: "study",
      here: s.here,
      peers: () => [{ machine: "box", stale: true }],
      recheck: async () => void done.push("here"),
      recheckPeer: async (m) => (done.push(m), m === "box"),
      manager: managerGuard({ token: "op", isOther: () => false }),
    })["/api/model/readiness"];
    const got = (await routes.GET().json()) as { name: string; machines: { machine: string; state: string }[] };
    expect(got.name).toBe("study");
    expect(got.machines.map((m) => [m.machine, m.state])).toEqual([["", "signed-out"], ["box", "unknown"]]);
    expect((await routes.POST(post({}))).status).toBe(401);
    expect((await routes.POST(post({}, "op"))).status).toBe(200);
    expect((await routes.POST(post({ machine: "box" }, "op"))).status).toBe(200);
    expect((await routes.POST(post({ machine: "nowhere" }, "op"))).status).toBe(404);
    expect(done).toEqual(["here", "box", "nowhere"]);
  });

  test("a hub's request looks again and answers for this space alone", async () => {
    const s = await space({ claude: OUT });
    let looked = 0;
    const r = await createPeerReadinessRoutes({ here: s.here, recheck: async () => void looked++ })["/api/model/readiness"].POST();
    expect(await r.json()).toMatchObject({ ok: true, machine: "", state: "signed-out" });
    expect(looked).toBe(1);
  });
});
