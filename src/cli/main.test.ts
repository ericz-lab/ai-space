import { describe, expect, test } from "bun:test";
import { ALIASES, NOUNS, didYouMean, editDistance, expandAlias, help, nounHelp } from "./main.ts";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

const task = (over: Record<string, unknown> = {}) => ({
  id: "11111111-2222-3333-4444-555555555555",
  app: "demo",
  name: "tick",
  source: "manifest",
  orphaned: false,
  enabled: true,
  schedule: { kind: "every", everyMs: 3_600_000 },
  target: { kind: "command", command: "echo hi" },
  timeoutMs: 600_000,
  triggers: [],
  state: { consecutiveErrors: 0, lastRunAt: new Date(Date.now() - 60_000).toISOString(), lastStatus: "ok", nextRunAt: new Date(Date.now() + 3_540_000).toISOString() },
  ...over,
});

describe("help and dispatch", () => {
  test("no arguments, help, and a noun's help", async () => {
    const r = await runCli([]);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out.join("\n")).toContain("usage: space <command>");
    for (const n of NOUNS) expect(r.out.join("\n")).toContain(`  ${n.name}`);
    const t = await runCli(["task", "help"]);
    expect(t.out[0]).toBe("usage: space task <verb> [args]");
    expect(t.out.join("\n")).toContain("run TASK [--wait]");
    expect((await runCli(["--help"])).out.join("\n")).toContain("usage: space <command>");
    expect((await runCli(["help", "logs"])).out[0]).toBe("usage: space logs APP [-n 100] [-f]");
  });

  test("a noun alone prints its help, unless its default verb takes nothing", async () => {
    expect((await runCli(["logs"])).out[0]).toContain("usage: space logs");
    expect((await runCli(["notify"])).out[0]).toContain("usage: space notify");
    const s = await runCli(["status"], (t) => t.scripted.reply(new Error("down")));
    expect(s.code).toBe(EXIT.unreachable);
  });

  test("unknown command and verb exit 2", async () => {
    const a = await runCli(["frob"]);
    expect(a.code).toBe(EXIT.usage);
    expect(a.err[0]).toContain("unknown command: frob");
    const b = await runCli(["task", "frob"]);
    expect(b.code).toBe(EXIT.usage);
    expect(b.err[0]).toContain("unknown verb: task frob");
  });

  test("a mistyped command or verb names the nearest one, only when it is close", async () => {
    expect((await runCli(["stauts"])).err).toEqual(["space: unknown command: stauts; did you mean: space status?"]);
    expect((await runCli(["help", "tsk"])).err).toEqual(["space: unknown command: tsk; did you mean: space help task?"]);
    const verb = await runCli(["task", "lss"]);
    expect(verb.code).toBe(EXIT.usage);
    expect(verb.err).toEqual(["space: unknown verb: task lss; did you mean: space task ls?"]);
    expect((await runCli(["frobnicate"])).err).toEqual(["space: unknown command: frobnicate (space help lists them)"]);
    expect(editDistance("status", "stauts")).toBe(2);
    expect(didYouMean("zzzz", ["task", "app"], (w) => w)).toBe("");
  });

  test("unreachable names the next step: the service here, the address elsewhere", async () => {
    const here = await runCli(["task", "ls"], (t) => t.scripted.reply(new Error("ECONNREFUSED")));
    expect(here.code).toBe(EXIT.unreachable);
    expect(here.err[1]).toContain("space service status");
    expect(here.err[1]).toContain("space service start");
    const there = await runCli(["task", "ls", "--url", "https://space.example.com"], (t) => t.scripted.reply(new Error("ECONNREFUSED")));
    expect(there.err[1]).toContain("--url or SPACE_API_URL");
  });

  test("a 401 names the token, and status stops on it instead of showing an empty machine", async () => {
    const r = await runCli(["task", "ls"], (t) => t.scripted.reply({ status: 401, body: { ok: false, error: "unauthorized" } }));
    expect(r.code).toBe(EXIT.failed);
    expect(r.err[0]).toBe("space: task ls: 401: unauthorized (pass the operator token with --token or SPACE_API_TOKEN)");
    const unauthorized = { status: 401, body: { ok: false, error: "unauthorized" } };
    const s = await runCli(["status"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }, ...Array(6).fill(unauthorized)));
    expect(s.code).toBe(EXIT.failed);
    expect(s.out).toEqual([]);
    expect(s.err[0]).toContain("401");
    // Any other failure of one part still leaves that line away.
    const partial = await runCli(["status"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }, ...Array(6).fill({ status: 500, body: { ok: false } })));
    expect(partial.code).toBe(0);
    expect(partial.out[0]).toContain("ok");
  });

  test("a usage error prints the message and the verb's usage", async () => {
    const r = await runCli(["task", "show"]);
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toEqual(["space: TASK is required", "usage: space task show TASK"]);
  });

  test("exit codes: refused is 1, unreachable is 3", async () => {
    const refused = await runCli(["task", "ls"], (t) => t.scripted.reply({ status: 500, body: { ok: false, error: "boom" } }));
    expect(refused.code).toBe(EXIT.failed);
    expect(refused.err[0]).toBe("space: task ls: 500: boom");
    const down = await runCli(["task", "ls"], (t) => t.scripted.reply(new Error("ECONNREFUSED")));
    expect(down.code).toBe(EXIT.unreachable);
    expect(down.err[0]).toContain("not reachable at http://127.0.0.1:8700");
  });

  test("global flags sit anywhere: --url, --token, --json", async () => {
    const r = await runCli(["task", "--url", "http://h:9", "ls", "--token", "tt", "--json"], (t) => t.scripted.reply({ status: 200, body: { ok: true, tasks: [task()] } }));
    expect(r.code).toBe(0);
    expect(r.calls[0]).toMatchObject({ url: "http://h:9/api/tasks", headers: { authorization: "Bearer tt" } });
    expect(JSON.parse(r.out.join("\n"))).toMatchObject({ ok: true, tasks: [{ name: "tick" }] });
  });

  test("the older spellings are aliases", () => {
    expect(expandAlias(["backup", "demo"])).toEqual(["backup", "run", "demo"]);
    expect(expandAlias(["backup", "ls"])).toEqual(["backup", "ls"]);
    expect(expandAlias(["backups"])).toEqual(["backup", "ls"]);
    expect(expandAlias(["backup-verify", "a"])).toEqual(["backup", "verify", "a"]);
    expect(expandAlias(["restore", "a", "--to", "d"])).toEqual(["backup", "restore", "a", "--to", "d"]);
    expect(expandAlias(["model-import", "a", "f"])).toEqual(["model", "import", "a", "f"]);
    expect(expandAlias(["chat-import", "a", "f"])).toEqual(["chat", "import", "a", "f"]);
    expect(expandAlias(["env", "a"])).toEqual(["app", "env", "a"]);
    expect(expandAlias(["task", "ls"])).toEqual(["task", "ls"]);
    for (const [noun, verb] of Object.values(ALIASES)) expect(NOUNS.find((n) => n.name === noun)?.verbs[verb!]).toBeDefined();
  });

  test("help lists every noun and a noun's verbs", () => {
    const h = help().join("\n");
    for (const n of NOUNS) expect(h).toContain(n.name);
    const t = nounHelp(NOUNS.find((n) => n.name === "task")!).join("\n");
    for (const v of Object.keys(NOUNS.find((n) => n.name === "task")!.verbs)) expect(t).toContain(`  ${v} `);
  });
});


