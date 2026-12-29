import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiCost } from "./anthropic-api.ts";
import { STEP_LIST_ENV, chatArgs, chatExtraArgs, cliArgs, cliEnv, createClaudeCode, filesNote, parseCliOutput, readStreamLine, remoteCommand, reportedError } from "./claude-code.ts";
import { fakeModelBin } from "./testing.ts";
import { parseRuntimesYaml } from "./config.ts";
import type { ChatTurn, ClaudeCodeSpec, CompleteInput } from "./types.ts";
import { WINDOWS } from "../testing.ts";

/** The stand-in as an ssh host would name it: a Windows path in Git Bash's forward-slash spelling, which the ssh word check admits. */
const remoteBin = () => (WINDOWS ? fakeModelBin().map((p) => p.replaceAll("\\", "/")) : fakeModelBin());
const input = (over: Partial<CompleteInput> = {}): CompleteInput => ({ prompt: "hello", system: "Be brief.", model: "haiku", tag: "t", tools: [], timeoutMs: 5000, maxTokens: 100, ...over });
/** The remote command's own lookup of `timeout`; a host without one runs the CLI unbounded. */
const FIND = "t=$(command -v timeout || command -v gtimeout || true); ";
/** Stand-ins for the remote host in a bash script: one whose `timeout` says it bounded the run, one with none at all. */
const REMOTES = [
  { name: "with timeout", shell: `timeout() { printf 'bounded:%s|' "$3"; shift 3; "$@"; }; `, mark: "bounded:5s|", found: "timeout" },
  { name: "without timeout", shell: `command() { case "$2" in timeout|gtimeout) return 1;; esac; builtin command "$@"; }; `, mark: "", found: "" },
];
const spec = (over: Partial<ClaudeCodeSpec> = {}): ClaudeCodeSpec => ({ name: "claude", kind: "claude-code", bin: fakeModelBin(), chatArgs: [], ...over });

describe("cliArgs", () => {
  test("explicit modes retain custom instructions and separate tools from context", async () => {
    for (const mode of ["slim", "full"] as const) {
      const request = input({ mode, system: "Custom ' \" $HOME `id`\nEnd" });
      const args = cliArgs(["claude"], request);
      expect(args[args.indexOf("--system-prompt") + 1]).toBe(request.system);
      expect(args.includes("--safe-mode")).toBe(mode === "slim");
      expect(args.includes("--tools")).toBe(mode === "slim");
      const r = await createClaudeCode(spec()).complete(request);
      expect(r.ok).toBe(true);
      const remote = remoteCommand(remoteBin(), request);
      if ("bad" in remote) throw new Error(remote.bad);
      const { spawnCollect } = await import("./process.ts");
      const result = await spawnCollect(["bash", "-lc", remote.command], { stdin: request.prompt, timeoutMs: 5000 });
      expect(result.code).toBe(0);
      expect(parseCliOutput(result.stdout)?.text).toContain(request.system);
    }
    const native = cliArgs(["claude"], input({ mode: "full", system: "" }));
    expect(native).not.toContain("--system-prompt");
    expect(() => cliArgs(["claude"], input({ mode: "slim", tools: ["Read"] }))).toThrow(/slim/);
    expect(native).not.toContain("--permission-mode");
    const bypass = input({ mode: "full", system: "", permissionMode: "bypassPermissions" });
    expect(cliArgs(["claude"], bypass)).toEqual(["claude", "-p", "--output-format", "json", "--model", "haiku", "--permission-mode", "bypassPermissions"]);
    const remote = remoteCommand(["claude"], bypass);
    expect("command" in remote && remote.command).toContain("--model haiku --permission-mode bypassPermissions");
    expect(() => cliArgs(["claude"], input({ permissionMode: "bypassPermissions" }))).toThrow("permissionMode requires full mode");
    expect(() => cliArgs(["claude"], input({ mode: "full", permissionMode: "root" as never }))).toThrow("permissionMode must be one of");
    expect(() => cliArgs(["claude"], input({ mode: "slim", files: [{ name: "a.png", path: "/missing" }] }))).toThrow(/slim/);
  });
  test("lean by default: own system prompt, no tools, no MCP; the prompt stays off the command line", () => {
    expect(cliArgs(["claude"], input())).toEqual(["claude", "-p", "--output-format", "json", "--model", "haiku", "--safe-mode", "--strict-mcp-config", "--tools", "", "--system-prompt", "Be brief."]);
    expect(cliArgs(["claude"], input({ tools: ["WebSearch", "WebFetch"] }))).toEqual([
      "claude", "-p", "--output-format", "json", "--model", "haiku", "--safe-mode", "--strict-mcp-config", "--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch", "--system-prompt", "Be brief.",
    ]);
  });
});

