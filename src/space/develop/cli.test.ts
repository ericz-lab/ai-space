import { claudeProjectDir } from "../runtimes/transcripts.ts";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInfo } from "../agents/runs.ts";
import { createClaudeCode } from "../runtimes/claude-code.ts";
import { createCodexCli } from "../runtimes/codex-cli.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import type { RuntimeAdapter, TranscriptMessage } from "../runtimes/types.ts";
import { createTerminalRoutes, terminalWebSocket } from "../terminal/api.ts";
import { type TerminalConfig, sessionEnv } from "../terminal/config.ts";
import { detectPtyBackend } from "../terminal/pty.ts";
import { TerminalService } from "../terminal/service.ts";
import { WINDOWS, removeTemp } from "../testing.ts";
import { DevelopCli, chatTarget } from "./cli.ts";
import { createDevelopCliRoutes } from "./cli-api.ts";
import { envDelta, launcherScript, visibleCommand, writeLauncher } from "./cli-launch.ts";
import { DevelopService } from "./service.ts";
import { DevelopStore } from "./store.ts";
import { standinCliBin } from "./testing-cli.ts";

/**
 * Chat or CLI (docs/develop.md#chat-or-cli): the launcher, and a Develop session opened in its
 * runtime's CLI through the terminal's own route, gate and pseudo-terminal, with a stand-in CLI
 * (`testing-cli.ts`) where the real Claude Code and Codex would run; then back to chat.
 */

setDefaultTimeout(30_000);

const SID = "0b5d6f1e-1111-4222-8333-444455556666";
const standin = standinCliBin;
const PROBE = "probe-secret-value-0123456789";

describe("the launcher", () => {
  test("the visible command hides --settings, long prompts and any credential's value", () => {
    const env = { MY_API_KEY: "sk-live-abcdefghijkl", PATH: "/bin" };
    const shown = visibleCommand(["claude", "--settings", '{"env":{"ANTHROPIC_AUTH_TOKEN":"sgw_x"}}', "--resume", SID, "--append-system-prompt", "Work in /w", "--x=sk-live-abcdefghijkl"], env);
    expect(shown).toBe(`claude --settings … --resume ${SID} --append-system-prompt … …`);
    expect(shown).not.toContain("sgw_x");
    expect(shown).not.toContain("sk-live");
  });

  test("the environment: what the terminal lacks is exported, what it has extra is unset, its own kept", () => {
    const d = envDelta({ PATH: "/bin", A_TOKEN: "t1", HOME: "/h2", TERM: "dumb" }, { PATH: "/bin", HOME: "/h", EXTRA: "1", TERM: "xterm-256color" });
    expect(d.set).toEqual([["A_TOKEN", "t1"], ["HOME", "/h2"]]);
    expect(d.unset).toEqual(["EXTRA"]);
    const script = launcherScript({ argv: ["c", "it's"], env: { A_TOKEN: "t1" }, have: {}, pidFile: "/p", title: "t" });
    expect(script).toContain("export A_TOKEN='t1'");
    expect(script).toContain("exec 'c' 'it'\\''s'");
    // The visible line names the command, never the variable's value.
    expect(script.split("\n").find((l) => l.startsWith("printf"))).not.toContain("t1");
  });

  test.skipIf(WINDOWS)("written 0600 in a 0700 directory; it removes itself, records its pid and runs the CLI with the environment", async () => {
    const data = await realpath(await mkdtemp(join(tmpdir(), "space-cli-launch-")));
    try {
      const out = join(data, "out.json");
      const l = await writeLauncher(data, 3, { argv: [process.execPath, "-e", `await Bun.write(${JSON.stringify(out)}, JSON.stringify({ t: process.env.A_TOKEN ?? null, gone: process.env.GONE ?? null, pid: process.pid }))`], env: { A_TOKEN: PROBE }, have: { GONE: "x" }, title: "test" });
      expect((await stat(l.path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(data, "develop-cli"))).mode & 0o777).toBe(0o700);
      const p = Bun.spawn(["/bin/sh", l.path], { env: { PATH: process.env.PATH, GONE: "x" }, stdout: "pipe" });
      const shown = await new Response(p.stdout).text();
      expect(await p.exited).toBe(0);
      expect(shown).not.toContain(PROBE);
      expect(await Bun.file(l.path).exists()).toBe(false);
      const got = (await Bun.file(out).json()) as { t: string; gone: null; pid: number };
      expect(got.t).toBe(PROBE);
      expect(got.gone).toBeNull();
      // `exec`: the CLI is the launcher's process, whose id the pid file holds.
      expect(Number((await Bun.file(l.pidFile).text()).trim())).toBe(got.pid);
      await l.remove();
      expect(await readdir(join(data, "develop-cli"))).toEqual([]);
    } finally {
      await removeTemp(data);
    }
  });
});