describe("other nouns", () => {
  test("logs prints the text as is, and follows a stream", async () => {
    const r = await runCli(["logs", "demo", "-n", "5"], (t) => t.scripted.reply(new Response("a\nb\n", { headers: { "content-type": "text/plain" } })));
    expect(r.calls[0]!.url).toBe("http://127.0.0.1:8700/api/apps/demo/logs?lines=5");
    expect(r.out).toEqual(["a", "b"]);
    const sse = 'event: line\ndata: "x"\n\nevent: line\ndata: "y"\n\nevent: end\ndata: {"code":0}\n\n';
    const f = await runCli(["logs", "space", "-f"], (t) => t.scripted.reply(new Response(sse, { headers: { "content-type": "text/event-stream" } })));
    expect(f.calls[0]!.url).toContain("/api/apps/space/logs?lines=100&follow=1");
    expect(f.out).toEqual(["x", "y"]);
    expect(f.code).toBe(0);
  });

  test("notify send presents the app token inside a task and keeps the older flags", async () => {
    const r = await runCli(["notify", "send", "--level", "warn", "--title", "T", "hello", "there"], (t) => t.scripted.reply({ status: 202, body: { ok: true, notification: { id: "n1", deliveries: [{ channel: "default", status: "queued" }] } } }), { env: { SPACE_HOME: "/nonexistent/x", SPACE_APP: "demo", SPACE_APP_TOKEN: "sat_1", SPACE_API_TOKEN: "op" } });
    expect(r.code).toBe(0);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8700/api/notify", headers: { authorization: "Bearer sat_1" }, body: { app: "demo", level: "warn", title: "T", text: "hello there" } });
    expect(r.err[0]).toBe("notify: n1 default=queued");
    const alias = await runCli(["notify", "--app", "demo", "hi"], (t) => t.scripted.reply({ status: 202, body: { ok: true, notification: { id: "n2", deliveries: [] } } }));
    expect(alias.calls[0]).toMatchObject({ body: { app: "demo", text: "hi" } });
    // --url after `notify send` is the notification's link, never the address the token is sent to.
    const link = await runCli(["notify", "send", "--app", "demo", "--url", "https://example.test/r/1", "hi"], (t) => t.scripted.reply({ status: 202, body: { ok: true, notification: { id: "n3", deliveries: [] } } }));
    expect(link.calls[0]).toMatchObject({ url: "http://127.0.0.1:8700/api/notify", body: { app: "demo", text: "hi", url: "https://example.test/r/1" } });
    const both = await runCli(["--url", "http://127.0.0.1:8701", "notify", "--app", "demo", "--url=https://example.test/r/2", "hi"], (t) => t.scripted.reply({ status: 202, body: { ok: true, notification: { id: "n4", deliveries: [] } } }));
    expect(both.calls[0]).toMatchObject({ url: "http://127.0.0.1:8701/api/notify", body: { url: "https://example.test/r/2" } });
    const noApp = await runCli(["notify", "send", "hi"]);
    expect(noApp.code).toBe(EXIT.usage);
    expect(noApp.err[0]).toContain("--app is required");
  });

  test("notify send keeps the undelivered text on stderr when nothing answers", async () => {
    const r = await runCli(["notify", "send", "--app", "demo", "lost"], (t) => t.scripted.reply(new Error("ECONNREFUSED")));
    expect(r.code).toBe(EXIT.unreachable);
    expect(r.err[0]).toContain("undelivered message from demo: lost");
  });




  test("usage prints the table by time in use; a dash where time is not measured", async () => {
    const usage = [
      { kind: "builtin", key: "settings", opens: 9, activeMs: null, sessions: 0, lastAt: null, daily: [] },
      { kind: "app", key: "ai-todo", opens: 2, activeMs: 300_000, sessions: 1, lastAt: null, daily: [] },
    ];
    const r = await runCli(["usage", "--window", "7d", "--kind", "app"], (t) => t.scripted.reply({ status: 200, body: { ok: true, window: "7d", usage } }));
    expect(r.calls[0]!.url).toBe("http://127.0.0.1:8700/api/usage?window=7d&kind=app");
    expect(r.out[0]).toBe("last 7d · app: 11 opens, 5m in use");
    expect(r.out[3]).toMatch(/^app +ai-todo +2 +5m +1/);
    expect(r.out[4]).toMatch(/^builtin +settings +9 +–/);
    const bare = await runCli(["usage"], (t) => t.scripted.reply({ status: 200, body: { ok: true, window: "30d", usage: [] } }));
    expect(bare.calls[0]!.url).toBe("http://127.0.0.1:8700/api/usage");
    expect(bare.code).toBe(0);
  });

  test("event emit and api pass bodies through", async () => {
    const r = await runCli(["event", "emit", "ping", "--app", "demo", "--data", '{"x":1}'], (t) => t.scripted.reply({ status: 202, body: { ok: true, event: { id: 1, name: "demo/ping", app: "demo", at: "x" }, matched: ["demo/tick"] } }));
    expect(r.calls[0]).toMatchObject({ method: "POST", body: { name: "ping", app: "demo", data: { x: 1 } } });
    expect(r.out[0]).toBe("demo/ping #1: matched demo/tick");
    const api = await runCli(["api", "post", "/api/x", "-"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }), { stdin: async () => '{"a":1}' });
    expect(api.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8700/api/x", body: { a: 1 } });
    expect(api.out.join("\n")).toBe('{\n  "ok": true\n}');
    const bad = await runCli(["api", "GET", "/api/x"], (t) => t.scripted.reply({ status: 404, body: { ok: false, error: "not found" } }));
    expect(bad.code).toBe(EXIT.failed);
  });

  test("status composes the routes and names what is wrong", async () => {
    const r = await runCli(["status"], (t) =>
      t.scripted.reply(
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true, services: [{ app: "a", port: 1, health: "ok" }, { app: "b", port: 2, health: "down" }], peers: [] } },
        { status: 200, body: { ok: true, tasks: [task(), task({ name: "fail", state: { consecutiveErrors: 2, lastStatus: "error", lastError: "exit code 1" } })] } },
        { status: 200, body: { ok: true, target: "s3://b/", backups: [{ app: "a", stale: true }] } },
        { status: 200, body: { ok: true, runtimes: [{ name: "claude", default: true }], maxConcurrency: 4, running: 1, waiting: 0 } },
        { status: 200, body: { ok: true, peers: [] } },
        { status: 200, body: { ok: true, uptime: { startedAt: "2026-11-20T00:00:00.000Z", currentMs: 3 * 3_600_000, totalMs: 412 * 3_600_000, firstStartedAt: "2026-10-01T08:00:00.000Z", restarts: 1 } } },
      ),
    );
    expect(r.code).toBe(0);
    expect(r.out[0]).toBe("ai-space at http://127.0.0.1:8700: ok");
    expect(r.out[6]).toBe("uptime    3h this run · 17d 4h in all since 2026-10-01 · 1 restart");
    expect(r.out[2]).toBe("services  2 · 1 up · 1 DOWN: b");
    expect(r.out[3]).toBe("tasks     2 · 2 enabled · 1 FAILING: demo/fail");
    expect(r.out[4]).toBe("backups   1 apps → s3://b/ · 1 STALE: a");
    expect(r.out[5]).toBe("model     claude* · 1 running, 0 waiting (cap 4)");
    expect(r.out.at(-1)).toMatch(/^demo\/fail .*exit code 1$/);
  });
});

