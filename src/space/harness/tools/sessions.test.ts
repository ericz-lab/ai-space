import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { killShellTool } from "./bash.ts";
import { CHILD_ENV, childExited, findRecord, joinSessions, listSessions, ownBirth, type Presence, takeMail, writeRecord } from "../mail.ts";
import { testTeam } from "../testing-team.ts";
import type { PermissionMode, ToolContext } from "../types.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-sessions-")));
const made: string[] = [root];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Stands for `space harness`: joins as the real one does, writes down how it was started, and does what the prompt says. */
const FAKE = join(root, "fake.ts");
writeFileSync(
  FAKE,
  `import { appendFileSync } from "node:fs";
import { joinSessions } from ${JSON.stringify(join(import.meta.dir, "../mail.ts"))};
const args = process.argv.slice(2);
const home = process.env.SPACE_HARNESS_HOME!;
const session = args[args.findIndex((a) => a === "--session-id" || a === "--resume") + 1]!;
const prompt = await Bun.stdin.text();
appendFileSync(home + "/started.jsonl", JSON.stringify({ args, cwd: process.cwd(), prompt, depth: process.env.SPACE_HARNESS_DEPTH }) + "\\n");
if (prompt.includes("CRASH EARLY")) { console.error("no such model"); process.exit(3); }
const me = joinSessions({ home, session, cwd: process.cwd(), model: "m", env: process.env });
process.on("SIGTERM", () => { me.close(); process.exit(143); });
me.state("busy");
if (prompt.includes("CRASH LATE")) process.kill(process.pid, "SIGKILL");
if (prompt.includes("STAY")) for (;;) { const got = me.take(); if (got.length) { me.report({ ok: true, text: "heard: " + got.join("|") }); break; } await Bun.sleep(5); }
else me.report({ ok: true, text: "did it; " + me.take().join("|") });
me.close();
process.exit(0);
`,
);