describe("the runtime a session's CLI is", () => {
  const adapter = (name: string, chat = true): RuntimeAdapter => ({ name, kind: "claude-code", backend: "local", capabilities: { complete: true, agent: true, chat }, complete: async () => ({ ok: false, error: "", backend: "local" }), runAgent: async () => ({ ok: false, output: "", timedOut: false, backend: "local" }), chat: () => ({ kill: () => {} }) });
  const runtimes = { get: (n: string) => (n === "claude" || n === "codex" ? adapter(n) : undefined), resolve: (m: string) => ({ model: m === "claude/intermediate" ? "opus" : m.split("/")[1]! }), tierOptions: () => [{ value: "claude/intermediate" }] };
  test("as the chat route decides it", () => {
    const t = (s: { runtime: string | null; model: string | null }) => {
      const r = chatTarget(runtimes, "claude", { ...s, sid: null });
      return "error" in r ? r.error : `${r.runtime.name}:${r.model ?? "-"}`;
    };
    expect(t({ runtime: null, model: null })).toBe("claude:opus");
    expect(t({ runtime: null, model: "codex/gpt-x" })).toBe("codex:gpt-x");
    expect(t({ runtime: "codex", model: null })).toBe("codex:-");
    expect(t({ runtime: "claude", model: "codex/gpt-x" })).toBe("claude:opus");
    expect(t({ runtime: "dsh", model: null })).toContain("not configured");
  });
});

describe("why the switch cannot open the CLI", () => {
  test("the terminal off, a runtime without an interactive resume (DeepSeek Harness, Antigravity), Windows", async () => {
    const data = await realpath(await mkdtemp(join(tmpdir(), "space-cli-view-")));
    try {
      const db = new Database(":memory:");
      const store = new DevelopStore(db);
      const p = store.addProject(data, "p");
      const s = store.addSession({ projectId: p.id, cwd: data, worktreeId: null, title: "", model: null, permission: "ask", effort: null });
      const plain = (name: string, kind: RuntimeAdapter["kind"]): RuntimeAdapter => ({ name, kind, backend: "local", capabilities: { complete: false, agent: true, chat: true }, complete: async () => ({ ok: false, error: "", backend: "local" }), runAgent: async () => ({ ok: false, output: "", timedOut: false, backend: "local" }), chat: () => ({ kill: () => {} }) });
      const claude = createClaudeCode({ name: "claude", kind: "claude-code", bin: ["claude"], chatArgs: [] });
      let rt: RuntimeAdapter = claude;
      let on = true;
      const make = (platform: string) =>
        new DevelopCli({ db, store, dataDir: data, platform, target: () => ({ runtime: rt }), running: () => false, chatEnv: () => ({}), terminalEnv: () => ({}), terminalEnabled: () => on, terminal: { write: () => false, kill: () => false }, systemPrompt: () => "", record: () => {}, changed: () => {}, log: () => {} });
      const cli = make("linux");
      expect(cli.viewOf(s).unavailable).toBeNull();
      on = false;
      expect(cli.viewOf(s).unavailable).toBe("terminal-off");
      on = true;
      rt = plain("dsh", "deepseek-harness");
      expect(cli.viewOf(s).unavailable).toBe("no-resume");
      expect(await cli.start(s)).toMatchObject({ ok: false, status: 501 });
      rt = plain("agy", "agy-cli");
      expect(cli.viewOf(s).unavailable).toBe("no-resume");
      rt = claude;
      expect(make("win32").viewOf(s).unavailable).toBe("windows");
    } finally {
      await removeTemp(data);
    }
  });
});

// ------------------------------------------------------------------ through the terminal

const backend = WINDOWS ? undefined : detectPtyBackend();
const CONFIG: TerminalConfig = { enabled: true, shell: ["/bin/sh"], passphrase: "", idleMs: 0, keepMs: 0, maxSessions: 4 };