describe("cliArgs, streaming", () => {
  test("asks for the event stream with partial messages", () => {
    expect(cliArgs(["claude"], input(), true).slice(0, 7)).toEqual(["claude", "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model"]);
    const r = remoteCommand(["claude"], input(), true);
    expect("command" in r && r.command).toContain("claude -p --output-format stream-json --verbose --include-partial-messages --model haiku");
  });
});

describe("files", () => {
  test("Read joins the tools once and the prompt gets the note with the paths", () => {
    const withFiles = input({ files: [{ name: "a1.png", path: "/x/a1.png" }] });
    expect(cliArgs(["claude"], withFiles).slice(-6, -2)).toEqual(["--tools", "Read", "--allowedTools", "Read"]);
    expect(cliArgs(["claude"], input({ files: withFiles.files, tools: ["Read", "WebSearch"] }))).toContain("Read,WebSearch");
    expect(filesNote(withFiles.files!, (f) => f.path)).toBe("\n\nAttached files (open them with the Read tool; refer to them by these names):\n- a1.png: /x/a1.png\n");
    expect(filesNote([], (f) => f.path)).toBe("");
  });

  test("over ssh the prompt and every file travel as one tar archive and the CLI reads the prompt file", () => {
    const blobs = [{ name: "a1.png", bytes: new Uint8Array(812) }, { name: "a2.jpg", bytes: new Uint8Array(99) }];
    const r = remoteCommand(["claude"], input({ files: [{ name: "a1.png", path: "/x" }, { name: "a2.jpg", path: "/y" }] }), false, blobs);
    if ("bad" in r) throw new Error(r.bad);
    expect(r.spool?.dir).toMatch(/^\/tmp\/sc-[0-9a-f]{16}$/);
    const dir = r.spool!.dir;
    expect(r.command).toBe(
      `${FIND}dir=${dir}; mkdir "$dir" && tar -xf - -C "$dir" && \${t:+$t --signal=TERM --kill-after=5s 5s} claude -p --output-format json --model haiku --safe-mode --strict-mcp-config --tools "Read" --allowedTools "Read" --system-prompt "$(printf %s ${Buffer.from("Be brief.").toString("base64")} | base64 -d)" < "$dir/prompt"; rc=$?; rm -rf "$dir"; exit $rc`,
    );
    const note = `hello\n\nAttached files (open them with the Read tool; refer to them by these names):\n- a1.png: ${dir}/a1.png\n- a2.jpg: ${dir}/a2.jpg\n`;
    expect(new TextDecoder().decode(r.spool!.archive.slice(512, 512 + new TextEncoder().encode(note).byteLength))).toBe(note);
    expect(r.spool!.archive.byteLength % 512).toBe(0);
    expect(remoteCommand(["claude"], input(), false, [{ name: "../etc.png", bytes: new Uint8Array(1) }])).toEqual({ bad: "../etc.png" });
    expect(remoteCommand(["claude"], input(), false, [{ name: "a.txt", bytes: new Uint8Array(1) }])).toEqual({ bad: "a.txt" });
  });

  test("the spool script delivers exact bytes from one stdin", async () => {
    const blobs = [{ name: "a1.png", bytes: new Uint8Array([1, 2, 3, 4, 5]) }, { name: "a2.jpg", bytes: new TextEncoder().encode("jpeg-bytes") }];
    const r = remoteCommand(["claude"], input({ prompt: "看图", files: [{ name: "a1.png", path: "" }, { name: "a2.jpg", path: "" }] }), false, blobs);
    if ("bad" in r) throw new Error(r.bad);
    // A stand-in for claude that prints the sizes of what was spooled next to the prompt file; the script removes the directory itself.
    for (const remote of REMOTES) {
      const script = `${remote.shell}claude() { wc -c < "$dir/a1.png"; wc -c < "$dir/a2.jpg"; cat "$dir/prompt" | head -c 6; }; ${r.command}`;
      const proc = Bun.spawn(["bash", "-c", script], { stdin: "pipe", stdout: "pipe" });
      proc.stdin.write(r.spool!.archive);
      proc.stdin.end();
      const out = (await new Response(proc.stdout).text()).replace(/ +/g, "");
      expect(`${remote.name}: ${out}`).toBe(`${remote.name}: ${remote.mark}5\n10\n看图`);
    }
    expect(await Bun.file(`${r.spool!.dir}/prompt`).exists()).toBe(false);
  });

  test("locally the fake runtime finds the files on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-files-"));
    try {
      await Bun.write(join(dir, "a1.png"), new Uint8Array(812));
      const r = await createClaudeCode(spec()).complete(input({ files: [{ name: "a1.png", path: join(dir, "a1.png") }, { name: "a2.png", path: join(dir, "nope.png") }] }));
      expect(r).toMatchObject({ ok: true, text: expect.stringContaining("[files: a1.png=812 a2.png=missing]") });
      expect(await createClaudeCode(spec()).complete(input({ files: [{ name: "bad name.png", path: "/x" }] }))).toMatchObject({ ok: false, error: "file name not allowed: bad name.png" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("readStreamLine", () => {
  test("text deltas and the result line; thinking, init and noise are nothing", () => {
    expect(readStreamLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } } }))).toEqual({ delta: "hi" });
    expect(readStreamLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "x" } } }))).toBeUndefined();
    expect(readStreamLine(JSON.stringify({ type: "system", subtype: "init" }))).toBeUndefined();
    const result = JSON.stringify({ type: "result", result: "hi" });
    expect(readStreamLine(result)).toEqual({ result });
    expect(readStreamLine("not json")).toBeUndefined();
  });
});

