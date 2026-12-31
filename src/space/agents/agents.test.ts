import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { type RuntimeRegistry, claudeOnly } from "../runtimes/registry.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { workspacePaths } from "../workspace.ts";
import { type Agents, createAgentRoutes, createAgents, supportsChatImages } from "./api.ts";
import { runResponse } from "./runtime.ts";
import { RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";
import { claudeTranscriptPath, parseClaudeTranscript } from "../runtimes/transcripts.ts";
import { claudeProjectDir } from "../runtimes/transcripts.ts";
import { CAN_SYMLINK } from "../testing.ts";
import { fakeChatBin } from "./testing-chat.ts";


let server: ReturnType<typeof Bun.serve>;
let base = "";
let home = "";
let appDir = "";
let runtimes: RuntimeRegistry;
let heldApps = 0;
let agentsApi: Agents;
const sessions = new SessionStore(new Database(":memory:"));

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "space-agents-")));
  const ws = workspacePaths(home);
  appDir = join(ws.apps, "notes");
  await mkdir(join(appDir, "agents"), { recursive: true });
  await writeFile(join(appDir, "space.yaml"), "name: notes\ntitle: Notes\ndescription: Personal notes.\nagents:\n  - { name: librarian, prompt: agents/librarian.md, tools: [Read, Grep], model: haiku }\n  - { name: coder, runtime: codex }\n");
  await writeFile(join(appDir, "agents", "librarian.md"), "You are the librarian.");
  await writeFile(join(appDir, "AGENTS.md"), "# Notes\nRead this first.");
  runtimes = claudeOnly(fakeChatBin("echo"), { chatArgs: ["--extra"] });
  const registry = new AppRegistry();
  await registry.set(await loadManifest(appDir));
  agentsApi = createAgents({ ws, registry, layout: new LayoutStore(new Database(":memory:")), sessions, runtimes, defaultModel: "sonnet", home, holdApp: async () => { heldApps++; return () => { heldApps--; }; } });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: agentsApi.routes });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
// Each event is an `id:` line (run events) and a `data:` line; comments are skipped.
const events = async (r: Response) =>
  (await r.text())
    .split("\n\n")
    .map((chunk) => chunk.split("\n").find((l) => l.startsWith("data: ")))
    .filter((l): l is string => !!l)
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);

describe("chat images", () => {
  test("Claude Code and Codex take images on any turn; the harness needs its live process", () => {
    expect(supportsChatImages("claude-code", false)).toBe(true);
    expect(supportsChatImages("codex-cli", false)).toBe(true);
    expect(supportsChatImages("deepseek-harness", true)).toBe(true);
    expect(supportsChatImages("deepseek-harness", false)).toBe(false);
    expect(supportsChatImages("anthropic-api", true)).toBe(false);
  });
});

