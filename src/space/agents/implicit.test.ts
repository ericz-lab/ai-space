import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import type { AgentView } from "../panel/view.ts";
import { loadManifest, type Manifest } from "../manifest/manifest.ts";
import type { ChatCallbacks, ChatTurn } from "../runtimes/types.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgents } from "./api.ts";
import { agentOf, appSource, codePrompt } from "./implicit.ts";
import { RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

/** A Space with `board` (an agent of its own), `gems` (none) and what a test writes to app-src/, on a runtime that records its turns. */
async function space() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "space-implicit-")));
  cleanups.push(() => removeTemp(home));
  const ws = workspacePaths(home);
  const app = async (name: string, yaml: string, guide = "") => {
    await mkdir(join(ws.apps, name), { recursive: true });
    await Bun.write(join(ws.apps, name, "space.yaml"), yaml);
    if (guide) await Bun.write(join(ws.apps, name, "AGENTS.md"), guide);
  };
  await app("board", "name: board\ntitle: Board\nagents:\n  - { name: analyst }\n");
  await app("gems", "name: gems\ntitle: Gems\ndescription: Minerals in pictures.\nicon: icon.svg\ni18n: { zh: { title: 宝石匣 } }\n", "Add a stone with `bun cli.ts add`.");
  const registry = new AppRegistry();
  for (const name of ["board", "gems"]) await registry.set(await loadManifest(join(ws.apps, name)));
  const turns: ChatTurn[] = [];
  const runtimes = claudeOnly([process.execPath, "unused"]);
  const chat = (turn: ChatTurn, cb: ChatCallbacks) => {
    turns.push(turn);
    const sid = turn.sessionId ?? crypto.randomUUID();
    cb.onSession?.(sid);
    cb.onEvent(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
    cb.onFinish(null);
    return { kill() {} };
  };
  Object.assign(runtimes.default!, { chat });
  const db = new Database(":memory:");
  const sessions = new SessionStore(db);
  let held = 0;
  const agents = createAgents({
    ws, registry, layout: new LayoutStore(db), sessions, runs: new RunRegistry(db), runtimes, apiUrl: "http://127.0.0.1:1",
    agentCallers: ["hive"], holdApp: async () => { held++; return () => {}; },
    callerApp: async (req) => { const t = req.headers.get("authorization")?.slice(7); return t ? { gems: "gems", hive: "hive" }[t] ?? "" : null; },
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: agents.routes });
  cleanups.push(() => { server.stop(true); });
  const call = (path: string, init: RequestInit = {}) => fetch(new URL(path, server.url), init);
  const say = async (agent: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const res = await call(`/api/agents/${agent}/chat`, { method: "POST", headers, body: JSON.stringify({ message: "hi", ...body }) });
    await res.text();
    return res.status;
  };
  const list = async (path: string, headers: Record<string, string> = {}): Promise<AgentView[]> => (await (await call(path, { headers })).json()).agents;
  return { ws, registry, sessions, turns, agents, call, say, list, held: () => held, source: (name: string, yaml: string) => Bun.write(join(home, "app-src", name, "space.yaml"), yaml) };
}

test("an app that declares no agent is listed with an assistant only when asked, to the owner only", async () => {
  const s = await space();
  expect((await s.list("/api/agents")).map((a) => a.id)).not.toContain("gems/assistant");
  const all = await s.list("/api/agents?implicit=1");
  expect(all.find((a) => a.id === "gems/assistant")).toMatchObject({ title: "Gems", implicit: true, i18n: { zh: { title: "宝石匣" } }, runtime: "claude" });
  expect(all.map((a) => a.id)).not.toContain("board/assistant");
  expect((await s.list("/api/agents?implicit=1", { authorization: "Bearer gems" })).map((a) => a.id)).not.toContain("gems/assistant");
  expect(await s.agents.runtimeOf("gems/assistant")).toBe("claude");
  expect(s.agents.localChoices("gems", "assistant")?.runtime).toBe("claude");
});

test("the assistant answers the owner, never an app's token; an app with agents of its own has none", async () => {
  const s = await space();
  expect(await s.say("gems/assistant")).toBe(200);
  expect(await s.say("gems/assistant", {}, { authorization: "Bearer gems" })).toBe(403);
  expect(await s.say("gems/assistant", {}, { authorization: "Bearer hive" })).toBe(403);
  expect((await s.call("/api/agents/gems/assistant/sessions", { headers: { authorization: "Bearer gems" } })).status).toBe(403);
  expect(await s.say("board/assistant")).toBe(404);
});