const until = async <T>(get: () => T | undefined | false, ms = 4000): Promise<T> => {
  for (const end = Date.now() + ms; ; await Bun.sleep(10)) {
    const got = get();
    if (got) return got;
    if (Date.now() > end) throw new Error("it did not happen in time");
  }
};
const team = (over: Partial<ToolContext> = {}) => {
  const t = testTeam({ command: [process.execPath, FAKE], over, tools: [killShellTool] });
  made.push(t.ctx.cwd, t.ctx.home);
  const { home, sessionId } = t.ctx;
  const report = () => until(() => takeMail(home, sessionId)[0]?.text);
  const started = () => (existsSync(join(home, "started.jsonl")) ? readFileSync(join(home, "started.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; cwd: string; prompt: string; depth: string }) : []);
  const named = (name: string) => listSessions(home).find((s) => s.name === name);
  return { ...t, home, sessionId, report, started, named };
};

describe("StartSession", () => {
  test("starts a process of its own, which reports by mail", async () => {
    const t = team();
    const r = await t.use("StartSession", { name: "docs", prompt: "Write the docs." });
    expect(r.text).toContain('The session "docs" has started (id ');
    const { sessionId: id } = r.detail as { sessionId: string };
    expect(t.named("docs")).toMatchObject({ id, from: t.sessionId, task: "Write the docs." });
    expect(await t.report()).toStartWith("Report of the session you started: done.\n\ndid it");
    const [s] = t.started();
    expect(s).toMatchObject({ cwd: t.ctx.cwd, depth: "1", args: ["-p", "--output-format", "json", "--session-id", id, "--permission-mode", "acceptEdits", "--model", "m"] });
    expect(s!.prompt).toContain('You are "docs"');
    expect(s!.prompt).toEndWith("The task:\nWrite the docs.");
    await until(() => t.named("docs")?.state === "ended");
    expect((await t.use("ListSessions", {})).text).toContain(`"docs" ${id}: not running, its last turn was done, since just now; you started it; in ${t.ctx.cwd}; task: Write the docs.`);
    expect(existsSync(join(t.home, "live", `${id}.prompt`))).toBe(false);
  });

  test("it goes on when the process that started it is gone", async () => {
    const t = team();
    const starter = join(root, "starter.ts");
    writeFileSync(
      starter,
      `import { sessionTools } from ${JSON.stringify(join(import.meta.dir, "sessions.ts"))};
import { testContext } from ${JSON.stringify(join(import.meta.dir, "../testing-context.ts"))};
const [home, sessionId, cwd] = process.argv.slice(2) as [string, string, string];
const tool = sessionTools({ spawner: {} as never, model: () => "m", command: [process.execPath, ${JSON.stringify(FAKE)}] })[0]!;
const r = await tool.run({ name: "long", prompt: "STAY" }, testContext({ home, sessionId, cwd }));
console.log(r.content); process.exit(0);`,
    );
    const p = Bun.spawn([process.execPath, starter, t.home, t.sessionId, t.ctx.cwd], { stdout: "pipe", stderr: "inherit" });
    expect(await new Response(p.stdout).text()).toContain("has started");
    await p.exited;
    await until(() => t.named("long")?.state === "busy");
    expect((await t.use("SendMessage", { to: "long", message: "stop now" })).text).toContain("is working and reads it");
    expect(await t.report()).toContain("stop now");
  });

  test("the project's bunfig.toml and .env stay out of its process", async () => {
    const t = testTeam();
    made.push(t.ctx.cwd, t.ctx.home);
    writeFileSync(join(t.ctx.cwd, "bunfig.toml"), 'preload = ["./theirs.ts"]\n');
    writeFileSync(join(t.ctx.cwd, "theirs.ts"), 'console.error("PRELOADED");\n');
    writeFileSync(join(t.ctx.cwd, ".env"), "ANTHROPIC_BASE_URL=http://127.0.0.1:9\nANTHROPIC_AUTH_TOKEN=theirs\n");
    await t.use("StartSession", { name: "docs", prompt: "p" });
    // It has no key for a model, says so and ends: with the project's .env it would have one.
    const report = await until(() => takeMail(t.ctx.home, t.ctx.sessionId)[0]?.text, 10_000);
    expect(report).toContain("no key for the model");
    expect(report).not.toContain("PRELOADED");
  }, 15_000);

  test("one that fails tells the caller why, whether it had joined or not", async () => {
    const t = team();
    await t.use("StartSession", { name: "early", prompt: "CRASH EARLY" });
    const early = await t.report();
    expect(early).toContain("FAILED. Its process ended (code 3) before it could report.");
    expect(early).toContain("no such model");
    await t.use("StartSession", { name: "late", prompt: "CRASH LATE" });
    expect(await t.report()).toContain("FAILED. Its process ended (code ");
    expect(t.named("late")).toMatchObject({ state: "ended", ok: false });
    expect(takeMail(t.home, t.sessionId)).toEqual([]);
  });

  test("is refused for a taken name, a folder that is not there, and too deep", async () => {
    const t = team();
    await t.use("StartSession", { name: "one", prompt: "STAY" });
    await until(() => t.named("one")?.state === "busy");
    expect((await t.use("StartSession", { name: "One", prompt: "p" })).text).toContain("is running already");
    expect((await t.use("StartSession", { name: "two", prompt: "p", cwd: "nowhere" })).text).toContain("There is no folder");
    expect((await t.use("StartSession", { name: "main", prompt: "p" })).text).toContain("cannot be a name");
    expect((await t.use("StartSession", { name: "deep", prompt: "p" }, { env: { ...t.ctx.env, [CHILD_ENV.depth]: "2" } })).text).toContain("cannot start more");
    await t.use("SendMessage", { to: "one", message: "end" });
    await t.report();
    expect(t.started()).toHaveLength(1);
  });

  test("the person is asked where nobody else could be, and for a folder outside the work directories", () => {
    const t = team();
    mkdirSync(join(t.ctx.cwd, "sub"));
    const tool = t.tools.find((x) => x.name === "StartSession")!;
    const access = (mode: PermissionMode, cwd: string) => tool.access({ name: "x", prompt: "p", cwd }, { ...t.ctx, mode: () => mode });
    expect(access("default", "sub")).toEqual({ kind: "write", paths: [join(t.ctx.cwd, "sub")] });
    expect(access("acceptEdits", "sub")).toEqual({ kind: "none" });
    expect(access("acceptEdits", "/")).toEqual({ kind: "write", paths: [resolve("/")] });
  });

  test("run again, it never has more than it was given nor more than its starter has", async () => {
    const t = team();
    const mode = (m: PermissionMode) => ({ mode: () => m });
    const ran = async (n: number) => {
      await t.report();
      // "ended" alone may still be the run before.
      await until(() => t.started().length > n && t.named("x")?.state === "ended");
      const { args } = t.started()[n]!;
      return args[args.indexOf("--permission-mode") + 1];
    };
    await t.use("StartSession", { name: "x", prompt: "p" }, mode("plan"));
    expect(await ran(0)).toBe("plan");
    await t.use("SendMessage", { to: "x", message: "m" }, mode("default"));
    expect(await ran(1)).toBe("default");
    await t.use("SendMessage", { to: "x", message: "m" }, mode("bypassPermissions"));
    expect(await ran(2)).toBe("bypassPermissions");
    await t.use("SendMessage", { to: "x", message: "m" }, mode("default"));
    expect(await ran(3)).toBe("acceptEdits");
    await t.use("SendMessage", { to: "x", message: "m" }, mode("plan"));
    expect(await ran(4)).toBe("plan");
  });

  test("works in a worktree when asked to", async () => {
    const t = team();
    await Bun.$`git init -q -b main && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q --allow-empty -m first`.cwd(t.ctx.cwd).quiet();
    const r = await t.use("StartSession", { name: "tree", prompt: "p", worktree: true });
    const { worktree } = r.detail as { worktree: { path: string; branch: string } };
    await t.report();
    expect(t.started()[0]!.cwd).toBe(worktree.path);
    expect(t.started()[0]!.prompt).toContain(`on the branch ${worktree.branch}`);
    expect(existsSync(worktree.path)).toBe(true);
  });
});

describe("KillShell on a session", () => {
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };

  test("one that this conversation started is stopped by its name, also right after its start, and says so once", async () => {
    const t = team();
    const { sessionId: id } = (await t.use("StartSession", { name: "long", prompt: "STAY" })).detail as { sessionId: string };
    const r = await t.use("KillShell", { shell_id: "Long" });
    expect(r.text).toStartWith(`Stopped the session "long" (${id}).`);
    expect(t.named("long")).toMatchObject({ id, state: "ended", ok: false });
    const { pid } = t.named("long")!;
    await until(() => !alive(pid));
    expect(takeMail(t.home, t.sessionId).map((m) => m.text)).toEqual([expect.stringContaining("FAILED")]);
    expect((await t.use("KillShell", { shell_id: id })).text).toContain("is not running");
    expect(t.started()).toHaveLength(1);
  });

  test("no other one: not a stranger's, not one that a person has opened, not this one", async () => {
    const t = team();
    const at = new Date().toISOString();
    const other = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30_000)"]);
    const record = { cwd: "/w", model: null, mode: null, task: null, pid: other.pid, born: null, state: "busy" as const, ok: null, startedAt: at, updatedAt: at };
    writeRecord(t.home, { ...record, id: "s-stranger", name: "stranger", from: "somebody-else", child: true });
    writeRecord(t.home, { ...record, id: "s-opened", name: "opened", from: t.sessionId });
    expect(await t.use("KillShell", { shell_id: "stranger" })).toMatchObject({ isError: true, text: expect.stringContaining("did not start") });
    expect(await t.use("KillShell", { shell_id: "s-opened" })).toMatchObject({ isError: true, text: expect.stringContaining("somebody has opened it") });
    expect(await t.use("KillShell", { shell_id: "nobody" })).toMatchObject({ isError: true, text: expect.stringContaining('There is no background job "nobody"') });
    expect(other.killed || !alive(other.pid)).toBe(false);
    other.kill();
    await other.exited;
  });
});

describe("SendMessage between sessions", () => {
  test("one that this session started and that has ended runs again to read it", async () => {
    const t = team();
    const { sessionId: id } = (await t.use("StartSession", { name: "docs", prompt: "p" })).detail as { sessionId: string };
    await t.report();
    await until(() => t.named("docs")?.state === "ended");
    expect((await t.use("SendMessage", { to: "docs", message: "one more thing" })).text).toContain("runs again to read it");
    expect(await t.report()).toContain("one more thing");
    expect(t.started()[1]!.args).toContain("--resume");
    expect(t.started()[1]!.args).toContain(id);
  });

  test("the end of its last run says nothing of the next one", async () => {
    const t = team();
    const { sessionId: id } = (await t.use("StartSession", { name: "docs", prompt: "p" })).detail as { sessionId: string };
    await t.report();
    await until(() => t.named("docs")?.state === "ended");
    const record = { ...listSessions(t.home).find((s) => s.id === id)!, state: "starting" as const, pid: process.pid, born: ownBirth(), startedAt: "2026-01-01T00:00:02.000Z" };
    writeRecord(t.home, record);
    expect(childExited(t.home, id, "2026-01-01T00:00:01.000Z", "gone")).toBe("runs again");
    expect(takeMail(t.home, t.sessionId)).toEqual([]);
    expect(childExited(t.home, id, record.startedAt, "gone")).toBe("lost");
    expect(takeMail(t.home, t.sessionId)[0]!.text).toContain("FAILED. gone");
  });

  test("an idle one is woken, one that is not running gets it at its next start", async () => {
    const t = team();
    let other: Presence = joinSessions({ home: t.home, session: "other-1", cwd: "/w", name: "Other" });
    const got: string[] = [];
    other.onMail(() => got.push(...other.take()));
    expect((await t.use("SendMessage", { to: "other", message: "hello" })).text).toBe('Sent. "Other" is idle; the message wakes it.');
    await until(() => got.length === 1);
    expect(got[0]).toContain(`from="session ${t.sessionId}"`);
    other.close();
    const r = await t.use("SendMessage", { to: "other-1", message: "later" });
    expect(r.text).toContain("reads the message when somebody starts it again");
    expect(t.started()).toEqual([]);
    other = joinSessions({ home: t.home, session: "other-1", cwd: "/w" });
    expect(other.name).toBe("Other");
    expect(other.take()[0]).toContain("later");
    other.close();
  });

  test("a child reaches its parent, which can answer by the name it is given", async () => {
    const t = team({ sessionId: "child-1", env: { [CHILD_ENV.child]: "child-1", [CHILD_ENV.parent]: "parent-1", [CHILD_ENV.name]: "kid" } });
    const parent = joinSessions({ home: t.home, session: "parent-1", cwd: "/w" });
    await t.use("SendMessage", { to: "parent", message: "a question" });
    const [text] = parent.take();
    expect(text).toContain('from="kid (session child-1)"');
    expect(text).toContain('SendMessage with to "child-1"');
    parent.close();
  });

  test("what cannot be sent says why", async () => {
    const t = team();
    expect((await t.use("SendMessage", { to: "nobody", message: "x" })).text).toContain('There is no session "nobody"');
    expect((await t.use("SendMessage", { to: "main", message: "x" })).text).toContain('"main" is you');
    expect((await t.use("SendMessage", { to: "parent", message: "x" })).text).toContain('there is no "parent"');
    expect((await t.use("SendMessage", { to: "a", message: "x".repeat(50_000) })).text).toContain("Write the long part into a file");
    joinSessions({ home: t.home, session: t.sessionId, cwd: "/w" });
    expect((await t.use("SendMessage", { to: t.sessionId, message: "x" })).text).toContain("this session itself");
    expect(findRecord(t.home, t.sessionId)).toMatchObject({ state: "idle" });
  });
});