describe("remoteCommand", () => {
  test("the system prompt goes base64, empty tools stay quoted, unsafe words are refused", () => {
    const b64 = Buffer.from("Be brief.").toString("base64");
    expect(remoteCommand(["claude"], input())).toEqual({ command: `${FIND}f=$(mktemp) && cat > "$f" && \${t:+$t --signal=TERM --kill-after=5s 5s} claude -p --output-format json --model haiku --safe-mode --strict-mcp-config --tools "" --system-prompt "$(printf %s ${b64} | base64 -d)" < "$f"; rc=$?; rm -f "$f"; exit $rc` });
    expect(remoteCommand(["claude"], input({ tools: ["WebSearch"] }))).toEqual({
      command: `${FIND}f=$(mktemp) && cat > "$f" && \${t:+$t --signal=TERM --kill-after=5s 5s} claude -p --output-format json --model haiku --safe-mode --strict-mcp-config --tools "WebSearch" --allowedTools "WebSearch" --system-prompt "$(printf %s ${b64} | base64 -d)" < "$f"; rc=$?; rm -f "$f"; exit $rc`,
    });
    expect(remoteCommand(["claude"], input({ thinking: 0 }))).toEqual({ command: `${FIND}f=$(mktemp) && cat > "$f" && MAX_THINKING_TOKENS=0 \${t:+$t --signal=TERM --kill-after=5s 5s} claude -p --output-format json --model haiku --safe-mode --strict-mcp-config --tools "" --system-prompt "$(printf %s ${b64} | base64 -d)" < "$f"; rc=$?; rm -f "$f"; exit $rc` });
    expect(cliEnv(input(), { A: "1" })).toEqual({ A: "1" });
    expect(cliEnv(input({ thinking: 2048 }), { A: "1" })).toEqual({ A: "1", MAX_THINKING_TOKENS: "2048" });
    expect(remoteCommand(["claude"], input({ timeoutMs: 0 }))).toMatchObject({ command: expect.not.stringContaining("timeout") });
    expect(remoteCommand(["claude"], input({ model: "x y" }))).toEqual({ bad: "x y" });
    expect(remoteCommand(["claude"], input({ system: "'; rm -rf / #" }))).toMatchObject({ command: expect.not.stringContaining("rm -rf") });
  });

  // A real `timeout` binary is needed; the stand-in tests above cover a host without one.
  test.skipIf(WINDOWS || (!Bun.which("timeout") && !Bun.which("gtimeout")))("the remote CLI is ended at the deadline even when nothing kills it, and the spool is still removed", async () => {
    // Killing the local ssh sends no hangup to the remote side, so the remote command bounds itself.
    const blobs = [{ name: "a1.png", bytes: new Uint8Array(3) }];
    const r = remoteCommand(remoteBin(), input({ timeoutMs: 1000, files: [{ name: "a1.png", path: "" }] }), false, blobs);
    if ("bad" in r) throw new Error(r.bad);
    const proc = Bun.spawn(["bash", "-c", r.command], { stdin: "pipe", stdout: "ignore", stderr: "ignore", env: { ...process.env, FAKE_MODEL_MODE: "hang" } });
    proc.stdin.write(r.spool!.archive);
    proc.stdin.end();
    const killer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
    expect(await proc.exited).toBe(124);
    clearTimeout(killer);
    expect(await Bun.file(`${r.spool!.dir}/prompt`).exists()).toBe(false);
  });

  test("the remote shell decodes the system prompt back to the original text", async () => {
    const r = remoteCommand(["claude"], input({ system: "Ünïcode 中文 'quotes' $HOME `x`" }));
    if ("bad" in r) throw new Error(r.bad);
    // Run the same shell string with a stand-in for claude that prints the timeout found and its last argument: the decoded system prompt.
    for (const remote of REMOTES) {
      const script = `${remote.shell}claude() { printf '[t=%s]%s' "$t" "\${@: -1}"; }; ${r.command}`;
      const out = await new Response(Bun.spawn(["bash", "-c", script], { stdout: "pipe" }).stdout).text();
      expect(`${remote.name}: ${out}`).toBe(`${remote.name}: ${remote.mark}[t=${remote.found}]Ünïcode 中文 'quotes' $HOME \`x\``);
    }
  });
});

