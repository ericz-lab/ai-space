import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { claudeTranscriptPath } from "../runtimes/transcripts.ts";
import type { TranscriptMessage } from "../runtimes/types.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgentRoutes } from "./api.ts";
import { RunRegistry } from "./runs.ts";
import { SessionIndex, SessionIndexer, messageText, queryTerms, snippetOf } from "./search.ts";
import { SessionStore } from "./sessions.ts";
import { fakeChatBin } from "./testing-chat.ts";

const user = (text: string): TranscriptMessage => ({ role: "user", text });
/** A clock that moves one millisecond per call, so the sessions' order is the order they were recorded in. */
const ticking = () => {
  let t = 1_000;
  return () => ++t;
};
const ai = (text: string, tools: { name: string; input: string }[] = []): TranscriptMessage => ({ role: "ai", text, tools: [], steps: [{ kind: "text", text }, ...tools.map((t) => ({ kind: "tool" as const, name: t.name, input: t.input, output: "not indexed", failed: false }))] });

describe("session store: forks", () => {
  test("a fork is a row of its own naming its parent, which is listed as long as the fork is; no row is ever dropped", () => {
    const store = new SessionStore(new Database(":memory:"), 2, ticking());
    store.record("a/b", "parent-0001", undefined, "the parent", "claude");
    store.record("a/b", "fork-00001", undefined, "the fork", "claude", undefined, undefined, "parent-0001");
    expect(store.get("a/b", "fork-00001")).toMatchObject({ title: "the fork", parent: "parent-0001" });
    expect(store.get("a/b", "parent-0001")).toMatchObject({ title: "the parent", parent: null });
    // A newer session pushes the parent out of the newest two: it stays listed while its fork is.
    store.record("a/b", "other-0001", undefined, "x", "claude");
    expect(store.list("a/b").map((s) => s.sid)).toEqual(["other-0001", "fork-00001", "parent-0001"]);
    // The next one pushes the fork out too: neither is listed any more, both are kept.
    store.record("a/b", "other-0002", undefined, "y", "claude");
    expect(store.list("a/b").map((s) => s.sid)).toEqual(["other-0002", "other-0001"]);
    expect(store.get("a/b", "fork-00001")).toMatchObject({ parent: "parent-0001" });
    expect(store.all()).toHaveLength(4);
  });

  test("what something points at fills the list up to fifty, never past it", () => {
    const store = new SessionStore(new Database(":memory:"), 60, ticking());
    for (let i = 0; i < 70; i++) store.record("a/b", `s-${String(i).padStart(7, "0")}`, undefined, "t", "claude");
    store.exempt(() => ["s-0000000", "s-0000001"]);
    // The newest alone when they fill the list already: what is left is never a negative LIMIT.
    expect(store.list("a/b")).toHaveLength(60);
    const ten = new SessionStore(new Database(":memory:"), 10, ticking());
    for (let i = 0; i < 70; i++) ten.record("a/b", `s-${String(i).padStart(7, "0")}`, undefined, "t", "claude");
    ten.exempt(() => ten.all().map((s) => s.sid));
    expect(ten.list("a/b")).toHaveLength(50);
  });

  test("a renamed parent takes its forks along; a fork's later turns keep its parent", () => {
    const store = new SessionStore(new Database(":memory:"), 3, ticking());
    store.record("a/b", "parent-0001", undefined, "the parent", "claude");
    store.record("a/b", "other-0001", undefined, "x", "claude");
    store.record("a/b", "fork-00001", undefined, "the fork", "claude", undefined, undefined, "parent-0001");
    store.record("a/b", "other-0002", undefined, "y", "claude");
    expect(store.list("a/b").map((s) => s.sid)).toEqual(["other-0002", "fork-00001", "other-0001", "parent-0001"]);
    // A runtime that reports a new id for a resumed turn: the row is renamed, and the fork points at it.
    store.record("a/b", "parent-0002", "parent-0001", "ignored", "claude");
    expect(store.get("a/b", "parent-0002")).toMatchObject({ title: "the parent" });
    expect(store.get("a/b", "fork-00001")).toMatchObject({ parent: "parent-0002" });
    // A later turn of the fork keeps its parent and title; recording it again does not make it its own parent.
    store.record("a/b", "fork-00001", "fork-00001", "again", "claude");
    expect(store.get("a/b", "fork-00001")).toMatchObject({ parent: "parent-0002", title: "the fork" });
  });
});

