import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeOnly, RuntimeRegistry } from "../runtimes/registry.ts";
import { fakeModelBin } from "../runtimes/testing.ts";
import { interpolate, loadAppEnv, runTarget } from "./targets.ts";
import { WINDOWS } from "../testing.ts";

let server: ReturnType<typeof Bun.serve>;
let base = "";
let appDir = "";

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/ok") {
        const body = await req.text();
        return Response.json({ got: body, auth: req.headers.get("authorization") });
      }
      if (url.pathname === "/echo") return Response.json({ body: await req.text(), trigger: req.headers.get("x-space-trigger") });
      if (url.pathname === "/fail") return new Response("nope", { status: 500 });
      if (url.pathname === "/verdict") return Response.json({ status: "skipped", error: "already running" });
      if (url.pathname === "/slow") {
        await Bun.sleep(Number(url.searchParams.get("ms") ?? 2000));
        return new Response("late");
      }
      return new Response("404", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  appDir = await mkdtemp(join(tmpdir(), "space-targets-"));
  await writeFile(join(appDir, ".env"), 'GREETING="from dotenv"\n# comment\nexport OTHER=1\n');
  await writeFile(join(appDir, "prompt.md"), "hello agent");
});

afterAll(() => server.stop(true));

// `sh -c cat` echoes stdin whatever arguments the runtime appends, standing in for the CLI.
const ctx = (timeoutMs = 1000, bin: string[] = ["sh", "-c", "cat"]) => ({ appDir, signal: AbortSignal.timeout(timeoutMs), runtimes: claudeOnly(bin) });

