import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createAgentRoutes } from "../agents/api.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { fakeChatBin, withoutDotenv } from "../agents/testing-chat.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { claudeTranscriptPath } from "../runtimes/transcripts.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { WorktreeService } from "../worktrees/service.ts";
import { WorktreeStore } from "../worktrees/store.ts";
import { SentMessages } from "../agents/sent.ts";
import { createDevelopRoutes } from "./api.ts";
import { inside, listDirs, within } from "./paths.ts";
import { DEVELOPER_AGENT } from "../agents/builtin.ts";
import { DevelopService, type ProjectView, type SessionView, sessionState, titleFrom } from "./service.ts";
import { DevelopStore } from "./store.ts";

/**
 * The Develop page's service (docs/develop.md) on real directories and git repositories in a
 * temporary folder, with the chat route and a stand-in Claude Code (agents/testing-chat.ts): a
 * Developer turn runs in its session's directory, without the project's .env, and every other
 * agent runs as it did.
 */

setDefaultTimeout(30_000);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}

/**
 * What the stand-in said in a chat stream: its assistant text, read out of the stream's JSON (where a
 * Windows path's backslashes are escaped).
 */
function said(stream: string): string {
  const events = stream.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as { type: string; message?: { content: { text?: string }[] } });
  return events.flatMap((e) => (e.type === "assistant" ? (e.message?.content ?? []).map((c) => c.text ?? "") : [])).join("\n");
}

describe("rules", () => {
  test("a session's state: its running run, else how its last turn ended; done only while unread", () => {
    expect(sessionState("idle", false, { status: "running" }, false)).toBe("working");
    expect(sessionState("done", true, { status: "running" }, true)).toBe("needs-you");
    expect(sessionState("failed", false, { status: "error" }, false)).toBe("failed");
    expect(sessionState("done", true, { status: "done" }, false)).toBe("done");
    expect(sessionState("done", false, null, false)).toBe("idle");
    expect(sessionState("idle", false, null, false)).toBe("idle");
  });

  test("a title from the first message: its first line, cut at a word", () => {
    expect(titleFrom("\n  Fix the login button  \nmore")).toBe("Fix the login button");
    const long = titleFrom("Rename every handler in the router module so that the names say what they do now");
    expect(long.length).toBeLessThanOrEqual(61);
    expect(long.endsWith("…")).toBe(true);
    expect(titleFrom("修复登录按钮".repeat(20)).endsWith("…")).toBe(true);
    expect(titleFrom("😀".repeat(40), 61)).toBe(`${"😀".repeat(30)}…`);
  });
});

describe("paths", () => {
  let root = "";
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-paths-")));
    await mkdir(join(root, "proj", "src"), { recursive: true });
    await mkdir(join(root, "proj", ".hidden"));
    await mkdir(join(root, "repo", ".git"), { recursive: true });
    await writeFile(join(root, "file.txt"), "x");
    await writeFile(join(root, "proj", "src", "a.ts"), "x");
  });
  afterAll(() => removeTemp(root));

  test("within and inside keep a path in its roots", async () => {
    const proj = join(root, "proj");
    expect(within(proj, join(proj, "src"))).toBe(true);
    expect(within(proj, proj)).toBe(true);
    expect(within(proj, root)).toBe(false);
    expect(await inside([proj], join("src", "a.ts"))).toBe(join(proj, "src", "a.ts"));
    expect(await inside([proj], join("src", "..", "..", "file.txt"))).toBeNull();
    expect(await inside([proj], join(root, "file.txt"))).toBeNull();
    expect(await inside([proj], "src\0")).toBeNull();
    expect(await inside([proj], "nothing-here")).toBeNull();
  });

  test("the picker lists directories only, hidden ones last and marked, git repositories marked", async () => {
    const top = await listDirs(root);
    expect(top.path).toBe(root);
    expect(top.entries).toEqual([{ name: "proj", hidden: false, git: false }, { name: "repo", hidden: false, git: true }]);
    const proj = await listDirs(join(root, "proj"));
    expect(proj.entries.map((e) => [e.name, e.hidden])).toEqual([["src", false], [".hidden", true]]);
    expect(proj.parent).toBe(root);
    await expect(listDirs("relative/path")).rejects.toThrow("absolute");
    await expect(listDirs(join(root, "file.txt"))).rejects.toThrow("not a directory");
    await expect(listDirs(join(root, "gone"))).rejects.toThrow("no such directory");
  });
});

