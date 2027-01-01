import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { createAgents } from "../agents/api.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import type { AgentView } from "../panel/view.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { workspacePaths } from "../workspace.ts";
import { createAssistantRoutes } from "./api.ts";
import { effectiveChoice, pickError, type MachineOptions, type PeerSource } from "./options.ts";
import { AssistantChoices } from "./store.ts";

const peerAgent = (app: string, name: string, runtime: string, values: string[]): AgentView => ({
  id: `${app}/${name}`, app, name, title: name, avatar: "", appIcon: "", runtime,
  modelOptions: values.map((value) => ({ value, runtime: value.split("/")[0]!, tier: value.split("/")[1] as "basic", model: "m" })),
});

/** A peer hub with david answering (Codex, Claude) and eric down since its last refresh. */
const fakePeers = (): PeerSource => {
  const clients: Record<string, ReturnType<PeerSource["get"]>> = {
    david: {
      health: () => "ok", error: undefined,
      snapshot: {
        agents: [peerAgent("board", "analyst", "codex", ["codex/basic", "codex/advanced", "dsh/basic"]), peerAgent("other", "helper", "codex", ["codex/basic"])],
        inventory: { machine: "", via: "local", clis: [{ cli: "codex", kind: "codex-cli", configured: true, runtimes: ["codex"] }, { cli: "dsh", kind: "deepseek-harness", configured: true, runtimes: ["dsh"] }] },
      },
    },
    eric: { health: () => "down", error: "connect ECONNREFUSED", snapshot: { agents: [peerAgent("board", "analyst", "claude", ["claude/basic"])], inventory: undefined } },
    seoul: { health: () => "ok", error: undefined, snapshot: { agents: [peerAgent("space", "engineer", "codex", ["codex/basic", "codex/advanced"])], implicitAgents: [peerAgent("topics", "assistant", "codex", ["codex/basic"])], inventory: undefined } },
  };
  return { names: () => Object.keys(clients), get: (name) => clients[name] };
};

let home = "";
let routes: ReturnType<typeof createAssistantRoutes>;
let choices: AssistantChoices;
const tokens: Record<string, string> = { "tok-board": "board", "tok-other": "other" };

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "space-assistant-"));
  const ws = workspacePaths(home);
  const board = join(ws.apps, "board");
  await Bun.write(join(board, "space.yaml"), "name: board\nagents:\n  - { name: analyst, runtime: claude, model: advanced }\n  - { name: plain }\n");
  const registry = new AppRegistry();
  await registry.set(await loadManifest(board));
  const db = new Database(":memory:");
  const runtimes = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: [], chatArgs: [] }, { name: "codex", kind: "codex-cli", bin: [] }] });
  const agents = createAgents({ ws, registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runs: new RunRegistry(db), runtimes });
  choices = new AssistantChoices(db);
  routes = createAssistantRoutes({
    choices, name: "mac", local: (app, agent) => agents.localChoices(app, agent), peers: fakePeers(),
    callerApp: async (req) => {
      const t = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      return t ? tokens[t] ?? "" : null;
    },
  });
});
afterAll(() => removeTemp(home));

type Answer = { ok: boolean; error?: string; machines: MachineOptions[]; choice: { machine: string; model: string } | null; picked: Record<string, string>; effective: ReturnType<typeof effectiveChoice> };
const get = async (app: string, agent: string, token?: string) => {
  const r = await routes["/api/assistant/options"]!.GET!(new Request(`http://x/api/assistant/options?app=${app}&agent=${agent}`, token ? { headers: { authorization: `Bearer ${token}` } } : {}) as never);
  return { status: r.status, body: (await r.json()) as Answer };
};
const put = async (body: unknown, token?: string) => {
  const r = await routes["/api/assistant/choice"]!.PUT!(new Request("http://x/api/assistant/choice", { method: "PUT", body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} }) as never);
  return { status: r.status, body: (await r.json()) as Answer };
};