describe("agents api", () => {
  test("image-only chat reaches Claude as native image content, including resumed turns", async () => {
    const image = { name: "screenshot.png", mediaType: "image/png", data: Buffer.from("\x89PNG\r\n\x1a\n", "latin1").toString("base64") };
    for (const sessionId of [undefined, "cafe0001-0000-4000-8000-000000000000"]) {
      const response = await post("/api/agents/space/assistant/chat", { message: "", images: [image], sessionId });
      expect(response.status).toBe(200);
      const ev = await events(response);
      expect(JSON.stringify(ev)).toContain("base64");
      expect(JSON.stringify(ev)).toContain(image.data);
      expect(JSON.stringify(ev)).not.toContain("bypassPermissions");
    }
    expect((await post("/api/agents/space/assistant/chat", { message: "look", images: [{ ...image, data: "bad" }] })).status).toBe(400);
  });

  test("a model on another machine is refused: a chat runs where its app lives", async () => {
    const r = await post("/api/agents/notes/librarian/chat", { message: "hi", model: "box:codex/basic" });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toContain("open box/notes/librarian");
  });

  test("lists the space agent and the apps' agents", async () => {
    const r = (await (await fetch(`${base}/api/agents`)).json()) as { agents: { id: string }[] };
    // The Developer works on the Develop page only (docs/develop.md#usage-and-status): listed when the page asks.
    expect(r.agents.map((a) => a.id)).toEqual(["notes/coder", "notes/librarian", "space/assistant", "space/director", "space/engineer", "space/operator", "space/page-editor", "space/platform-engineer", "space/ui-fixer"]);
    const page = (await (await fetch(`${base}/api/agents?develop=1`)).json()) as { agents: { id: string }[] };
    expect(page.agents.map((a) => a.id)).toContain("space/developer");
    expect(r.agents.find((a) => a.id === "space/assistant")).toMatchObject({
      title: "Space Assistant",
      i18n: { zh: { title: "空间助手" } },
    });
  });

  test("streams a turn with the manifest identity and records the session", async () => {
    const r = await post("/api/agents/notes/librarian/chat", { message: "hello", permissionMode: "acceptEdits" });
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const ev = await events(r);
    expect(ev[0]).toMatchObject({ type: "system", session_id: "cafe0001-0000-4000-8000-000000000000" });
    const text = String((ev[1] as { message: { content: { text: string }[] } }).message.content[0]!.text);
    // The memory directory (docs/app-spec.md#memory) comes with its edit rule in the allow-list.
    expect(text).toContain("--model --permission-mode --append-system-prompt --add-dir --allowedTools --disallowedTools --extra");
    expect(text).toContain("prompt=You are the librarian.");
    expect(text).toContain(`cwd=${appDir}`);
    expect(ev.at(-1)).toEqual({ type: "done" });
    expect(heldApps).toBe(0);
    expect(sessions.list("notes/librarian")).toMatchObject([{ sid: "cafe0001-0000-4000-8000-000000000000", title: "hello" }]);

    // Resuming keeps one row and its title.
    await events(await post("/api/agents/notes/librarian/chat", { message: "again", sessionId: "cafe0001-0000-4000-8000-000000000000" }));
    expect(sessions.list("notes/librarian")).toMatchObject([{ sid: "cafe0002-0000-4000-8000-000000000000", title: "hello" }]);
  });

  test("the Fix Engineer runs in the workspace root with its rules, and takes an effort level", async () => {
    const r = (await (await fetch(`${base}/api/agents`)).json()) as { agents: { id: string; title?: string }[] };
    expect(r.agents.find((a) => a.id === "space/ui-fixer")).toMatchObject({ title: "Fix Engineer", i18n: { zh: { title: "修复工程师" } } });
    const ev = await events(await post("/api/agents/space/ui-fixer/chat", { message: "fix", effort: "xhigh", permissionMode: "bypassPermissions" }));
    const text = String((ev[1] as { message: { content: { text: string }[] } }).message.content[0]!.text);
    expect(text).toContain(`cwd=${home}`);
    expect(text).toContain("--permission-mode --effort --append-system-prompt");
    expect(text).toContain("prompt=You are the Fix Engineer of an ai-space");
    expect((await post("/api/agents/space/ui-fixer/chat", { message: "fix", effort: "turbo" })).status).toBe(400);
  });

  test("space agent runs in the workspace root with no allow-list but its memory's", async () => {
    const ev = await events(await post("/api/agents/space/assistant/chat", { message: "hi" }));
    const text = String((ev[1] as { message: { content: { text: string }[] } }).message.content[0]!.text);
    expect(text).toContain(`cwd=${home}`);
    // The Edit rule is written for a POSIX path only (runtimes/claude-live.ts addDirArgs).
    expect(text).toContain(process.platform === "win32" ? "--add-dir --disallowedTools --extra" : "--add-dir --allowedTools --disallowedTools --extra");
    expect(text).toContain("--model");
  });

  test("keeps the stream alive with comment lines during a long tool call", async () => {
    const runs = new RunRegistry(new Database(":memory:"));
    const run = runs.start({ agent: "space/assistant", runtime: runtimes.default!, turn: { message: "slow", cwd: home } });
    const text = await runResponse(runs, run.id, 0, { heartbeatMs: 40 })!.text();
    expect(text.split(": keepalive\n\n").length).toBeGreaterThan(2);
    expect(text.trim().endsWith('data: {"type":"done"}')).toBe(true);
    // The browser's parser only reads `data:` lines; a comment never reaches it as an event.
    expect(text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)).type)).toEqual(["system", "assistant", "result", "done"]);
  });

  test("reports a runtime failure as an error event", async () => {
    const ev = await events(await post("/api/agents/notes/librarian/chat", { message: "crash" }));
    expect(ev.find((e) => e.type === "error")).toMatchObject({ error: expect.stringContaining("boom") });
    expect(ev.at(-1)).toEqual({ type: "done" });
  });

  test("validates input and refuses runtimes the space lacks", async () => {
    expect((await post("/api/agents/notes/librarian/chat", { message: " " })).status).toBe(400);
    expect((await post("/api/agents/notes/nobody/chat", { message: "x" })).status).toBe(404);
    expect((await post("/api/agents/notes/librarian/chat", { message: "x", model: "missing/basic" })).status).toBe(501);
    // A manifest runtime this space lacks falls through to the space's default instead of failing.
    expect((await post("/api/agents/notes/coder/chat", { message: "x" })).status).toBe(200);
  });

  test("session list and transcript routes", async () => {
    const list = (await (await fetch(`${base}/api/agents/notes/librarian/sessions`)).json()) as { sessions: unknown[] };
    expect(list.sessions).toHaveLength(1);
    expect((await fetch(`${base}/api/agents/notes/librarian/sessions/not-a-sid!`)).status).toBe(400);
    expect((await fetch(`${base}/api/agents/notes/librarian/sessions/cafe0009-0000-4000-8000-000000000000`)).status).toBe(404);
    const sid = "cafe0002-0000-4000-8000-000000000000";
    const file = claudeTranscriptPath(appDir, sid, home);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, [JSON.stringify({ type: "user", message: { content: "hello" } }), JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } })].join("\n"));
    const t = (await (await fetch(`${base}/api/agents/notes/librarian/sessions/${sid}`)).json()) as { messages: unknown[] };
    expect(t.messages).toEqual([
      { role: "user", text: "hello" },
      { role: "ai", text: "hi", tools: [], steps: [{ kind: "text", text: "hi" }] },
    ]);
  });

  test("a restored message is the person's words, without the request time the turn carried", async () => {
    const sid = "cafe0012-0000-4000-8000-000000000000";
    const file = claudeTranscriptPath(appDir, sid, home);
    await mkdir(join(file, ".."), { recursive: true });
    const said = ["〔Request time: 2026-12-09T10:00:00.000Z〕\n\ntoday's news", "why does it say 〔Request time: x〕?"];
    await writeFile(file, said.map((content) => JSON.stringify({ type: "user", message: { content } })).join("\n"));
    const t = (await (await fetch(`${base}/api/agents/notes/librarian/sessions/${sid}`)).json()) as { messages: { text: string }[] };
    expect(t.messages.map((m) => m.text)).toEqual(["today's news", said[1]!]);
  });

  test("a picture the agent's reply named is served through its conversation, and no other file", async () => {
    const sid = "cafe0003-0000-4000-8000-000000000000";
    const picture = join(home, "work", "map 1.png");
    const linked = join(home, "work", "map 2.png");
    const unnamed = join(home, "work", "secret.png");
    await mkdir(join(home, "work"), { recursive: true });
    await writeFile(picture, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    await writeFile(linked, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(home, "work", "map 3.png"), "png");
    await mkdir(join(appDir, "out"), { recursive: true });
    await writeFile(join(appDir, "out", "my chart.png"), "png");
    await writeFile(join(appDir, "printed.png"), "png");
    await writeFile(unnamed, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(home, "work", "notes.txt"), "text");
    const file = claudeTranscriptPath(appDir, sid, home);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, [
      JSON.stringify({ type: "user", message: { content: `show ${unnamed}` } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `Here it is:\n\n![map](${picture})\n\n[map 2](file://${encodeURI(linked)})\n\n![c](out/my chart.png) ![3](~/work/map 3.png) printed.png\n\nnotes in ${join(home, "work", "notes.txt")}` }] } }),
    ].join("\n"));
    const image = (sessionId: string, path: string) => fetch(`${base}/api/agents/notes/librarian/sessions/${sessionId}/image?path=${encodeURIComponent(path)}`);
    const ok = await image(sid, picture);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    expect((await image(sid, linked)).status).toBe(200);
    // Only what the agent named: not what the person typed, not another conversation's, not a non-picture.
    expect((await image(sid, unnamed)).status).toBe(404);
    expect((await image("cafe0002-0000-4000-8000-000000000000", picture)).status).toBe(404);
    expect((await image(sid, join(home, "work", "notes.txt"))).status).toBe(400);
    expect((await image(sid, "work/map 1.png")).status).toBe(404); // a part of a path it named
    expect((await image(sid, "out/my chart.png")).status).toBe(200);
    expect((await image(sid, "~/work/map 3.png")).status).toBe(200);
    expect((await image(sid, "printed.png")).status).toBe(404); // named, but as no picture
    expect((await image(sid, `${home}/work/../work/map 1.png`)).status).toBe(400);
    expect((await image("not-a-sid!", picture)).status).toBe(400);
  });

  test("a file the agent's reply linked is sent to save through its conversation, and no other", async () => {
    const sid = "cafe0004-0000-4000-8000-000000000000";
    const work = join(home, "work");
    await mkdir(work, { recursive: true });
    await mkdir(join(appDir, "sums"), { recursive: true });
    await writeFile(join(appDir, "sums", "q 1.csv"), "1,2");
    await writeFile(join(appDir, "sums", ".env"), "A=1");
    for (const name of ["report.pdf", "passing.txt", "typed.txt", "deleted.pdf"]) await writeFile(join(work, name), name);
    const file = claudeTranscriptPath(appDir, sid, home);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, [
      JSON.stringify({ type: "user", message: { content: `[t](${join(work, "typed.txt")})` } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `[Report](${join(work, "report.pdf")}), [old](${join(work, "deleted.pdf")}), [r](~/work/report.pdf), [q](sums/q 1.csv), [e](sums/.env), made from ${join(work, "passing.txt")}` }] } }),
    ].join("\n"));
    const get = (sessionId: string, path: string, headers: Record<string, string> = {}) => fetch(`${base}/api/agents/notes/librarian/sessions/${sessionId}/file?path=${encodeURIComponent(path)}`, { headers });
    const ok = await get(sid, join(work, "report.pdf"));
    expect([ok.status, ok.headers.get("content-disposition"), await ok.text()]).toEqual([200, `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`, "report.pdf"]);
    expect((await get(sid, join(work, "report.pdf"), { range: "bytes=0-0" })).status).toBe(206);
    expect((await get(sid, join(work, "passing.txt"))).status).toBe(404);
    expect((await get(sid, join(work, "typed.txt"))).status).toBe(404);
    expect((await get("cafe0002-0000-4000-8000-000000000000", join(work, "report.pdf"))).status).toBe(404);
    expect((await get(sid, "work/report.pdf")).status).toBe(404);
    expect(await (await get(sid, "~/work/report.pdf")).text()).toBe("report.pdf");
    expect(await (await get(sid, "sums/q 1.csv")).text()).toBe("1,2");
    expect((await get(sid, "sums/.env")).status).toBe(403);
    expect((await get("not-a-sid!", join(work, "report.pdf"))).status).toBe(400);
    await unlink(join(work, "deleted.pdf"));
    expect(await (await get(sid, join(work, "deleted.pdf"))).json()).toMatchObject({ ok: false, reason: "gone" });
  });

  test("a picture the person sent is named in the transcript and served by its id, in its own conversation only", async () => {
    const sid = "cafe0005-0000-4000-8000-000000000000";
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 7]);
    const data = Buffer.from(bytes).toString("base64");
    const file = claudeTranscriptPath(appDir, sid, home);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data } }] } }));
    const at = (s: string) => `${base}/api/agents/notes/librarian/sessions/${s}`;
    const { messages } = (await (await fetch(at(sid))).json()) as { messages: { images: { id: string }[] }[] };
    expect(messages).toEqual([{ role: "user", text: "look", images: [{ id: expect.stringMatching(/^[0-9a-f]{16}$/), mediaType: "image/png" }] }] as never);
    const id = messages[0]!.images[0]!.id;
    const got = await fetch(`${at(sid)}/image?sent=${id}`);
    expect([got.status, got.headers.get("content-type"), got.headers.get("x-content-type-options")]).toEqual([200, "image/png", "nosniff"]);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
    expect((await fetch(`${at("cafe0002-0000-4000-8000-000000000000")}/image?sent=${id}`)).status).toBe(404);
    expect((await fetch(`${at(sid)}/image?sent=nope`)).status).toBe(400);
  });

  test("in process, runtimeOf and sessionMessages answer what the list and transcript routes do", async () => {
    const listed = ((await (await fetch(`${base}/api/agents?icons=manifest`)).json()) as { agents: { id: string; runtime?: string }[] }).agents;
    for (const a of listed) expect(await agentsApi.runtimeOf(a.id)).toBe(a.runtime);
    expect(await agentsApi.runtimeOf("notes/librarian")).toBe("claude");
    // The Developer is not in the list: no runtime from it, as from the route without develop=1.
    expect(await agentsApi.runtimeOf("space/developer")).toBeUndefined();
    expect(await agentsApi.runtimeOf("notes/nobody")).toBeUndefined();
    const sid = "cafe0002-0000-4000-8000-000000000000";
    const routed = ((await (await fetch(`${base}/api/agents/notes/librarian/sessions/${sid}`)).json()) as { messages: unknown[] }).messages;
    expect(await agentsApi.sessionMessages("notes", "librarian", sid)).toEqual(routed as never);
    expect(routed.length).toBeGreaterThan(0);
    // Where the route answers an error: null.
    expect(await agentsApi.sessionMessages("notes", "librarian", "not-a-sid!")).toBeNull();
    expect(await agentsApi.sessionMessages("notes", "librarian", "cafe0009-0000-4000-8000-000000000000")).toBeNull();
    expect(await agentsApi.sessionMessages("notes", "nobody", sid)).toBeNull();
  });

  test("a transcript is looked for where Claude Code files it: every other character a dash, long names hashed", async () => {
    const sid = "cafe0002-0000-4000-8000-000000000000";
    expect(claudeTranscriptPath("/nowhere/my_app dir/v1.2", sid, "/h")).toBe(join("/h", ".claude", "projects", "-nowhere-my-app-dir-v1-2", `${sid}.jsonl`));
    expect(claudeProjectDir("/srv/Café+x")).toBe("-srv-Caf--x");
    // Pinned from the CLI's own function: cut at 200 characters, then the path's hash.
    const long = "/home/me/apps/" + "long_app name/".repeat(15) + "x";
    const dir = claudeProjectDir(long);
    expect(dir).toHaveLength(207);
    expect(dir.slice(195)).toBe("-long-s4t7bn");
    // The real directory, as the CLI resolves its working directory.
    // Windows without Developer Mode refuses to make the link to resolve.
    if (CAN_SYMLINK) {
      const real = await realpath(home);
      const link = join(home, "link_to home");
      await symlink(real, link);
      expect(claudeTranscriptPath(link, sid, "/h")).toBe(claudeTranscriptPath(real, sid, "/h"));
    }
  });
});

