import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayLink } from "../gateway/types.ts";
import { removeTemp } from "../testing.ts";
import { createClaudeCode } from "./claude-code.ts";
import { claudeCliArgs, claudeConversation, claudeHeld, codexCliArgs, codexConversation, codexHeld } from "./cli-handoff.ts";
import { createCodexCli } from "./codex-cli.ts";
import { LivePool, type LiveProcess } from "./live.ts";
import { claudeProjectDir } from "./transcripts.ts";
import type { CliLaunch } from "./types.ts";

// Develop's chat or CLI (docs/develop.md#chat-or-cli): the command per runtime, built from its configuration.

const SID = "0b5d6f1e-1111-4222-8333-444455556666";

describe("the command line", () => {
  test("Claude Code: resume, or a fresh conversation under the id given; model, permission, effort, prompt", () => {
    expect(claudeCliArgs({ sessionId: SID })).toEqual(["--resume", SID]);
    expect(claudeCliArgs({ newSessionId: SID, model: "opus", permissionMode: "acceptEdits", effort: "high", systemPrompt: "Work here." })).toEqual(["--session-id", SID, "--model", "opus", "--permission-mode", "acceptEdits", "--effort", "high", "--append-system-prompt", "Work here."]);
    // Ask is the CLI's own default; an unknown mode or effort is not passed on.
    expect(claudeCliArgs({ sessionId: SID, permissionMode: "nonsense", effort: "huge" })).toEqual(["--resume", SID]);
  });

  test("Codex: resume, and the permission as the live chat's sandbox and approval policy", () => {
    expect(codexCliArgs({ sessionId: SID, model: "gpt-6.1-sol" })).toEqual(["resume", SID, "-m", "gpt-6.1-sol", "-s", "read-only", "-a", "on-request", "-c", 'web_search="live"']);
    expect(codexCliArgs({ permissionMode: "acceptEdits" })).toEqual(["-s", "workspace-write", "-a", "on-request", "-c", 'web_search="live"']);
    expect(codexCliArgs({ permissionMode: "bypassPermissions" }).slice(0, 4)).toEqual(["-s", "danger-full-access", "-a", "never"]);
    expect(codexCliArgs({ permissionMode: "plan" }).slice(0, 4)).toEqual(["-s", "read-only", "-a", "never"]);
  });

  const launch = (r: CliLaunch | { error: string }): CliLaunch => {
    if ("error" in r) throw new Error(r.error);
    return r;
  };

  test("an adapter's CLI: its own bin and the chat turn's environment", () => {
    const claude = createClaudeCode({ name: "claude", kind: "claude-code", bin: ["/opt/claude", "--x"], chatArgs: [] });
    const env = { PATH: "/bin", ANTHROPIC_API_KEY: "sk-ant-key-0123456789" };
    const l = launch(claude.interactiveCli!({ cwd: "/w", sessionId: SID, model: "sonnet", env }));
    expect(l.argv).toEqual(["/opt/claude", "--x", "--resume", SID, "--model", "sonnet"]);
    expect(l.env).toEqual(env);
    const codex = createCodexCli({ name: "codex", kind: "codex-cli", bin: ["/opt/codex"] });
    const c = launch(codex.interactiveCli!({ cwd: "/w", env }));
    expect(c.argv[0]).toBe("/opt/codex");
    expect(c.env).toEqual(env);
  });

  test("through another gateway and through the built-in one: the gateway's address and token reach the CLI as for chat", async () => {
    const other = createClaudeCode({ name: "claude", kind: "claude-code", bin: ["claude"], chatArgs: [], gatewayUrl: "http://127.0.0.1:4000" });
    const m = launch(other.interactiveCli!({ cwd: "/w", sessionId: SID, env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-ant-should-go" } }));
    expect(m.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4000");
    expect(m.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(m.argv).toContain("--settings");

    const link: GatewayLink = {
      base: () => "http://127.0.0.1:9/api/model-gateway",
      issue: () => ({ run: "run1", token: "sgw_run1.secretmac0123456789" }),
      trace: () => undefined,
      price: () => undefined,
      provider: () => undefined,
      has: () => true,
      problem: () => undefined,
      tiers: () => ({ basic: "ds/deepseek-chat" }),
      kindsOf: () => undefined,
      choices: () => ({ text: [], image: [] }),
      chatModels: () => [], textApi: () => undefined,
    };
    const space = createClaudeCode({ name: "claude", kind: "claude-code", bin: ["claude"], chatArgs: [], gateway: "space" }, { gateway: link });
    const s = launch(space.interactiveCli!({ cwd: "/w", sessionId: SID, env: { PATH: "/bin" } }));
    expect(s.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:9/api/model-gateway");
    expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe("sgw_run1.secretmac0123456789");
    // The token also travels in --settings, as for chat: a file, there until the CLI ended.
    expect(s.argv.join(" ")).not.toContain("sgw_run1.secretmac0123456789");
    const file = s.argv[s.argv.indexOf("--settings") + 1]!;
    expect((await Bun.file(file).json()).env.ANTHROPIC_AUTH_TOKEN).toBe("sgw_run1.secretmac0123456789");
    s.done!();
    expect(await Bun.file(file).exists()).toBe(false);
    const off = createClaudeCode({ name: "claude", kind: "claude-code", bin: ["claude"], chatArgs: [], gateway: "space" }, {});
    expect("error" in off.interactiveCli!({ cwd: "/w", env: {} })).toBe(true);
  });
});

describe("the conversation the CLI wrote", () => {
  let root = "";
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-cli-handoff-")));
  });
  afterAll(() => removeTemp(root));

  const mine = (sid: string) => ({ sid, unclear: false });
  const nothing = { sid: null, unclear: false };
  const unclear = { sid: null, unclear: true };

  test("Claude Code: the expected record when it changed, else the one its process held, never someone else's", async () => {
    const home = join(root, "home");
    const cwd = join(root, "proj");
    await mkdir(cwd, { recursive: true });
    const dir = join(home, ".claude", "projects", claudeProjectDir(cwd));
    await mkdir(dir, { recursive: true });
    const since = Date.now();
    const old = new Date(since - 60_000);
    const wrote = (held: string | null, exclude: string[] = []) => claudeConversation(cwd, since, { expected: SID, held, exclude }, home);
    await writeFile(join(dir, `${SID}.jsonl`), "{}\n");
    expect(await wrote(null)).toEqual(mine(SID));
    await utimes(join(dir, `${SID}.jsonl`), old, old);
    expect(await wrote(null)).toEqual(nothing);
    // After `/clear`: another record, which the process was seen in. Without that it may be anyone's.
    const cleared = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const other = "ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    await writeFile(join(dir, `${other}.jsonl`), "{}\n");
    expect(await wrote(null)).toEqual(unclear);
    expect(await wrote(cleared)).toEqual(unclear);
    await writeFile(join(dir, `${cleared}.jsonl`), "{}\n");
    expect(await wrote(cleared)).toEqual(mine(cleared));
    expect(await wrote(cleared, [cleared, other])).toEqual(nothing);
  });

  test("Claude Code: the conversation a process holds is in its own note, not an earlier process's of that id", async () => {
    const home = join(root, "notes");
    const dir = join(home, ".claude", "sessions");
    await mkdir(dir, { recursive: true });
    const since = Date.now();
    const note = (o: object) => writeFile(join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, startedAt: since, ...o }));
    expect(await claudeHeld(process.pid, since, home)).toBeNull();
    await note({});
    expect(await claudeHeld(process.pid, since, home)).toBe(SID);
    await note({ startedAt: since - 60_000 });
    expect(await claudeHeld(process.pid, since, home)).toBeNull();
    await note({ sessionId: "../x" });
    expect(await claudeHeld(process.pid, since, home)).toBeNull();
  });

  const now = new Date();
  const dayOf = (home: string) => join(home, "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
  const meta = (id: string, cwd: string, payload: object = {}) => `${JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id, cwd, originator: "codex-tui", ...payload } })}\n`;
  const A = "12345678-1234-4234-8234-123456789012";
  const B = "22345678-1234-4234-8234-123456789012";

  test("Codex, a fresh one: the only conversation an interactive Codex began in this directory since", async () => {
    const home = join(root, "codex-fresh");
    const cwd = join(root, "proj");
    await mkdir(dayOf(home), { recursive: true });
    const since = Date.now();
    const put = (id: string, text: string) => writeFile(join(dayOf(home), `rollout-x-${id}.jsonl`), text);
    const wrote = (o: { held?: string | null; exclude?: string[] } = {}) => codexConversation(cwd, since, { held: null, ...o }, home);
    await put(SID, meta(SID, "/elsewhere"));
    expect(await wrote()).toEqual(nothing);
    // Begun before the CLI, by the desktop app, by `codex exec`, by a conversation's sub-agent: not the CLI's.
    for (const theirs of [{ timestamp: new Date(since - 3_600_000).toISOString() }, { originator: "Codex Desktop" }, { originator: "codex_exec" }]) {
      await put(B, meta(B, cwd, theirs));
      expect(await wrote()).toEqual(unclear);
    }
    await put(B, meta(B, cwd, { source: { subagent: { other: "guardian" } } }));
    expect(await wrote()).toEqual(nothing);
    await put(A, meta(A, cwd));
    expect(await wrote()).toEqual(mine(A));
    expect(await wrote({ exclude: [A] })).toEqual(nothing);
    // Two in the same directory: only the one its process held.
    await put(B, meta(B, cwd));
    expect(await wrote()).toEqual(unclear);
    expect(await wrote({ held: B })).toEqual(mine(B));
  });

  test("Codex, a resumed one: its own when that changed; another only when its process held it", async () => {
    const home = join(root, "codex-resumed");
    const cwd = join(root, "proj");
    await mkdir(dayOf(home), { recursive: true });
    const since = Date.now();
    const own = join(dayOf(home), `rollout-x-${SID}.jsonl`);
    const wrote = (held: string | null) => codexConversation(cwd, since, { expected: SID, held, exclude: [] }, home);
    await writeFile(own, meta(SID, cwd));
    await writeFile(join(dayOf(home), `rollout-x-${A}.jsonl`), meta(A, cwd));
    expect(await wrote(null)).toEqual(mine(SID));
    const old = new Date(since - 60_000);
    await utimes(own, old, old);
    expect(await wrote(null)).toEqual(unclear);
    expect(await wrote(A)).toEqual(mine(A));
  });

  test.skipIf(process.platform === "win32")("Codex: the conversation a process holds is the rollout it has open, not its sub-agent's", async () => {
    const dir = join(root, "codex-open");
    await mkdir(dir, { recursive: true });
    const [own, child] = [join(dir, `rollout-x-${A}.jsonl`), join(dir, `rollout-x-${B}.jsonl`)];
    await writeFile(own, meta(A, "/w"));
    await Bun.sleep(5);
    await writeFile(child, meta(B, "/w", { source: { subagent: { other: "guardian" } } }));
    const p = Bun.spawn(["/bin/sh", "-c", 'exec 3>>"$1" 4>>"$2"; echo open; read _', "sh", own, child], { stdin: "pipe", stdout: "pipe" });
    try {
      await p.stdout.getReader().read();
      expect(await codexHeld(p.pid)).toBe(A);
    } finally {
      p.kill();
      await p.exited;
    }
    expect(await codexHeld(p.pid)).toBeNull();
  });
});

describe("the chat's live process, before the CLI", () => {
  const proc = (sid: string, state: { busy?: boolean; background?: boolean } = {}) => {
    let alive = true;
    let exit!: () => void;
    const whenExited = new Promise<void>((r) => (exit = r));
    const p: LiveProcess & { closed: boolean } = {
      sid,
      fingerprint: "f",
      get alive() {
        return alive;
      },
      busy: state.busy ?? false,
      background: state.background ?? false,
      closed: false,
      turn: (_t, cb) => {
        queueMicrotask(() => cb.onFinish(null));
        return { kill: () => {} };
      },
      close() {
        p.closed = true;
        alive = false;
        setTimeout(exit, 10);
      },
      whenExited,
    };
    return p;
  };

  test("closed and waited for when idle; left alone and answered busy while it works", async () => {
    const pool = new LivePool();
    const idle = proc(SID);
    pool.run({ message: "x", cwd: "/w", sessionId: SID }, { onEvent: () => {}, onFinish: () => {} }, () => idle);
    await Bun.sleep(5);
    expect(await pool.closeSession("someone-else-0000")).toBe("none");
    expect(await pool.closeSession(SID)).toBe("closed");
    expect(idle.closed).toBe(true);
    expect(pool.size).toBe(0);

    const working = proc(SID, { background: true });
    pool.run({ message: "x", cwd: "/w", sessionId: SID }, { onEvent: () => {}, onFinish: () => {} }, () => working);
    await Bun.sleep(5);
    expect(await pool.closeSession(SID)).toBe("busy");
    expect(working.closed).toBe(false);
    await pool.closeAll();
  });
});