describe("http target", () => {
  test("posts JSON body with interpolated headers", async () => {
    process.env.T_TOKEN = "secret";
    const r = await runTarget(
      { kind: "http", method: "POST", url: `${base}/ok`, headers: { authorization: "Bearer ${T_TOKEN}" }, body: { task: "x" } },
      ctx(),
    );
    expect(r.status).toBe("ok");
    expect(JSON.parse(r.output!)).toEqual({ got: '{"task":"x"}', auth: "Bearer secret" });
  });

  test("HTTP jobs use fresh connections and never replay a dropped POST", async () => {
    const sockets = new Set<Socket>();
    let connections = 0;
    let executions = 0;
    let drop = false;
    const receiver = createServer(socket => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      const connection = ++connections;
      let buffer = "";
      socket.on("data", chunk => {
        buffer += chunk.toString();
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(/content-length: (\d+)/i.exec(buffer.slice(0, end))?.[1] ?? 0);
        if (buffer.length < end + 4 + length) return;
        buffer = buffer.slice(end + 4 + length);
        executions++;
        if (drop) { socket.destroy(); return; }
        const body = JSON.stringify({ connection });
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n${body}`);
      });
    });
    await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
    try {
      const address = receiver.address() as { port: number };
      const target = { kind: "http" as const, method: "POST" as const, url: `http://127.0.0.1:${address.port}`, body: { task: "once" } };
      const first = await runTarget(target, ctx());
      const second = await runTarget(target, ctx());
      expect(first.status).toBe("ok");
      expect(second.status).toBe("ok");
      expect(JSON.parse(first.output!).connection).not.toBe(JSON.parse(second.output!).connection);
      drop = true;
      expect((await runTarget(target, ctx())).status).toBe("error");
      expect(executions).toBe(3);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => receiver.close(() => resolve()));
    }
  });

  test("a 2xx JSON body can carry its own verdict", async () => {
    const r = await runTarget({ kind: "http", method: "POST", url: `${base}/verdict` }, ctx());
    expect(r.status).toBe("skipped");
    expect(r.error).toBe("already running");
  });

  test("non-2xx is an error with the body kept", async () => {
    const r = await runTarget({ kind: "http", method: "GET", url: `${base}/fail` }, ctx());
    expect(r).toEqual({ status: "error", error: "HTTP 500", output: "nope" });
  });

  test("timeout aborts the request", async () => {
    const r = await runTarget({ kind: "http", method: "GET", url: `${base}/slow` }, ctx(200));
    expect(r.status).toBe("error");
    expect(r.error).toBe("timed out");
  });

  test("only the task deadline limits a quiet HTTP job", async () => {
    const nativeFetch = globalThis.fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url, options) => {
      // Model a runtime idle timeout without making the suite wait five minutes.
      if (!options || !("timeout" in options) || options.timeout !== false) throw new DOMException("idle timeout", "TimeoutError");
      return nativeFetch(url, options);
    }) as typeof fetch);
    try {
      const r = await runTarget({ kind: "http", method: "GET", url: `${base}/slow?ms=300` }, ctx(4000));
      expect(r).toEqual({ status: "ok", output: "late" });
      const expired = await runTarget({ kind: "http", method: "GET", url: `${base}/slow` }, ctx(50));
      expect(expired).toEqual({ status: "error", error: "timed out" });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("missing env var in url fails cleanly", async () => {
    const r = await runTarget({ kind: "http", method: "GET", url: "http://${NOPE_MISSING}/x" }, ctx());
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/NOPE_MISSING/);
  });
  test("${PORT} resolves to the app's service port, other placeholders from its .env and space.env", async () => {
    delete process.env.PORT;
    const r = await runTarget(
      { kind: "http", method: "POST", url: "http://127.0.0.1:${PORT}/ok", headers: { authorization: "Bearer ${APP_TOKEN} ${GREETING}" } },
      { ...ctx(), port: server.port, env: { APP_TOKEN: "from-space-env" } },
    );
    expect(r.status).toBe("ok");
    expect(JSON.parse(r.output!).auth).toBe("Bearer from-space-env from dotenv");
  });

  test("without a service port ${PORT} is still a missing variable", async () => {
    delete process.env.PORT;
    const r = await runTarget({ kind: "http", method: "GET", url: "http://127.0.0.1:${PORT}/ok" }, ctx());
    expect(r).toMatchObject({ status: "error", error: "missing environment variable PORT" });
  });

  test("a service still starting on this machine is waited for; one that never listens fails after the grace", async () => {
    // A free port: bind one, note it, let it go.
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = probe.port;
    probe.stop(true);
    // The app's service comes up 300 ms after the run starts, as when a new app's sync starts both at once.
    let late: ReturnType<typeof Bun.serve> | undefined;
    const starting = Bun.sleep(300).then(() => { late = Bun.serve({ port, hostname: "127.0.0.1", fetch: async (req) => Response.json({ got: await req.text() }) }); });
    try {
      const r = await runTarget({ kind: "http", method: "POST", url: `http://127.0.0.1:${port}/jobs/refresh`, body: { n: 1 } }, { ...ctx(5000), startGraceMs: 3000, startPollMs: 50 });
      expect(r).toEqual({ status: "ok", output: '{"got":"{\\"n\\":1}"}' });
    } finally {
      await starting;
      late?.stop(true);
    }
    const t0 = Date.now();
    const down = await runTarget({ kind: "http", method: "POST", url: `http://127.0.0.1:${port}/jobs/refresh` }, { ...ctx(5000), startGraceMs: 200, startPollMs: 50 });
    expect(down.status).toBe("error");
    expect(down.error).toContain(`nothing listening at 127.0.0.1:${port}`);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
    // The task's deadline still wins over the grace.
    const cut = await runTarget({ kind: "http", method: "GET", url: `http://127.0.0.1:${port}/x` }, { ...ctx(150), startGraceMs: 10_000, startPollMs: 50 });
    expect(cut).toEqual({ status: "error", error: "timed out" });
  });

  test("a refused connection is waited for under either Bun spelling of its code", async () => {
    // Bun 1.4 says ECONNREFUSED (the test above sees whichever this Bun says); 1.3 said ConnectionRefused.
    for (const code of ["ConnectionRefused", "ECONNREFUSED"]) {
      let calls = 0;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
        if (++calls === 1) throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code });
        return new Response("up");
      }) as unknown as typeof fetch);
      try {
        const r = await runTarget({ kind: "http", method: "GET", url: "http://127.0.0.1:9/x" }, { ...ctx(2000), startGraceMs: 1000, startPollMs: 10 });
        expect([code, r]).toEqual([code, { status: "ok", output: "up" }]);
        expect(calls).toBe(2);
      } finally {
        fetchSpy.mockRestore();
      }
    }
  });
});

