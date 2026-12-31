import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeHistory } from "../../web/develop/transcript/testing-streams.ts";
import { createAgentRoutes } from "../agents/api.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { fakeChatBin, withoutDotenv } from "../agents/testing-chat.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { sentId } from "../runtimes/sent-images.ts";
import { claudeTranscriptPath } from "../runtimes/transcripts.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createDevelopRoutes } from "./api.ts";
import { DevelopService, type SessionView } from "./service.ts";
import { DevelopStore } from "./store.ts";
import { LINES_MAX, pageLine, pageLines } from "./transcript.ts";

/**
 * The Develop page's transcript routes (docs/develop.md#transcript): a session's Claude Code
 * transcript lines as the page reads them, and fork from here (a new session whose first turn forks
 * the conversation), with the chat route and the stand-in Claude Code (agents/testing-chat.ts).
 */

setDefaultTimeout(30_000);

describe("the lines the page reads", () => {
  test("a picture the person sent is named, without its bytes", () => {
    const line = pageLine({ type: "user", message: { content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] } });
    expect(line?.message).toEqual({ content: [{ type: "text", text: "look" }, { type: "image", id: sentId("iVBORw0KGgo="), mediaType: "image/png" }] });
  });

  test("what is drawn is kept, clipped; the rest is dropped", () => {
    const lines = pageLines([
      JSON.stringify({ type: "queue-operation", operation: "enqueue" }),
      JSON.stringify({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "a sub-agent's own line" }] } }),
      ...claudeHistory.map((l) => JSON.stringify(l)),
      "{ torn",
    ].join("\n"));
    expect(lines).toHaveLength(claudeHistory.length);
    const edit = lines.find((l) => (l.toolUseResult as { structuredPatch?: unknown } | undefined)?.structuredPatch);
    expect(edit?.toolUseResult).toMatchObject({ filePath: "/work/notes/src/cli/list.ts", structuredPatch: [{ oldStart: 3, newStart: 3 }] });
    expect(edit?.toolUseResult).not.toHaveProperty("oldString");
    expect(lines.find((l) => l.type === "system")).toEqual({ type: "system", subtype: "compact_boundary", timestamp: expect.any(String), compactMetadata: { trigger: "manual", preTokens: 84210 } });
  });

  test("a thinking block loses its signature, a long result and a long input are clipped", () => {
    const thinking = pageLine({ type: "assistant", message: { model: "m", content: [{ type: "thinking", thinking: "why", signature: "s".repeat(500) }] } });
    expect(thinking).toEqual({ type: "assistant", timestamp: undefined, message: { model: "m", content: [{ type: "thinking", thinking: "why" }] } });
    const big = pageLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(50_000) }] } });
    expect(JSON.stringify(big).length).toBeLessThan(13_000);
    const write = pageLine({ type: "assistant", message: { content: [{ type: "tool_use", id: "w", name: "Write", input: { file_path: "a", content: "y".repeat(100_000) } }] } });
    expect(JSON.stringify(write).length).toBeLessThan(41_000);
  });

  test("a very long conversation keeps its newest lines", () => {
    const many = Array.from({ length: LINES_MAX + 5 }, (_, i) => JSON.stringify({ type: "user", message: { content: `m${i}` } })).join("\n");
    const lines = pageLines(many);
    expect(lines).toHaveLength(LINES_MAX);
    expect((lines.at(-1)!.message as { content: string }).content).toBe(`m${LINES_MAX + 4}`);
  });
});

