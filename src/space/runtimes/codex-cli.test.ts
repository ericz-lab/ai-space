import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { codexAgentArgs, codexArgs, codexChatArgs, codexImageArgs, codexRemoteCommand, createCodexCli, parseCodexOutput, splitImageOutput } from "./codex-cli.ts";
import { spawnCollect } from "./process.ts";
import { parseCodexTranscript } from "./transcripts.ts";
import { fakeCodexBin } from "./testing-codex.ts";
import type { ChatTurn, CompleteInput, ImageInput } from "./types.ts";
import { eventually, WINDOWS } from "../testing.ts";

const input = (over: Partial<CompleteInput> = {}): CompleteInput => ({ model: "gpt-6-luna", system: "Translate into Chinese. Only JSON.", prompt: "hello", tools: [], tag: "test", maxTokens: 100, timeoutMs: 3000, ...over });
/** Where a path of the "remote" shell is on this machine: Git Bash maps its POSIX paths (`/tmp`) onto Windows ones. */
const hostPath = (path: string) => (WINDOWS ? Bun.spawnSync(["cygpath", "-w", path]).stdout.toString().trim() : path);
const adapter = (mode = "ok") => createCodexCli({ name: "codex", kind: "codex-cli", bin: fakeCodexBin(mode) });

describe("Codex completions", () => {
  test("full mode retains native context and supports both native and custom system prompts", async () => {
    for (const system of ["", "Custom instructions: ' $HOME `id`\n"]) {
      const request = input({ mode: "full", system });
      const r = await adapter().complete(request);
      if (!r.ok) throw new Error(r.error);
      const answer = JSON.parse(r.text);
      expect(answer.system).toBe(system || null);
      expect(answer.cwd).toBe(process.cwd());
      for (const flag of ["--ignore-user-config", "--ignore-rules", "--disable", "project_doc_max_bytes=0"]) expect(answer.args).not.toContain(flag);
      expect(answer.args).toContain("read-only");
      expect(answer.args).toContain('web_search="live"');
      const remote = await codexRemoteCommand(fakeCodexBin(), request);
      const result = await spawnCollect(["bash", "-lc", remote.command], { stdin: remote.archive, timeoutMs: 5000 });
      expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(parseCodexOutput(result.stdout).text!).args).toContain('web_search="live"');
      expect(JSON.parse(parseCodexOutput(result.stdout).text!).system).toBe(system || null);
      expect(await Bun.file(join(hostPath(remote.dir), "system.txt")).exists()).toBe(false);
    }
  });

  test("slim removes optional context and rejects attachments before launch", async () => {
    const args = codexArgs(["codex"], input({ mode: "slim" }), "/tmp/example");
    for (const flag of ["agents.enabled=false", "include_environment_context=false", "include_permissions_instructions=false", "include_collaboration_mode_instructions=false", "code_mode_host"]) expect(args).toContain(flag);
    await expect(adapter().complete(input({ mode: "slim", files: [{ name: "a.png", path: "/missing" }] }))).rejects.toThrow(/slim/);
  });
  test("keeps custom system and user text separate, records uncached usage, and cleans up", async () => {
    const prompt = "用户\n\"' $HOME `id` $(id)\\n";
    const system = "系统\nonly JSON\n".repeat(400);
    const chunks: string[] = [];
    const r = await adapter().complete(input({ prompt, system }), undefined, (t) => chunks.push(t));
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    const answer = JSON.parse(r.text);
    expect(answer).toMatchObject({ prompt, system });
    expect(answer.cwd).not.toBe(process.cwd());
    expect(await Bun.file(`${answer.cwd}/system.txt`).exists()).toBe(false);
    expect(chunks).toEqual([r.text]);
    expect(r.usage).toEqual({ inputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 12 });
    expect(r.costUsd).toBeUndefined();
  });

  test("uses isolated configuration, low reasoning and read-only execution", () => {
    const args = codexArgs(["codex"], input(), "/tmp/example");
    for (const word of ["--ignore-user-config", "--ignore-rules", "--ephemeral", "read-only", 'model_reasoning_effort="low"', "project_doc_max_bytes=0", "shell_tool", "plugins", "apps", 'web_search="disabled"']) expect(args).toContain(word);
    expect(args.at(-1)).toBe("-");
  });

  for (const [mode, error] of [["error", "OAuth session expired"], ["exit", "CLI crash"], ["malformed", "invalid Codex JSON"], ["partial", "without turn.completed"]]) {
    test(`rejects ${mode}`, async () => {
      const r = await adapter(mode).complete(input());
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining(error!) });
    });
  }
  test("timeouts, cancellation, unsupported operations and missing binary are explicit", async () => {
    expect(await adapter("hang").complete(input({ timeoutMs: 80 }))).toMatchObject({ ok: false, error: expect.stringContaining("timed out") });
    expect(await adapter("hang").complete(input(), AbortSignal.timeout(80))).toMatchObject({ ok: false, error: "aborted" });
    expect(await adapter().complete(input({ tools: ["Read"] }))).toMatchObject({ ok: false });
    expect(await adapter().complete(input({ files: [{ name: "a.png", path: "/missing" }] }))).toMatchObject({ ok: false });
    expect(await adapter().complete(input({ thinking: 2048 }))).toMatchObject({ ok: true });
    expect(await createCodexCli({ name: "x", kind: "codex-cli", bin: ["/no-codex-here"] }).complete(input())).toMatchObject({ ok: false });
    expect(adapter().capabilities).toEqual({ complete: true, agent: true, chat: true, image: true });
    expect(() => createCodexCli({ name: "x", kind: "codex-cli", bin: [], sshHost: "-oProxyCommand=bad" })).toThrow(/host/);
  });
  test("remote wrapper transfers hostile text exactly and cleans the request directory", async () => {
    const request = input({ prompt: "中文 ' $(touch /tmp/should-not-exist) `id`\n", system: "a'\"\\\n$HOME\n" });
    const remote = await codexRemoteCommand(fakeCodexBin(), request);
    const result = await spawnCollect(["bash", "-lc", remote.command], { stdin: remote.archive, timeoutMs: 5000 });
    expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" });
    const output = parseCodexOutput(result.stdout);
    // The CLI reports its real working directory; /tmp is a symlink on macOS. realpathSync.native also expands a Windows short name (RUNNER~1).
    expect(JSON.parse(output.text!)).toMatchObject({ prompt: request.prompt, system: request.system, cwd: join(realpathSync.native(dirname(hostPath(remote.dir))), basename(remote.dir)) });
    expect(await Bun.file(join(hostPath(remote.dir), "system.txt")).exists()).toBe(false);
  });
  test("remote timeout kills the CLI and removes request files", async () => {
    const remote = await codexRemoteCommand(fakeCodexBin("hang"), input({ timeoutMs: 50 }));
    const result = await spawnCollect(["bash", "-lc", remote.command], { stdin: remote.archive, timeoutMs: 4000 });
    expect(result.code).toBe(124);
    expect(await Bun.file(join(hostPath(remote.dir), "system.txt")).exists()).toBe(false);
  });
  test("does not accept an error followed by a success envelope", () => {
    expect(parseCodexOutput('{"type":"error","message":"bad auth"}\n{"type":"turn.completed"}').error).toBe("bad auth");
    expect(parseCodexOutput("null").error).toBe("invalid Codex event");
    expect(parseCodexOutput('{"type":"turn.completed"}').error).toBe("empty Codex answer");
  });
  test("an error notice followed by an answer and a completed turn is no failure", () => {
    const notice = '{"type":"error","message":"Reconnecting... 1/5 (stream disconnected before completion)"}\n';
    const answer = '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n';
    const blank = '{"type":"item.completed","item":{"type":"agent_message","text":" "}}\n';
    const done = '{"type":"turn.completed"}';
    const failed = '{"type":"turn.failed","error":{"message":"stream lost"}}\n';
    const ok = parseCodexOutput(notice + answer + done);
    expect([ok.text, ok.error]).toEqual(["ok", undefined]);
    // Nothing follows the notice, only blanks do, the turn never completes, or it failed.
    expect(parseCodexOutput(answer + notice + done).error).toContain("Reconnecting");
    expect(parseCodexOutput(notice + blank + done).error).toContain("Reconnecting");
    expect(parseCodexOutput(notice + answer).error).toContain("Reconnecting");
    expect(parseCodexOutput(notice + failed + answer + done).error).toBe("stream lost");
  });
  test("splits cache-written input out of input_tokens, like the app-server stream", () => {
    const answer = '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n';
    const usage = (u: object) => parseCodexOutput(answer + JSON.stringify({ type: "turn.completed", usage: u })).usage;
    expect(usage({ input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 300, output_tokens: 5 }))
      .toEqual({ inputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 300, outputTokens: 5 });
    expect(usage({ input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 300, output_tokens: 5 })).toBeUndefined();
  });
});

