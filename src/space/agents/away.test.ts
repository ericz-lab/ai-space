import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantRoutes } from "../assistant/api.ts";
import { AssistantChoices } from "../assistant/store.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import type { AgentView } from "../panel/view.ts";
import { PeerHub } from "../peers/hub.ts";
import { createPeerServeRoutes } from "../peers/serve.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import type { ChatCallbacks, ChatTurn } from "../runtimes/types.ts";
import { eventually, removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createAwayRoutes } from "./away-api.ts";
import { awayName, awayOf } from "./away.ts";
import { createAgents } from "./api.ts";
import { RunRegistry } from "./runs.ts";
import { RunTokens } from "./run-tokens.ts";
import { SessionStore } from "./sessions.ts";

// Two Spaces in one process: `box` has the apps, `desk` talks with their agents on its own runtime.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

const json = async (r: Response) => ({ status: r.status, body: (await r.json()) as Record<string, any> });

async function place(name: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), `space-away-${name}-`)));
  cleanups.push(() => removeTemp(home));
  return workspacePaths(home);
}

async function spaces() {
  // ---- box: `gems` declares no agent, `board` has one that works in a folder of it
  const there = await place("box");
  const app = async (name: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) await Bun.write(join(there.apps, name, file), text);
  };
  await app("gems", { "space.yaml": "name: gems\ntitle: Gems\ndescription: Minerals in pictures.\nicon: icon.svg\ni18n: { zh: { title: 宝石匣 } }\n", "AGENTS.md": "Add a stone with `bun cli.ts add`.", ".env": "GEMS_SHELF=top\n" });
  await app("board", { "space.yaml": "name: board\ntitle: Board\nagents:\n  - { name: analyst, prompt: analyst.md, cwd: desk }\n", "analyst.md": "You read the board.", "desk/note.txt": "here" });
  const apps = new AppRegistry();
  for (const name of ["gems", "board"]) await apps.set(await loadManifest(join(there.apps, name)));
  const db = new Database(":memory:");
  const held = { now: 0, ever: 0 };
  const box = createAgents({
    ws: there, registry: apps, layout: new LayoutStore(db), sessions: new SessionStore(db), runtimes: claudeOnly([process.execPath, "unused"]), apiUrl: "http://127.0.0.1:1",
    envFor: async (name) => ({ SPACE_APP_DATA_DIR: `/data/${name}` }),
    holdApp: async () => (held.now++, held.ever++, () => void held.now--),
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createPeerServeRoutes({ token: "tok", name: "box", panel: { "/api/apps": { GET: () => Response.json({ apps: [] }) }, "/api/services": { GET: () => Response.json({ services: [] }) }, "/api/widgets": { GET: () => Response.json({ widgets: [] }) }, "/api/apps/:app": { DELETE: () => new Response() }, "/api/apps/:app/icon": { GET: () => new Response() }, "/api/agents/:app/:agent/avatar": { GET: () => new Response() }, "/api/widgets/:app/:name/embed": { GET: () => new Response() } }, agents: box.routes, away: box.awayRoutes }) as never });
  cleanups.push(() => { server.stop(true); });

  // ---- desk: a runtime that leaves its turn running until the test ends it
  const here = await place("desk");
  const peers = new PeerHub([{ name: "box", url: server.url.origin, token: "tok", headers: {}, refreshMs: 3_600_000 }]);
  await peers.refreshAll();
  const turns: (ChatTurn & { done: () => void })[] = [];
  const runtimes = claudeOnly([process.execPath, "unused"]);
  Object.assign(runtimes.default!, {
    chat: (turn: ChatTurn, cb: ChatCallbacks) => {
      const sid = turn.sessionId ?? crypto.randomUUID();
      cb.onSession?.(sid);
      cb.onEvent(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
      turns.push({ ...turn, done: () => cb.onFinish(null) });
      return { kill() {} };
    },
  });
  const deskDb = new Database(":memory:");
  const runs = new RunRegistry(deskDb), tokens = new RunTokens(runs);
  const desk = createAgents({
    ws: here, registry: new AppRegistry(), layout: new LayoutStore(deskDb), sessions: new SessionStore(deskDb), runs, runtimes, peers, runTokens: tokens, machine: "desk",
    callerApp: async (req) => (req.headers.get("authorization") ? "hive" : null), agentCallers: ["hive"],
  });
  const choices = new AssistantChoices(deskDb);
  const page = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: { ...desk.routes, ...createAwayRoutes({ tokens, peers }), ...createAssistantRoutes({ name: "desk", choices, local: desk.localChoices, peers }) } as never });
  cleanups.push(() => { for (const t of turns) t.done(); page.stop(true); });
  const call = (path: string, init: RequestInit = {}) => fetch(new URL(path, page.url), init);
  const say = (agent: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => call(`/api/agents/${agent}/chat`, { method: "POST", headers, body: JSON.stringify({ message: "hi", ...body }) });
  const exec = (body: Record<string, unknown>, token = turns.at(-1)?.env?.SPACE_RUN_TOKEN ?? "") => call("/api/away/exec", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then(json);
  return { there, here, server, peers, turns, call, say, exec, held, desk };
}

test("a name says which app on which machine, and no app's own name does", () => {
  expect(awayOf("gems@box")).toEqual({ app: "gems", peer: "box" });
  expect(awayName({ app: "gems", peer: "box" })).toBe("gems@box");
  for (const name of ["gems", "@box", "gems@", "a@b@c", "../x@box", "gems@box/x"]) expect(awayOf(name)).toBeUndefined();
});

test("a peer's app agents are listed as run here only when asked, with this machine's models", async () => {
  const s = await spaces();
  const list = async (q: string, headers = {}): Promise<AgentView[]> => (await (await s.call(`/api/agents${q}`, { headers })).json()).agents;
  expect((await list("?implicit=1")).some((a) => a.away)).toBe(false);
  const away = (await list("?implicit=1&away=1")).filter((a) => a.away);
  expect(away.map((a) => a.id)).toEqual(["board@box/analyst", "gems@box/assistant"]);
  expect(away[1]).toMatchObject({ app: "gems@box", name: "assistant", title: "Gems", i18n: { zh: { title: "宝石匣" } }, away: { app: "gems", peer: "box" }, runtime: "claude" });
  expect(away[1]!.peer).toBeUndefined();
  expect((await list("?away=1", { authorization: "Bearer hive" })).some((a) => a.away)).toBe(false);
  // Its model is picked as any agent's of this machine.
  const options = await json(await s.call("/api/assistant/options?app=gems%40box&agent=assistant"));
  expect(options.body.machines).toMatchObject([{ machine: "", name: "desk", runtime: "claude" }]);
  expect((await s.call("/api/assistant/options?app=gone%40box&agent=assistant")).status).toBe(404);
});

test("the conversation runs here in a folder of its own, told what the app says there", async () => {
  const s = await spaces();
  expect((await s.say("gems@box/assistant")).status).toBe(200);
  const turn = s.turns[0]!;
  expect(turn.cwd).toBe(await realpath(join(s.here.data, "away", "box", "gems")));
  expect(turn.systemPrompt).toContain("space app exec gems@box -- <command>");
  expect(turn.systemPrompt).toContain("Add a stone with `bun cli.ts add`.");
  expect(turn.systemPrompt).toContain(join(s.there.apps, "gems"));
  expect(turn.env?.SPACE_APP_DATA_DIR).toBeUndefined();
  // Asked about before the runtime runs it, as any other command.
  expect((turn.allowedTools ?? []).join()).not.toContain("app exec");
  await s.say("board@box/analyst");
  expect(s.turns[1]!.systemPrompt).toContain("You read the board.");
  const sessions = await json(await s.call("/api/agents/gems%40box/assistant/sessions"));
  expect(sessions.body.sessions).toHaveLength(1);
});

test("a command runs in the app there, with its variables, its words in and its output and code back", async () => {
  const s = await spaces();
  await s.say("gems@box/assistant");
  const where = await s.exec({ app: "gems@box", command: ["sh", "-c", "pwd; echo $SPACE_APP_DATA_DIR $GEMS_SHELF $SPACE_AGENT_ID [$SPACE_RUN_TOKEN]; echo no >&2; exit 3"] });
  expect(where).toEqual({ status: 200, body: { ok: true, code: 3, stdout: `${await realpath(join(s.there.apps, "gems"))}\n/data/gems top gems/assistant []\n`, stderr: "no\n" } });
  expect((await s.exec({ app: "gems@box", command: ["cat"], stdin: "石头" })).body.stdout).toBe("石头");
  expect(s.held).toEqual({ now: 0, ever: 2 });
  await s.say("board@box/analyst");
  expect((await s.exec({ app: "board@box", command: ["cat", "note.txt"] })).body.stdout).toBe("here");
  const missing = await s.exec({ app: "board@box", command: ["no-such-program"] });
  expect(missing.status).toBe(400);
  expect(missing.body.error).toContain("no-such-program could not run");
  expect(s.held.now).toBe(0);
});

test("a command ends at its time limit with what it started, and a long output is cut", async () => {
  const s = await spaces();
  await s.say("gems@box/assistant");
  const slow = await s.exec({ app: "gems@box", command: ["sh", "-c", "echo begun; sleep 60 & sleep 60"], timeoutMs: 300 });
  expect(slow.body).toMatchObject({ timedOut: true, stdout: "begun\n" });
  expect(slow.body.code).not.toBe(0);
  const long = await s.exec({ app: "gems@box", command: ["sh", "-c", "yes | head -c 300000"] });
  expect(long.body.stdout).toHaveLength(200_000);
  expect(long.body.cut).toBe(true);
});

test("a command stops when the turn that asked for it goes away", async () => {
  const s = await spaces();
  await s.say("gems@box/assistant");
  const marker = join(s.there.home, "late");
  const gone = new AbortController();
  const asked = s.call("/api/away/exec", { method: "POST", signal: gone.signal, headers: { authorization: `Bearer ${s.turns[0]!.env!.SPACE_RUN_TOKEN}` }, body: JSON.stringify({ app: "gems@box", command: ["sh", "-c", `sleep 1; touch ${marker}`] }) }).catch(() => null);
  await eventually(() => s.held.now === 1);
  gone.abort();
  await asked;
  await eventually(() => s.held.now === 0);
  await Bun.sleep(1100);
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("only a running turn of that app's agent may have a command run", async () => {
  const s = await spaces();
  const command = ["true"];
  expect((await s.exec({ app: "gems@box", command }, "")).status).toBe(403);
  expect((await s.exec({ app: "gems@box", command }, "srt_unknown")).status).toBe(401);
  await s.say("gems@box/assistant");
  expect((await s.exec({ app: "board@box", command })).status).toBe(403);
  expect((await s.exec({ app: "gems@box", command: [] })).status).toBe(400);
  await s.say("space/assistant");
  expect((await s.exec({ app: "gems@box", command })).status).toBe(403);
  await s.say("gems@box/assistant", { permissionMode: "plan" });
  const plan = await s.exec({ app: "gems@box", command });
  expect(plan).toMatchObject({ status: 403, body: { error: expect.stringContaining("only plan") } });
  expect(s.held.ever).toBe(0);
  // Over: its token opens nothing.
  const token = s.turns[0]!.env!.SPACE_RUN_TOKEN!;
  s.turns[0]!.done();
  expect((await s.exec({ app: "gems@box", command }, token)).status).toBe(401);
});

test("another app's token, and a third Space, do not reach an agent run for another machine's app", async () => {
  const s = await spaces();
  expect((await s.say("gems@box/assistant", {}, { authorization: "Bearer hive" })).status).toBe(403);
  const third = createPeerServeRoutes({ token: "t", name: "desk", panel: new Proxy({}, { get: () => ({ GET: () => new Response(), DELETE: () => new Response() }) }) as never, agents: s.desk.routes });
  const chat = (third["/api/peer/agents/:app/:agent/chat"] as { POST: (r: Request, s: unknown) => Promise<Response> }).POST;
  const req = Object.assign(new Request("http://x/api/peer/agents/gems%40box/assistant/chat", { method: "POST", headers: { authorization: "Bearer t" }, body: "{}" }), { params: { app: "gems@box", agent: "assistant" } });
  expect((await chat(req, undefined)).status).toBe(403);
});

test("with the app's machine off a turn is refused, and what was said stays", async () => {
  const s = await spaces();
  await s.say("gems@box/assistant");
  s.server.stop(true);
  const refused = await json(await s.say("board@box/analyst"));
  // A refusal for certain: a 502 to 504 would have the page ask whether the message arrived.
  expect(refused.status).toBe(409);
  expect(refused.body.error).toContain("box does not answer");
  expect((await json(await s.call("/api/agents/gems%40box/assistant/sessions"))).body.sessions).toHaveLength(1);
  expect((await json(await s.say("gems@gone/assistant"))).status).toBe(404);
});