describe("GET /api/assistant/options", () => {
  test("lists this machine first, then the peers with the agent, an offline one marked with its reason", async () => {
    const { status, body } = await get("board", "analyst");
    expect(status).toBe(200);
    expect(body.machines.map((m) => [m.machine, m.name, m.online])).toEqual([["", "mac", true], ["david", "david", true], ["eric", "eric", false]]);
    const [mac, david, eric] = body.machines;
    // This machine's options are GET /api/agents' modelOptions; Claude Code and Codex take images.
    expect(mac!.models!.map((o) => o.value)).toEqual(["claude/basic", "claude/junior", "claude/intermediate", "claude/advanced", "codex/basic", "codex/junior", "codex/intermediate", "codex/advanced"]);
    expect(mac!.models!.every((o) => o.images)).toBe(true);
    expect(mac!.default).toEqual({ runtime: "claude", model: "claude/advanced", source: "manifest" });
    // A peer's come from its snapshot; DeepSeek Harness takes images in an interactive turn, which the panel's and the widget's are.
    expect(david!.models!.map((o) => [o.value, o.images])).toEqual([["codex/basic", true], ["codex/advanced", true], ["dsh/basic", true]]);
    expect(david!.default).toEqual({ runtime: "codex", source: "default" });
    expect(eric!.reason).toBe("connect ECONNREFUSED");
    // Without inventory the runtime's kind is unknown: no images.
    expect(eric!.models!.map((o) => o.images)).toEqual([false]);
    expect(body.choice).toBeNull();
    expect(body.effective).toEqual({ machine: "", runtime: "claude", model: "", source: "manifest" });
  });

  test("an agent with no declaration runs on the Space's default", async () => {
    const { body } = await get("board", "plain");
    expect(body.machines.map((m) => m.machine)).toEqual([""]);
    expect(body.effective).toEqual({ machine: "", runtime: "claude", model: "", source: "default" });
  });

  test("an agent only a peer has lists that peer alone; an unknown one is 404, a missing name 400", async () => {
    expect((await get("other", "helper")).body.machines.map((m) => m.machine)).toEqual(["david"]);
    expect((await get("board", "nobody")).status).toBe(404);
    expect((await get("", "analyst")).status).toBe(400);
  });

  test("the assistant of a peer's app without an agent is offered there, and its model is kept", async () => {
    expect((await get("topics", "assistant")).body.machines.map((m) => m.machine)).toEqual(["seoul"]);
    expect((await put({ app: "topics", agent: "assistant", machine: "seoul", model: "codex/basic" })).body.picked).toEqual({ seoul: "codex/basic" });
  });

  test("the Space's own agents are listed too", async () => {
    const { status, body } = await get("space", "assistant");
    expect(status).toBe(200);
    expect(body.machines[0]!.models!.length).toBeGreaterThan(0);
  });
});

describe("PUT /api/assistant/choice", () => {
  test("a pick is stored, takes effect, and clears", async () => {
    let r = await put({ app: "board", agent: "analyst", machine: "david", model: "codex/advanced" });
    expect(r.status).toBe(200);
    expect(r.body.choice).toMatchObject({ machine: "david", model: "codex/advanced" });
    expect(r.body.effective).toEqual({ machine: "david", runtime: "codex", model: "codex/advanced", source: "choice" });
    expect((await get("board", "analyst")).body.effective.source).toBe("choice");
    r = await put({ app: "board", agent: "analyst", machine: null, model: "" });
    expect(r.body.choice).toBeNull();
    expect(r.body.effective.source).toBe("manifest");
  });

  test("each machine keeps its own model, the Developer's too, which a peer does not list", async () => {
    const dev = { app: "space", agent: "developer" };
    expect((await get("space", "developer")).body.machines.map((m) => m.machine)).toEqual(["", "seoul"]);
    await put({ ...dev, machine: "", model: "claude/basic" });
    expect((await put({ ...dev, machine: "seoul", model: "codex/advanced" })).body.picked).toEqual({ "": "claude/basic", seoul: "codex/advanced" });
    // One the machine offers no more is not what a conversation begins with.
    choices.set("space", "developer", { machine: "seoul", model: "gone/basic" });
    expect((await get("space", "developer")).body.picked).toEqual({ "": "claude/basic" });
  });

  test("a pick that is not offered is refused", async () => {
    expect((await put({ app: "board", agent: "analyst", machine: "", model: "dsh/basic" })).status).toBe(400);
    expect((await put({ app: "board", agent: "analyst", machine: "seoul", model: "" })).status).toBe(400);
    expect((await put({ app: "board", agent: "analyst", machine: 3 })).status).toBe(400);
    expect((await put({ app: "board", agent: "nobody", model: "" })).status).toBe(404);
    // An offline machine is still listed, so it may be picked; what is in effect falls back.
    const r = await put({ app: "board", agent: "analyst", machine: "eric", model: "claude/basic" });
    expect(r.status).toBe(200);
    expect(r.body.effective).toEqual({ machine: "", runtime: "claude", model: "", source: "manifest", fallback: { machine: "eric", model: "claude/basic", reason: "machine-offline" } });
    await put({ app: "board", agent: "analyst" });
  });

  test("an app's token reaches only its own app's agents; another credential none", async () => {
    expect((await get("board", "analyst", "tok-board")).status).toBe(200);
    expect((await put({ app: "board", agent: "analyst", model: "claude/basic" }, "tok-board")).status).toBe(200);
    expect((await get("board", "analyst", "tok-other")).status).toBe(403);
    expect((await put({ app: "board", agent: "analyst", model: "" }, "tok-other")).status).toBe(403);
    expect((await get("other", "helper", "tok-board")).status).toBe(403);
    expect((await get("board", "analyst", "tok-unknown")).status).toBe(403);
    expect((await get("space", "assistant", "tok-board")).status).toBe(403);
    // The owner reads what the app stored.
    expect((await get("board", "analyst")).body.choice).toMatchObject({ machine: "", model: "claude/basic" });
    await put({ app: "board", agent: "analyst" });
  });
});