describe("parseCliOutput", () => {
  test("reads the envelope, reports is_error, ignores anything else", () => {
    expect(parseCliOutput(JSON.stringify({ type: "result", result: " hi ", total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3 } }))).toEqual({
      text: "hi",
      costUsd: 0.5,
      usage: { inputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 3, outputTokens: 2 },
    });
    expect(parseCliOutput(JSON.stringify({ type: "result", is_error: true, result: "boom" }))).toEqual({ error: "boom", usage: undefined, costUsd: undefined });
    expect(parseCliOutput(JSON.stringify({ type: "result", result: "" }))).toMatchObject({ error: "empty answer" });
    expect(parseCliOutput("plain text")).toBeUndefined();
    // A login shell's profile may print to the same stdout, before the CLI or after it.
    const banner = `Welcome to box\n${JSON.stringify({ type: "result", result: "hi", usage: { input_tokens: 1 } })}\nbye`;
    expect(parseCliOutput(banner)).toMatchObject({ text: "hi", usage: { inputTokens: 1 } });
    expect(reportedError(`Welcome to box\n${JSON.stringify({ type: "result", is_error: true, result: "signed out" })}`)).toBe("signed out");
    expect(parseCliOutput('Welcome\n{"type":"system"}')).toBeUndefined();
    expect(parseCliOutput(JSON.stringify({ type: "assistant" }))).toBeUndefined();
  });
});

describe("reportedError", () => {
  test("the reason of an is_error envelope, on its own or as one line; nothing for anything else", () => {
    expect(reportedError(JSON.stringify({ type: "result", is_error: true, result: " Not logged in " }))).toBe("Not logged in");
    expect(reportedError(JSON.stringify({ type: "result", is_error: true, result: "", subtype: "error_max_turns" }))).toBe("error_max_turns");
    expect(reportedError(JSON.stringify({ type: "result", is_error: true }))).toBeUndefined();
    expect(reportedError(JSON.stringify({ type: "result", is_error: false, result: "fine" }))).toBeUndefined();
    expect(reportedError('{"type":"system"}\n{"type":"result","is_error":true,"result":"x"}')).toBe("x");
    expect(reportedError("plain text")).toBeUndefined();
  });
});