describe("command target", () => {
  test("runs in the app dir with .env loaded", async () => {
    const r = await runTarget({ kind: "command", command: 'echo "$GREETING $OTHER" && pwd' }, ctx());
    expect(r.status).toBe("ok");
    expect(r.output).toContain("from dotenv 1");
    // Git Bash prints its own spelling of the directory (`/tmp/...`) on Windows.
    expect(r.output).toContain(WINDOWS ? Bun.spawnSync(["cygpath", "-u", appDir]).stdout.toString().trim() : appDir);
  });

  test("command strings get ${VAR} interpolation from the scheduler env", async () => {
    process.env.T_ECHO = "printf";
    const r = await runTarget({ kind: "command", command: "${T_ECHO} ${T_MISSING:-fallback}" }, ctx());
    expect(r.status).toBe("ok");
    expect(r.output).toBe("fallback");
  });

  test("a command task sees PORT and resolves ${PORT} from the app's service", async () => {
    const r = await runTarget({ kind: "command", command: 'printf "%s/${PORT}" "$PORT"' }, { ...ctx(), port: 8123 });
    expect(r.output).toBe("8123/8123");
  });

  test("non-zero exit is an error with stderr captured", async () => {
    const r = await runTarget({ kind: "command", command: "echo bad >&2; exit 3" }, ctx());
    expect(r.status).toBe("error");
    expect(r.error).toBe("exit code 3");
    expect(r.output).toContain("bad");
  });

  test("timeout kills the process", async () => {
    const r = await runTarget({ kind: "command", command: "sleep 5" }, ctx(200));
    expect(r.status).toBe("error");
    expect(r.error).toBe("timed out");
  });
});

describe("agent target", () => {
  test("feeds the prompt file on stdin to the runtime", async () => {
    const r = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md" }, ctx());
    expect(r.status).toBe("ok");
    expect(r.output).toBe("hello agent");
    expect(r.backend).toBe("local");
    // A runtime the space lacks, or no registry at all, is an error rather than a crash.
    expect(await runTarget({ kind: "agent", runtime: "dsh", prompt: "prompt.md" }, ctx())).toMatchObject({ status: "error", error: "runtime dsh is not configured" });
    expect(await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md" }, { appDir, signal: AbortSignal.timeout(1000) })).toMatchObject({ status: "error", error: expect.stringMatching(/not configured/) });
  });

  test("the task's permission mode and tools reach the CLI; the harness maps its tier to a sandbox", async () => {
    const r = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md", permissionMode: "bypassPermissions", tools: ["Bash(sqlite3 *)", "Read"] }, ctx(5000, fakeModelBin()));
    expect(r.status).toBe("ok");
    expect(r.output).toContain("[args: -p --output-format json --permission-mode bypassPermissions --allowedTools Bash(sqlite3 *),Read]");
    const plain = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md" }, ctx(5000, fakeModelBin()));
    expect(plain.output).toContain("[args: -p --output-format json]");
    // DeepSeek Harness takes the tier as DSH_PERMISSION_MODE; no tier is the panel's read-only default.
    const dsh = new RuntimeRegistry({ default: "dsh", runtimes: [{ name: "dsh", kind: "deepseek-harness", bin: ["sh", "-c", "cat >/dev/null; echo mode=$DSH_PERMISSION_MODE"], profile: "headless" }] });
    const edits = await runTarget({ kind: "agent", runtime: "dsh", prompt: "prompt.md", permissionMode: "acceptEdits" }, { appDir, signal: AbortSignal.timeout(1000), runtimes: dsh });
    expect(edits).toMatchObject({ status: "ok" });
    expect(edits.output).toContain("mode=workspace-write");
    const plainDsh = await runTarget({ kind: "agent", runtime: "dsh", prompt: "prompt.md" }, { appDir, signal: AbortSignal.timeout(1000), runtimes: dsh });
    expect(plainDsh.output).toContain("mode=read-only");
  });

  test("missing prompt file is an error", async () => {
    const r = await runTarget({ kind: "agent", runtime: "claude", prompt: "nope.md" }, ctx());
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/prompt file not found/);
  });

  test("the claude json envelope yields the answer, usage and cost; is_error is a failure", async () => {
    const fake = join(appDir, "fake-claude.sh");
    await writeFile(
      fake,
      `#!/bin/sh
p=$(cat)
if [ "$FAKE_AGENT_MODE" = "error" ]; then echo '{"type":"result","is_error":true,"result":"boom"}'; exit 0; fi
printf '{"type":"result","result":"done: %s","total_cost_usd":0.25,"usage":{"input_tokens":1,"output_tokens":2,"cache_creation_input_tokens":3,"cache_read_input_tokens":4}}' "$p"
`,
      { mode: 0o755 },
    );
    // Windows does not start a script by its shebang: there it runs through the shell.
    const bin = WINDOWS ? ["sh", fake] : [fake];
    // A generous abort: the first run of a newly written script can take a second on macOS.
    try {
      const r = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md", model: "haiku" }, ctx(4000, bin));
      expect(r).toEqual({ status: "ok", output: "done: hello agent", usage: { inputTokens: 1, cacheWriteTokens: 3, cacheReadTokens: 4, outputTokens: 2 }, costUsd: 0.25, promptChars: 11, backend: "local", runtime: "claude", model: "haiku" });
      process.env.FAKE_AGENT_MODE = "error";
      const bad = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md" }, ctx(4000, bin));
      expect(bad).toMatchObject({ status: "error", error: "boom" });
    } finally {
      delete process.env.FAKE_AGENT_MODE;
    }
  });
});