describe("routes", () => {
  let root = "";
  let home = "";
  let project = "";
  let base = "";
  let server: ReturnType<typeof Bun.serve>;
  const db = new Database(":memory:");
  const sessions = new SessionStore(db);
  const runs = new RunRegistry(db);
  let develop: DevelopService;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-transcript-")));
    home = join(root, "home");
    const ws = workspacePaths(home);
    project = join(root, "code", "notes");
    await mkdir(project, { recursive: true });
    const runtimes = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: withoutDotenv(fakeChatBin("echo")), chatArgs: [] }] });
    develop = new DevelopService({ store: new DevelopStore(db), runs, worktrees: { add: async () => { throw new Error("no worktrees here"); }, get: () => undefined } });
    const routes = { ...createAgentRoutes({ ws, registry: new AppRegistry(), layout: new LayoutStore(db), sessions, runtimes, runs, defaultModel: "sonnet", home, develop }), ...createDevelopRoutes({ service: develop, claudeHome: home }) };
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
  const chat = async (body: Record<string, unknown>) => {
    const r = await fetch(`${base}/api/agents/space/developer/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, text: await r.text() };
  };
  const settled = async (id: number): Promise<SessionView> => {
    for (let i = 0; i < 100; i++) {
      const s = (await call<{ session: SessionView }>("GET", `/api/develop/sessions/${id}`)).body.session;
      if (s.state !== "working" && s.state !== "needs-you" && s.sid) return s;
      await Bun.sleep(20);
    }
    throw new Error("the session's run did not end");
  };

  let original: SessionView;

  test("a session's transcript: none before its first turn, then its Claude Code lines; null for another runtime's", async () => {
    const projectId = (await call<{ project: { id: number } }>("POST", "/api/develop/projects", { path: project })).body.project.id;
    original = (await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: projectId, mode: "checkout" })).body.session;
    expect(original.forkOf).toBeNull();
    expect((await call("GET", `/api/develop/sessions/${original.id}/transcript`)).body).toMatchObject({ events: [] });
    expect((await chat({ message: "hello", develop: original.id })).status).toBe(200);
    original = await settled(original.id);
    // The stand-in writes no transcript: as for a runtime without one.
    expect((await call("GET", `/api/develop/sessions/${original.id}/transcript`)).body).toMatchObject({ events: null });
    const file = claudeTranscriptPath(project, original.sid!, home);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, claudeHistory.map((l) => JSON.stringify(l)).join("\n"));
    const r = await call<{ events: { type: string }[] }>("GET", `/api/develop/sessions/${original.id}/transcript`);
    expect(r.body.events).toHaveLength(claudeHistory.length);
    // A part of it is counted from the beginning, also past the lines a whole answer keeps.
    const long = Array.from({ length: LINES_MAX + 50 }, (_, n) => (n % 2 ? { type: "assistant", uuid: `a${n}`, message: { content: [{ type: "text", text: "ok" }] } } : { type: "user", uuid: `u${n}`, message: { content: `q${n}` } }));
    await writeFile(file, long.map((l) => JSON.stringify(l)).join("\n"));
    const part = await call<{ events: { uuid: string }[]; from: number; total: number }>("GET", `/api/develop/sessions/${original.id}/transcript?turns=3`);
    expect([part.body.events.map((e) => e.uuid), part.body.from, part.body.total]).toEqual([["u4044", "a4045", "u4046", "a4047", "u4048", "a4049"], 4044, 4050]);
    await writeFile(file, claudeHistory.map((l) => JSON.stringify(l)).join("\n"));
    expect((await call("GET", "/api/develop/sessions/999/transcript")).status).toBe(404);
  });

  test("fork from here: a new session on the same directory shows the copied conversation, and its first turn forks it", async () => {
    const r = await call<{ session: SessionView }>("POST", `/api/develop/sessions/${original.id}/fork`);
    expect(r.status).toBe(201);
    const fork = r.body.session;
    expect(fork).toMatchObject({ projectId: original.projectId, cwd: original.cwd, sid: null, forkOf: original.sid, title: `${original.title} (fork)`, runtime: "claude" });
    expect((await call<{ events: unknown[] }>("GET", `/api/develop/sessions/${fork.id}/transcript`)).body.events).toHaveLength(claudeHistory.length);
    // A body that asks for a fork of its own on top is refused.
    expect((await chat({ message: "x", develop: fork.id, fork: true })).status).toBe(400);
    const turn = await chat({ message: "try the other way", develop: fork.id });
    expect(turn.text).toContain("--fork-session");
    const after = await settled(fork.id);
    expect(after).toMatchObject({ sid: "cafe00f0-0000-4000-8000-000000000000", forkOf: null });
    // The original goes on with its own conversation; the retention keeps both.
    expect((await call<{ session: SessionView }>("GET", `/api/develop/sessions/${original.id}`)).body.session.sid).toBe(original.sid);
    expect(develop.pinnedSessions("space/developer")).toEqual(expect.arrayContaining([original.sid, after.sid]));
    // Nothing to fork before a first turn.
    const empty = (await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: original.projectId, mode: "checkout" })).body.session;
    expect((await call("POST", `/api/develop/sessions/${empty.id}/fork`)).status).toBe(409);
  });

  test("an approval's answer takes the session scope with allow only", async () => {
    const run = (await call<{ runs: { id: string }[] }>("GET", "/api/agents/space/developer/runs")).body.runs?.[0]?.id ?? "none";
    const answer = (body: unknown) => call("POST", `/api/agents/space/developer/runs/${run}/approvals/r1`, body);
    expect((await answer({ decision: "deny", scope: "session" })).status).toBe(400);
    expect((await answer({ decision: "allow", scope: "forever" })).status).toBe(400);
    // A scope the route takes, on a run that waits for nothing.
    expect([404, 409]).toContain((await answer({ decision: "allow", scope: "session" })).status);
  });
});
