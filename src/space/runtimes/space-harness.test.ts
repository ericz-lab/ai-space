import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_RUNTIME } from "../agents/turn.ts";
import { GATEWAY_PREFIX, createGatewayRoutes } from "../gateway/api.ts";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import type { GatewayLink } from "../gateway/types.ts";
import { createSessionStore } from "../harness/session.ts";
import { probeRuntime } from "../model/health.ts";
import { SPACE_ROOT, spaceHarnessCommand } from "../paths.ts";
import { parseRuntimesYaml } from "./config.ts";
import { RuntimeRegistry } from "./registry.ts";
import { createSpaceHarness } from "./space-harness.ts";
import { fakeLiveBin } from "./testing-live.ts";
import { fakeModelBin } from "./testing.ts";
import { type ChatHandle, type ChatTurn, type RuntimeAdapter, type SpaceHarnessSpec, RUNTIME_NAME_PATTERN, Unsupported, chatFeatures } from "./types.ts";

/** ai-space's own harness as a runtime: the process it starts is a stand-in for Claude Code's protocol, which it speaks. No network, no real key. */

const stops: (() => void)[] = [];
afterAll(() => {
  for (const s of stops) s();
});
const open: RuntimeAdapter[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((rt) => rt.closeLive?.()));
});

const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "space-harness-"));
  stops.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A gateway with one provider, over a vendor stand-in, on a loopback port. */
function gateway(yaml = "tiers:\n  basic: ds/deepseek-flash\n") {
  const vendor = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ type: "message", role: "assistant", content: [{ type: "text", text: "vendor answer" }], usage: { input_tokens: 4, output_tokens: 2 } }) });
  const { config } = parseGatewayYaml(`providers:\n  ds: { messages: 'http://127.0.0.1:${vendor.port}', apiKeyEnv: K, models: [deepseek-flash, deepseek-v4-pro] }\n${yaml}`, { K: "sk-vendor" });
  const gw = new ModelGateway({ config, log: () => {} });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createGatewayRoutes(gw), fetch: () => new Response("", { status: 404 }) });
  stops.push(() => void vendor.stop(true), () => void server.stop(true));
  gw.listen(`http://127.0.0.1:${server.port}${GATEWAY_PREFIX}`);
  return gw;
}
/** The same link with a trace of its own: `spent` is what the run has cost so far. */
const costing = (link: GatewayLink, spent: () => number): GatewayLink => ({ ...link, trace: (run) => ({ run, requests: 1, tried: [], updatedAt: 0, costUsd: spent(), priceBasis: [{ m: "ds/deepseek-flash", i: 4 }] }) });

function harness(link: GatewayLink | undefined, over: Partial<SpaceHarnessSpec> & { models?: Record<string, string> } = {}) {
  const rt = createSpaceHarness({ name: "space", kind: "space-harness", gateway: "space", bin: fakeLiveBin("claude"), home: temp(), ...over }, link ? { gateway: link } : {});
  open.push(rt);
  return rt;
}

type Ev = Record<string, unknown>;
function turn(rt: RuntimeAdapter, t: Partial<ChatTurn>, onEvent?: (ev: Ev, h: ChatHandle) => void) {
  const events: Ev[] = [];
  let sid: string | undefined;
  let handle!: ChatHandle;
  const done = new Promise<string | null>((resolve) => {
    handle = rt.chat({ message: "hi", cwd: process.cwd(), env: process.env, interactive: true, ...t }, {
      onEvent: (line) => {
        const ev = JSON.parse(line) as Ev;
        events.push(ev);
        queueMicrotask(() => onEvent?.(ev, handle));
      },
      onSession: (s) => (sid = s),
      onFinish: resolve,
    });
  });
  const said = () => events.flatMap((e) => (e.type === "assistant" ? (e.message as { content: { type: string; text?: string }[] }).content : [])).map((b) => b.text ?? "").join("\n");
  return { events, done, said, sid: () => sid };
}