describe("events in a run", () => {
  const events = [
    { id: 1, name: "feed/a", app: "feed", data: { i: 1 }, at: 0 },
    { id: 2, name: "feed/b", app: "feed", data: { i: 2 }, at: 1000 },
  ];

  test("http: events merge into a JSON body, the trigger rides in a header", async () => {
    const r = await runTarget({ kind: "http", method: "POST", url: `${base}/echo`, body: { job: "x" } }, { ...ctx(), trigger: "event", events });
    const got = JSON.parse(r.output!);
    expect(got.trigger).toBe("event");
    const body = JSON.parse(got.body);
    expect(body.job).toBe("x");
    expect(body.event).toEqual({ name: "feed/b", app: "feed", at: "1970-01-01T00:00:01.000Z", data: { i: 2 } });
    expect(body.events).toHaveLength(2);
    // No body declared: the events are the body. A string body is left alone. GET sends none.
    expect(JSON.parse(JSON.parse((await runTarget({ kind: "http", method: "POST", url: `${base}/echo` }, { ...ctx(), events })).output!).body).events).toHaveLength(2);
    expect(JSON.parse((await runTarget({ kind: "http", method: "POST", url: `${base}/echo`, body: "raw" }, { ...ctx(), events })).output!).body).toBe("raw");
    const get = JSON.parse((await runTarget({ kind: "http", method: "GET", url: `${base}/echo` }, { ...ctx(), events })).output!);
    expect(get.body).toBe("");
    expect(get.trigger).toBe("schedule");
  });

  test("command: SPACE_TRIGGER, SPACE_EVENT and SPACE_EVENTS", async () => {
    const r = await runTarget({ kind: "command", command: 'echo "$SPACE_TRIGGER|$SPACE_EVENT|$SPACE_EVENTS"' }, { ...ctx(), trigger: "event", events });
    expect(r.status).toBe("ok");
    const [trigger, last, all] = r.output!.split("|");
    expect(trigger).toBe("event");
    expect(JSON.parse(last!).name).toBe("feed/b");
    expect(JSON.parse(all!)).toHaveLength(2);
    expect((await runTarget({ kind: "command", command: 'echo "$SPACE_TRIGGER|$SPACE_EVENT"' }, ctx())).output).toBe("schedule|");
  });

  test("agent: the prompt ends with an Events section", async () => {
    const r = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md" }, { ...ctx(), trigger: "event", events });
    expect(r.output).toStartWith("hello agent");
    expect(r.output).toContain("## Events");
    expect(r.output).toContain('"name": "feed/a"');
  });
});