describe("transcript", () => {
  test("parseClaudeTranscript merges assistant blocks and skips framework messages", () => {
    const lines = [
      JSON.stringify({ type: "user", message: { content: "<command-name>x</command-name>" } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "read it" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a/b.md" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "# B" }] }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "false" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "exit 1" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } }),
      "not json",
    ];
    expect(parseClaudeTranscript(lines.join("\n"))).toEqual([
      { role: "user", text: "read it" },
      {
        role: "ai",
        text: "done",
        tools: [{ name: "Read", hint: "/a/b.md" }, { name: "Bash", hint: "false" }],
        steps: [
          { kind: "tool", name: "Read", input: "/a/b.md", output: "# B", failed: false },
          { kind: "tool", name: "Bash", input: "false", output: "exit 1", failed: true },
          { kind: "text", text: "done" },
        ],
      },
    ]);
  });
});

describe("Space Assistant runtime selection", () => {
  test("advertises tiers, resolves both runtimes, and resumes using the recorded runtime", async () => {
    const { RuntimeRegistry } = await import("../runtimes/registry.ts");
    const { fakeCodexBin } = await import("../runtimes/testing-codex.ts");
    const configured = new RuntimeRegistry({ default: "claude", runtimes: [
      { name: "claude", kind: "claude-code", bin: fakeChatBin("echo"), chatArgs: [] },
      { name: "codex", kind: "codex-cli", bin: fakeCodexBin() },
    ] });
    const store = new SessionStore(new Database(":memory:"));
    const registry = new AppRegistry();
    await registry.set(await loadManifest(appDir));
    const local = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createAgentRoutes({ ws: workspacePaths(home), registry, layout: new LayoutStore(new Database(":memory:")), sessions: store, runtimes: configured }) });
    const url = `http://127.0.0.1:${local.port}`;
    const chat = (body: unknown, app = "space/assistant") => fetch(`${url}/api/agents/${app}/chat`, { method: "POST", body: JSON.stringify(body) });
    try {
      const list = await (await fetch(`${url}/api/agents`)).json() as { agents: { id: string; defaultModel?: string; modelOptions?: { value: string }[] }[] };
      const base = list.agents.find((a) => a.id === "space/assistant")!;
      expect(base.modelOptions).toHaveLength(8);
      expect(base.defaultModel).toBe("claude/intermediate");
      for (const runtime of ["claude", "codex"]) {
        for (const tier of ["basic", "junior", "intermediate", "advanced"]) {
          const result = await events(await chat({ message: "hello", model: `${runtime}/${tier}` }));
          expect(result.some((e) => e.type === "error")).toBe(false);
          const session = store.list("space/assistant").find((s) => s.runtime === runtime)!;
          expect(session.model).toBe(configured.resolve(`${runtime}/${tier}`).model);
        }
      }
      const session = store.list("space/assistant").find((s) => s.runtime === "codex")!;
      const resumed = await events(await chat({ message: "again", sessionId: session.sid }));
      const answer = JSON.parse((resumed.filter((e) => e.type === "assistant").at(-1)!.message as { content: { text: string }[] }).content[0]!.text);
      expect(answer.args).toContain("resume");
      expect(answer.args).toContain("gpt-6-astra");
      expect((await chat({ message: "x", sessionId: session.sid, model: "claude/basic" })).status).toBe(400);
      expect((await chat({ message: "x", model: "missing/basic" })).status).toBe(501);
      expect((await chat({ message: "x", model: "codex/invalid/model" })).status).toBe(400);
      // An app agent may chat on any runtime; its Claude tool list does not go to Codex.
      const appTurn = await events(await chat({ message: "x", model: "codex/basic" }, "notes/librarian"));
      expect(appTurn.some((e) => e.type === "error")).toBe(false);
      const appSession = store.list("notes/librarian")[0]!;
      expect(appSession).toMatchObject({ runtime: "codex", model: "gpt-6-luna" });
      expect((await chat({ message: "x", sessionId: appSession.sid, model: "claude/basic" }, "notes/librarian")).status).toBe(400);
      configured.get("codex")!.transcript = async () => [{ role: "user", text: "Codex transcript" }];
      const transcript = await (await fetch(`${url}/api/agents/space/assistant/sessions/${session.sid}`)).json();
      expect(transcript).toMatchObject({ messages: [{ text: "Codex transcript" }] });
    } finally { local.stop(true); }
  });

  test("migrates existing session rows without losing history", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE chat_sessions (agent TEXT, sid TEXT, title TEXT, ts INTEGER, PRIMARY KEY(agent, sid)); INSERT INTO chat_sessions VALUES ('space/assistant', 'old-session', 'Existing chat', 1)");
    const store = new SessionStore(db);
    expect(store.get("space/assistant", "old-session")).toMatchObject({ title: "Existing chat", runtime: null, model: null });
    store.record("space/assistant", "new-session", "old-session", "new title", "claude", "sonnet");
    expect(store.list("space/assistant")).toMatchObject([{ sid: "new-session", title: "Existing chat", runtime: "claude", model: "sonnet" }]);
    expect(store.list("space/assistant")).toHaveLength(1);
    db.close();
  });
});