describe("Codex images", () => {
  const imageInput = (over: Partial<ImageInput> = {}): ImageInput => ({ model: "gpt-6-sol", system: "Make pictures.", prompt: "a postcard ' $(id)", tag: "image", files: [], timeoutMs: 5000, ...over });

  test("only the image tool, and one --image flag per input", () => {
    const args = codexImageArgs(["codex"], { model: "gpt-6-sol", files: [{ name: "img1.png", path: "/x" }, { name: "img2.jpg", path: "/y" }] }, "/tmp/d");
    for (const word of ["--ignore-user-config", "--ephemeral", "read-only", "image_generation", "code_mode_host", 'web_search="disabled"']) expect(args).toContain(word);
    expect(args.slice(args.indexOf("--enable"))).not.toContain("shell_tool");
    expect(args.filter((a) => a === "--image")).toHaveLength(2);
    expect(args.slice(-5)).toEqual(["--image", "/tmp/d/img1.png", "--image", "/tmp/d/img2.jpg", "-"]);
  });

  test("returns what Codex saved under the thread, removes it, and cleans the request directory", async () => {
    const home = await mkdtemp(join(tmpdir(), "codex-home-"));
    const src = await mkdtemp(join(tmpdir(), "codex-src-"));
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
      await Bun.write(join(src, "photo.png"), png);
      const r = await adapter("image").image!(imageInput({ files: [{ name: "img1.png", path: join(src, "photo.png") }] }));
      if (!r.ok) throw new Error(r.error);
      expect(r.images).toHaveLength(1);
      expect(r.images[0]!.type).toBe("image/png");
      expect([...r.images[0]!.bytes]).toEqual([...png]);
      expect(r.usage).toEqual({ inputTokens: 5000, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 150 });
      const answer = JSON.parse(r.text);
      expect(answer.prompt).toBe("a postcard ' $(id)");
      expect(await Bun.file(`${answer.cwd}/prompt.txt`).exists()).toBe(false);
      expect(await readdir(join(home, "generated_images"))).toEqual([]);
      expect(await adapter("noimage").image!(imageInput())).toMatchObject({ ok: false, error: expect.stringContaining("no image produced") });
      expect(await adapter("error").image!(imageInput())).toMatchObject({ ok: false, error: expect.stringContaining("OAuth") });
      expect(await adapter("hang").image!(imageInput(), AbortSignal.timeout(80))).toMatchObject({ ok: false, error: "aborted" });
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
      await rm(home, { recursive: true, force: true });
      await rm(src, { recursive: true, force: true });
    }
  });

  test("a call that times out or is aborted kills Codex and leaves no files behind", async () => {
    const home = await mkdtemp(join(tmpdir(), "codex-home-"));
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      for (const stop of ["abort", "timeout"] as const) {
        const call = stop === "abort"
          ? (async () => {
              const controller = new AbortController();
              const pending = adapter("imagehang").image!(imageInput(), controller.signal);
              while (!(await Bun.file(join(home, "hang.json")).exists())) await Bun.sleep(20);
              controller.abort();
              return pending;
            })()
          // The call's own limit is its timeout plus 30 s of grace; a negative timeout makes that short.
          : adapter("imagehang").image!(imageInput({ timeoutMs: -29_000 }));
        expect(await call).toMatchObject({ ok: false, error: stop === "abort" ? "aborted" : expect.stringContaining("timed out") });
        const { pid, cwd } = (await Bun.file(join(home, "hang.json")).json()) as { pid: number; cwd: string };
        await Bun.sleep(100);
        expect(() => process.kill(pid, 0)).toThrow();
        expect(await Bun.file(join(cwd, "prompt.txt")).exists()).toBe(false);
        expect(await readdir(join(home, "generated_images"))).toEqual([]);
        await rm(join(home, "hang.json"));
      }
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
      await rm(home, { recursive: true, force: true });
    }
  });

  test("splits the stream from the appended files", () => {
    const out = splitImageOutput('{"type":"turn.completed"}\n@@space-image@@ a.webp\nAQID\n@@space-image@@ b.txt\nAQID\n');
    expect(out.events).toBe('{"type":"turn.completed"}');
    expect(out.images).toEqual([{ type: "image/webp", bytes: new Uint8Array([1, 2, 3]) }]);
    expect(splitImageOutput("plain").images).toEqual([]);
  });
});