describe("env helpers", () => {
  test("interpolate supports defaults and errors on missing", () => {
    expect(interpolate("a ${X:-dflt} b", {})).toBe("a dflt b");
    expect(interpolate("${X}", { X: "1" })).toBe("1");
    expect(() => interpolate("${X}", {})).toThrow(/missing environment variable X/);
  });

  test("loadAppEnv parses quotes, comments and export", async () => {
    expect(await loadAppEnv(appDir)).toEqual({ GREETING: "from dotenv", OTHER: "1" });
    const quoted = join(appDir, "quoted");
    await mkdir(quoted);
    await writeFile(join(quoted, ".env"), 'JSON="{\\"a\\": 1}"\nBARE="\n');
    expect(await loadAppEnv(quoted)).toEqual({ JSON: '{"a": 1}', BARE: '"' });
    expect(await loadAppEnv("/definitely/not/here")).toEqual({});
  });

  test("an app gets from its .env what it gets when Bun starts it by hand: comments, a key over several lines, \\n, $NAME", async () => {
    const dir = join(appDir, "by-hand");
    await mkdir(dir);
    await writeFile(join(dir, ".env"), 'T_HOST=api.example.com\nT_URL=https://$T_HOST # production\nT_LIMIT="5" # five a day\nT_PEM="-----BEGIN KEY-----\nQUJDREVGR0g=\n-----END KEY-----"\nT_LINE="a\\nb"\nT_PASS=pa$T_nobody\n');
    const want = { T_HOST: "api.example.com", T_URL: "https://api.example.com", T_LIMIT: "5", T_PEM: "-----BEGIN KEY-----\nQUJDREVGR0g=\n-----END KEY-----", T_LINE: "a\nb", T_PASS: "pa$T_nobody" };
    expect(await loadAppEnv(dir)).toEqual(want);
    const r = await runTarget({ kind: "command", command: 'printf "%s|%s|%s" "$T_URL" "$T_LIMIT" "$T_PEM"' }, { ...ctx(), appDir: dir });
    expect(r.output).toBe(`${want.T_URL}|${want.T_LIMIT}|${want.T_PEM}`);
  });
});

describe("extra env from the scheduler", () => {
  test("ctx.env layers over the app .env for command and agent targets", async () => {
    const r = await runTarget(
      { kind: "command", command: "echo $GREETING/$DATABASE_URL" },
      { ...ctx(), env: { GREETING: "from space", DATABASE_URL: "sqlite:///x.db" } },
    );
    expect(r.status).toBe("ok");
    expect(r.output).toBe("from space/sqlite:///x.db");
  });
});

test("model selection reaches HTTP and command tasks without leaking between runs", async () => {
  const receiver = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => Response.json({ model: req.headers.get("x-space-model") }) });
  try {
    const request = { kind: "http" as const, method: "POST" as const, url: `http://127.0.0.1:${receiver.port}`, model: "codex/junior", headers: { "X-Space-Model": "claude/basic" } };
    const result = await runTarget(request, ctx());
    expect(JSON.parse(result.output!).model).toBe("codex/junior");
    const plain = await runTarget({ ...request, model: undefined, headers: {} }, ctx());
    expect(JSON.parse(plain.output!).model).toBeNull();
    const command = await runTarget({ kind: "command", command: 'printf %s "$SPACE_TASK_MODEL"', model: "codex/intermediate", env: { SPACE_TASK_MODEL: "old" } }, ctx());
    expect(command.output).toBe("codex/intermediate");
  } finally { receiver.stop(true); }
});

test("agent tier resolves before execution and reports the actual model", async () => {
  const { fakeModelBin } = await import("../runtimes/testing.ts");
  const result = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md", model: "intermediate" }, ctx(2000, fakeModelBin()));
  expect(result).toMatchObject({ status: "ok", runtime: "claude", model: "opus" });
  expect(result.output).toContain("--model opus");
});

describe("agent business verification", () => {
  test("successful agent exits still fail when the app verifier rejects the outcome", async () => {
    const result = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md", verify: 'cat; echo "unfinished draft" >&2; exit 1' }, ctx());
    expect(result.status).toBe("error");
    expect(result.error).toContain("unfinished draft");
    expect(result.output).toContain("hello agent");
  });
  test("verifier receives the answer, app environment and opt-in marker", async () => {
    const result = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md", verify: 'test "$SPACE_AGENT_VERIFICATION" = 1 && test "$GREETING" = "from dotenv" && test "$(cat)" = "hello agent"' }, ctx());
    expect(result.status).toBe("ok");
  });
  test("missing verifier and verification timeout cannot report success", async () => {
    for (const verify of ["/missing-verifier", "sleep 5"]) {
      const result = await runTarget({ kind: "agent", runtime: "claude", prompt: "prompt.md", verify }, ctx(300));
      expect(result.status).toBe("error");
    }
  });
});