describe("effectiveChoice", () => {
  const machine = (machine: string, online: boolean, models: { value: string; unavailable?: "signed-out" }[] | null): MachineOptions => ({
    machine, name: machine || "mac", local: !machine, online, runtime: "claude", default: { runtime: "claude", source: "default" },
    models: models && models.map((m) => ({ runtime: m.value.split("/")[0]!, tier: "basic", model: "m", images: true, ...m })),
  });
  const machines = [machine("", true, [{ value: "claude/basic" }, { value: "codex/basic", unavailable: "signed-out" }]), machine("david", true, null), machine("eric", false, [])];

  test("no pick: the first machine that answers, on its default", () => {
    expect(effectiveChoice([machine("eric", false, []), machine("david", true, null)], undefined)).toEqual({ machine: "david", runtime: "claude", model: "", source: "default" });
  });

  test("a pick of a machine alone runs there on its default", () => {
    expect(effectiveChoice(machines, { machine: "david", model: "" })).toEqual({ machine: "david", runtime: "claude", model: "", source: "default" });
  });

  test("a stored pick no longer offered falls back and says why", () => {
    expect(effectiveChoice(machines, { machine: "gone", model: "claude/basic" }).fallback).toEqual({ machine: "gone", model: "claude/basic", reason: "machine-gone" });
    expect(effectiveChoice(machines, { machine: "eric", model: "" }).fallback?.reason).toBe("machine-offline");
    const gone = effectiveChoice(machines, { machine: "", model: "claude/fable" });
    expect(gone).toEqual({ machine: "", runtime: "claude", model: "", source: "default", fallback: { machine: "", model: "claude/fable", reason: "model-gone" } });
    expect(effectiveChoice(machines, { machine: "", model: "codex/basic" }).fallback?.reason).toBe("model-unavailable");
    expect(effectiveChoice(machines, { machine: "david", model: "codex/basic" }).fallback?.reason).toBe("model-gone");
  });
  test("a model of the machine's gateway is a pick like any; gone, the default is in effect and the pick is refused", () => {
    const value = "model_gateway/minimax/MiniMax-M3";
    const m = { ...machine("box", true, []), gateway: { models: [{ value, model: "minimax/MiniMax-M3", vendor: "MiniMax" }] } };
    expect(effectiveChoice([m], { machine: "box", model: value })).toEqual({ machine: "box", runtime: "model_gateway", model: value, source: "choice" });
    expect(pickError([m], { machine: "box", model: value })).toBeNull();
    // On another harness the machine has, and not on one it lacks.
    const own = "space_harness/minimax/MiniMax-M3";
    const runs = { space_harness: "space-harness", model_gateway: "claude-code" } as const;
    expect(pickError([m], { machine: "box", model: own })).toBeTruthy();
    expect(effectiveChoice([{ ...m, gateway: { ...m.gateway, runs } }], { machine: "box", model: own })).toMatchObject({ runtime: "space_harness", model: own });
    const lacks = { ...m, gateway: { models: [{ ...m.gateway.models[0]!, value: own }], runs, missing: "claude-code" as const } };
    expect(pickError([lacks], { machine: "box", model: own })).toBeNull();
    expect(pickError([lacks], { machine: "box", model: value })).toBeTruthy();
    const without = { ...m, gateway: { models: [] } };
    expect(effectiveChoice([without], { machine: "box", model: value }).fallback?.reason).toBe("model-gone");
    expect(pickError([without], { machine: "box", model: value })).toBe("minimax/MiniMax-M3 is no longer in the model gateway; pick another model");
  });
});