describe("Codex chat", () => {
  const turn = (over: Partial<ChatTurn> = {}): ChatTurn => ({ message: "hello", cwd: process.cwd(), model: "gpt-6-luna", systemPrompt: "Workspace identity", ...over });
  const run = (mode = "ok", over: Partial<ChatTurn> = {}) => new Promise<{ events: Record<string, any>[]; sid?: string; error: string | null }>((resolve) => {
    const events: Record<string, any>[] = [];
    let sid: string | undefined;
    const handle = adapter(mode).chat(turn(over), { onEvent: (line) => events.push(JSON.parse(line)), onSession: (value) => { sid = value; }, onFinish: (error) => resolve({ events, sid, error }) });
    if (mode === "hang") setTimeout(handle.kill, 50);
  });

  test("passes image bytes to new and resumed turns without changing permissions", async () => {
    const bytes = Buffer.from("image fixture");
    for (const sessionId of [undefined, "c0de0001-0000-4000-8000-000000000000"]) {
      const result = await run("ok", { sessionId, images: [{ name: "ignored/filename.png", mediaType: "image/png", data: bytes.toString("base64") }] });
      expect(result.error).toBeNull();
      const answer = JSON.parse(result.events.filter((e) => e.type === "assistant").at(-1)!.message.content[0].text);
      expect(answer.images).toEqual([Array.from(bytes)]);
      expect(answer.args).toContain("read-only");
      const path = answer.args[answer.args.indexOf("--image") + 1];
      await eventually(async () => !(await Bun.file(path).exists()));
      expect(await Bun.file(path).exists()).toBe(false);
    }
  });

  test("streams persistent sessions with full context and a separate identity", async () => {
    const result = await run();
    expect(result.error).toBeNull();
    expect(result.sid).toBe("c0de0001-0000-4000-8000-000000000000");
    expect(result.events[0]).toMatchObject({ type: "system", subtype: "init" });
    const answer = JSON.parse(result.events.filter((e) => e.type === "assistant").at(-1)!.message.content[0].text);
    expect(answer.prompt).toBe("hello");
    expect(answer.cwd).toBe(process.cwd());
    expect(answer.args).toContain('developer_instructions="Workspace identity"');
    for (const flag of ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--disable", "model_instructions_file"]) expect(answer.args).not.toContain(flag);
    expect(result.events.at(-1)).toMatchObject({ type: "result", is_error: false });
  });

  test("keeps successful and failed work results with their stable tool IDs", async () => {
    const result = await run("steps");
    expect(result.error).toBeNull();
    const results = result.events.filter((e) => e.type === "user").map((e) => e.message.content[0]);
    expect(results).toHaveLength(4);
    expect(results[0]).toMatchObject({ tool_use_id: "shell-1", is_error: false, content: "/workspace\n" });
    expect(results[1]).toMatchObject({ tool_use_id: "shell-2", is_error: true, content: "command failed" });
    expect(results[2].content).toContain("notes.txt");
    expect(results[3].content).toContain("found");
  });

  test("applies permissions on both new and resumed sessions", () => {
    for (const sessionId of [undefined, "c0de0001-0000-4000-8000-000000000000"]) {
      for (const [permissionMode, sandbox] of [[undefined, "read-only"], ["acceptEdits", "workspace-write"], ["bypassPermissions", "danger-full-access"], ["invalid", "read-only"]]) {
        const args = codexChatArgs(turn({ sessionId, permissionMode }));
        expect(args[args.indexOf("--sandbox") + 1]).toBe(sandbox!);
        expect(args).toContain('approval_policy="never"');
        expect(args).toContain('web_search="live"');
        if (sessionId) expect(args.slice(-3)).toEqual(["resume", sessionId, "-"]);
      }
    }
  });

  test("makes the turn's extra directories writable only in the edit sandbox", () => {
    const at = (permissionMode?: string) => codexChatArgs({ ...turn({ permissionMode }), addDirs: ["/w/memory"], workDirs: ["/w/app-src/notes"] });
    const edit = at("acceptEdits");
    expect(edit.slice(edit.indexOf("--add-dir"), edit.indexOf("--add-dir") + 4)).toEqual(["--add-dir", "/w/memory", "--add-dir", "/w/app-src/notes"]);
    expect(at()).not.toContain("--add-dir");
    expect(at("bypassPermissions")).not.toContain("--add-dir");
  });

  test("a fork names the session to copy with `exec fork` instead of `exec resume`", () => {
    const sessionId = "c0de0001-0000-4000-8000-000000000000";
    expect(codexChatArgs(turn({ sessionId, fork: true })).slice(-3)).toEqual(["fork", sessionId, "-"]);
  });

  test("surfaces crashes, invalid streams, auth failures, partial output and cancellation", async () => {
    for (const mode of ["exit", "malformed", "error", "partial", "hang"]) expect((await run(mode)).error).toBeTruthy();
    expect((await run("ok", { allowedTools: ["Read"] })).error).toContain("allow-lists");
  });

  test("reports the failure Codex printed on stdout when it exits non-zero", async () => {
    expect((await run("failexit")).error).toBe("exceeded retry limit, last status: 429 Too Many Requests");
    expect((await run("exit")).error).toBe("CLI crash");
  });
});

test("Codex transcript restores user text and assistant tools only for the matching workspace", async () => {
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readCodexTranscript } = await import("./transcripts.ts");
  const home = await mkdtemp(join(tmpdir(), "codex-transcript-"));
  const sid = "c0de0001-0000-4000-8000-000000000000";
  try {
    await mkdir(join(home, "sessions/2026/09/23"), { recursive: true });
    await Bun.write(join(home, `sessions/2026/09/23/rollout-2026-09-23-${sid}.jsonl`), [
      { type: "session_meta", payload: { id: sid, cwd: "/workspace" } },
      { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "hidden instructions" }] } },
      { type: "event_msg", payload: { type: "user_message", message: "hello" } },
      { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: '{"command":"pwd"}' } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
    ].map((e) => JSON.stringify(e)).join("\n"));
    expect(await readCodexTranscript("/workspace", sid, home)).toEqual([{ role: "user", text: "hello" }, { role: "ai", text: "done", tools: [{ name: "exec_command", hint: "pwd" }], steps: [{ kind: "tool", name: "exec_command", input: "pwd", output: "", failed: false }, { kind: "text", text: "done" }] }]);
    expect(await readCodexTranscript("/other", sid, home)).toBeNull();
    expect(await readCodexTranscript("/workspace", "missing-session", home)).toBeNull();
  } finally { await rm(home, { recursive: true, force: true }); }
});