type Client = { out: () => string; waitFor: (re: RegExp, ms?: number) => Promise<void>; send: (s: string) => void; closed: Promise<unknown> };
function connect(url: string): Client {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let out = "";
  const dec = new TextDecoder();
  ws.onmessage = (e) => {
    if (typeof e.data !== "string") out += dec.decode(new Uint8Array(e.data as ArrayBuffer), { stream: true });
  };
  const closed = new Promise((r) => (ws.onclose = r));
  return {
    out: () => out,
    send: (s) => ws.send(new TextEncoder().encode(s)),
    closed,
    waitFor: async (re, ms = 10_000) => {
      const t0 = Date.now();
      while (!re.test(out)) {
        if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${re}; output: ${JSON.stringify(out)}`);
        await Bun.sleep(25);
      }
    },
  };
}

describe.skipIf(!backend)("a session in its CLI and back (POSIX pseudo-terminal, stand-in CLIs)", () => {
  let root = "";
  let home = "";
  let cwd = "";
  let data = "";
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  let store: DevelopStore;
  let develop: DevelopService;
  let cli: DevelopCli;
  let terminal: TerminalService;
  let running = false;
  let runtime: RuntimeAdapter;
  const recorded: { sid: string; prev?: string; cwd: string; runtime: string }[] = [];
  const indexed: { sid: string; messages: TranscriptMessage[] | null }[] = [];
  const snapshots: string[] = [];
  const logged: string[] = [];
  let report = "";
  let extraEnv: Record<string, string> = {};

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-cli-")));
    home = join(root, "home");
    cwd = join(root, "proj");
    data = join(root, "data");
    report = join(root, "report.json");
    await mkdir(cwd, { recursive: true });
    await mkdir(home, { recursive: true });
    const db = new Database(":memory:");
    store = new DevelopStore(db);
    terminal = new TerminalService({ config: CONFIG, cwd: root, env: process.env, extraEnv: { SPACE_HOME: root }, log: () => {} });
    const runs = { get: () => (running ? ({ status: "running" } as RunInfo) : null), waiting: () => [], watch: () => () => {} };
    runtime = createClaudeCode({ name: "claude", kind: "claude-code", bin: standin("claude"), chatArgs: [], transcriptHome: home });
    const codex = createCodexCli({ name: "codex", kind: "codex-cli", bin: standin("codex") });
    cli = new DevelopCli({
      db,
      store,
      dataDir: data,
      target: (s) => ({ runtime: s.runtime === "codex" ? codex : runtime }),
      running: () => running,
      chatEnv: () => ({ ...process.env, HOME: home, CODEX_HOME: join(home, ".codex"), STANDIN_REPORT: report, STANDIN_PROBE_TOKEN: PROBE, ...extraEnv }),
      terminalEnv: () => sessionEnv(process.env, { SPACE_HOME: root }),
      terminalEnabled: () => terminal.enabled,
      terminal: { write: (id, d) => terminal.write(id, d), kill: (id, r) => terminal.kill(id, r) },
      systemPrompt: (dir) => `Work in ${dir}.`,
      snapshot: { before: async (s) => void snapshots.push(`before ${s.id}`), started: (id, run) => void snapshots.push(`kept ${id} ${run.split("-")[0]}`) },
      record: (sid, prev, _title, rt, _model, dir) => void recorded.push({ sid, ...(prev ? { prev } : {}), cwd: dir, runtime: rt }),
      index: (sid, messages) => void indexed.push({ sid, messages }),
      changed: () => {},
      log: (m) => void logged.push(m),
    });
    develop = new DevelopService({ store, runs, worktrees: { add: async () => ({ id: 1, path: cwd, branch: "b" }), get: () => undefined }, cli });
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: { ...createTerminalRoutes({ service: terminal, name: "box", developCli: async (id) => cli.start(develop.session(id)) }), ...createDevelopCliRoutes({ cli, service: develop }) },
      websocket: terminalWebSocket,
      fetch: () => new Response("404", { status: 404 }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    terminal.stop();
    // Not awaited: under Bun 1.3.0 (CI's) the promise never settles once the server has closed a WebSocket itself.
    server?.stop(true);
    await removeTemp(root);
  });

  const open = async (id: number) => {
    const r = await fetch(`${base}/api/terminal/sessions`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ develop: id, cli: true, cols: 100, rows: 30 }) });
    const j = (await r.json()) as { ok: boolean; ticket?: string; error?: string };
    return { status: r.status, ...j };
  };
  const session = (sid: string | null, rt = "claude") => {
    const p = store.projects()[0] ?? store.addProject(cwd, "proj");
    const s = store.addSession({ projectId: p.id, cwd, worktreeId: null, title: "t", model: null, permission: "edit", effort: null, runtime: rt });
    if (sid) store.updateSession(s.id, { sid });
    return store.session(s.id)!;
  };

  test("Claude Code resumed: the chat refused while open, the environment reaches the CLI unseen, back to chat catches up", async () => {
    const s = session(SID);
    const t = await open(s.id);
    expect(t.status).toBe(200);
    const c = connect(`${base.replace("http", "ws")}/api/terminal/ws?ticket=${encodeURIComponent(t.ticket!)}`);
    await c.waitFor(new RegExp(`stand-in claude resuming ${SID}`));
    // One writer at a time: the chat route's directory refuses the turn, and the session says so.
    const refused = await develop.turn(s.id);
    expect(refused).toEqual({ ok: false, status: 409, error: "This session is open in the CLI" });
    expect((await develop.view(store.session(s.id)!)).cli?.open).toBe(true);
    expect((await open(s.id)).status).toBe(409);
    expect(snapshots).toEqual([`before ${s.id}`, `kept ${s.id} cli`]);
    // The visible text: the command, never the probe's value nor the environment.
    expect(c.out()).toContain(`--resume ${SID}`);
    expect(c.out()).toContain("--permission-mode acceptEdits");
    expect(c.out()).not.toContain(PROBE);
    expect(await readdir(join(data, "develop-cli"))).toHaveLength(1); // the pid file; the launcher removed itself
    const got = (await Bun.file(report).json()) as { argv: string[]; cwd: string; env: Record<string, string | null> };
    expect(got.cwd).toBe(cwd);
    expect(got.env.STANDIN_PROBE_TOKEN).toBe(PROBE);
    expect(got.env.SPACE_AGENT_ID).toBe("space/developer");
    expect(got.env.TERM).toBe("xterm-256color");
    c.send("hello from the cli\r");
    await c.waitFor(/echo: hello from the cli/);

    const back = await fetch(`${base}/api/develop/sessions/${s.id}/cli/close`, { method: "POST" });
    expect(back.status).toBe(200);
    await c.closed;
    // Caught up: the conversation recorded and indexed with what was said, the stretch closed, the files gone.
    expect(recorded.at(-1)).toEqual({ sid: SID, cwd, runtime: "claude" });
    expect(JSON.stringify(indexed.at(-1))).toContain("hello from the cli");
    const v = await develop.view(store.session(s.id)!);
    expect(v.cli?.open).toBe(false);
    expect(v.cli?.stretches).toHaveLength(1);
    expect(v.cli?.stretches[0]?.to).toBeString();
    expect(await readdir(join(data, "develop-cli"))).toEqual([]);
    expect((await develop.turn(s.id)).ok).toBe(true);
    expect((await runtime.transcript!(cwd, SID))?.map((m) => m.text)).toEqual(["hello from the cli", "echo: hello from the cli"]);
  });

  test("a fresh conversation takes the id given; the CLI exiting by itself is back to chat too", async () => {
    const s = session(null);
    const t = await open(s.id);
    const c = connect(`${base.replace("http", "ws")}/api/terminal/ws?ticket=${encodeURIComponent(t.ticket!)}`);
    await c.waitFor(/stand-in claude new /);
    const given = ((await Bun.file(report).json()) as { sid: string }).sid;
    c.send("first words\r");
    await c.waitFor(/echo: first words/);
    c.send("/exit\r");
    await c.closed;
    for (let i = 0; i < 100 && cli.isOpen(s.id); i++) await Bun.sleep(20);
    expect(cli.isOpen(s.id)).toBe(false);
    expect(store.session(s.id)!.sid).toBe(given);
    expect(recorded.at(-1)).toEqual({ sid: given, cwd, runtime: "claude" });
  });

  test("a CLI that names a resumed conversation anew: the new id is adopted and the old row renamed", async () => {
    const old = "9b5d6f1e-1111-4222-8333-444455556666";
    const s = session(old);
    extraEnv = { STANDIN_NEW_ID: "1" };
    try {
      const t = await open(s.id);
      const c = connect(`${base.replace("http", "ws")}/api/terminal/ws?ticket=${encodeURIComponent(t.ticket!)}`);
      await c.waitFor(/stand-in claude resuming/);
      c.send("renamed\r");
      await c.waitFor(/echo: renamed/);
      await fetch(`${base}/api/develop/sessions/${s.id}/cli/close`, { method: "POST" });
      const now = store.session(s.id)!.sid;
      expect(now).not.toBe(old);
      expect(recorded.at(-1)).toEqual({ sid: now!, prev: old, cwd, runtime: "claude" });
    } finally {
      extraEnv = {};
    }
  });

  test("nothing said in the CLI while another Claude Code writes in the folder: the session keeps its own conversation", async () => {
    const own = "9b5d6f1e-2222-4222-8333-444455556666";
    const s = session(own);
    const t = await open(s.id);
    const c = connect(`${base.replace("http", "ws")}/api/terminal/ws?ticket=${encodeURIComponent(t.ticket!)}`);
    await c.waitFor(/stand-in claude resuming/);
    await Bun.write(join(home, ".claude", "projects", claudeProjectDir(cwd), "0b5d6f1e-3333-4222-8333-444455556666.jsonl"), "{}\n");
    const before = recorded.length;
    await fetch(`${base}/api/develop/sessions/${s.id}/cli/close`, { method: "POST" });
    expect(store.session(s.id)!.sid).toBe(own);
    expect(recorded).toHaveLength(before);
    expect(logged.at(-2)).toContain("nothing shows it was this CLI's: the session keeps its own");
  });

  test("a CLI that does not take its own exit: SIGTERM to the process group the launcher leads", async () => {
    const s = session(SID);
    extraEnv = { STANDIN_STUBBORN: "1" };
    try {
      const t = await open(s.id);
      const c = connect(`${base.replace("http", "ws")}/api/terminal/ws?ticket=${encodeURIComponent(t.ticket!)}`);
      await c.waitFor(/stand-in claude resuming/);
      const { pid } = (await Bun.file(report).json()) as { pid: number };
      const t0 = Date.now();
      await fetch(`${base}/api/develop/sessions/${s.id}/cli/close`, { method: "POST" });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(2_900);
      await c.closed;
      expect(() => process.kill(pid, 0)).toThrow();
      expect(cli.isOpen(s.id)).toBe(false);
    } finally {
      extraEnv = {};
    }
  });

  test("Codex fresh: its id is found in the rollout it wrote", async () => {
    const s = session(null, "codex");
    const t = await open(s.id);
    const c = connect(`${base.replace("http", "ws")}/api/terminal/ws?ticket=${encodeURIComponent(t.ticket!)}`);
    await c.waitFor(/stand-in codex new /);
    const r = (await Bun.file(report).json()) as { sid: string; argv: string[] };
    expect(r.argv.slice(0, 4)).toEqual(["-s", "workspace-write", "-a", "on-request"]);
    c.send("codex words\r");
    await c.waitFor(/echo: codex words/);
    await fetch(`${base}/api/develop/sessions/${s.id}/cli/close`, { method: "POST" });
    expect(store.session(s.id)!.sid).toBe(r.sid);
  });

  test("refused while a turn runs, and over the hub's mirror; no files are left", async () => {
    const s = session(SID);
    running = true;
    try {
      const r = await open(s.id);
      expect(r.status).toBe(409);
      expect(r.error).toContain("turn is running");
    } finally {
      running = false;
    }
    const mirrored = await createTerminalRoutes({ service: terminal, name: "box", developCli: async (id) => cli.start(develop.session(id)) })["/api/terminal/sessions"]!;
    const h = typeof mirrored === "function" ? mirrored : mirrored.POST!;
    const res = await h(Object.assign(new Request("http://x/api/peer/terminal/sessions", { method: "POST", body: JSON.stringify({ develop: s.id, cli: true }) }), { params: {} }), server as never);
    expect(res?.status).toBe(404);
    expect(cli.isOpen(s.id)).toBe(false);
    expect(await readdir(join(data, "develop-cli"))).toEqual([]);
  });

  test("the chat's live process for the conversation is stopped before the CLI starts", async () => {
    const live = createClaudeCode({ name: "claude", kind: "claude-code", bin: fakeLiveBin("claude"), chatArgs: [] });
    let pid = 0;
    let sid = "";
    await new Promise<void>((done) => {
      live.chat({ message: "hi", cwd, interactive: true, env: process.env }, {
        onEvent: (line) => {
          const m = /pid (\d+)/.exec(line);
          if (m) pid = Number(m[1]);
          const j = JSON.parse(line) as { session_id?: string };
          if (j.session_id) sid = j.session_id;
        },
        onFinish: () => done(),
      });
    });
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(await live.closeLiveSession!(sid)).toBe("closed");
    expect(() => process.kill(pid, 0)).toThrow();
    await live.closeLive?.();
  });
});