describe("session index", () => {
  const setup = () => {
    const db = new Database(":memory:");
    const store = new SessionStore(db);
    const index = new SessionIndex(db);
    return { db, store, index };
  };

  test("FTS5 with the trigram tokenizer is there", () => {
    expect(setup().index.available).toBe(true);
  });

  test("finds every word of a query, in any letter case, in English and in Chinese, best first", () => {
    const { store, index } = setup();
    store.record("notes/librarian", "s-0000001", undefined, "deploy talk", "claude");
    store.record("space/assistant", "s-0000002", undefined, "部署", "claude");
    index.put("notes/librarian", "s-0000001", [user("How do I Deploy the notes app?"), ai("Run the deploy script.", [{ name: "Bash", input: "bun run deploy --prod" }])]);
    index.put("space/assistant", "s-0000002", [user("帮我部署一下笔记应用"), ai("好的，已经部署完成。")]);
    const hits = index.search("deploy");
    expect(hits.map((h) => [h.agent, h.sid, h.seq, h.role])).toEqual(expect.arrayContaining([["notes/librarian", "s-0000001", 0, "user"], ["notes/librarian", "s-0000001", 1, "ai"]]));
    expect(hits[0]).toMatchObject({ title: "deploy talk", runtime: "claude" });
    // A tool's input is searchable; its output is not.
    expect(index.search("--prod").map((h) => h.seq)).toEqual([1]);
    expect(index.search("not indexed")).toEqual([]);
    // Three characters or more go through the index; shorter words (two Chinese characters) through LIKE.
    expect(index.search("笔记应用").map((h) => [h.sid, h.seq])).toEqual([["s-0000002", 0]]);
    expect(index.search("部署").map((h) => h.seq).sort()).toEqual([0, 1]);
    expect(index.search("部署 笔记").map((h) => h.seq)).toEqual([0]);
    expect(index.search("deploy 部署")).toEqual([]);
    expect(index.search("deploy", { agent: "space/assistant" })).toEqual([]);
    // A quoted phrase is one term; LIKE's wildcards are plain characters.
    expect(index.search('"deploy script"').map((h) => h.seq)).toEqual([1]);
    expect(index.search('"script deploy"')).toEqual([]);
    expect(index.search("100%")).toEqual([]);
  });

  test("a session whose transcript the runtime deleted keeps its text, also under a new session id", () => {
    const { store, index } = setup();
    store.onRename((agent, from, to) => index.rename(agent, from, to));
    store.record("a/b", "s-0000001", undefined, "t", "claude");
    index.put("a/b", "s-0000001", [user("alpha words"), ai("beta words")]);
    index.put("a/b", "s-0000001", null);
    index.put("a/b", "s-0000001", []);
    expect(index.stored("a/b", "s-0000001")).toEqual([{ role: "user", text: "alpha words" }, { role: "ai", text: "beta words", tools: [] }]);
    store.record("a/b", "s-0000002", "s-0000001", "t", "claude");
    index.put("a/b", "s-0000002", null);
    expect(index.search("alpha").map((h) => h.sid)).toEqual(["s-0000002"]);
    expect(index.stored("a/b", "s-0000001")).toBeNull();
  });

  test("a hit names its message's place in the text kept of a session, also after messages without words", () => {
    const { store, index } = setup();
    store.record("a/b", "s-0000001", undefined, "t", "claude");
    index.put("a/b", "s-0000001", [user("  "), ai(""), user("the needle"), ai("found it")]);
    index.put("a/b", "s-0000001", null);
    const [hit] = index.search("needle");
    const kept = index.stored("a/b", "s-0000001")!;
    expect(kept[hit!.seq]).toEqual({ role: "user", text: "the needle" });
    expect(kept.map((m) => m.text)).toEqual(["", "", "the needle", "found it"]);
  });

  test("a session indexed again replaces what it held; a renamed one's old id leaves the index", () => {
    const { store, index } = setup();
    store.record("a/b", "s-0000001", undefined, "t", "claude");
    index.put("a/b", "s-0000001", [user("alpha words")]);
    index.put("a/b", "s-0000001", [user("alpha words"), ai("beta words")]);
    expect(index.search("words").map((h) => h.seq).sort()).toEqual([0, 1]);
    expect(index.has("a/b", "s-0000001")).toBe(true);
    // Gone from chat_sessions: no longer found, and dropped at the next write.
    store.record("a/b", "s-0000002", "s-0000001", "t", "claude");
    expect(index.search("alpha")).toEqual([]);
    index.put("a/b", "s-0000002", null);
    expect(index.has("a/b", "s-0000001")).toBe(false);
    expect(index.has("a/b", "s-0000002")).toBe(true);
  });

  test("the indexer reads each session once at backfill, again when touched, and survives a failed read", async () => {
    const { store, index } = setup();
    store.record("a/b", "s-0000001", undefined, "t", "claude");
    store.record("a/b", "s-0000002", undefined, "t", "claude");
    const reads: string[] = [];
    let words = "first";
    const indexer = new SessionIndexer(index, async (_agent, sid) => {
      reads.push(sid);
      if (sid === "s-0000002") throw new Error("unreadable");
      return [user(`${words} reading`)];
    });
    indexer.backfill(store.all());
    await indexer.idle();
    expect(reads.sort()).toEqual(["s-0000001", "s-0000002"]);
    expect(index.search("first").map((h) => h.sid)).toEqual(["s-0000001"]);
    // Done once: a second backfill reads nothing.
    indexer.backfill(store.all());
    await indexer.idle();
    expect(reads).toHaveLength(2);
    words = "second";
    indexer.touch("a/b", "s-0000001");
    await indexer.idle();
    expect(index.search("second").map((h) => h.sid)).toEqual(["s-0000001"]);
    expect(index.search("first")).toEqual([]);
    indexer.close();
  });

  test("query words, snippets and indexed text", () => {
    expect(queryTerms(' deploy  "the notes app" deploy ')).toEqual(["deploy", "the notes app"]);
    expect(snippetOf(`${"x ".repeat(100)}the hit is here${" y".repeat(100)}`, ["HIT"])).toMatch(/^….*the hit is here.*…$/);
    expect(snippetOf("short text", ["nothing"])).toBe("short text");
    expect(messageText(ai("said", [{ name: "Read", input: "/a/b.md" }]))).toBe("said\nRead: /a/b.md");
  });
});

