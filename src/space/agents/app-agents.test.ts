import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { removeTemp } from "../testing.ts";
import { AppRegistry } from "../panel/registry.ts";
import { LayoutStore } from "../panel/layout.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { SPACE_ROOT } from "../paths.ts";
import { workspacePaths } from "../workspace.ts";
import { agentSkillsPrompt, resolveAgentSkills, skillMeta } from "../skills.ts";
import { createAgentRoutes } from "./api.ts";
import { RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";
import { heldChat } from "./turn.ts";
import type { Handler } from "../http.ts";

const skill = (dir: string, name: string, description: string) => Bun.write(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: "${description}"\n---\n# ${name}\n`);

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "space-app-agents-"));
  const ws = workspacePaths(home);
  const shared = join(home, "core", "skills");
  await skill(shared, "notify", "Send a notification");
  const board = join(ws.apps, "board");
  await skill(join(board, "skills"), "board-edit", "Edit the board");
  await skill(join(board, "skills"), "board-read", "Read the board");
  const news = join(ws.apps, "news");
  await skill(join(news, ".claude", "skills"), "news-search", "Search the news");
  await mkdir(join(ws.apps, "other"), { recursive: true });
  await Bun.write(join(board, "space.yaml"), "name: board\nagents:\n  - { name: analyst, skills: [./skills, news:news-search, space:notify, news:gone, ../news/skills] }\n");
  await Bun.write(join(news, "space.yaml"), "name: news\n");
  await Bun.write(join(ws.apps, "other", "space.yaml"), "name: other\nagents:\n  - { name: helper }\n");
  return { home, ws, shared, board, news };
}

test("frontmatter gives a skill's name and description", () => {
  expect(skillMeta(`---\nname: a\ndescription: "Does b: c"\n---\nbody`, "x")).toEqual({ name: "a", description: "Does b: c" });
  expect(skillMeta("# no frontmatter", "dir")).toEqual({ name: "dir", description: "" });
});

test("an agent's skills resolve from its app, shared skills and other apps; the rest is reported missing", async () => {
  const f = await fixture();
  try {
    const registry = new AppRegistry();
    for (const d of [f.board, f.news]) await registry.set(await loadManifest(d));
    const r = await resolveAgentSkills(["./skills", "news:news-search", "space:notify", "news:gone", "../news/skills", "nobody:x", "space:../x"], {
      app: "board", appDir: f.board, shared: f.shared, appDirOf: (a) => registry.get(a)?.manifest.dir,
    });
    expect(r.skills.map((s) => `${s.owner}/${s.name}`)).toEqual(["board/board-edit", "board/board-read", "news/news-search", "space/notify"]);
    expect(r.missing).toEqual(["news:gone", "../news/skills", "nobody:x", "space:../x"]);
    const prompt = agentSkillsPrompt(r);
    expect(prompt).toContain("- news-search (news): Search the news");
    expect(prompt).toContain(join(f.news, ".claude", "skills", "news-search", "SKILL.md"));
    expect(prompt).toContain("Not available on this space: news:gone");
    expect(agentSkillsPrompt({ skills: [], missing: [] })).toBe("");
  } finally {
    await removeTemp(f.home);
  }
});