test("Codex history shows the commands, edits, searches and questions of the turn in order, with their output", () => {
  const sid = "c0de0003-0000-4000-8000-000000000000";
  const item = (item: unknown) => ({ type: "event_msg", payload: { type: "item_completed", item } });
  const assistant = (text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
  const jsonl = [
    { type: "session_meta", payload: { id: sid, cwd: "/workspace" } },
    { type: "event_msg", payload: { type: "user_message", message: "add the assets" } },
    assistant("Checking the groups first."),
    // Code mode: one `exec` script runs the commands; the items below are what it ran.
    { type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "c1", input: "text(await tools.exec_command({cmd:\"space status\"}))" } },
    item({ type: "CommandExecution", id: "e1", command: ["/bin/bash", "-lc", "space status"], aggregated_output: "ok\n", exit_code: 0, status: "completed" }),
    item({ type: "CommandExecution", id: "e2", command: ["/bin/bash", "-lc", "false"], aggregated_output: "", exit_code: 1, status: "failed" }),
    item({ type: "Reasoning", id: "r1" }),
    item({ type: "Extension", kind: "clock.sleep", id: "s1", durationMs: 1000 }),
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "c1", output: "ok" } },
    item({ type: "FileChange", id: "f1", changes: { "/workspace/a.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-a\n+b\n" } }, status: "completed" }),
    item({ type: "Extension", kind: "web.search", id: "w1", query: "", action: { type: "search", queries: ["okx minimax", "minimax hk"] }, results: [{ title: "MiniMax", domain: "okx.com" }] }),
    { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "q1", arguments: JSON.stringify({ questions: [{ id: "pick", header: "Asset", question: "Which one?", options: [{ label: "Contract", description: "" }, { label: "Stock", description: "" }] }] }) } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "q1", output: JSON.stringify({ answers: { pick: { answers: ["Contract"] } } }) } },
    assistant("Done."),
  ].map((e) => JSON.stringify(e)).join("\n");
  const [user, ai] = parseCodexTranscript(jsonl, "/workspace", sid)!;
  expect(user).toEqual({ role: "user", text: "add the assets" });
  if (ai?.role !== "ai") throw new Error("expected the assistant's message");
  expect(ai.text).toBe("Checking the groups first.\n\nDone.");
  expect(ai.tools.map((t) => t.name)).toEqual(["Bash", "Bash", "Edit", "WebSearch", "AskUserQuestion"]);
  expect(ai.steps).toEqual([
    { kind: "text", text: "Checking the groups first." },
    { kind: "tool", name: "Bash", input: "space status", output: "ok\n", failed: false },
    { kind: "tool", name: "Bash", input: "false", output: "", failed: true },
    { kind: "tool", name: "Edit", input: "/workspace/a.ts", output: "@@ -1 +1 @@\n-a\n+b\n", failed: false },
    { kind: "tool", name: "WebSearch", input: "okx minimax · minimax hk", output: "MiniMax — okx.com", failed: false },
    { kind: "tool", name: "AskUserQuestion", input: "Which one?\n· Contract\n· Stock", output: "Contract", failed: false },
    { kind: "text", text: "Done." },
  ]);
  expect(parseCodexTranscript(jsonl, "/other", sid)).toBeNull();
});

