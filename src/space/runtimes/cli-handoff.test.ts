import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayLink } from "../gateway/types.ts";
import { removeTemp } from "../testing.ts";
import { createClaudeCode } from "./claude-code.ts";
import { claudeCliArgs, claudeConversation, codexCliArgs, codexConversation } from "./cli-handoff.ts";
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
      chatModels: () => [],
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

  test("Claude Code: the expected record when it changed, else the newest of the directory not someone else's", async () => {
    const home = join(root, "home");
    const cwd = join(root, "proj");
    await mkdir(cwd, { recursive: true });
    const dir = join(home, ".claude", "projects", claudeProjectDir(cwd));
    await mkdir(dir, { recursive: true });
    const since = Date.now();
    const old = new Date(since - 60_000);
    await writeFile(join(dir, `${SID}.jsonl`), "{}\n");
    expect(await claudeConversation(cwd, SID, since, [], home)).toBe(SID);
    await utimes(join(dir, `${SID}.jsonl`), old, old);
    expect(await claudeConversation(cwd, SID, since, [], home)).toBeNull();
    const renamed = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const other = "ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    await writeFile(join(dir, `${renamed}.jsonl`), "{}\n");
    await Bun.sleep(20);
    await writeFile(join(dir, `${other}.jsonl`), "{}\n");
    expect(await claudeConversation(cwd, SID, since, [other], home)).toBe(renamed);
    expect(await claudeConversation(cwd, SID, since, [], home)).toBe(other);
  });

  test("Codex: a rollout of this directory, by its session_meta", async () => {
    const home = join(root, "codex");
    const cwd = join(root, "proj");
    const d = new Date();
    const day = join(home, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
    await mkdir(day, { recursive: true });
    const since = Date.now();
    const meta = (id: string, dir: string) => `${JSON.stringify({ type: "session_meta", payload: { id, cwd: dir } })}\n`;
    await writeFile(join(day, `rollout-x-${SID}.jsonl`), meta(SID, "/elsewhere"));
    expect(await codexConversation(cwd, undefined, since, [], home)).toBeNull();
    const fresh = "12345678-1234-4234-8234-123456789012";
    await writeFile(join(day, `rollout-y-${fresh}.jsonl`), meta(fresh, cwd));
    expect(await codexConversation(cwd, undefined, since, [], home)).toBe(fresh);
    expect(await codexConversation(cwd, undefined, since, [fresh], home)).toBeNull();
    // A resumed conversation whose rollout changed keeps its id.
    expect(await codexConversation(cwd, SID, since, [], home)).toBe(SID);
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