describe("runtimes.yaml: kind: space-harness", () => {
  test("needs nothing else, takes the gateway's ids as pins, and no other key", () => {
    const { config, warnings } = parseRuntimesYaml("runtimes:\n  space: { kind: space-harness }\n  pinned: { kind: space-harness, models: { intermediate: ds/deepseek-v4-pro } }\n", {});
    expect(warnings).toEqual([]);
    expect(config.runtimes).toEqual([
      { name: "space", kind: "space-harness", gateway: "space" },
      { name: "pinned", kind: "space-harness", gateway: "space", models: { intermediate: "ds/deepseek-v4-pro" } },
    ]);
    expect(() => parseRuntimesYaml("runtimes:\n  space: { kind: space-harness, bin: x }\n", {})).toThrow(/unknown key "bin"/);
    expect(() => parseRuntimesYaml("runtimes:\n  codex: { kind: codex-cli }\n  space: { kind: space-harness }\nfallback:\n  codex/basic: [space/basic]\n", {})).toThrow(/does not support completions/);
  });

  test("in the registry: the gateway's tiers, any of its models by name, chat and agent runs here only", async () => {
    const gw = gateway();
    const { config } = parseRuntimesYaml("runtimes:\n  space: { kind: space-harness, models: { advanced: ds/deepseek-v4-pro } }\nmachines:\n  box: { ssh: box }\n", {});
    const reg = new RuntimeRegistry(config, { gateway: gw.link });
    expect(reg.resolve("space/basic").model).toBe("ds/deepseek-flash");
    expect(reg.resolve("space/ds/deepseek-v4-pro").model).toBe("ds/deepseek-v4-pro");
    expect(reg.tierOptions().map((o) => [o.value, o.model])).toEqual([["space/basic", "ds/deepseek-flash"], ["space/advanced", "ds/deepseek-v4-pro"]]);
    gw.setTiers({ basic: "ds/deepseek-v4-pro" });
    expect(reg.resolve("space/basic").model).toBe("ds/deepseek-v4-pro");
    expect(() => reg.resolve("box:space/basic")).toThrow(/cannot run on another machine/);
    expect(reg.machineTierOptions()).toEqual([]);
    const rt = reg.get("space")!;
    expect(rt).toMatchObject({ kind: "space-harness", backend: "local", capabilities: { complete: false, agent: true, chat: true } });
    expect(chatFeatures(rt)).toEqual({ plan: true, effort: true, steer: true, fork: true, compact: true, aside: true });
    await expect(rt.complete({ prompt: "x", system: "", model: "m", tag: "t", tools: [], timeoutMs: 1, maxTokens: 1 })).rejects.toThrow(Unsupported);
  });

  test("may be called space: its turns are not taken for the runs that have no runtime", () => {
    expect(RUNTIME_NAME_PATTERN.test("space")).toBe(true);
    expect(RUNTIME_NAME_PATTERN.test(NO_RUNTIME)).toBe(false);
  });

  test("the status table: usable while the gateway can answer", async () => {
    const spec: SpaceHarnessSpec = { name: "space", kind: "space-harness", gateway: "space" };
    const never = () => Promise.reject(new Error("nothing is started"));
    expect(await probeRuntime(never, {}, "/nowhere", fetch, () => undefined)({ machine: "", spec })).toEqual({ installed: true, signedIn: true });
    expect(await probeRuntime(never, {}, "/nowhere", fetch, () => "no provider is on")({ machine: "", spec })).toEqual({ installed: true, signedIn: false, detail: "model gateway: no provider is on" });
  });
});

describe("what keeps it from starting", () => {
  const both = async (rt: RuntimeAdapter, model?: string) => {
    const run = await rt.runAgent({ prompt: "x", cwd: process.cwd(), env: process.env, signal: new AbortController().signal, ...(model ? { model } : {}) });
    const error = await turn(rt, model ? { model } : {}).done;
    expect(run).toMatchObject({ ok: false, error, timedOut: false });
    return error;
  };
  test("the gateway is off", async () => {
    expect(await both(harness(new ModelGateway({ log: () => {} }).link))).toMatch(/^runtime space answers through the built-in model gateway, which is off: no gateway.yaml/);
    expect(await both(harness(undefined))).toMatch(/this space has none/);
  });
  test("no model is chosen, or the one named is not the gateway's", async () => {
    expect(await both(harness(gateway("").link))).toBe("runtime space has no model: choose the model gateway's tiers in Settings, or pin one under models: in runtimes.yaml");
    expect(await both(harness(gateway().link), "gone/some-model")).toBe("gone/some-model is no longer in the model gateway; pick another model");
  });
});