test("Codex history is found by the directory's real path when it is opened through a link", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codex-link-")));
  try {
    await mkdir(join(dir, "real"));
    await symlink(join(dir, "real"), join(dir, "link"));
    const sid = "019a0000-0000-7000-8000-000000000002";
    const jsonl = [
      { type: "session_meta", payload: { id: sid, cwd: join(dir, "real") } },
      { type: "event_msg", payload: { type: "user_message", message: "hello" } },
    ].map((e) => JSON.stringify(e)).join("\n");
    expect(parseCodexTranscript(jsonl, join(dir, "link"), sid)).toEqual([{ role: "user", text: "hello" }]);
    expect(parseCodexTranscript(jsonl, dir, sid)).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex history without completed items falls back to the raw tool calls and their output", () => {
  const sid = "c0de0004-0000-4000-8000-000000000000";
  const jsonl = [
    { type: "session_meta", payload: { id: sid, cwd: "/workspace" } },
    { type: "event_msg", payload: { type: "user_message", message: "patch it" } },
    { type: "response_item", payload: { type: "function_call", name: "shell", call_id: "a", arguments: '{"command":["ls","-la"]}' } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "a", output: { content: "total 0" } } },
    { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "b", input: "*** Begin Patch" } },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "b", output: "Success" } },
  ].map((e) => JSON.stringify(e)).join("\n");
  const ai = parseCodexTranscript(jsonl, "/workspace", sid)![1];
  expect(ai?.role === "ai" && ai.steps).toEqual([
    { kind: "tool", name: "shell", input: "ls -la", output: "total 0", failed: false },
    { kind: "tool", name: "apply_patch", input: "*** Begin Patch", output: "Success", failed: false },
  ]);
});