test("an app's token runs its own agent with its skills in the prompt, and nobody else's", async () => {
  const f = await fixture();
  const cli = join(f.home, "fake.ts");
  await Bun.write(cli, `const args=process.argv.slice(2); const sid=crypto.randomUUID();
console.log(JSON.stringify({type:"system",subtype:"init",session_id:sid}));
console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:args[args.indexOf("--append-system-prompt")+1]+" AGENT="+process.env.SPACE_AGENT_ID+" API="+process.env.SPACE_API_URL+" PATH="+process.env.PATH+";"}]}}));
console.log(JSON.stringify({type:"result",session_id:sid,is_error:false}));`);
  // What the app's .env says about the Space, such as another Space's address or `space` command before this one's, is not where its agent's commands go.
  await Bun.write(join(f.board, ".env"), `SPACE_API_URL=http://127.0.0.1:8700\nPATH=/usr/bin${delimiter}${join(SPACE_ROOT, "bin")}\n`);
  const registry = new AppRegistry();
  for (const d of [f.board, f.news, join(f.ws.apps, "other")]) await registry.set(await loadManifest(d));
  const db = new Database(":memory:");
  const tokens: Record<string, string> = { "tok-board": "board", "tok-other": "other" };
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    routes: createAgentRoutes({
      ws: f.ws, registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runs: new RunRegistry(db), runtimes: claudeOnly([process.execPath, cli]), sharedSkills: f.shared, apiUrl: "http://127.0.0.1:1",
      callerApp: async (req) => {
        const t = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
        return t ? tokens[t] ?? "" : null;
      },
    }),
  });
  const chat = (agent: string, token?: string) => fetch(new URL(`/api/agents/${agent}/chat`, server.url), { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify({ message: "hi" }) });
  try {
    const own = await chat("board/analyst", "tok-board");
    expect(own.status).toBe(200);
    const text = await own.text();
    expect(text).toContain("--- Skills ---");
    expect(text).toContain("board-edit (board)");
    expect(text).toContain("news-search (news)");
    expect(text).toContain("AGENT=board/analyst"); // the turn knows which agent it is
    expect(text).toContain("API=http://127.0.0.1:1 ");
    expect(text).toContain(JSON.stringify(`PATH=${join(SPACE_ROOT, "bin")}${delimiter}`).slice(1, -1)); // its `space` is this Server's
    expect((await chat("other/helper", "tok-board")).status).toBe(403);
    expect((await chat("board/analyst", "tok-other")).status).toBe(403);
    expect((await chat("board/analyst", "not-an-app")).status).toBe(403);
    expect((await chat("other/helper")).status).toBe(200); // the owner
    const runs = await fetch(new URL("/api/agents/runs", server.url), { headers: { authorization: "Bearer tok-board" } });
    expect(runs.status).toBe(403);
  } finally {
    server.stop(true);
    await removeTemp(f.home);
  }
});

test("an app the operator lists in agentCallers reaches every app's agents, but not Space Assistant or the owner's routes", async () => {
  const f = await fixture();
  const cli = join(f.home, "fake.ts");
  await Bun.write(cli, `const sid=crypto.randomUUID();
console.log(JSON.stringify({type:"system",subtype:"init",session_id:sid}));
console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"ok"}]}}));
console.log(JSON.stringify({type:"result",session_id:sid,is_error:false}));`);
  const registry = new AppRegistry();
  for (const d of [f.board, f.news, join(f.ws.apps, "other")]) await registry.set(await loadManifest(d));
  const db = new Database(":memory:");
  const tokens: Record<string, string> = { "tok-hive": "hive", "tok-other": "other" };
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    routes: createAgentRoutes({
      ws: f.ws, registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runs: new RunRegistry(db), runtimes: claudeOnly([process.execPath, cli]), sharedSkills: f.shared,
      agentCallers: ["hive"],
      callerApp: async (req) => {
        const t = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
        return t ? tokens[t] ?? "" : null;
      },
    }),
  });
  const get = (path: string, token: string) => fetch(new URL(path, server.url), { headers: { authorization: `Bearer ${token}` } });
  const chat = (agent: string, token: string) => fetch(new URL(`/api/agents/${agent}/chat`, server.url), { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ message: "hi" }) });
  try {
    const board = await chat("board/analyst", "tok-hive");
    expect(board.status).toBe(200);
    await board.text();
    const other = await chat("other/helper", "tok-hive");
    expect(other.status).toBe(200);
    await other.text();
    expect((await get("/api/agents/board/analyst/sessions", "tok-hive")).status).toBe(200);
    expect((await chat("space/assistant", "tok-hive")).status).toBe(403);
    expect((await get("/api/agents/runs", "tok-hive")).status).toBe(403);
    // An app not on the list keeps its own agents only.
    expect((await chat("board/analyst", "tok-other")).status).toBe(403);
    expect((await chat("board/analyst", "not-an-app")).status).toBe(403);
  } finally {
    server.stop(true);
    await removeTemp(f.home);
  }
});