describe("complete, locally", () => {
  const runtime = createClaudeCode(spec());

  test("runs the CLI, feeds the prompt on stdin and returns usage and cost", async () => {
    expect(runtime.backend).toBe("local");
    expect(runtime.capabilities).toEqual({ complete: true, agent: true, chat: true });
    const r = await runtime.complete(input({ tools: ["WebSearch"] }));
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(r.text).toBe("answer to: hello [args: -p --output-format json --model haiku --safe-mode --strict-mcp-config --tools WebSearch --allowedTools WebSearch --system-prompt Be brief.]");
    expect(r.usage).toEqual({ inputTokens: 10, cacheWriteTokens: 30, cacheReadTokens: 40, outputTokens: 20 });
    expect(r.costUsd).toBe(0.0123);
  });

  test("with a delta callback the text arrives in pieces and the envelope is still read", async () => {
    const deltas: string[] = [];
    const r = await runtime.complete(input(), undefined, (t) => deltas.push(t));
    expect(r).toMatchObject({ ok: true, usage: { inputTokens: 10 }, costUsd: 0.0123 });
    if (!r.ok) throw new Error(r.error);
    expect(deltas.length).toBe(2);
    expect(deltas.join("")).toBe(r.text);
    expect(r.text).toContain("--output-format stream-json --verbose --include-partial-messages");
  });

  test("through another gateway the CLI's own cost is not kept: the named model's list price here, else none", async () => {
    const other = createClaudeCode(spec({ gatewayUrl: "http://127.0.0.1:4000" }));
    const glm = await other.complete(input({ model: "zhipu/glm-4.6" }));
    expect(glm).toMatchObject({ ok: true, usage: { inputTokens: 10 } });
    expect(glm.costUsd).toBeUndefined();
    const claude = await other.complete(input({ model: "claude-sonnet-5" }));
    const usage = { inputTokens: 10, cacheWriteTokens: 30, cacheReadTokens: 40, outputTokens: 20 };
    expect(apiCost("claude-sonnet-5", usage)).toBeNumber();
    expect(claude.costUsd).toBe(apiCost("claude-sonnet-5", usage)!);
    const run = await other.runAgent({ prompt: "x", cwd: process.cwd(), env: process.env, model: "zhipu/glm-4.6", signal: new AbortController().signal });
    expect(run).toMatchObject({ ok: true, usage: { inputTokens: 10 } });
    expect(run.costUsd).toBeUndefined();
  });

  test("the thinking cap reaches the runtime's environment", async () => {
    const r = await runtime.complete(input({ thinking: 0 }));
    expect(r).toMatchObject({ ok: true, text: expect.stringContaining("[thinking: 0]") });
    const none = await runtime.complete(input());
    expect(none).toMatchObject({ ok: true, text: expect.not.stringContaining("[thinking:") });
  });

  test("plain output (an older CLI) is the answer with no usage", async () => {
    process.env.FAKE_MODEL_MODE = "plain";
    try {
      const r = await runtime.complete(input());
      expect(r).toEqual({ ok: true, text: "plain answer to: hello", backend: "local" });
    } finally {
      delete process.env.FAKE_MODEL_MODE;
    }
  });

  test("an is_error envelope, a crash and a timeout are failures with the reason", async () => {
    try {
      process.env.FAKE_MODEL_MODE = "error";
      expect(await runtime.complete(input())).toMatchObject({ ok: false, error: "simulated runtime failure", usage: { inputTokens: 5 } });
      process.env.FAKE_MODEL_MODE = "exit";
      expect(await runtime.complete(input())).toMatchObject({ ok: false, error: "simulated crash" });
      process.env.FAKE_MODEL_MODE = "hang";
      expect(await runtime.complete(input({ timeoutMs: 200 }))).toMatchObject({ ok: false, error: "timed out after 0s" });
    } finally {
      delete process.env.FAKE_MODEL_MODE;
    }
  });

  test("a run the CLI refuses and exits 1 on gives its reason, not the raw output", async () => {
    const reason = "Failed to authenticate: OAuth session expired and could not be refreshed";
    process.env.FAKE_MODEL_MODE = "refused";
    try {
      expect(await runtime.complete(input())).toEqual({ ok: false, error: reason, backend: "local" });
      const deltas: string[] = [];
      expect(await runtime.complete(input(), undefined, (t) => deltas.push(t))).toEqual({ ok: false, error: reason, backend: "local" });
      expect(deltas).toEqual([]);
    } finally {
      delete process.env.FAKE_MODEL_MODE;
    }
  });

  test("a missing binary fails without throwing", async () => {
    const r = await createClaudeCode(spec({ bin: ["/nonexistent/claude-bin"] })).complete(input());
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/could not start|setsid: failed to execute/) });
  });
});

