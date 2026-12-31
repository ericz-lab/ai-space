import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { programFiles, realTarget } from "./real-path.ts";
import { findSandbox, shellCall } from "./sandbox.ts";

/** Real commands in the machine's own sandbox. What must not be written is a directory of this test, never the person's files. */
const base = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-sandbox-")));
const person = join(base, "me");
const cwd = join(person, "project");
const temp = join(base, "temp");
for (const dir of [cwd, temp]) mkdirSync(dir, { recursive: true });
writeFileSync(join(person, ".zshrc"), "mine\n");
symlinkSync(person, join(cwd, "up"), "dir");
afterAll(() => rmSync(base, { recursive: true, force: true }));

const box = findSandbox({ ...process.env, HOME: person, SPACE_HARNESS_HOME: join(person, "harness") });
const run = (command: string, o: { cwd?: string; writable?: string[]; network?: boolean } = {}) => {
  const at = o.cwd ?? cwd;
  const p = Bun.spawnSync(box.wrap(command, { cwd: at, writable: o.writable ?? [at, temp], network: o.network ?? false }), { cwd: at, env: { ...process.env, HOME: person, TMPDIR: temp, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
};
/** In the person's place, without a sandbox. */
const plain = (command: string, at: string) => {
  const p = Bun.spawnSync(["/bin/sh", "-c", command], { cwd: at, env: { ...process.env, HOME: person, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (p.exitCode) throw new Error(p.stderr.toString());
  return p.stdout.toString().trim();
};

test("a link is followed as the kernel does, also to what is not there", () => {
  symlinkSync(join(base, "nowhere", "x"), join(temp, "dangling"));
  symlinkSync("loop", join(temp, "loop"));
  expect(realTarget(join(temp, "dangling"))).toBe(join(base, "nowhere", "x"));
  expect(realTarget(`${cwd}/up/../x`)).toBe(join(base, "x"));
  expect(realTarget(join(temp, "loop", "a"))).toBe("");
});

test("the way a command takes on Windows changes nothing in it and leaves no trace", () => {
  const start = "cat <<'E'\n", row = `a\\\\b \\ "$HOME" 'it''s' \`x\` %PATH% *\n`;
  // The middle of an emoji is where the first variable is full.
  const text = `${start}${row}${"x".repeat(29_999 - start.length - row.length)}😀你好\n${row.repeat(1000)}`;
  expect(text.charCodeAt(29_999)).toBe("😀".charCodeAt(0));
  const go = (command: string) => {
    const { argv, env } = shellCall(command, true);
    expect(argv.join(" ").length).toBeLessThan(1000);
    const p = Bun.spawnSync(argv, { env: { PATH: process.env.PATH, ...env } });
    return { code: p.exitCode, out: p.stdout.toString() };
  };
  expect(go(`${text}E\nexit 7`)).toEqual({ code: 7, out: text.slice(start.length) });
  expect(go(`# ${"y".repeat(100_000)}\nenv | grep SPACE_SCRIPT; echo "[$?]"`)).toEqual({ code: 0, out: "[1]\n" });
  expect(go("")).toEqual({ code: 0, out: "" });
});

// Where the machine has no sandbox there is nothing to try: commands ask there.
describe.skipIf(box.kind === "none")(`in ${box.kind}`, () => {
  test("a command writes in its directories and nowhere else", () => {
    expect(run("echo a > a && mkdir -p b/c && echo t > $TMPDIR/t && cat a && rm a")).toMatchObject({ code: 0, out: "a" });
    for (const command of ["echo x > ../x", "echo x > up/x", `echo x > ${base}/x`, "echo x >> ~/.zshrc", "touch $HOME/x", "rm ~/.zshrc", "mv ~/.zshrc .", "ln ~/.zshrc hard && echo x >> hard", "chmod 777 ~/.zshrc", "ln -s ~ l; echo x > l/x", "cd ..; echo x > x", "bash -c 'echo x > ../x'"]) expect({ command, failed: run(command).code !== 0 }).toEqual({ command, failed: true });
    expect([existsSync(join(person, "x")), existsSync(join(base, "x")), readFileSync(join(person, ".zshrc"), "utf8")]).toEqual([false, false, "mine\n"]);
    expect(run("cat ~/.zshrc; echo gone > /dev/null").out).toBe("mine");
  });

  test("/tmp takes new files, and what was there before is kept", () => {
    const before = realpathSync.native(mkdtempSync("/tmp/harness-before-")), name = `/tmp/harness-new-${process.pid}`;
    try {
      const later = findSandbox({ ...process.env, HOME: person });
      // A very full /tmp takes nothing new: each thing in it would be a mount or a rule for every command.
      const open = readdirSync("/tmp").length <= (box.kind === "seatbelt" ? 500 : 200);
      const go = (command: string) => Bun.spawnSync(later.wrap(command, { cwd, writable: [cwd], network: false }), { cwd }).exitCode;
      expect([go(`echo x > ${name}`), go(`cat ${name} && echo y >> ${name}`), go(`echo x > ${before}/x`), go(`rmdir ${before}`), go(`mv ${before} ${name}-moved`)].map((code) => code === 0)).toEqual([open, open, false, false, false]);
    } finally {
      for (const path of [before, name]) rmSync(path, { recursive: true, force: true });
    }
  });

  test("a very full /tmp costs neither the sandbox nor its speed", () => {
    const dir = realpathSync.native("/tmp"), before = realpathSync.native(mkdtempSync("/tmp/harness-full-")), name = `/tmp/harness-more-${process.pid}`;
    const go = (others: number) => {
      const taken = [before, ...Array.from({ length: others }, (_, i) => join(dir, `harness-leftover-${i}`))];
      const now = findSandbox({ ...process.env, HOME: person }, [], { dir, taken });
      expect(now.kind).toBe(box.kind);
      const argv = (command: string) => now.wrap(command, { cwd, writable: [cwd, temp], network: false });
      expect(argv("true").join("\n").split("harness-leftover-").length).toBeLessThan(500);
      return [`echo x > ${temp}/y`, `echo x > ${name}`, `echo x > ${before}/x`].map((command) => Bun.spawnSync(argv(command), { cwd }).exitCode === 0);
    };
    try {
      expect(go(10)).toEqual([true, true, false]);
      // What the test's names are not on the disk for, bubblewrap does not mount.
      expect(go(3000)).toEqual([true, box.kind === "bubblewrap", false]);
    } finally {
      for (const path of [before, name]) rmSync(path, { recursive: true, force: true });
    }
  });

  test("its shell gets quotes, here-documents and an exit code through", () => {
    expect(run("cat <<'E'\n\"a\" $b\nE\nexit 7")).toEqual({ code: 7, out: '"a" $b', err: "" });
  });

  test("git commits, but its hooks and config are kept", () => {
    expect(run("git init -q && echo 1 > f && git add f && git commit -qm one && git log --format=%s").out).toBe("one");
    const config = readFileSync(join(cwd, ".git", "config"), "utf8");
    for (const command of ["echo x > .git/hooks/pre-commit", "git config core.fsmonitor ./x", "echo x >> .git/config", "mv .git g", "rm -rf .git/hooks", "mv .git/hooks h", "ln -sf /x .git/config"]) expect({ command, failed: run(command).code !== 0 }).toEqual({ command, failed: true });
    expect(readFileSync(join(cwd, ".git", "config"), "utf8")).toBe(config);
    expect(existsSync(join(cwd, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(run("git commit -q --allow-empty -m two && git checkout -qb other && git log --format=%s").out).toBe("two\none");
    mkdirSync(join(cwd, "sub"), { recursive: true });
    expect(run("echo 2 > g && git add g && git commit -qm three && git log --format=%s -1", { cwd: join(cwd, "sub") }).out).toBe("three");
  });

  test("in a worktree git commits too, and a .git file that lies opens nothing", () => {
    const main = join(base, "main"), tree = join(base, "tree");
    mkdirSync(main);
    plain("git init -q && git commit -q --allow-empty -m one && git worktree add -q ../tree -b tree", main);
    expect(run("echo 1 > f && git add f && git commit -qm two && git log --format=%s", { cwd: tree }).out).toBe("two\none");
    for (const command of [`echo x > ${main}/x`, `echo x > ${main}/.git/hooks/post-commit`, `echo x > ${main}/.git/worktrees/tree/commondir`, "echo x > .git"]) expect({ command, failed: run(command, { cwd: tree }).code !== 0 }).toEqual({ command, failed: true });
    const liar = join(base, "liar");
    mkdirSync(liar);
    writeFileSync(join(liar, ".git"), `gitdir: ${main}/.git/worktrees/tree\n`);
    expect(run(`echo x > ${main}/.git/x`, { cwd: liar }).code).not.toBe(0);
    writeFileSync(join(liar, ".git"), `gitdir: ${person}/a/b\n`);
    expect(run("echo x > ~/x", { cwd: liar }).code).not.toBe(0);
  });

  test("files that give agents their rights are kept", () => {
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    for (const file of [".mcp.json", ".claude/settings.json"]) writeFileSync(join(cwd, file), "{}");
    for (const command of ["echo x > .mcp.json", "echo x > .claude/settings.json", "mv .claude c", "rm .mcp.json"]) expect({ command, failed: run(command).code !== 0 }).toEqual({ command, failed: true });
    mkdirSync(join(cwd, ".claude", "hooks"));
    writeFileSync(join(cwd, "check.sh"), "exit 0\n");
    const kept = findSandbox({ ...process.env, HOME: person }, programFiles(["bash check.sh", "cd tools && ./later.sh"], cwd, person));
    for (const command of ["echo x > .claude/hooks/new.sh", ...(box.kind === "seatbelt" ? ["mkdir -p tools && echo x > tools/later.sh"] : []), "echo x > check.sh", "rm check.sh", "mv check.sh c"]) expect({ command, failed: Bun.spawnSync(kept.wrap(command, { cwd, writable: [cwd], network: false }), { cwd, stderr: "ignore" }).exitCode !== 0 }).toEqual({ command, failed: true });
    expect(run("echo x > check.sh").code).toBe(0);
    expect(run("echo x > ~/.zshrc; echo y > ~/ok; cat ~/.zshrc ~/ok", { writable: [person] }).out).toBe("mine\ny");
  });

  test("without the network only this machine is reached", () => {
    // An address that never answers: the sandbox refuses at once, a network would let the call wait.
    const program = `const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("own") }); const t = (u) => fetch(u, { signal: AbortSignal.timeout(3000) }).then((r) => r.text(), (e) => (e.name === "TimeoutError" ? "tried" : "no")); console.log(await t(s.url), await t("http://192.0.2.1/")); s.stop(true);`;
    writeFileSync(join(cwd, "net.ts"), program);
    expect(run(`"${process.execPath}" net.ts`).out).toBe("own no");
  });

  test("a server one command started is reached by the next, and none outside", async () => {
    writeFileSync(join(cwd, "server.ts"), 'const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("mine") }); await Bun.write("port", String(s.port));');
    const options = { cwd, writable: [cwd, temp], network: false };
    const server = Bun.spawn(box.wrap(`"${process.execPath}" server.ts`, options), { cwd, detached: true, stdout: "ignore", stderr: "ignore" });
    const outside = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("outside") });
    try {
      for (let i = 0; i < 200 && !existsSync(join(cwd, "port")); i++) await Bun.sleep(10);
      const get = async (port: string | number) => new Response(Bun.spawn(box.wrap(`"${process.execPath}" -e 'console.log(await fetch("http://127.0.0.1:${port}").then((r) => r.text(), () => "no"))'`, options), { cwd, stdout: "pipe", stderr: "ignore" }).stdout).text();
      expect((await get(readFileSync(join(cwd, "port"), "utf8"))).trim()).toBe("mine");
      if (box.kind === "bubblewrap") expect((await get(outside.port!)).trim()).toBe("no");
    } finally {
      process.kill(-server.pid, "SIGKILL");
      void outside.stop(true);
    }
  });

  test("common programs start: bun test, python, node", () => {
    writeFileSync(join(cwd, "a.test.ts"), 'import { expect, test } from "bun:test"; test("a", () => expect(1).toBe(1));');
    const bun = run(`"${process.execPath}" test ./a.test.ts`);
    expect(bun.err).toContain("1 pass");
    for (const [name, command] of [["python3", 'python3 -c "import tempfile; print(len(tempfile.mkdtemp()) > 0)"'], ["node", 'node -e "console.log(\'True\')"']] as const) if (Bun.which(name)) expect(run(command).out).toBe("True");
  });

  test("a program outside is not reached: no signal, no job of the system", () => {
    const outside = Bun.spawn(["sleep", "20"]);
    expect(run(`kill ${outside.pid}`).code).not.toBe(0);
    if (box.kind === "seatbelt") {
      expect(run(`launchctl submit -l harness.sandbox.test -- /usr/bin/touch ${base}/x`).code).not.toBe(0);
      expect(run(`osascript -e 'do shell script "touch ${base}/x"'`).code).not.toBe(0);
      expect(run("defaults write harness.sandbox.test a b").code).not.toBe(0);
    }
    expect([outside.exitCode, outside.signalCode]).toEqual([null, null]);
    outside.kill();
    expect(existsSync(join(base, "x"))).toBe(false);
  });

  test.skipIf(process.platform !== "linux")("others' files that come and go in /tmp stop neither the start nor a command", async () => {
    const churn = Bun.spawn(["/bin/sh", "-c", "while :; do for i in 1 2 3 4 5 6 7 8; do mkdir /tmp/harness-churn-$i && rmdir /tmp/harness-churn-$i; done; done"], { stderr: "ignore" });
    try {
      for (let i = 0; i < 25; i++) {
        const now = findSandbox({ ...process.env, HOME: person });
        expect(now.kind).toBe("bubblewrap");
        expect(Bun.spawnSync(now.wrap("exit 0", { cwd, writable: [cwd], network: false }), { cwd }).exitCode).toBe(0);
      }
    } finally {
      churn.kill();
      await churn.exited;
      for (let i = 1; i <= 8; i++) rmSync(`/tmp/harness-churn-${i}`, { recursive: true, force: true });
    }
  }, 20_000);

  test.skipIf(process.platform !== "linux")("no socket of a program outside is reached, with the network neither", () => {
    const dir = mkdtempSync("/tmp/harness-socket-"), socket = join(dir, "s");
    const server = Bun.listen({ unix: socket, socket: { data() {} } });
    const box = findSandbox({ ...process.env, HOME: person, SPACE_HARNESS_HOME: join(person, "harness") });
    const program = `for (const unix of ${JSON.stringify([socket, "/run/docker.sock", "/run/systemd/private", `/run/user/${process.getuid!()}/bus`])}) await Bun.connect({ unix, socket: { data() {} } }).then(() => console.log("reached", unix), () => {});`;
    writeFileSync(join(cwd, "sockets.ts"), program);
    try {
      for (const network of [false, true]) {
        const p = Bun.spawnSync(box.wrap(`"${process.execPath}" sockets.ts; echo end`, { cwd, writable: [cwd], network }), { cwd });
        expect(p.stdout.toString().trim()).toBe("end");
      }
    } finally {
      server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