describe("projects, sessions and the Developer's turns", () => {
  let root = "";
  let home = "";
  let project = "";
  let appDir = "";
  let base = "";
  let server: ReturnType<typeof Bun.serve>;
  let caller: string | null = null;
  const db = new Database(":memory:");
  const sessions = new SessionStore(db);
  const runs = new RunRegistry(db);
  let worktrees: WorktreeService;
  let develop: DevelopService;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-")));
    home = join(root, "home");
    const ws = workspacePaths(home);
    // The person's project: a git repository with a .env of its own that must not reach the agent.
    project = join(root, "code", "shop");
    await mkdir(project, { recursive: true });
    await git(project, "init", "-q");
    await writeFile(join(project, "README.md"), "shop\n");
    await git(project, "add", "README.md");
    await git(project, "commit", "-q", "-m", "one");
    await writeFile(join(project, ".env"), "DEV_PROJECT_SECRET=leaked\n");
    // An app whose agent keeps loading its directory's .env, as before.
    appDir = join(ws.apps, "notes");
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, "space.yaml"), "name: notes\ntitle: Notes\nagents:\n  - { name: librarian }\n");
    await writeFile(join(appDir, ".env"), "APP_OWN_SETTING=kept\n");
    const registry = new AppRegistry();
    const { loadManifest } = await import("../manifest/manifest.ts");
    await registry.set(await loadManifest(appDir));
    const runtimes = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: withoutDotenv(fakeChatBin("echo")), chatArgs: [] }] });
    worktrees = new WorktreeService({ store: new WorktreeStore(db), home: ws.home });
    develop = new DevelopService({
      store: new DevelopStore(db),
      runs,
      worktrees: {
        add: async (repo, name) => {
          const main = await worktrees.mainCheckout(repo);
          const { worktree } = await worktrees.add({ repo, ...(name ? { name } : {}) }, { topicId: null, delegationId: null, agent: null });
          return { id: worktree.id, path: join(worktree.path, relative(main, repo)), branch: worktree.branch };
        },
        get: (id) => worktrees.get(id),
      },
    });
    sessions.exempt((agent) => develop.pinnedSessions(agent));
    const callerApp = async () => caller;
    const routes = { ...createAgentRoutes({ ws, registry, layout: new LayoutStore(db), sessions, runtimes, runs, defaultModel: "sonnet", home, develop }), ...createDevelopRoutes({ service: develop, sent: new SentMessages(db), callerApp }) };
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    server.stop(true);
    develop.close();
    await runs.shutdown(0);
    db.close();
    await removeTemp(root);
  });

  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as T };
  };
  const chat = async (agent: string, body: Record<string, unknown>) => {
    const r = await fetch(`${base}/api/agents/${agent}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, text: await r.text() };
  };
  /** The session once its run has ended (the run's end is told to the service after the stream closes). */
  const settled = async (id: number): Promise<SessionView> => {
    for (let i = 0; i < 100; i++) {
      const s = (await call<{ session: SessionView }>("GET", `/api/develop/sessions/${id}`)).body.session;
      if (s.state !== "working" && s.state !== "needs-you" && s.sid) return s;
      await Bun.sleep(20);
    }
    throw new Error("the session's run did not end");
  };

  let projectId = 0;
  let checkout: SessionView;
  let worktree: SessionView;

  test("a project is a directory, by its real path, once", async () => {
    const r = await call<{ project: { id: number; path: string; name: string; missing: boolean } }>("POST", "/api/develop/projects", { path: project });
    expect(r.status).toBe(201);
    expect(r.body.project).toMatchObject({ path: project, name: "shop", missing: false });
    projectId = r.body.project.id;
    expect((await call("POST", "/api/develop/projects", { path: join(project, ".") })).status).toBe(409);
    expect((await call("POST", "/api/develop/projects", { path: "code/shop" })).status).toBe(400);
    expect((await call("POST", "/api/develop/projects", { path: join(project, "README.md") })).status).toBe(400);
    expect((await call("POST", "/api/develop/projects", { path: join(root, "nowhere") })).status).toBe(404);
    const renamed = await call<{ project: { name: string; pinned: boolean } }>("PATCH", `/api/develop/projects/${projectId}`, { name: "Shop", pinned: true });
    expect(renamed.body.project).toMatchObject({ name: "Shop", pinned: true });
    const dirs = await call<{ entries: { name: string; hidden: boolean; git: boolean }[] }>("GET", `/api/develop/dirs?path=${encodeURIComponent(join(root, "code"))}`);
    expect(dirs.body.entries).toEqual([{ name: "shop", hidden: false, git: true }]);
  });

  test("a session is made once for the same request id: again, at the same time and after a restart; another body is refused", async () => {
    const count = () => develop.views({ projectId }).then((all) => all.length);
    const before = await count();
    const ask = { project: projectId, mode: "checkout", requestId: "33333333-3333-4333-8333-333333333333" };
    const make = (body: object = ask) => call<{ session: SessionView; code?: string }>("POST", "/api/develop/sessions", body);
    const both = await Promise.all([make(), make()]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    const made = both[0]!.body.session;
    expect(both[1]!.body.session.id).toBe(made.id);
    expect((await make()).body.session).toEqual(made);
    // Another start of the Space on the same space.db.
    const again = createDevelopRoutes({ service: develop, sent: new SentMessages(db) })["/api/develop/sessions"]!.POST!;
    const late = await again(Object.assign(new Request(`${base}/api/develop/sessions`, { method: "POST", body: JSON.stringify(ask) }), { params: {} }));
    expect((await late.json() as { session: SessionView }).session.id).toBe(made.id);
    expect(await count()).toBe(before + 1);
    const other = await make({ ...ask, model: "claude/opus" });
    expect([other.status, other.body.code]).toEqual([409, "request-id-used"]);
    // A refusal is not kept: the same request is taken once it can be.
    const bad = { ...ask, requestId: `${ask.requestId}-b`, project: 9_999 };
    expect([(await make(bad)).status, (await make(bad)).status]).toEqual([404, 404]);
    expect((await make({ ...ask, requestId: "x" })).status).toBe(400);
    expect(await count()).toBe(before + 1);
    // Without an id each request makes one, as before.
    const more = [await make({ project: projectId, mode: "checkout" }), await make({ project: projectId, mode: "checkout" })];
    expect(await count()).toBe(before + 3);
    for (const id of [made.id, ...more.map((r) => r.body.session.id)]) await call("DELETE", `/api/develop/sessions/${id}`);
    // Forgotten since: it is not made anew.
    expect((await make()).status).toBe(404);
  });

  test("a new project's folder is made in a chosen one, and nothing that is there is touched", async () => {
    const make = (body: Record<string, unknown>) => call<{ project: ProjectView; error?: string }>("POST", "/api/develop/projects", body);
    const inside = join(root, "code");
    const r = await make({ in: inside, name: " bakery site " });
    expect(r.status).toBe(201);
    expect(r.body.project).toMatchObject({ path: join(inside, "bakery site"), name: "bakery site", missing: false, sessions: 0 });
    expect(r.body.project.lastUsedAt).toBe(r.body.project.createdAt);
    expect(await readdir(join(inside, "bakery site"))).toEqual([]);
    // A folder with something in it, an empty one, and a file: each stays as it is, and none becomes a project.
    await mkdir(join(inside, "empty"));
    await writeFile(join(inside, "notes"), "mine");
    for (const name of ["shop", "bakery site", "empty", "notes"]) expect((await make({ in: inside, name })).status).toBe(409);
    expect(await Bun.file(join(project, "README.md")).text()).toBe("shop\n");
    expect(await Bun.file(join(inside, "notes")).text()).toBe("mine");
    for (const name of ["", " ", ".", "..", "a/b", "a\\b", "../up", "a\nb"]) expect((await make({ in: inside, name })).status).toBe(400);
    expect((await make({ in: "code", name: "x" })).status).toBe(400);
    expect((await make({ in: join(root, "nowhere"), name: "x" })).status).toBe(404);
    expect((await make({ in: inside, path: project, name: "x" })).status).toBe(400);
    // A project whose folder went away gets it again.
    await rm(join(inside, "bakery site"), { recursive: true });
    expect((await make({ in: inside, name: "bakery site" })).body.project.id).toBe(r.body.project.id);
    expect((await call("DELETE", `/api/develop/projects/${r.body.project.id}`)).status).toBe(200);
    for (const name of ["bakery site", "empty", "notes"]) await rm(join(inside, name), { recursive: true });
  });

  test("a session on the checkout works in the project's directory; one on a new worktree in the worktree", async () => {
    const a = await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: projectId, mode: "checkout", permission: "edit", effort: "high" });
    expect(a.status).toBe(201);
    checkout = a.body.session;
    expect(checkout).toMatchObject({ projectId, projectName: "Shop", cwd: project, kind: "checkout", worktreeId: null, branch: null, sid: null, title: "", permission: "edit", effort: "high", state: "idle", missing: false });
    const b = await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: projectId, mode: "worktree", branch: "try-cart" });
    expect(b.status).toBe(201);
    worktree = b.body.session;
    expect(worktree).toMatchObject({ kind: "worktree", branch: "try-cart", permission: "ask" });
    expect(worktree.cwd).toBe(`${project}-try-cart`);
    expect(await git(worktree.cwd, "branch", "--show-current")).toBe("try-cart");
    // The project was last used with its newest session, also once that is archived.
    const lastUsed = async () => (await call<{ projects: ProjectView[] }>("GET", "/api/develop/projects")).body.projects[0]!;
    expect(await lastUsed()).toMatchObject({ sessions: 2, lastUsedAt: worktree.lastActiveAt });
    await call("PATCH", `/api/develop/sessions/${worktree.id}`, { archived: true });
    expect(await lastUsed()).toMatchObject({ sessions: 1, lastUsedAt: worktree.lastActiveAt });
    await call("PATCH", `/api/develop/sessions/${worktree.id}`, { archived: false });
    expect((await call("POST", "/api/develop/sessions", { project: projectId, mode: "elsewhere" })).status).toBe(400);
    expect((await call("POST", "/api/develop/sessions", { project: projectId, mode: "checkout", permission: "root" })).status).toBe(400);
    expect((await call("POST", "/api/develop/sessions", { project: 999, mode: "checkout" })).status).toBe(404);
  });

  test("a Developer turn needs a Develop session, and runs in its directory without the project's .env", async () => {
    expect((await chat("space/developer", { message: "hello" })).status).toBe(400);
    expect((await chat("space/developer", { message: "hello", develop: 999 })).status).toBe(404);
    const first = await chat("space/developer", { message: "env DEV_PROJECT_SECRET", develop: checkout.id });
    expect(first.status).toBe(200);
    expect(said(first.text)).toContain("DEV_PROJECT_SECRET=<unset>");
    expect(said(first.text)).toContain(`cwd=${project}`);
    expect(said(first.text)).toContain("prompt=You are the Developer of an ai-space");
    const s = await settled(checkout.id);
    expect(s).toMatchObject({ sid: "cafe0001-0000-4000-8000-000000000000", title: "env DEV_PROJECT_SECRET", runtime: "claude", state: "done", unread: true });
    // The chat session row carries the directory, so the transcript and the index read it there.
    expect(sessions.cwdOf(DEVELOPER_AGENT, s.sid!)).toBe(project);
    // The page marks it read: done reads idle.
    expect((await call<{ session: SessionView }>("PATCH", `/api/develop/sessions/${checkout.id}`, { read: true })).body.session).toMatchObject({ unread: false, state: "idle" });
    // The next turn continues the session's conversation, in the same directory, whatever the body says.
    const next = await chat("space/developer", { message: "again", develop: checkout.id });
    expect(said(next.text)).toContain("--resume");
    expect(said(next.text)).toContain(`cwd=${project}`);
    expect((await chat("space/developer", { message: "x", develop: checkout.id, sessionId: "deadbeef-0000-4000-8000-000000000000" })).status).toBe(400);
    const after = await settled(checkout.id);
    expect(after.sid).toBe("cafe0002-0000-4000-8000-000000000000");
    expect(after.title).toBe("env DEV_PROJECT_SECRET");
    expect(sessions.cwdOf(DEVELOPER_AGENT, after.sid!)).toBe(project);
    // The worktree session runs in the worktree.
    const wt = await chat("space/developer", { message: "where", develop: worktree.id });
    expect(said(wt.text)).toContain(`cwd=${worktree.cwd}`);
    await settled(worktree.id);
  });

  test("the transcript of a Developer session is read from the session's directory", async () => {
    const sid = (await settled(checkout.id)).sid!;
    const file = claudeTranscriptPath(project, sid, home);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, [{ type: "user", message: { content: "what is in the shop" } }, { type: "assistant", message: { content: [{ type: "text", text: "A README." }] } }].map((l) => JSON.stringify(l)).join("\n"));
    const r = await call<{ messages: { role: string; text: string }[] }>("GET", `/api/agents/space/developer/sessions/${sid}`);
    expect(r.status).toBe(200);
    expect(r.body.messages.map((m) => [m.role, m.text])).toEqual([["user", "what is in the shop"], ["ai", "A README."]]);
  });

  test("every other agent runs as before: its own directory, its own .env, no directory on its session", async () => {
    const r = await chat("notes/librarian", { message: "env APP_OWN_SETTING", develop: checkout.id });
    expect(r.status).toBe(200);
    expect(said(r.text)).toContain("APP_OWN_SETTING=kept");
    expect(said(r.text)).toContain(`cwd=${await realpath(appDir)}`);
    expect(said(r.text)).not.toContain("You are the Developer");
    const sid = /"session_id":"([^"]+)"/.exec(r.text)?.[1] ?? "cafe0001-0000-4000-8000-000000000000";
    for (let i = 0; i < 50 && !sessions.get("notes/librarian", sid); i++) await Bun.sleep(20);
    expect(sessions.get("notes/librarian", sid)).toMatchObject({ title: "env APP_OWN_SETTING" });
    expect(sessions.cwdOf("notes/librarian", sid)).toBeNull();
    // The list answers what it always did: no new field.
    const list = (await call<{ sessions: Record<string, unknown>[] }>("GET", "/api/agents/notes/librarian/sessions")).body.sessions;
    expect(Object.keys(list[0]!).sort()).toEqual(["forkable", "model", "parent", "runtime", "sid", "title", "ts"]);
  });

  test("a session whose directory is gone says so, and its turn is refused", async () => {
    await rm(worktree.cwd, { recursive: true, force: true });
    const s = (await call<{ session: SessionView }>("GET", `/api/develop/sessions/${worktree.id}`)).body.session;
    expect(s.missing).toBe(true);
    const r = await chat("space/developer", { message: "go on", develop: worktree.id });
    expect(r.status).toBe(409);
    expect(r.text).toContain("no longer exists");
  });

  test("rename, pin, archive; the routes are the owner's", async () => {
    const r = await call<{ session: SessionView }>("PATCH", `/api/develop/sessions/${checkout.id}`, { title: "Shop work", pinned: true, archived: true });
    expect(r.body.session).toMatchObject({ title: "Shop work", pinned: true, archived: true });
    const open = await call<{ sessions: SessionView[] }>("GET", "/api/develop");
    expect(open.body.sessions.map((s) => s.id)).not.toContain(checkout.id);
    const archived = await call<{ sessions: SessionView[] }>("GET", "/api/develop/sessions?archived=1");
    expect(archived.body.sessions.map((s) => s.id)).toEqual([checkout.id]);
    expect((await call("PATCH", `/api/develop/sessions/${checkout.id}`, { pinned: "yes" })).status).toBe(400);
    caller = "notes";
    expect((await call("GET", "/api/develop")).status).toBe(403);
    expect((await call("GET", "/api/develop/dirs")).status).toBe(403);
    caller = "";
    expect((await call("POST", "/api/develop/projects", { path: root })).status).toBe(403);
    caller = null;
  });

  test("the retention keeps every conversation a Develop session continues", () => {
    const keep = develop.pinnedSessions(DEVELOPER_AGENT);
    expect(keep).toContain("cafe0002-0000-4000-8000-000000000000");
    expect(develop.pinnedSessions("space/assistant")).toEqual([]);
  });

  test("removing a project forgets it and its sessions; its files stay", async () => {
    const r = await call<{ sessions: number }>("DELETE", `/api/develop/projects/${projectId}`);
    expect(r.body.sessions).toBe(2);
    expect((await call("GET", `/api/develop/sessions/${checkout.id}`)).status).toBe(404);
    expect(await Bun.file(join(project, "README.md")).exists()).toBe(true);
    expect((await call<{ projects: unknown[] }>("GET", "/api/develop/projects")).body.projects).toEqual([]);
  });
});