test("Codex history reads current user records, hides injected context and deduplicates legacy pairs", async () => {
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readCodexTranscript } = await import("./transcripts.ts");
  const home = await mkdtemp(join(tmpdir(), "codex-history-"));
  const sid = "c0de0002-0000-4000-8000-000000000000";
  const message = (role: string, text: string) => ({ type: "response_item", payload: { type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] } });
  const legacy = (text: string) => ({ type: "event_msg", payload: { type: "user_message", message: text } });
  try {
    await mkdir(join(home, "sessions"));
    await Bun.write(join(home, `sessions/rollout-2026-10-18-${sid}.jsonl`), [
      { type: "session_meta", payload: { id: sid, cwd: "/workspace" } },
      message("developer", "private system prompt"),
      message("user", "# AGENTS.md instructions for /workspace\n<INSTRUCTIONS>private</INSTRUCTIONS>"),
      message("user", "<environment_context>private</environment_context>"),
      message("user", "首尔晚上九点半是 UTC 几点？"),
      message("assistant", "12:30 UTC"),
      legacy("same"), message("user", "same"), message("assistant", "first"),
      message("user", "same"), legacy("same"), message("assistant", "second"),
      message("user", "<div>keep actual user markup</div>"),
      { type: "response_item", payload: { type: "message", role: "user", content: [
        { type: "input_text", text: '<image name="Image" path="/tmp/image.png">' },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        { type: "input_text", text: "</image>" }, { type: "input_text", text: "describe this" },
      ] } },
    ].map((event) => JSON.stringify(event)).join("\n"));
    const result = await readCodexTranscript("/workspace", sid, home);
    expect(result?.filter((m) => m.role === "user").map((m) => m.text)).toEqual([
      "首尔晚上九点半是 UTC 几点？", "same", "same", "<div>keep actual user markup</div>", "describe this",
    ]);
    expect(result?.map((m) => m.role)).toEqual(["user", "ai", "user", "ai", "user", "ai", "user", "user"]);
  } finally { await rm(home, { recursive: true, force: true }); }
});


