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

  test("an alias followed by help is the help of its noun, not its verb", async () => {
    expect(expandAlias(["backup", "help"])).toEqual(["backup", "help"]);
    expect(expandAlias(["backups", "help"])).toEqual(["backup", "help"]);
    expect(expandAlias(["restore", "help"])).toEqual(["backup", "help"]);
    expect(expandAlias(["env", "help"])).toEqual(["app", "help"]);
    expect(expandAlias(["backup", "demo", "help"])).toEqual(["backup", "run", "demo", "help"]);
    const backupHelp = (await runCli(["help", "backup"])).out;
    expect(backupHelp[0]).toBe("usage: space backup <verb> [args]");
    for (const words of [["backup", "help"], ["backups", "help"], ["restore", "help"], ["backup", "--help"], ["backups", "--help"], ["help", "restore"]]) {
      const r = await runCli(words);
      expect(r.code).toBe(EXIT.ok);
      expect(r.calls).toEqual([]);
      expect(r.out).toEqual(backupHelp);
    }
  });

  test("help lists every noun and a noun's verbs", () => {
    const h = help().join("\n");
    for (const n of NOUNS) expect(h).toContain(n.name);
    const t = nounHelp(NOUNS.find((n) => n.name === "task")!).join("\n");
    for (const v of Object.keys(NOUNS.find((n) => n.name === "task")!.verbs)) expect(t).toContain(`  ${v} `);
  });
});