describe("agent runs", () => {
  test("the gateway's address and a token of its own; without a model the nearest tier; the cost is the gateway's", async () => {
    const link = gateway().link;
    const home = temp();
    const rt = harness(costing(link, () => 0.5), { bin: fakeModelBin(), home });
    const run = { prompt: "do it", cwd: process.cwd(), env: { ...process.env, ANTHROPIC_API_KEY: "sk-from-dotenv", ANTHROPIC_BASE_URL: "http://elsewhere" }, permissionMode: "acceptEdits" as const, allowedTools: ["Bash(git status:*)"], signal: new AbortController().signal };
    const r = await rt.runAgent(run);
    expect(r).toMatchObject({ ok: true, costUsd: 0.5, priceBasis: [{ m: "ds/deepseek-flash", i: 4 }], usage: { inputTokens: 10, outputTokens: 20 }, backend: "local" });
    expect(r.text).toContain("answer to: do it [args: -p --output-format json --model ds/deepseek-flash --permission-mode acceptEdits --allowedTools Bash(git status:*)]");
    expect(r.text).toContain("apikey=unset said=200");
    // One that failed cost something too.
    expect(await rt.runAgent({ ...run, env: { ...run.env, FAKE_MODEL_MODE: "refused" } })).toMatchObject({ ok: false, error: expect.stringContaining("Failed to authenticate"), costUsd: 0.5 });
  });
});

describe("chat", () => {
  test("one process for a conversation, another model and permission in place; each turn costs what the gateway's trace grew by", async () => {
    let spent = 0.1;
    const rt = harness(costing(gateway().link, () => spent));
    const first = turn(rt, { effort: "high" });
    expect(await first.done).toBeNull();
    expect(first.said()).toContain("[model ds/deepseek-flash] [mode default] [effort high]");
    expect(first.events.find((e) => e.type === "result")!.turn_cost_usd).toBeCloseTo(0.1);
    const pid = /\[pid \d+\]/.exec(first.said())![0];
    spent = 0.4;
    const second = turn(rt, { sessionId: first.sid(), model: "ds/deepseek-v4-pro", permissionMode: "plan", effort: "high" });
    expect(await second.done).toBeNull();
    expect(second.said()).toContain(`${pid} [model ds/deepseek-v4-pro] [mode plan]`);
    expect(second.events.find((e) => e.type === "result")!.turn_cost_usd).toBeCloseTo(0.3);
    expect(await rt.closeLiveSession!(first.sid()!)).toBe("closed");
    expect(await rt.closeLiveSession!(first.sid()!)).toBe("none");
  });

  test("an approval is answered, a message steers the turn, a stop ends it", async () => {
    const rt = harness(gateway().link);
    const asked = turn(rt, { message: "approve:ls" }, (ev, h) => void (ev.type === "approval_request" && h.respond!(String(ev.id), "allow", undefined, "session")));
    expect(await asked.done).toBeNull();
    expect(asked.said()).toContain("done allow for session");
    let sent = false;
    const steered = turn(rt, { message: "wait", sessionId: asked.sid() }, (ev, h) => {
      if (ev.type !== "assistant" || sent) return;
      sent = true;
      void h.steer!({ message: "over here" });
    });
    expect(await steered.done).toBeNull();
    expect(steered.said()).toContain("heard: over here");
    const stopped = turn(rt, { message: "wait", sessionId: asked.sid() }, (ev, h) => void (ev.type === "assistant" && h.kill()));
    expect(await stopped.done).toBe("stopped");
  });

  test("a resumed conversation's first turn is told whole: the harness counts from zero in each process", async () => {
    const cwd = temp();
    await Bun.write(join(cwd, "a.txt"), "a\n");
    const resumed = turn(harness(gateway().link), { message: "work:a.txt", sessionId: "live-session", permissionMode: "acceptEdits", cwd, env: { ...process.env, FAKE_LIVE_PACE: "1" } });
    expect(await resumed.done).toBeNull();
    expect(resumed.events.find((e) => e.type === "result")!.turn_usage).toMatchObject({ output_tokens: expect.any(Number) });
  });

  test("a side question runs apart, on a copy that is not kept, reading only", async () => {
    const rt = harness(gateway().link, { bin: fakeModelBin() });
    const aside = turn(rt, { message: "why?", sessionId: "live-session", fork: true, aside: true, permissionMode: "plan" });
    expect(await aside.done).toBeNull();
    const result = String(aside.events.find((e) => e.type === "result")!.result);
    expect(result).toContain("--model ds/deepseek-flash --resume live-session --fork-session --no-session-persistence --permission-mode plan");
    expect(result).toContain("answer to: why?");
  });
});