test("Codex-only Space Assistant ignores legacy Claude defaults and honors qualified defaults", async () => {
  const { RuntimeRegistry } = await import("../runtimes/registry.ts");
  const { fakeCodexBin } = await import("../runtimes/testing-codex.ts");
  for (const defaultModel of ["sonnet", "codex/basic"]) {
    const configured = new RuntimeRegistry({ default: "codex", runtimes: [{ name: "codex", kind: "codex-cli", bin: fakeCodexBin() }] });
    const store = new SessionStore(new Database(":memory:"));
    const local = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(new Database(":memory:")), sessions: store, runtimes: configured, defaultModel }) });
    try {
      const result = await events(await fetch(`http://127.0.0.1:${local.port}/api/agents/space/assistant/chat`, { method: "POST", body: JSON.stringify({ message: "hello" }) }));
      expect(result.some((e) => e.type === "error")).toBe(false);
      expect(store.list("space/assistant")[0]).toMatchObject({ runtime: "codex", model: defaultModel === "sonnet" ? "gpt-6.1-sol" : "gpt-6-luna" });
    } finally { local.stop(true); }
  }
});

test("Space Assistant reads the live default for new chats but retains a resumed session's model", async () => {
  const { RuntimeRegistry } = await import("../runtimes/registry.ts");
  const { fakeCodexBin } = await import("../runtimes/testing-codex.ts");
  const configured = new RuntimeRegistry({ default: "claude", runtimes: [
    { name: "claude", kind: "claude-code", bin: fakeChatBin("echo"), chatArgs: [] },
    { name: "codex", kind: "codex-cli", bin: fakeCodexBin() },
  ] });
  const db = new Database(":memory:");
  const store = new SessionStore(db);
  let preference = "claude/basic";
  const local = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(db), sessions: store, runtimes: configured, baseDefaultModel: () => preference }) });
  const url = `http://127.0.0.1:${local.port}`;
  const chat = async (body: unknown) => {
    const response = await fetch(`${url}/api/agents/space/assistant/chat`, { method: "POST", body: JSON.stringify(body) });
    expect(response.status).toBe(200);
    await response.text();
  };
  try {
    await chat({ message: "first" });
    const first = store.list("space/assistant")[0]!;
    expect(first).toMatchObject({ runtime: "claude", model: "haiku" });
    preference = "codex/advanced";
    const list = await (await fetch(`${url}/api/agents`)).json();
    expect(list.agents[0].runtime).toBe("codex");
    await chat({ message: "continue", sessionId: first.sid });
    expect(store.list("space/assistant").find((s) => s.model === "haiku")).toBeDefined();
    await chat({ message: "new" });
    expect(store.list("space/assistant")[0]).toMatchObject({ runtime: "codex", model: "gpt-6-astra" });
  } finally { local.stop(true); db.close(); }
});