test("it works in the app's source when there is one, holds no version, and a conversation stays where it began", async () => {
  const s = await space();
  const installed = join(s.ws.apps, "gems");
  await Bun.write(join(installed, ".env"), "FROM=installed\n");
  await s.say("gems/assistant");
  expect(s.turns[0]).toMatchObject({ cwd: installed });
  expect(s.turns[0]!.systemPrompt).toContain("Add a stone with `bun cli.ts add`.");
  const sid = s.sessions.list("gems/assistant")[0]!.sid;
  expect(s.sessions.cwdOf("gems/assistant", sid)).toBe(installed);

  await s.source("gems", "name: gems\n");
  await Bun.write(join(s.ws.home, "app-src", "gems", ".env"), "FROM=source\n");
  await s.say("gems/assistant");
  const src = join(s.ws.home, "app-src", "gems");
  expect(s.turns[1]!.cwd).toBe(src);
  expect(s.turns[1]!.workDirs).toBeUndefined();
  expect(s.turns[1]!.env?.FROM).toBe("installed"); // its commands act on the installed app
  await s.say("gems/assistant", { sessionId: sid });
  expect(s.turns[2]).toMatchObject({ cwd: installed, workDirs: [src] });
  expect(s.held()).toBe(0);
});

test("a conversation goes on after the app declared agents of its own, also one with the assistant's name", async () => {
  const s = await space();
  await s.source("gems", "name: gems\n");
  await s.say("gems/assistant");
  const sid = s.sessions.list("gems/assistant")[0]!.sid;
  const src = join(s.ws.home, "app-src", "gems");
  const declare = async (name: string) => {
    await Bun.write(join(s.ws.apps, "gems", "space.yaml"), `name: gems\nagents:\n  - { name: ${name} }\n`);
    await s.registry.set(await loadManifest(join(s.ws.apps, "gems")));
  };
  await declare("curator");
  expect((await s.list("/api/agents?implicit=1")).map((a) => a.id)).not.toContain("gems/assistant");
  expect(await s.say("gems/assistant")).toBe(404); // no new one
  expect(await s.say("gems/assistant", { sessionId: sid }, { authorization: "Bearer gems" })).toBe(403);
  expect(await s.say("gems/assistant", { sessionId: sid })).toBe(200);
  expect(s.turns.at(-1)).toMatchObject({ cwd: src, sessionId: sid });
  await declare("assistant");
  expect(await s.say("gems/assistant", { sessionId: sid })).toBe(200);
  expect(s.turns.at(-1)).toMatchObject({ cwd: src, sessionId: sid });
});

test("a conversation says when to write a list of steps, with its runtime's own tool; an unwatched turn does not", async () => {
  const s = await space();
  await s.say("board/analyst", { interactive: true });
  await s.say("board/analyst");
  const told = s.turns.map((t) => t.systemPrompt?.match(/write them down first with (\w+)/)?.[1]);
  expect(told).toEqual(["TodoWrite", undefined]);
});

test("a declared agent may change its app's source and nothing else of app-src, and can install what it built", async () => {
  const s = await space();
  await s.source("other", "name: other\n");
  await s.say("board/analyst");
  expect(s.turns[0]!.workDirs).toBeUndefined();
  expect(s.held()).toBe(1);
  await s.source("board", "name: board\nspec: 2\n");
  const entry = s.registry.get("board")!;
  await s.registry.set({ ...entry.manifest, spec: 2 });
  await s.say("board/analyst");
  expect(s.turns[1]).toMatchObject({ cwd: join(s.ws.apps, "board"), workDirs: [join(s.ws.home, "app-src", "board")] });
  expect(s.turns[1]!.systemPrompt).toContain("space app build board");
  expect(s.held()).toBe(1); // held code could not be replaced by its own build
});

test("how a change is finished follows the source: build here, or commit and ask before deploying", async () => {
  const s = await space();
  const gems = s.registry.get("gems")!.manifest;
  const packaged: Manifest = { ...gems, spec: 2 };
  expect(await appSource(s.ws, gems)).toBeUndefined();
  expect(codePrompt(s.ws, { ...gems, repo: "https://example.test/gems" }, undefined)).toContain(`clone https://example.test/gems to ${join(s.ws.home, "app-src", "gems")}`);
  await s.source("gems", "name: gems\nspec: 2\n");
  expect((await appSource(s.ws, packaged))?.finish).toBe("build");
  expect((await appSource(s.ws, gems))?.finish).toBe("channel"); // installed by a channel: a build is refused
  await s.source("gems", "name: gems\nspec: 1\ndeploy: { check: bun test }\n");
  await Bun.write(join(s.ws.home, "app-src", "gems", "space.release.yaml"), "name: gems\n");
  const source = await appSource(s.ws, packaged);
  expect(source?.finish).toBe("channel");
  expect(codePrompt(s.ws, packaged, source)).toContain("Do not deploy");
  await rm(join(s.ws.home, "app-src", "gems", "space.yaml"));
  expect((await appSource(s.ws, packaged))?.finish).toBe("build");
  expect(agentOf(gems, "other")).toBeUndefined();
});