test("web tool lists enable native web access locally and over SSH without enabling other tools", async () => {
  for (const tools of [["WebSearch"], ["WebFetch"], ["WebSearch", "WebFetch"]]) {
    const request = input({ tools });
    const result = await adapter().complete(request);
    if (!result.ok) throw new Error(result.error);
    const args = JSON.parse(result.text).args as string[];
    expect(args).toContain('web_search="live"');
    for (const feature of ["code_mode", "code_mode_host"]) {
      expect(args.some((value, i) => value === "--enable" && args[i + 1] === feature)).toBe(true);
      expect(args.some((value, i) => value === "--disable" && args[i + 1] === feature)).toBe(false);
    }
    expect(args).toContain("--ignore-user-config");
    for (const feature of ["shell_tool", "unified_exec", "plugins", "apps", "view_image"]) {
      expect(args.some((value, i) => value === "--disable" && args[i + 1] === feature)).toBe(true);
    }
    const remote = await codexRemoteCommand(fakeCodexBin(), request);
    const output = await spawnCollect(["bash", "-lc", remote.command], { stdin: remote.archive, timeoutMs: 5000 });
    expect({ code: output.code, stderr: output.code === 0 ? "" : output.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(parseCodexOutput(output.stdout).text!).args).toContain('web_search="live"');
  }
  const sandboxOf = (over: Partial<CompleteInput>) => { const a = codexArgs(["codex"], input({ mode: "full", ...over }), "/tmp/x"); return a[a.indexOf("--sandbox") + 1]; };
  expect([sandboxOf({}), sandboxOf({ permissionMode: "plan" }), sandboxOf({ permissionMode: "acceptEdits" }), sandboxOf({ permissionMode: "bypassPermissions" })]).toEqual(["read-only", "read-only", "workspace-write", "danger-full-access"]);
  // A web-only list has no shell to widen.
  expect(sandboxOf({ permissionMode: "bypassPermissions", tools: ["WebSearch"] })).toBe("read-only");
  expect(() => codexArgs(["codex"], input({ permissionMode: "bypassPermissions" }), "/tmp/x")).toThrow("permissionMode requires full mode");
  const full = codexArgs(["codex"], input({ mode: "full", tools: ["WebSearch", "WebFetch"] }), "/tmp/web-only");
  expect(full).toContain("--ignore-user-config");
  expect(full).toContain('web_search="live"');
  expect(full).toContain('model_instructions_file="/tmp/web-only/system.txt"');
  // Without `system`, full mode keeps Codex's own instructions: no empty instructions file.
  const native = codexArgs(["codex"], input({ mode: "full", system: "", tools: ["WebSearch"] }), "/tmp/web-only");
  expect(native.some((a) => a.startsWith("model_instructions_file="))).toBe(false);
  // Slim always gets its instructions file.
  expect(codexArgs(["codex"], input({ mode: "slim", system: "" }), "/tmp/x")).toContain('model_instructions_file="/tmp/x/system.txt"');
  expect(await adapter().complete(input({ tools: ["WebSearch", "Bash"] }))).toMatchObject({ ok: false, error: expect.stringContaining("Bash") });
  await expect(adapter().complete(input({ mode: "slim", tools: ["WebSearch"] }))).rejects.toThrow(/slim/);
});

describe("Codex agent runs", () => {
  const run = (over: Partial<Parameters<ReturnType<typeof adapter>["runAgent"]>[0]> = {}) =>
    ({ prompt: "curate\n' $HOME `id`", cwd: realpathSync(dirname(import.meta.path)), env: { ...process.env, SPACE_APP_TOKEN: "t" }, signal: AbortSignal.timeout(5000), ...over });

  test("runs in the app directory with the prompt on stdin and reports the final answer and usage", async () => {
    const r = await adapter().runAgent(run({ model: "gpt-6-sol", permissionMode: "bypassPermissions" }));
    expect(r).toMatchObject({ ok: true, backend: "local", timedOut: false, usage: { inputTokens: 20, cacheReadTokens: 100, outputTokens: 12 } });
    const answer = JSON.parse(r.text!);
    expect(answer.prompt).toBe("curate\n' $HOME `id`");
    expect(answer.cwd).toBe(realpathSync(dirname(import.meta.path)));
    expect(answer.args).toEqual(codexAgentArgs({ model: "gpt-6-sol", permissionMode: "bypassPermissions" }));
    expect(r.output).toContain("turn.completed");
  });

  test("maps the permission mode to a sandbox and keeps the task's token variables for commands", () => {
    const sandbox = (mode?: "acceptEdits" | "bypassPermissions" | "plan") => {
      const a = codexAgentArgs({ permissionMode: mode });
      expect(a).toContain('web_search="live"');
      return a[a.indexOf("--sandbox") + 1];
    };
    expect([sandbox(), sandbox("plan"), sandbox("acceptEdits"), sandbox("bypassPermissions")]).toEqual(["read-only", "read-only", "workspace-write", "danger-full-access"]);
    expect(codexAgentArgs({})).toContain("shell_environment_policy.ignore_default_excludes=true");
    expect(codexAgentArgs({})).not.toContain("--model");
  });

  test("failures, timeouts, tool lists and a missing binary are explicit", async () => {
    expect(await adapter("error").runAgent(run())).toMatchObject({ ok: false, error: "OAuth session expired" });
    expect(await adapter("exit").runAgent(run())).toMatchObject({ ok: false, error: "CLI crash" });
    expect(await adapter("partial").runAgent(run())).toMatchObject({ ok: false, error: expect.stringContaining("turn.completed") });
    expect(await adapter("hang").runAgent(run({ signal: AbortSignal.timeout(80) }))).toMatchObject({ ok: false, timedOut: true });
    expect(await adapter().runAgent(run({ allowedTools: ["Bash"] }))).toMatchObject({ ok: false, error: expect.stringContaining("tool list") });
    expect(await createCodexCli({ name: "x", kind: "codex-cli", bin: ["/no-codex-here"] }).runAgent(run())).toMatchObject({ ok: false, error: expect.stringContaining("could not run Codex") });
  });
});

import type { SpawnResult } from "./process.ts";

describe("completion transport backoff", () => {
  const broken: SpawnResult = { code: 255, stderr: "client_loop: send disconnect: Broken pipe", stdout: "", timedOut: false, aborted: false };
  const success: SpawnResult = { ...broken, code: 0, stderr: "", stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}\n{"type":"turn.completed"}' };
  function fixture(results: SpawnResult[]) {
    let time = 0;
    const waits: number[] = [], budgets: number[] = [], commands: string[][] = [];
    const runtime = createCodexCli({ name: "codex", kind: "codex-cli", bin: ["codex"], sshHost: "box" }, {
      now: () => time,
      sleep: async (ms) => { waits.push(ms); time += ms; },
      spawn: async (cmd, opts) => { commands.push(cmd); budgets.push(opts!.timeoutMs!); time += 100; return results.shift() ?? broken; },
    });
    return { runtime, waits, budgets, commands };
  }
  test("recovers on a fresh SSH attempt and emits only the final answer", async () => {
    const f = fixture([broken, broken, success]); const chunks: string[] = [];
    expect(await f.runtime.complete(input({ timeoutMs: 10_000 }), undefined, (s) => chunks.push(s))).toMatchObject({ ok: true, text: "done" });
    expect(f.waits).toEqual([1000, 2000]);
    expect(f.budgets).toEqual([10000, 8900, 6800]);
    expect(f.commands[0]!.at(-1)).not.toBe(f.commands[1]!.at(-1));
    expect(f.commands[2]!.at(-1)).toContain("7s");
    expect(chunks).toEqual(["done"]);
  });
  test("bounds attempts and shares the original deadline", async () => {
    const f = fixture([]);
    expect(await f.runtime.complete(input({ timeoutMs: 20_000 }))).toMatchObject({ ok: false, error: expect.stringContaining("Broken pipe") });
    expect(f.waits).toEqual([1000, 2000, 4000]); expect(f.commands).toHaveLength(4);
    const short = fixture([]);
    await short.runtime.complete(input({ timeoutMs: 1000 }));
    expect(short.waits).toEqual([]); expect(short.commands).toHaveLength(1);
  });
  test("never replays full or tool-using calls, permanent errors, completed output or a timeout", async () => {
    for (const request of [input({ mode: "full" }), input({ tools: ["WebSearch"] })]) {
      const f = fixture([]); await f.runtime.complete(request); expect(f.commands).toHaveLength(1);
    }
    for (const result of [
      { ...broken, stderr: "Permission denied; connection closed" },
      { ...broken, stderr: "failed to refresh available models: request timed out\nunknown model" },
      { ...broken, stderr: "CLI crash" },
      { ...broken, stdout: success.stdout },
      { ...broken, timedOut: true },
      { ...broken, code: 124 },
    ]) {
      const f = fixture([result]); await f.runtime.complete(input()); expect(f.commands).toHaveLength(1);
    }
  });
  test("cancellation interrupts backoff without another launch", async () => {
    const controller = new AbortController(); let calls = 0;
    const runtime = createCodexCli({ name: "codex", kind: "codex-cli", bin: ["codex"], sshHost: "box" }, {
      spawn: async () => { calls++; setTimeout(() => controller.abort(), 10); return broken; },
    });
    expect(await runtime.complete(input(), controller.signal)).toMatchObject({ ok: false, error: "aborted" });
    expect(calls).toBe(1);
  });
});


test("completion images arrive intact locally and over the SSH archive and are cleaned", async () => {
  const source = await mkdtemp(join(tmpdir(), "codex-input-"));
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 255]);
  await Bun.write(join(source, "source.png"), bytes);
  const request = input({ files: [{ name: "img1.png", path: join(source, "source.png") }] });
  try {
    const local = await adapter().complete(request);
    expect(local.ok).toBe(true);
    if (!local.ok) throw new Error(local.error);
    const answer = JSON.parse(local.text);
    expect(answer.images).toEqual([Array.from(bytes)]);
    expect(await Bun.file(join(answer.cwd, "img1.png")).exists()).toBe(false);
    const remote = await codexRemoteCommand(fakeCodexBin(), request);
    const result = await spawnCollect(["bash", "-lc", remote.command], { stdin: remote.archive, timeoutMs: 5000 });
    // The exit code with what the shell said, so a failure says why.
    expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(parseCodexOutput(result.stdout).text!).images).toEqual([Array.from(bytes)]);
    expect(await Bun.file(join(remote.dir, "img1.png")).exists()).toBe(false);
    expect(await Bun.file(join(source, "source.png")).exists()).toBe(true);
  } finally { await rm(source, { recursive: true, force: true }); }
});

test("completion attachments cannot escape staging or replace prompt files", async () => {
  for (const name of ["../outside.png", "/tmp/outside.png", "prompt.txt", "image.png/../../bad"]) {
    const request = input({ files: [{ name, path: "/missing" }] });
    expect(await adapter().complete(request)).toMatchObject({ ok: false, error: expect.stringContaining("image name") });
    await expect(codexRemoteCommand(fakeCodexBin(), request)).rejects.toThrow("image name");
  }
  expect(() => codexArgs(["codex"], input({ files: [{ name: "x.png", path: "/a" }, { name: "x.png", path: "/b" }] }), "/tmp/test")).toThrow("duplicate");
});
