import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventually, removeTemp, WINDOWS } from "../../testing.ts";
import { createJobs } from "../jobs.ts";
import { call, testContext } from "../testing-context.ts";
import type { ToolContext } from "../types.ts";
import { bashOutputTool, bashTool, commandEnv, endCommands, freshTemp, killShellTool, startedBeside, stopCommands } from "./bash.ts";
import { readTool } from "./read.ts";

const made: { root: string; home: string }[] = [];
const fresh = (over: Partial<ToolContext> = {}) => {
  const ctx = testContext(over);
  made.push(ctx);
  return ctx;
};
afterAll(async () => {
  stopCommands();
  for (const { root, home } of made) await Promise.all([removeTemp(root), removeTemp(home)]);
});
/** Git Bash numbers its processes itself; this prints the system's number of one (`$!`, `$$`). */
const pidOf = (name: string) => (WINDOWS ? `cat /proc/${name}/winpid` : `echo ${name}`);
const PWD = WINDOWS ? "pwd -W" : "pwd";
const shown = (path: string) => (WINDOWS ? path.replaceAll("\\", "/") : path);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("Bash", () => {
  test("output in order, exit codes, and answers that are no failures", async () => {
    const ctx = fresh();
    const run = (command: string) => call(bashTool, { command }, ctx);
    expect(await run("echo a; echo b >&2; echo c")).toMatchObject({ text: "a\nb\nc", detail: { exitCode: 0 } });
    expect(await run("true")).toMatchObject({ text: "(no output)" });
    expect(await run("echo bad; exit 3")).toMatchObject({ isError: true, text: "bad\n\nExit code 3" });
    expect((await run("echo x | grep y")).isError).toBeUndefined();
    expect((await run("echo x | grep y")).text).toBe("Exit code 1");
    const broken = (await run("echo a\nif then")).text;
    expect(broken).toContain("syntax error");
    expect(broken).not.toContain("trap");
    expect((await run("cat <<'EOF'\nit's\nEOF")).text).toBe("it's");
  });

  test("a command runs as it was written, however long it is", async () => {
    const ctx = fresh();
    const run = async (command: string) => (await call(bashTool, { command }, ctx)).text;
    expect(await run("printf '%s\\n' 'a\\\\b' \"c\\\\\\\\d\" 'e\"f' \"g'h\" '\\\\'")).toBe("a\\\\b\nc\\\\d\ne\"f\ng'h\n\\\\");
    expect(await run(`# ${"x".repeat(10_000)}\necho DONE`)).toBe("DONE");
    const row = `{"re": "\\\\d+\\\\.", 'it''s': "$HOME \\\\\\\\ \`x\`"} 你好\n`, body = row.repeat(1000);
    expect(await run(`cat > f.txt <<'EOF'\n${body}EOF\necho written`)).toBe("written");
    expect(readFileSync(join(ctx.root, "f.txt"), "utf8") === body).toBe(true);
  });

  test("the working directory stays, inside the conversation's directories", async () => {
    const ctx = fresh();
    mkdirSync(join(ctx.root, "a dir"));
    const run = async (command: string) => (await call(bashTool, { command }, ctx)).text;
    expect(await run("cd 'a dir' && X=1")).toBe(`The working directory is now ${join(ctx.root, "a dir")}.`);
    expect(await run(`${PWD}; echo "[$X]"`)).toBe(`${shown(join(ctx.root, "a dir"))}\n[]`);
    await run("echo hi > f.txt");
    expect((await call(readTool, { file_path: "f.txt" }, ctx)).text).toBe("1\thi");
    const outside = await run("cd / && pwd");
    expect(outside).toStartWith(`/\n\nThe working directory is ${join(ctx.root, "a dir")} again: ${WINDOWS ? "" : "/ is "}`);
    expect(outside).toEndWith(" is outside the directories of this conversation.");
    expect(await run("cd ..; exit 0")).toContain(`now ${ctx.root}.`);
    // Another agent has a shell of its own.
    await run("cd 'a dir'");
    // Permissions judge a command where it will run.
    expect(bashTool.access({ command: "cat ../x" }, ctx)).toEqual({ kind: "command", command: "cat ../x", cwd: join(ctx.root, "a dir") });
    expect(["cd x", "ls", "rm x"].map((command) => bashTool.parallel!({ command }))).toEqual([false, true, false]);
    expect((await call(bashTool, { command: PWD }, { ...ctx, files: fresh().files })).text).toBe(shown(ctx.root));
  });

  test("a command that removes the directory the shell was in keeps its result", async () => {
    const ctx = fresh();
    mkdirSync(join(ctx.root, "build"));
    await call(bashTool, { command: "cd build" }, ctx);
    const got = await call(bashTool, { command: "cd .. && rm -rf build; echo out" }, ctx);
    expect(got.isError).toBeUndefined();
    expect(got.text).toEndWith(`out\n\nThe working directory is now ${ctx.root}.`);
    expect((await call(bashTool, { command: PWD }, ctx)).text).toBe(shown(ctx.root));
  });

  test("the model's keys are not in the environment", async () => {
    const env = { PATH: process.env.PATH, ANTHROPIC_AUTH_TOKEN: "sk-secret", ANTHROPIC_API_KEY: "sk-2", ANTHROPIC_BASE_URL: "http://x", SPACE_HARNESS_CONTEXT: "1", SPACE_GATEWAY_DS_KEY: "k", COPY: "sk-secret", SPACE_RUN_TOKEN: "run", MINE: "yes" };
    expect(Object.keys(commandEnv(env, "/t")).filter((k) => k in env).sort()).toEqual(["MINE", "PATH", "SPACE_RUN_TOKEN"]);
    const got = await call(bashTool, { command: "env" }, fresh({ env }));
    expect(got.text).not.toContain("sk-");
    expect(got.text).toContain("MINE=yes");
  });

  test("a closed /tmp is not needed", () => {
    const { root } = fresh();
    expect(freshTemp([join(root, "missing"), root])).toStartWith(join(root, "space-sh-"));
    expect(() => freshTemp([join(root, "missing")])).toThrow("ENOENT");
  });

  test("nothing waits for a person at a terminal", async () => {
    const ctx = fresh();
    expect((await call(bashTool, { command: 'read -r x; echo "got [$x]"; cat; (exec </dev/tty) 2>/dev/null || echo none' }, ctx)).text).toBe("got []\nnone");
  });

  test("a timeout ends the whole group", async () => {
    const ctx = fresh(), started = Date.now();
    const got = await call(bashTool, { command: `echo start; sleep 30 & ${pidOf("$!")}; wait`, timeout: 1 }, ctx);
    expect(got.isError).toBe(true);
    expect(got.text).toMatch(/^start\n\d+\n\nThe command was stopped after 1 s, its timeout/);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(alive(Number(got.text.split("\n")[1]))).toBe(false);
  });

  // Windows has no gentle end, so there all of it ends.
  test.skipIf(WINDOWS)("a timeout leaves the server that was started before, and ends the rest", async () => {
    // Each its own way to start one, and what is in the foreground then; the last does not listen.
    const ways: [string, string][] = [
      ["sleep 30 >/dev/null & echo $!", "sleep 31"],
      ["(sleep 30 >/dev/null & echo $!)", "sleep 31 | cat"],
      ["cd /; (sleep 30; true) & echo $!; cd - >/dev/null", "while :; do sleep 0.05; done"],
      ["sleep 30 & echo $!", "(trap '' TERM; while :; do sleep 0.05; done)"],
    ];
    await Promise.all(ways.map(async ([server, then]) => {
      const ctx = fresh();
      const got = await call(bashTool, { command: `${server}; sh -c 'echo $$; exec "$@"' - bash -c ${JSON.stringify(then).replaceAll("$", "\\$")}`, timeout: 900 }, ctx);
      const [kept, ended] = got.text.split("\n").map(Number);
      expect(got.isError).toBe(true);
      expect(got.text).toContain("The command was stopped after 0.9 s, its timeout.");
      expect(got.text).toContain("Something the command started is still running.");
      expect({ server, kept: alive(kept!), ended: alive(ended!) }).toEqual({ server, kept: true, ended: false });
      const id = /shell_id "(\d+)"/.exec(got.text)![1]!;
      expect((await call(killShellTool, { shell_id: id }, ctx)).text).toStartWith("Stopped");
      expect(await eventually(() => !alive(kept!))).toBe(true);
    }));
  });

  test.skipIf(WINDOWS)("a timeout ends all when the shell cannot say what it started", async () => {
    await Promise.all(["trap 'echo mine' EXIT; sleep 31", "exec sleep 31", "trap '' TERM; while :; do sleep 0.05; done"].map(async (then) => {
      const got = await call(bashTool, { command: `sleep 30 & echo $!; ${then}`, timeout: 700 }, fresh());
      expect(got.text).not.toContain("still running");
      expect(await eventually(() => !alive(Number(got.text.split("\n")[0])))).toBe(true);
    }));
  });

  test("what a shell says of its jobs is read", () => {
    const pipe = "[1]+  6120 Running                 sleep 31\n      6121                       | sleep 33 &\n[2]   6122 Running                 sleep 32\n      6123                       | sleep 34\n";
    expect(startedBeside(`sleep\n${pipe}`)).toEqual([6120, 6121]);
    expect(startedBeside(`wait\n${pipe}`)).toEqual([]);
    expect(startedBeside("curl\n[1]-  61 Running                 bun x.ts &  (wd: ~/a b)\n[2]+  62 Running                 sh -c 'a &'\n")).toEqual([61]);
    expect(startedBeside("")).toEqual([]);
  });

  // Not on Windows, whose runner now and then stalls for longer than the time there is.
  test.skipIf(WINDOWS)("a command that ended in time is not timed out while its last output is read", async () => {
    // What it leaves behind writes on, so its output is read for up to a second more, past the deadline.
    const got = await call(bashTool, { command: "(while :; do echo tick; sleep 0.02; done) & sleep 0.3; echo boom; exit 7", timeout: 1100 }, fresh());
    expect(got.text).toContain("\n\nExit code 7\nSomething the command started is still running.");
    expect(got.detail).toMatchObject({ exitCode: 7 });
  });

  test("a stop ends a command that does not listen, within a second", async () => {
    const stop = new AbortController(), ctx = fresh({ signal: stop.signal });
    const running = call(bashTool, { command: "trap '' TERM; echo on; while :; do sleep 0.05; done" }, ctx);
    await Bun.sleep(150);
    const at = Date.now();
    stop.abort();
    const got = await running;
    expect(Date.now() - at).toBeLessThan(1000);
    expect(got).toMatchObject({ isError: true, detail: { interrupted: true }, text: "on\n\nThe command was stopped before it ended." });
  });

  // On Windows a job holds everything, whatever session it is in.
  test.skipIf(WINDOWS)("a stop also ends what the command started in a session of its own", async () => {
    const stop = new AbortController(), ctx = fresh({ signal: stop.signal }), said = join(ctx.root, "pid");
    writeFileSync(join(ctx.root, "browser.ts"), `const p = Bun.spawn(["sleep", "30"], { detached: true }); require("node:fs").writeFileSync("pid", \`\${p.pid}\\n\`); await p.exited;`);
    const running = call(bashTool, { command: `"${process.execPath}" browser.ts; true` }, ctx);
    expect(await eventually(() => existsSync(said) && readFileSync(said, "utf8").endsWith("\n"))).toBe(true);
    const pid = Number(readFileSync(said, "utf8"));
    expect(alive(pid)).toBe(true);
    stop.abort();
    await running;
    try {
      expect(await eventually(() => !alive(pid), 2000)).toBe(true);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  test("long output is cut, and the whole of it can be read", async () => {
    const ctx = fresh();
    const got = await call(bashTool, { command: "for i in $(seq 1 20000); do echo \"row $i\"; done" }, ctx);
    expect(got.text.length).toBeLessThan(31_000);
    expect(got.text).toStartWith("row 1\nrow 2\n");
    expect(got.text).toEndWith("row 20000");
    const path = /whole output is in (\S+):/.exec(got.text)![1]!;
    expect((await call(readTool, { file_path: path, offset: 12345, limit: 1 }, ctx)).text).toStartWith("12345\trow 12345");
  });

  test("where no output file can be written, a command still runs and its output is shown", async () => {
    const report = Promise.withResolvers<string>();
    const jobs = createJobs({ onReport: (_, r) => report.resolve(r) }), ctx = fresh({ jobs });
    writeFileSync(join(ctx.home, "outputs"), "");
    expect((await call(bashTool, { command: "true" }, ctx)).text).toBe("(no output)");
    const got = await call(bashTool, { command: "echo hello" }, ctx);
    expect(got.isError).toBeUndefined();
    expect(got.text).toStartWith("hello\n\nThe output could not be kept in a file (");
    // All of it is read, or the command would wait for good at a full pipe.
    const long = await call(bashTool, { command: "head -c 3000000 /dev/zero | tr '\\0' a; echo; echo '3 tests FAILED'; exit 1", timeout: 20_000 }, ctx);
    expect(long.detail).toMatchObject({ exitCode: 1 });
    expect(long.text).toContain("\n3 tests FAILED\n\nExit code 1\nThe output could not be kept in a file (");
    const started = await call(bashTool, { command: "echo bg", run_in_background: true }, ctx);
    expect(started.text).not.toContain(join(ctx.home, "outputs"));
    expect(await report.promise).toMatch(/Its output:\nbg\nThe output could not be kept/);
    expect((await call(bashOutputTool, { bash_id: jobs.list()[0]!.id }, ctx)).text).toMatch(/\n\nbg\n\nThe output could not be kept/);
  });

  test("KillShell stops what a command left running", async () => {
    const ctx = fresh();
    const got = await call(bashTool, { command: `sleep 30 >/dev/null & ${pidOf("$!")}` }, ctx);
    const pid = Number(/^\d+$/m.exec(got.text)![0]), id = /shell_id "(\d+)"/.exec(got.text)![1]!;
    expect((await call(killShellTool, { shell_id: id }, ctx)).text).toStartWith("Stopped");
    await Bun.sleep(100);
    expect(alive(pid)).toBe(false);
    expect((await call(killShellTool, { shell_id: `${process.pid}` }, ctx)).isError).toBe(true);
  });

  test("a server started with & lives on, writes on, and ends with the conversation", async () => {
    const ctx = fresh(), started = Date.now();
    const got = await call(bashTool, { command: `(while :; do echo tick; sleep 0.05; done) & ${pidOf("$!")}` }, ctx);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(got.text).toContain("is still running");
    expect(got.text).toContain("It ends when this conversation is closed");
    const pid = Number(/^\d+$/m.exec(got.text)![0]), path = /goes to (\S+)\. KillShell/.exec(got.text)![1]!;
    const size = Bun.file(path).size;
    await Bun.sleep(200);
    expect(alive(pid)).toBe(true);
    expect(Bun.file(path).size).toBeGreaterThan(size);
    stopCommands();
    await Bun.sleep(150);
    expect(alive(pid)).toBe(false);
  });

  test("what does not listen ends with the conversation too", async () => {
    const got = await call(bashTool, { command: `(trap '' TERM; echo on; while :; do sleep 0.05; done) & ${pidOf("$!")}; sleep 0.2` }, fresh());
    const pid = Number(/^\d+$/m.exec(got.text)![0]);
    expect(alive(pid)).toBe(true);
    await endCommands();
    expect(await eventually(() => !alive(pid), 2000)).toBe(true);
  });
});

describe.skipIf(WINDOWS)("the sandbox", () => {
  const boxed = (over: Partial<ToolContext> = {}) => {
    const seen: { command: string; opts: { cwd: string; writable: string[]; network: boolean } }[] = [];
    const ctx = fresh({ ...over, sandbox: { kind: "seatbelt", wrap: (command, opts) => (seen.push({ command, opts }), ["bash", "-c", command]) } });
    return { ctx, seen };
  };

  test("gets the directories a command may write to, and is left out where it should be", async () => {
    const { ctx, seen } = boxed();
    const temp = (await call(bashTool, { command: "echo $TMPDIR" }, ctx)).text;
    expect(existsSync(temp)).toBe(true);
    expect(seen[0]!.opts).toEqual({ cwd: ctx.root, writable: [ctx.root, realpathSync(temp)], network: true });
    await call(bashTool, { command: "true", outside_sandbox: true }, ctx);
    ctx.setMode("bypassPermissions");
    await call(bashTool, { command: "true" }, ctx);
    expect(seen.length).toBe(1);
    ctx.setMode("plan");
    await call(bashTool, { command: "true" }, ctx);
    expect(seen[1]!.opts.network).toBe(false);
    expect(bashTool.access({ command: "x", outside_sandbox: true }, ctx)).toEqual({ kind: "command", command: "x", cwd: ctx.root, outside: true });
    expect(bashTool.access({ command: "x" }, ctx)).toEqual({ kind: "command", command: "x", cwd: ctx.root });
  });

  test("a plain call of the Space runs outside, by the text permissions judged", async () => {
    const { ctx, seen } = boxed({ env: { PATH: "/usr/bin:/bin" } });
    await call(bashTool, { command: "space app list | head -1" }, ctx);
    expect(seen.length).toBe(0);
    // Beside another program, or in one, it stays inside.
    await call(bashTool, { command: "space app list; ls" }, ctx);
    await call(bashTool, { command: "bash -c 'space app list'" }, ctx);
    expect(seen.length).toBe(2);
    expect(bashTool.access({ command: "space app list" }, ctx)).toEqual({ kind: "command", command: "space app list", cwd: ctx.root });
    expect(bashTool.access({ command: " space logs x & ", run_in_background: true }, ctx)).toMatchObject({ command: "space logs x " });
  });

  test("closed keys and the closed Server are explained", async () => {
    const { ctx } = boxed();
    const says = async (text: string) => (await call(bashTool, { command: `echo "${text}"; exit 1` }, ctx)).text;
    expect(await says("git@github.com: Permission denied (publickey).")).toContain("only through ssh-agent");
    expect(await says("To get started, run: gh auth login")).toContain("gh is not signed in there");
    expect(await says("curl: (7) Couldn't connect to server")).toContain("Call `space ...` as a command of its own");
    expect(await says("cat: /x: Operation not permitted")).toContain("files with keys or tokens");
    expect(await says("a test failed")).not.toContain("sandbox");
  });

  test("a port of this machine where nothing listens is not blamed on the sandbox", async () => {
    const { ctx } = boxed({ env: { PATH: process.env.PATH, SPACE_PORT: "8700" } });
    ctx.setMode("acceptEdits");
    const says = async (text: string, on: ToolContext = ctx) => (await call(bashTool, { command: `cat <<'E'\n${text}\nE\nexit 1` }, on)).text.slice(text.length);
    for (const text of [
      "Error: connect ECONNREFUSED 127.0.0.1:5432",
      "Error: connect ECONNREFUSED ::1:5432",
      "curl: (7) Failed to connect to localhost port 5432 after 0 ms: Couldn't connect to server",
      'connection to server at "localhost" (127.0.0.1), port 5432 failed: Connection refused',
      'TypeError: ECONNREFUSED: Unable to connect. Is the computer able to access the url?\n  path: "http://127.0.0.1:5432/",',
    ]) {
      const said = await says(text);
      expect(said).toContain("Nothing listens on port 5432 of this machine");
      expect(said).not.toContain("outside_sandbox");
    }
    for (const text of ["connect ECONNREFUSED 1.1.1.1:443", "connect ECONNREFUSED 127.0.0.1:8700"]) expect(await says(text)).toContain("outside_sandbox");
    // In bubblewrap a command has a loopback of its own: what listens outside is not there.
    const linux: ToolContext = { ...ctx, sandbox: { ...ctx.sandbox, kind: "bubblewrap" } };
    expect(await says("connect ECONNREFUSED 127.0.0.1:5432", linux)).toContain("outside_sandbox");
  });

  test("a refusal is explained, and only in the sandbox", async () => {
    const command = "echo 'touch: /etc/x: Operation not permitted'; exit 1";
    const { ctx } = boxed();
    const got = await call(bashTool, { command }, ctx);
    expect(got.text).toContain(`most likely the sandbox: commands can write only in ${ctx.root} and $TMPDIR`);
    expect(got.text).toContain("outside_sandbox");
    expect((await call(bashTool, { command }, fresh())).text).not.toContain("sandbox");
  });
});

describe("background", () => {
  test("reports when it ends, and shows what is new", async () => {
    const reports: string[] = [];
    const jobs = createJobs({ onReport: (_, r) => void reports.push(r) }), ctx = fresh({ jobs });
    const got = await call(bashTool, { command: "echo one; sleep 0.3; echo two; exit 4 &", description: "Count", run_in_background: true }, ctx);
    const id = /as (bash_\w+)\./.exec(got.text)![1]!;
    expect(jobs.list()).toMatchObject([{ id, kind: "bash", description: "Count", status: "running" }]);
    expect(got.text).toContain("It ends when this conversation is closed");
    await Bun.sleep(120);
    expect((await call(bashOutputTool, { bash_id: id }, ctx)).text).toMatch(/still running .*\n\none$/s);
    const rest = await call(bashOutputTool, { bash_id: id, wait: 5 }, ctx);
    expect(rest.text).toContain("ended with exit code 4");
    expect(rest.text).toEndWith("\n\ntwo");
    expect(reports).toEqual([expect.stringMatching(/^Background command bash_\w+ \(Count\) ended with exit code 4 after [\d.]+ s\.\nIts output:\none\ntwo$/)]);
  });

  test("is stopped by KillShell, and an unknown id names the known ones", async () => {
    const reports: string[] = [];
    const jobs = createJobs({ onReport: (_, r) => void reports.push(r) }), ctx = fresh({ jobs });
    const got = await call(bashTool, { command: `${pidOf("$$")}; sleep 30`, run_in_background: true }, ctx);
    const id = /as (bash_\w+)\./.exec(got.text)![1]!;
    // Not read too early: nothing said yet is the number 0, and that one always runs.
    expect(await eventually(() => /^\d+\s/.test(jobs.output(id) ?? ""))).toBe(true);
    const pid = Number(jobs.output(id));
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(true);
    expect((await call(killShellTool, { shell_id: "bash_1" }, ctx)).text).toContain(`${id} (${pidOf("$$")}; sleep 30, running)`);
    expect((await call(killShellTool, { bash_id: id }, ctx)).text).toContain("Stopped");
    await jobs.stopAll();
    expect(await eventually(() => !alive(pid), 2000)).toBe(true);
    expect(reports).toEqual([]);
    expect((await call(killShellTool, { shell_id: id }, ctx)).text).toContain("had ended already: stopped");
  });

  test("what a background command left running is told of, and stopped by the job's id", async () => {
    const report = Promise.withResolvers<string>();
    const jobs = createJobs({ onReport: (_, r) => report.resolve(r) }), ctx = fresh({ jobs });
    const got = await call(bashTool, { command: `sleep 30 >/dev/null & ${pidOf("$!")}`, run_in_background: true }, ctx);
    const id = /as (bash_\w+)\./.exec(got.text)![1]!, said = await report.promise;
    const pid = Number(/^\d+$/m.exec(said)![0]);
    expect(said).toContain("ended with exit code 0");
    expect(said).toMatch(/Something the command started is still running\..* KillShell with shell_id "\d+" stops it/);
    expect(alive(pid)).toBe(true);
    expect((await call(killShellTool, { shell_id: id }, ctx)).text).toStartWith(`Stopped what ${id}`);
    expect(await eventually(() => !alive(pid))).toBe(true);
    expect((await call(killShellTool, { shell_id: id }, ctx)).text).toContain("had ended already: completed");
  });
});