describe("routes: fork and search", () => {
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  let home = "";
  let appDir = "";
  const db = new Database(":memory:");
  const sessions = new SessionStore(db);
  const index = new SessionIndex(db);
  const runs = new RunRegistry(db);

  beforeAll(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "space-sessions-")));
    const ws = workspacePaths(home);
    appDir = join(ws.apps, "notes");
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, "space.yaml"), "name: notes\ntitle: Notes\nagents:\n  - { name: librarian }\n");
    const registry = new AppRegistry();
    const { loadManifest } = await import("../manifest/manifest.ts");
    await registry.set(await loadManifest(appDir));
    const runtimes = new RuntimeRegistry({ default: "claude", runtimes: [
      { name: "claude", kind: "claude-code", bin: fakeChatBin("echo"), chatArgs: [] },
      { name: "agy", kind: "agy-cli", bin: ["agy-is-not-run-here"] },
      { name: "dsh", kind: "deepseek-harness", bin: ["dsh-is-not-run-here"], profile: "headless" },
    ] });
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createAgentRoutes({ ws, registry, layout: new LayoutStore(db), sessions, runtimes, runs, index, defaultModel: "sonnet", home }) });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => server.stop(true));

  const chat = (body: unknown) => fetch(`${base}/api/agents/notes/librarian/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const transcript = async (sid: string, lines: unknown[]) => {
    const file = claudeTranscriptPath(appDir, sid, home);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n"));
  };

  test("a fork runs on a copy, is recorded beside its parent, and the parent is left as it was", async () => {
    const parent = "cafe0001-0000-4000-8000-000000000000";
    await (await chat({ message: "the first question" })).text();
    expect(sessions.get("notes/librarian", parent)).toMatchObject({ title: "the first question", parent: null });
    const r = await chat({ message: "go another way", sessionId: parent, fork: true });
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(body).toContain("--resume --fork-session");
    expect(sessions.get("notes/librarian", parent)).toMatchObject({ title: "the first question" });
    expect(sessions.get("notes/librarian", "cafe00f0-0000-4000-8000-000000000000")).toMatchObject({ title: "go another way", parent });
    const list = (await (await fetch(`${base}/api/agents/notes/librarian/sessions`)).json()) as { sessions: { sid: string; parent: string | null; forkable: boolean }[] };
    expect(list.sessions.find((s) => s.sid === "cafe00f0-0000-4000-8000-000000000000")).toMatchObject({ parent, forkable: true });
    expect(list.sessions.find((s) => s.sid === parent)).toMatchObject({ parent: null, forkable: true });
  });

  test("a fork needs a session and a runtime that can fork; the others say so", async () => {
    expect((await chat({ message: "x", fork: true })).status).toBe(400);
    expect((await chat({ message: "x", sessionId: "cafe0001-0000-4000-8000-000000000000", fork: "yes" })).status).toBe(400);
    sessions.record("notes/librarian", "a9a90001-0000-4000-8000-000000000000", undefined, "on agy", "agy");
    const r = await chat({ message: "x", sessionId: "a9a90001-0000-4000-8000-000000000000", fork: true });
    expect(r.status).toBe(501);
    expect(((await r.json()) as { error: string }).error).toBe("runtime agy cannot fork a conversation; start a new one instead");
    const list = (await (await fetch(`${base}/api/agents/notes/librarian/sessions`)).json()) as { sessions: { sid: string; forkable: boolean }[] };
    expect(list.sessions.find((s) => s.sid === "a9a90001-0000-4000-8000-000000000000")!.forkable).toBe(false);
  });

  test("compact and a side question: what they need, what the runtime is told, and what is kept of them", async () => {
    const sid = "cafe0001-0000-4000-8000-000000000000";
    const why = async (body: unknown) => { const r = await chat(body); return [r.status, ((await r.json()) as { error: string }).error]; };
    expect((await why({ command: "compact" }))[0]).toBe(409);
    expect((await why({ message: "why?", aside: true }))[0]).toBe(409);
    expect((await why({ command: "clear", sessionId: sid }))[0]).toBe(400);
    expect((await why({ command: "compact", fork: true, sessionId: sid }))[0]).toBe(400);
    expect((await why({ message: "why?", aside: true, command: "compact", sessionId: sid }))[0]).toBe(400);
    sessions.record("notes/librarian", "d5d50001-0000-4000-8000-000000000000", undefined, "on dsh", "dsh");
    expect(await why({ command: "compact", sessionId: "d5d50001-0000-4000-8000-000000000000" })).toEqual([501, "runtime dsh cannot compact a conversation"]);
    expect(await why({ message: "why?", aside: true, sessionId: "d5d50001-0000-4000-8000-000000000000" })).toEqual([501, "runtime dsh cannot answer a side question"]);

    const before = sessions.list("notes/librarian").map((s) => s.sid);
    const listed = runs.list().length;
    const side = await chat({ message: "why?", aside: true, sessionId: sid, permissionMode: "bypassPermissions" });
    const said = await side.text();
    expect(side.status).toBe(200);
    expect(said).toContain("--fork-session --no-session-persistence");
    expect(said).toContain("[A side question");
    expect(side.headers.get("x-conversation-id")).toBeNull();
    expect(sessions.list("notes/librarian").map((s) => s.sid)).toEqual(before);
    expect(runs.list()).toHaveLength(listed);
    expect(runs.get(side.headers.get("x-run-id")!)).toMatchObject({ message: "why?" });
  });

  test("search finds a turn's words once it ended, and points at the message", async () => {
    // The turn's end indexes the session from the runtime's transcript.
    await transcript("cafe0001-0000-4000-8000-000000000000", [
      { type: "user", message: { content: "where is the invoice template" } },
      { type: "assistant", message: { content: [{ type: "text", text: "It is under templates/invoice.md" }] } },
    ]);
    await (await chat({ message: "hello again" })).text();
    let hits: { agent: string; sid: string; seq: number; snippet: string }[] = [];
    for (let i = 0; i < 50 && !hits.length; i++) {
      await Bun.sleep(20);
      hits = ((await (await fetch(`${base}/api/sessions/search?q=invoice%20template`)).json()) as { hits: typeof hits }).hits;
    }
    expect(hits[0]).toMatchObject({ agent: "notes/librarian", sid: "cafe0001-0000-4000-8000-000000000000", seq: 0, snippet: "where is the invoice template" });
    expect((await fetch(`${base}/api/sessions/search?q=`)).status).toBe(400);
    expect((await fetch(`${base}/api/sessions/search?q=${"x".repeat(201)}`)).status).toBe(400);
    const none = (await (await fetch(`${base}/api/sessions/search?q=invoice&agent=space/assistant`)).json()) as { hits: unknown[] };
    expect(none.hits).toEqual([]);
  });

  test("a session whose transcript is gone opens from the text the index kept, and says so", async () => {
    const at = (path: string) => fetch(`${base}/api/agents/${path}`).then(async (r) => ({ status: r.status, body: (await r.json()) as { messages?: { role: string; text: string }[]; archivedText?: boolean; error?: string } }));
    const sid = "cafe0077-0000-4000-8000-000000000000";
    sessions.record("notes/librarian", sid, undefined, "old", "claude");
    expect((await at(`notes/librarian/sessions/${sid}`)).status).toBe(404);
    index.put("notes/librarian", sid, [user("where was it"), ai("in the drawer")]);
    const kept = await at(`notes/librarian/sessions/${sid}`);
    expect(kept).toMatchObject({ status: 200, body: { archivedText: true, messages: [{ role: "user", text: "where was it" }, { role: "ai", text: "in the drawer" }] } });
    await transcript(sid, [{ type: "user", message: { content: "where was it, really" } }]);
    const live = await at(`notes/librarian/sessions/${sid}`);
    expect(live.body.archivedText).toBeUndefined();
    expect(live.body.messages?.[0]?.text).toBe("where was it, really");
    // The agent's app was uninstalled: what was said there can still be read; anything else of it is unknown.
    sessions.record("gone/agent", sid, undefined, "old", "claude");
    index.put("gone/agent", sid, [user("a last word")]);
    expect(await at(`gone/agent/sessions/${sid}`)).toMatchObject({ status: 200, body: { archivedText: true } });
    expect(await at("gone/agent/sessions/cafe0078-0000-4000-8000-000000000000")).toMatchObject({ status: 404, body: { error: "unknown agent: gone/agent" } });
  });

  test("a Codex conversation it compressed opens whole; one it archived opens whole and says it is archived", async () => {
    const saved = process.env.CODEX_HOME;
    const codexHome = process.env.CODEX_HOME = join(home, "codex-home");
    const rows = new SessionStore(new Database(":memory:"));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(db), sessions: rows, runtimes: new RuntimeRegistry({ default: "codex", runtimes: [{ name: "codex", kind: "codex-cli", bin: ["codex-not-run"] }] }) }) });
    try {
      const answer = async (dir: string, sid: string) => {
        rows.record("space/assistant", sid, undefined, "old", "codex");
        const cwd = await realpath(home);
        const lines = [{ type: "session_meta", payload: { id: sid, cwd } }, { type: "event_msg", payload: { type: "user_message", message: "Fix the cart" } }, { type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", command: "ls", aggregated_output: "cart.ts" } } }];
        await Bun.write(join(codexHome, dir, `rollout-2026-12-10T10-00-00-${sid}.jsonl.zst`), await Bun.zstdCompress(lines.map((l) => JSON.stringify(l)).join("\n")));
        return (await fetch(`http://127.0.0.1:${server.port}/api/agents/space/assistant/sessions/${sid}`)).json();
      };
      const compressed = await answer("sessions/2026/12/10", "cafe0101-0000-4000-8000-000000000000");
      expect(compressed).toMatchObject({ ok: true, messages: [{ role: "user", text: "Fix the cart" }, { role: "ai", tools: [{ name: "Bash" }] }] });
      expect(compressed).not.toHaveProperty("archived");
      expect(compressed).not.toHaveProperty("archivedText");
      expect(await answer("archived_sessions", "cafe0102-0000-4000-8000-000000000000")).toMatchObject({ ok: true, archived: true, messages: [{ role: "user", text: "Fix the cart" }, { role: "ai" }] });
    } finally {
      await server.stop(true);
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
    }
  });

  test("without an index the search route says it is not available", async () => {
    const plain = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(db), sessions, runtimes: new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: fakeChatBin("echo"), chatArgs: [] }] }) }) });
    try {
      expect((await fetch(`http://127.0.0.1:${plain.port}/api/sessions/search?q=x`)).status).toBe(501);
    } finally {
      plain.stop(true);
    }
  });
});