test("an app's turn runs in the mode the person's level leaves of it; the owner's runs in the one they picked", async () => {
  const f = await fixture();
  const cli = join(f.home, "fake.ts");
  await Bun.write(cli, `const args=process.argv.slice(2); const sid=crypto.randomUUID(); const i=args.indexOf("--permission-mode");
console.log(JSON.stringify({type:"system",subtype:"init",session_id:sid}));
console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"MODE="+(args.includes("--dangerously-skip-permissions")?"bypassPermissions":i<0?"none":args[i+1])}]}}));
console.log(JSON.stringify({type:"result",session_id:sid,is_error:false}));`);
  const registry = new AppRegistry();
  await registry.set(await loadManifest(f.board));
  const db = new Database(":memory:");
  const clipped: [string, string | undefined][] = [];
  const routes = createAgentRoutes({
      ws: f.ws, registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runs: new RunRegistry(db), runtimes: claudeOnly([process.execPath, cli]), sharedSkills: f.shared,
      callerApp: async (req) => (req.headers.has("authorization") ? "board" : null),
      clipMode: (agent, mode) => (clipped.push([agent, mode]), "acceptEdits"),
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
  const mode = async (headers: Record<string, string>) =>
    /MODE=(\w+)/.exec(await (await fetch(new URL("/api/agents/board/analyst/chat", server.url), { method: "POST", headers, body: JSON.stringify({ message: "hi", permissionMode: "bypassPermissions" }) })).text())?.[1];
  try {
    expect(await mode({ authorization: "Bearer tok-board" })).toBe("acceptEdits");
    expect(await mode({})).toBe("bypassPermissions");
    expect(clipped).toEqual([["board/analyst", "bypassPermissions"]]);
    // A turn ai-space starts itself (an order, "Fix this") is held as well; one with a person's pick is not.
    const chat = (routes["/api/agents/:app/:agent/chat"] as { POST: Handler }).POST;
    const started = async (h: Handler) => {
      const req = Object.assign(new Request("http://space.local/", { method: "POST", body: JSON.stringify({ message: "hi", permissionMode: "bypassPermissions" }) }), { params: { app: "board", agent: "analyst" } });
      return /MODE=(\w+)/.exec(await (await h(req)).text())?.[1];
    };
    expect(await started(heldChat(chat))).toBe("acceptEdits");
    expect(await started(chat)).toBe("bypassPermissions");
  } finally {
    server.stop(true);
    await removeTemp(f.home);
  }
});

test("ai-space's own question in an app's turn is answered by the person, not with the app's token", async () => {
  const f = await fixture();
  const cli = join(f.home, "fake.ts");
  await Bun.write(cli, `console.log(JSON.stringify({type:"system",subtype:"init",session_id:crypto.randomUUID()})); await Bun.sleep(30_000);`);
  const registry = new AppRegistry();
  await registry.set(await loadManifest(f.board));
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  const routes = createAgentRoutes({
    ws: f.ws, registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runs, runtimes: claudeOnly([process.execPath, cli]), sharedSkills: f.shared,
    callerApp: async (req) => (req.headers.has("authorization") ? "board" : null),
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(new URL(`/api/agents/board/analyst/${path}`, server.url), { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const id = (await post("chat", { message: "hi" })).headers.get("x-run-id")!;
    let always = 0;
    const asked = runs.askPerson(id, { title: "Install Board", always: () => always++ });
    const path = `runs/${id}/approvals/${runs.askingOf(id)[0]}`;
    expect((await post(path, { decision: "allow", scope: "always" }, { authorization: "Bearer tok-board" })).status).toBe(403);
    expect(always).toBe(0);
    expect((await post(path, { decision: "allow" })).status).toBe(200);
    expect(await asked).toBe("allow");
    runs.stop(id);
  } finally {
    server.stop(true);
    await removeTemp(f.home);
  }
});