describe("complete, over ssh", () => {
  test("the remote command is built from validated pieces only", async () => {
    const runtime = createClaudeCode(spec({ sshHost: "box", bin: remoteBin() }));
    expect(runtime.backend).toBe("ssh:box");
    const r = await runtime.complete(input({ model: "x y" }));
    expect(r).toMatchObject({ ok: false, error: "argument not allowed over ssh: x y", backend: "ssh:box" });
    expect(() => createClaudeCode(spec({ sshHost: "box; rm" }))).toThrow(/not a host name/);
    expect(() => createClaudeCode(spec({ sshHost: "-oProxyCommand=x" }))).toThrow(/not a host name/);
  });
});

describe("agent runs", () => {
  test("stay local even when answers go over ssh, and read the same envelope", async () => {
    const runtime = createClaudeCode(spec({ sshHost: "box" }));
    const r = await runtime.runAgent({ prompt: "do it", cwd: process.cwd(), env: process.env, model: "sonnet", signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: true, backend: "local", text: expect.stringContaining("answer to: do it [args: -p --output-format json --model sonnet]"), usage: { inputTokens: 10 }, costUsd: 0.0123, timedOut: false });
    expect(r.output).toContain('"type":"result"');
  });

  test("a stop is a timeout with whatever came out; a crash keeps the output", async () => {
    const runtime = createClaudeCode(spec());
    process.env.FAKE_MODEL_MODE = "hang";
    try {
      const r = await runtime.runAgent({ prompt: "x", cwd: process.cwd(), env: process.env, signal: AbortSignal.timeout(150) });
      expect(r).toMatchObject({ ok: false, error: "timed out", timedOut: true });
      process.env.FAKE_MODEL_MODE = "exit";
      expect(await runtime.runAgent({ prompt: "x", cwd: process.cwd(), env: process.env, signal: new AbortController().signal })).toMatchObject({ ok: false, error: "exit code 3", output: expect.stringContaining("simulated crash") });
    } finally {
      delete process.env.FAKE_MODEL_MODE;
    }
  });

  test("a refused run gives the CLI's reason and keeps the output", async () => {
    process.env.FAKE_MODEL_MODE = "refused";
    try {
      const r = await createClaudeCode(spec()).runAgent({ prompt: "x", cwd: process.cwd(), env: process.env, signal: new AbortController().signal });
      expect(r).toMatchObject({ ok: false, error: "Failed to authenticate: OAuth session expired and could not be refreshed", output: expect.stringContaining('"is_error":true'), timedOut: false });
    } finally {
      delete process.env.FAKE_MODEL_MODE;
    }
  });
});

describe("chat", () => {
  test("a refused turn finishes with the CLI's reason; the result line is still forwarded", async () => {
    const lines: string[] = [];
    const error = await new Promise<string | null>((resolve) => {
      createClaudeCode(spec()).chat({ message: "hi", cwd: process.cwd(), env: { ...process.env, FAKE_MODEL_MODE: "refused" } }, { onEvent: (l) => lines.push(l), onFinish: resolve });
    });
    expect(error).toBe("Failed to authenticate: OAuth session expired and could not be refreshed");
    expect(lines.at(-1)).toContain('"type":"result"');
  });

  test("the message goes on stdin, so one starting with a dash is not read as an option", async () => {
    const lines: string[] = [];
    const error = await new Promise<string | null>((resolve) => {
      createClaudeCode(spec()).chat({ message: "-v is what I typed", cwd: process.cwd() }, { onEvent: (l) => lines.push(l), onFinish: resolve });
    });
    expect(error).toBeNull();
    const result = JSON.parse(lines.at(-1)!) as { result: string };
    expect(result.result).toStartWith("answer to: -v is what I typed [args: -p --output-format stream-json");
    expect(result.result).not.toContain("-v is what I typed]");
  });
});