test("app agents pick a chat runtime through the app's model layers and the space's default", async () => {
  const { RuntimeRegistry } = await import("../runtimes/registry.ts");
  const { fakeCodexBin } = await import("../runtimes/testing-codex.ts");
  // As on a machine whose Claude is configured but whose chats should run on Codex.
  const configured = new RuntimeRegistry({ default: "claude", runtimes: [
    { name: "claude", kind: "claude-code", bin: fakeChatBin("echo"), chatArgs: [] },
    { name: "codex", kind: "codex-cli", bin: fakeCodexBin() },
  ] });
  const dir = join(home, "apps", "todo");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "space.yaml"), "name: todo\nagents:\n  - { name: planner, tools: [Read, 'Bash(bun *)'] }\n  - { name: harness, runtime: dsh }\n  - { name: pinned, runtime: claude }\n");
  const registry = new AppRegistry();
  await registry.set(await loadManifest(dir));
  const layers: { override?: string; manifest?: string } = {};
  let away: string | undefined;
  const store = new SessionStore(new Database(":memory:"));
  const local = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createAgentRoutes({ ws: workspacePaths(home), registry, layout: new LayoutStore(new Database(":memory:")), sessions: store, runtimes: configured, defaultModel: "sonnet", baseDefaultModel: () => "codex/basic", standIn: () => away, teamModel: (id) => (id === "space/engineer" ? "claude/basic" : undefined), appModel: () => layers }) });
  const url = `http://127.0.0.1:${local.port}`;
  const planner = async () => ((await (await fetch(`${url}/api/agents`)).json()) as { agents: { id: string; runtime: string; defaultModel?: string; modelOptions?: unknown[] }[] }).agents.find((a) => a.id === "todo/planner")!;
  const chat = async (agent: string, body: Record<string, unknown> = {}) => {
    const r = await fetch(`${url}/api/agents/todo/${agent}/chat`, { method: "POST", body: JSON.stringify({ message: "hello", ...body }) });
    expect(r.status).toBe(200);
    const ev = await events(r);
    expect(ev.some((e) => e.type === "error")).toBe(false);
    return { session: store.list(`todo/${agent}`)[0]!, ev };
  };
  try {
    // Nothing declared: the space's default, like Space Assistant, with every chat runtime/tier to pick from.
    expect(await planner()).toMatchObject({ runtime: "codex", defaultModel: "codex/basic" });
    expect((await planner()).modelOptions).toHaveLength(8);
    expect((await chat("planner")).session).toMatchObject({ runtime: "codex", model: "gpt-6-luna" });
    // What stands in for a person's new conversation while the default is signed out: told of the Space's own agents
    // whose model nobody chose, never of an app's; a request that names no model keeps the default.
    away = "claude/intermediate";
    const listed = ((await (await fetch(`${url}/api/agents`)).json()) as { agents: { id: string; defaultModel?: string; standIn?: string }[] }).agents;
    expect(listed.find((a) => a.id === "space/assistant")).toMatchObject({ defaultModel: "codex/basic", standIn: "claude/intermediate" });
    // A team member's own model is what answers, so it is what the list names.
    expect(listed.find((a) => a.id === "space/engineer")).toMatchObject({ runtime: "claude", defaultModel: "claude/basic" });
    expect(listed.filter((a) => a.id === "space/engineer" || !a.id.startsWith("space/")).filter((a) => a.standIn)).toEqual([]);
    expect((await chat("planner")).session).toMatchObject({ runtime: "codex", model: "gpt-6-luna" });
    const own = await fetch(`${url}/api/agents/space/assistant/chat`, { method: "POST", body: JSON.stringify({ message: "hello" }) });
    await events(own);
    expect(store.list("space/assistant")[0]).toMatchObject({ runtime: "codex", model: "gpt-6-luna" });
    away = undefined;
    // A declared runtime this space lacks falls through too.
    expect((await chat("harness")).session).toMatchObject({ runtime: "codex", model: "gpt-6-luna" });
    // The app's model.default tier runs on the default's runtime.
    layers.manifest = "intermediate";
    expect((await chat("planner")).session).toMatchObject({ runtime: "codex", model: "gpt-6.1-sol" });
    // A declared runtime the space has wins over the app's default.
    expect((await chat("pinned")).session).toMatchObject({ runtime: "claude", model: "opus" });
    // The panel's override for the app wins over the manifest; Claude gets the tool list.
    layers.override = "claude/junior";
    expect(await planner()).toMatchObject({ runtime: "claude", defaultModel: "claude/junior" });
    const overridden = await chat("planner");
    expect(overridden.session).toMatchObject({ runtime: "claude", model: "sonnet" });
    expect(JSON.stringify(overridden.ev)).toContain("--allowedTools");
    // The chat's own pick wins over every layer; a resumed session keeps its runtime.
    const picked = await chat("planner", { model: "codex/advanced" });
    expect(picked.session).toMatchObject({ runtime: "codex", model: "gpt-6-astra" });
    expect((await chat("planner", { sessionId: picked.session.sid })).session).toMatchObject({ runtime: "codex", model: "gpt-6-astra" });
  } finally { local.stop(true); }
});