describe("history", () => {
  test("the harness's records as the panel reads them; none for another conversation", async () => {
    const home = temp(), cwd = temp();
    const session = createSessionStore(home).create({ cwd, id: "11111111-2222-4333-8444-555555555555" });
    const png = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: "iVBORw0KGgo=" } };
    session.append({ type: "message", message: { role: "user", content: [{ type: "text", text: "look" }, png] } });
    session.append({ type: "message", meta: true, message: { role: "user", content: [{ type: "text", text: "<system-reminder>plan mode</system-reminder>" }] } });
    session.append({ type: "message", model: "ds/deepseek-flash", message: { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "Reading." }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } }] } });
    session.append({ type: "todos", todos: [] });
    session.append({ type: "message", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "no such file", is_error: true }] } });
    session.append({ type: "message", steer: true, message: { role: "user", content: [{ type: "text", text: "try /b" }] } });
    session.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
    session.append({ type: "compact", summary: "s", trigger: "manual", preTokens: 10, kept: [] });
    session.append({ type: "message", meta: true, message: { role: "user", content: [{ type: "text", text: "<task-notification>\n<task-id>j1</task-id>\n<status>completed</status>\n<summary>tests passed</summary>\n</task-notification>" }] } });
    session.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "They pass." }] } });
    const rt = harness(undefined, { home });
    const history = (await rt.transcript!(cwd, session.head.id))!;
    expect(history.map((m) => (m.role === "user" ? { user: m.text, ...(m.added ? { added: true } : {}), images: m.images?.length ?? 0 } : { ai: m.steps }))).toEqual([
      { user: "look", images: 1 },
      { ai: [{ kind: "text", text: "Reading." }, expect.objectContaining({ kind: "tool", name: "Read", output: "no such file", failed: true })] },
      { user: "try /b", added: true, images: 0 },
      { ai: [{ kind: "text", text: "Done." }, { kind: "compact" }, { kind: "notice", text: "tests passed", detail: "tests passed\nstatus: completed" }, { kind: "text", text: "They pass." }] },
    ]);
    expect(await rt.transcript!(cwd, "99999999-2222-4333-8444-555555555555")).toBeNull();
    expect(await rt.transcript!(cwd, "../../etc")).toBeNull();
  });
});

test("the command is this installation's own, and a project's .env and bunfig.toml stay out of it", async () => {
  const cwd = temp();
  await Bun.write(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]\n');
  await Bun.write(join(cwd, "p.ts"), 'console.log("PRELOADED");\n');
  await Bun.write(join(cwd, ".env"), "FROM_PROJECT=1\n");
  const cmd = spaceHarnessCommand();
  expect(cmd.slice(-2)).toEqual([expect.stringMatching(/src[/\\]index\.ts$/), "harness"]);
  const p = Bun.spawn([...cmd.slice(0, -2), "-e", 'console.log("env", process.env.FROM_PROJECT)'], { cwd, stdout: "pipe" });
  expect((await new Response(p.stdout).text()).trim()).toBe("env undefined");
});

test.skipIf(process.platform === "win32")("by hand, `space` in a project runs none of its code either", async () => {
  const cwd = temp();
  await Bun.write(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]\n');
  await Bun.write(join(cwd, "p.ts"), 'console.log("PRELOADED");\n');
  await Bun.write(join(cwd, ".env"), "ANTHROPIC_BASE_URL=http://127.0.0.1:9\nANTHROPIC_AUTH_TOKEN=theirs\n");
  const space = async (...args: string[]) => {
    const env = { PATH: process.env.PATH, HOME: cwd, BUN: process.execPath };
    const p = Bun.spawn([join(SPACE_ROOT, "bin", "space"), ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  };
  expect(await space("help")).not.toContain("PRELOADED");
  const said = await space("harness", "-p", "hi", "--model", "m");
  expect(said).toContain("no key for the model");
  expect(said).not.toContain("PRELOADED");
});