describe("chatArgs", () => {
  test("builds the stream-json command line with the spec's extra arguments last", () => {
    expect(chatArgs({ message: "hi", cwd: "/x" })).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
    expect(chatArgs({ message: "hi", cwd: "/x", model: "opus", sessionId: "abc12345", permissionMode: "acceptEdits", systemPrompt: "S", allowedTools: ["Read", "Bash(ls *)"] }, ["--z"])).toEqual([
      "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", "opus", "--resume", "abc12345", "--permission-mode", "acceptEdits", "--append-system-prompt", "S", "--allowedTools", "Read,Bash(ls *)", "--z",
    ]);
    expect(chatArgs({ message: "hi", cwd: "/x", permissionMode: "root" })).not.toContain("--permission-mode");
  });

  test("a chat runs without the tools that make pages on claude.ai, unless the runtime keeps them", () => {
    expect(chatExtraArgs({ chatArgs: ["--z"] })).toEqual(["--disallowedTools", "Artifact,mcp__claude_ai_Claude_Docs", "--z"]);
    expect(chatExtraArgs({ chatArgs: ["--z"], claudeAiPages: true })).toEqual(["--z"]);
  });

  test("both kinds of chat turn start the CLI that way, by what runtimes.yaml says", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-claude-args-"));
    try {
      const cli = join(dir, "cli.ts");
      const out = join(dir, "argv.json");
      await Bun.write(cli, `await Bun.write(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
      const started = async (yaml: string, interactive: boolean): Promise<string[]> => {
        const own = parseRuntimesYaml(`runtimes:\n  claude:\n    kind: claude-code\n${yaml}`, {}).config.runtimes[0] as ClaudeCodeSpec;
        const rt = createClaudeCode({ ...own, bin: [process.execPath, cli] });
        await new Promise<void>((done) => void rt.chat({ message: "hi", cwd: dir, env: process.env, interactive }, { onEvent: () => {}, onFinish: () => done() }));
        await rt.closeLive?.();
        return await Bun.file(out).json();
      };
      for (const interactive of [false, true]) {
        const args = await started("", interactive);
        expect(args[args.indexOf("--disallowedTools") + 1]).toBe("Artifact,mcp__claude_ai_Claude_Docs");
        expect(await started("    claudeAiPages: true\n", interactive)).not.toContain("--disallowedTools");
      }
      expect(() => parseRuntimesYaml("runtimes:\n  claude:\n    kind: claude-code\n    claudeAiPages: always\n", {})).toThrow("claudeAiPages must be boolean");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a conversation's turn gets the to-do tool on every model; a one-shot turn and a side question do not", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-claude-steps-"));
    try {
      const cli = join(dir, "cli.ts");
      const out = join(dir, "env.json");
      await Bun.write(cli, `await Bun.write(${JSON.stringify(out)}, JSON.stringify([process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS ?? "", process.env.CLAUDE_CODE_ENABLE_TASKS ?? ""]));`);
      const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !(k in STEP_LIST_ENV)));
      const given = async (turn: Partial<ChatTurn>): Promise<string[]> => {
        const rt = createClaudeCode(spec({ bin: [process.execPath, cli] }));
        await new Promise<void>((done) => void rt.chat({ message: "hi", cwd: dir, env: clean, ...turn }, { onEvent: () => {}, onFinish: () => done() }));
        await rt.closeLive?.();
        return await Bun.file(out).json();
      };
      expect(await given({ interactive: true })).toEqual(["1", "0"]);
      expect(await given({})).toEqual(["", ""]);
      expect(await given({ interactive: true, aside: true, sessionId: "abc12345" })).toEqual(["", ""]);
      expect(await given({ interactive: true, env: { ...clean, CLAUDE_CODE_ENABLE_TASKS: "1" } })).toEqual(["1", "1"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a fork resumes the session with --fork-session, so the CLI copies it under a new id", () => {
    expect(chatArgs({ message: "hi", cwd: "/x", sessionId: "abc12345", fork: true })).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--resume", "abc12345", "--fork-session"]);
  });

  test("passes a known effort level after the permission mode, and drops anything else", () => {
    expect(chatArgs({ message: "hi", cwd: "/x", permissionMode: "bypassPermissions", effort: "xhigh" })).toEqual([
      "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "bypassPermissions", "--effort", "xhigh",
    ]);
    expect(chatArgs({ message: "hi", cwd: "/x", effort: "turbo" as never })).not.toContain("--effort");
  });
});
