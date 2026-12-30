import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp, WINDOWS } from "../src/space/testing.ts";
import { deploy } from "./deploy.ts";

// The git-push deploy end to end: real git, temporary bare repositories with deploy/post-receive as
// their hook, and a fake service in place of the Server: each commit carries a deploy/install.sh
// that (re)starts a tiny Bun server answering /healthz with the .deploy the hook wrote, the way the
// Server does (src/space/version.ts). A commit's `mode` file decides how its install behaves:
// good, broken (the installer fails) or stale (the installer "succeeds" but nothing restarts, so
// the process before keeps answering).

const REPO = join(import.meta.dir, "..");
// Each test starts a few Bun processes and git pushes; well under 5 s here, with room for a slow runner.
const SLOW = 30_000;
const HOOK = join(REPO, "deploy", "post-receive");

let root = "";
const pidFiles: string[] = [];
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ai-space-deploy-")); });
afterEach(async () => {
  for (const f of pidFiles.splice(0)) {
    const pid = Number(await readFile(f, "utf8").catch(() => ""));
    if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
  }
  await removeTemp(root);
});

/** Git's own variables and a fixed identity: the tests may run inside a hook (pre-push). */
function gitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|QUARANTINE_PATH)$/.test(k)) delete env[k];
  return env;
}

/**
 * A command's exit code and output. Bounded: a push whose hook never ends (or whose pipes a child
 * keeps open) fails at once with everything it printed so far, instead of a bare test timeout.
 */
async function sh(cwd: string, cmd: string[], env = gitEnv(), limitMs = 15_000): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let out = "";
  const drain = async (s: ReadableStream<Uint8Array>) => {
    const reader = s.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      out += dec.decode(value, { stream: true });
    }
  };
  const all = Promise.all([drain(p.stdout), drain(p.stderr), p.exited]).then(() => "done" as const);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((r) => { timer = setTimeout(() => r("late"), limitMs); });
  const state = await Promise.race([all, late]);
  clearTimeout(timer);
  if (state === "late") {
    p.kill("SIGKILL");
    throw new Error(`${cmd.join(" ")} did not finish within ${limitMs / 1000}s (exit ${p.exitCode ?? "none yet"}); its output so far:\n${out}`);
  }
  return { code: p.exitCode ?? -1, out };
}
async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await sh(cwd, ["git", ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.out}`);
  return r.out.trim();
}

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port!;
  s.stop(true);
  return port;
}

const FAKE_INSTALL = `#!/bin/bash
cd "$(dirname "$0")/.."
mode=$(cat mode)
[ -f "$SPACE_HOME/fail-all" ] && mode=broken
case "$mode" in
  broken) echo "fake install: broken"; exit 1 ;;
  stale) echo "fake install: nothing restarted"; exit 0 ;;
esac
pidf="$SPACE_HOME/fake.pid"
if [ -f "$pidf" ]; then
  pid=$(cat "$pidf"); kill "$pid" 2>/dev/null
  while kill -0 "$pid" 2>/dev/null; do sleep 0.02; done
fi
# Left running in the background with the installer's own output, as a careless app installer
# might: the hook must not let such a process hold the push open (it did, on Linux CI).
"$FAKE_BUN" fake-server.ts &
echo $! > "$pidf"
# Like the real installer: return once the service answers.
for _ in $(seq 1 200); do curl -fsS "http://\${FAKE_HOST:-127.0.0.1}:$SPACE_PORT/healthz" >/dev/null 2>&1 && { echo "fake install: started"; exit 0; }; sleep 0.05; done
echo "fake install: the server did not start"; exit 1
`;

// Indented, as the real Server answers /healthz: the hook once matched only a compact answer and rolled every deploy back.
const FAKE_SERVER = `const text = await Bun.file(".deploy").text().catch(() => "");
const kv = Object.fromEntries(text.split("\\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
Bun.serve({ port: Number(process.env.SPACE_PORT), hostname: (process.env.FAKE_HOST ?? "127.0.0.1").replace(/[[\\]]/g, ""), fetch: () => new Response(JSON.stringify({ ok: true, commit: kv.commit, deploy: kv.deploy }, null, 2), { headers: { "content-type": "application/json" } }) });
`;

/** The checkout pushes go from: a repository whose commits carry the fake service. */
async function source(): Promise<{ src: string; commit: (mode: "good" | "broken" | "stale") => Promise<string> }> {
  const src = join(root, "src");
  await mkdir(join(src, "deploy"), { recursive: true });
  await git(src, "init", "-q", "-b", "main");
  await writeFile(join(src, "deploy", "install.sh"), FAKE_INSTALL);
  await writeFile(join(src, "fake-server.ts"), FAKE_SERVER);
  let n = 0;
  return {
    src,
    commit: async (mode) => {
      await writeFile(join(src, "mode"), mode);
      await writeFile(join(src, "n"), String(++n));
      await git(src, "add", "-A");
      await git(src, "commit", "-q", "-m", `${mode} ${n}`);
      return git(src, "rev-parse", "HEAD");
    },
  };
}

type Machine = { name: string; bare: string; ws: string; home: string; port: number; work: string };

/**
 * A machine that takes pushes: a bare repository whose hook is deploy/post-receive behind a small
 * wrapper that gives it a home and workspace of its own (never this user's: the hook reads the
 * service unit under HOME) and records its exit status.
 */
async function machine(name: string, opts: { spaceHome?: boolean; work?: string; host?: string } = {}): Promise<Machine> {
  const base = join(root, name);
  const bare = join(base, "repos", "ai-space.git");
  const ws = join(base, "ws");
  const home = join(base, "home");
  await mkdir(home, { recursive: true });
  await mkdir(join(ws, "logs"), { recursive: true });
  await git(root, "init", "-q", "--bare", "-b", "main", bare);
  await writeFile(join(bare, "hooks", "ai-space-post-receive"), await readFile(HOOK));
  const port = freePort();
  const env = [
    `export HOME=${JSON.stringify(home)}`,
    opts.spaceHome === false ? "unset SPACE_HOME" : `export SPACE_HOME=${JSON.stringify(ws)}`,
    "unset SPACE_HOST", // another test of this process may have loaded a workspace's .env
    `export SPACE_PORT=${port} FAKE_BUN=${JSON.stringify(process.execPath)}`,
    ...(opts.host ? [`export FAKE_HOST='[${opts.host}]'`] : []),
    "export AI_SPACE_DEPLOY_TIMEOUT=1 AI_SPACE_DEPLOY_INTERVAL=0.05 AI_SPACE_DEPLOY_LOCK_WAIT=1",
  ].join("\n");
  await writeFile(join(bare, "hooks", "post-receive"), `#!/bin/bash\n${env}\nbash "$(dirname "$0")/ai-space-post-receive"\ncode=$?\necho $code > "$(dirname "$0")/../hook-exit"\nexit $code\n`);
  await chmod(join(bare, "hooks", "post-receive"), 0o755);
  // The fake installer keeps its pid in the workspace the hook resolves.
  pidFiles.push(join(ws, "fake.pid"));
  return { name, bare, ws, home, port, work: opts.work ?? join(ws, "core") };
}

async function health(m: Machine): Promise<{ commit?: string; deploy?: string } | undefined> {
  try { return (await (await fetch(`http://127.0.0.1:${m.port}/healthz`)).json()) as { commit?: string }; } catch { return undefined; }
}
const exitOf = async (m: Machine) => Number((await readFile(join(m.bare, "hook-exit"), "utf8")).trim());
const mainOf = (m: Machine) => git(m.bare, "rev-parse", "refs/heads/main");
const push = async (src: string, m: Machine) => (await sh(src, ["git", "push", m.bare, "main:main"])).out;

describe.skipIf(WINDOWS)("deploy/post-receive", () => {
  test("a first install, then a healthy deploy: checked out, installed, answering as the new commit", async () => {
    const { src, commit } = await source();
    const m = await machine("one");
    const c1 = await commit("good");
    const out1 = await push(src, m);
    expect(out1).toContain(`ai-space deploy result: ok commit=${c1} running=${c1}`);
    expect(await exitOf(m)).toBe(0);
    expect((await health(m))?.commit).toBe(c1);
    expect(await readFile(join(m.work, ".deploy"), "utf8")).toContain(`commit=${c1}`);

    const c2 = await commit("good");
    const out2 = await push(src, m);
    expect(out2).toContain(`ai-space deploy result: ok commit=${c2} running=${c2}`);
    expect(await exitOf(m)).toBe(0);
    expect((await health(m))?.commit).toBe(c2);
    // The log keeps what the pusher saw.
    expect(await readFile(join(m.ws, "logs", "deploy.log"), "utf8")).toContain(`result: ok commit=${c2}`);
  }, SLOW);

  test("a Server bound to one address only is asked there, not on 127.0.0.1", async () => {
    const { src, commit } = await source();
    const m = await machine("bound", { host: "::1" }); // stands for a LAN address
    await writeFile(join(m.ws, ".env"), "SPACE_HOST=::1\n");
    const c1 = await commit("good");
    const out = await push(src, m);
    expect(out).toContain(`is running and healthy on [::1]:${m.port}`);
    expect(out).toContain(`ai-space deploy result: ok commit=${c1} running=${c1}`);
  }, SLOW);

  test("the old process still answering is not success: rolled back, main moved back, exit 1", async () => {
    const { src, commit } = await source();
    const m = await machine("stale");
    const c1 = await commit("good");
    await push(src, m);
    const c2 = await commit("stale");
    const out = await push(src, m);
    expect(out).toContain(`no healthy answer from ${c2.slice(0, 12)}`);
    expect(out).toContain(`ai-space deploy result: rolled-back commit=${c2} running=${c1}`);
    expect(out).toContain(join(m.ws, "logs", "deploy.log"));
    expect(await exitOf(m)).toBe(1);
    expect(await mainOf(m)).toBe(c1);
    expect((await health(m))?.commit).toBe(c1);
    expect(await readFile(join(m.work, "mode"), "utf8")).toBe("good");
  }, SLOW);

  test("a failing installer rolls back too", async () => {
    const { src, commit } = await source();
    const m = await machine("broken");
    const c1 = await commit("good");
    await push(src, m);
    const before = (await health(m))?.deploy;
    const c2 = await commit("broken");
    const out = await push(src, m);
    expect(out).toContain("deploy/install.sh failed");
    expect(out).toContain(`result: rolled-back commit=${c2} running=${c1}`);
    expect(await exitOf(m)).toBe(1);
    // The rollback restarted the previous commit under a fresh deploy id.
    const now = await health(m);
    expect(now?.commit).toBe(c1);
    expect(now?.deploy).not.toBe(before);
  }, SLOW);

  test("a deploy cut off half way is not what the next failed one goes back to", async () => {
    const { src, commit } = await source();
    const m = await machine("cut");
    const c1 = await commit("good");
    await push(src, m);
    // What a reboot during the install leaves: main moved on, the tree and .deploy of a commit that never ran.
    const c2 = await commit("broken");
    const cutOff = async () => {
      await git(src, "push", "-q", m.bare, `${c2}:refs/heads/kept`);
      await git(m.bare, "update-ref", "refs/heads/main", c2);
      await writeFile(join(m.work, ".deploy"), `commit=${c2}\ndeploy=cut-off\n`);
    };
    await cutOff();
    const c3 = await commit("broken");
    expect(await push(src, m)).toContain(`result: rolled-back commit=${c3} running=${c1}`);
    expect(await mainOf(m)).toBe(c1);

    // A machine whose deploys were all by the older hook wrote no healthy commit down: .deploy counts.
    await cutOff();
    await rm(join(m.bare, "ai-space-healthy"));
    await commit("broken");
    expect(await push(src, m)).toContain(`the rollback to ${c2.slice(0, 12)} did not either`);
    expect(await exitOf(m)).toBe(2);
  }, SLOW);

  test("a first install that fails has nothing to roll back to, and says so", async () => {
    const { src, commit } = await source();
    const m = await machine("first");
    const c1 = await commit("broken");
    const out = await push(src, m);
    expect(out).toContain("no earlier commit to go back to (a first install)");
    expect(out).toContain(`result: failed commit=${c1} running=none`);
    expect(await exitOf(m)).toBe(2);
  }, SLOW);

  test("a rollback that fails as well is reported as such", async () => {
    const { src, commit } = await source();
    const m = await machine("both");
    const c1 = await commit("good");
    await push(src, m);
    await writeFile(join(m.ws, "fail-all"), "");
    const c2 = await commit("good");
    const out = await push(src, m);
    expect(out).toContain(`the rollback to ${c1.slice(0, 12)} did not either`);
    // The process before was stopped by neither installer, so it is what answers.
    expect(out).toContain(`result: failed commit=${c2} running=${c1}`);
    expect(await exitOf(m)).toBe(2);
    expect(await mainOf(m)).toBe(c1);
  }, SLOW);

  test("a push that does not move main deploys nothing", async () => {
    const { src, commit } = await source();
    const m = await machine("tag");
    await commit("good");
    await git(src, "tag", "v1");
    const out = (await sh(src, ["git", "push", m.bare, "v1"])).out;
    expect(out).toContain("main did not move; nothing deployed");
    expect(await exitOf(m)).toBe(0);
  }, SLOW);

  test("one deploy at a time: a live lock holds a push back, a dead owner's lock is taken over", async () => {
    const { src, commit } = await source();
    const m = await machine("lock");
    const lock = join(m.bare, "ai-space-deploy.lock");
    await mkdir(lock);
    await writeFile(join(lock, "pid"), String(process.pid));
    const c1 = await commit("good");
    const out = await push(src, m);
    expect(out).toContain("another deploy (pid");
    expect(out).toContain(`result: failed commit=${c1}`);
    expect(await exitOf(m)).toBe(2);
    expect(await health(m)).toBeUndefined();

    // A pid that no longer runs: a hook that was killed. Its lock is taken over.
    const dead = Bun.spawn(["true"]);
    await dead.exited;
    await writeFile(join(lock, "pid"), String(dead.pid));
    const c2 = await commit("good");
    const again = await push(src, m);
    expect(again).toContain("taking over the lock");
    expect(again).toContain(`result: ok commit=${c2}`);
    // Released at the end.
    expect(await Bun.file(join(lock, "pid")).exists()).toBe(false);
  }, SLOW);

  test("a lock is taken over when its number belongs to a younger process, or when it names none", async () => {
    const { src, commit } = await source();
    const m = await machine("reused");
    const lock = join(m.bare, "ai-space-deploy.lock");
    const old = new Date(Date.now() - 3_600_000);
    await mkdir(lock);
    const stranger = Bun.spawn(["sleep", "60"]);
    try {
      await writeFile(join(lock, "pid"), String(stranger.pid));
      await utimes(join(lock, "pid"), old, old);
      const c1 = await commit("good");
      const out = await push(src, m);
      expect(out).toContain(`taking over the lock of deploy ${stranger.pid}`);
      expect(out).toContain(`result: ok commit=${c1}`);
    } finally {
      stranger.kill();
    }
    await mkdir(lock);
    const c2 = await commit("good");
    expect(await push(src, m)).toContain(`result: failed commit=${c2}`); // it may be about to write its number
    await utimes(lock, old, old);
    const c3 = await commit("good");
    expect(await push(src, m)).toContain(`result: ok commit=${c3}`);
  }, SLOW);

  test("on a Mac the checkout is the LaunchAgent's WorkingDirectory, and its SPACE_HOME the workspace", async () => {
    const { src, commit } = await source();
    const work = join(root, "mac", "elsewhere & co");
    const m = await machine("mac", { spaceHome: false, work });
    const esc = (s: string) => s.replace(/&/g, "&amp;");
    await mkdir(join(m.home, "Library", "LaunchAgents"), { recursive: true });
    await writeFile(join(m.home, "Library", "LaunchAgents", "ai.space.server.plist"), [
      "<dict>",
      "  <key>EnvironmentVariables</key>",
      "  <dict>",
      `    <key>SPACE_HOME</key><string>${esc(m.ws)}</string>`,
      "  </dict>",
      `  <key>WorkingDirectory</key><string>${esc(work)}</string>`,
      "</dict>",
    ].join("\n"));
    const c1 = await commit("good");
    expect(await push(src, m)).toContain(`result: ok commit=${c1}`);
    expect(await readFile(join(work, ".deploy"), "utf8")).toContain(`commit=${c1}`);
    expect(await readFile(join(m.ws, "logs", "deploy.log"), "utf8")).toContain("result: ok");
  }, SLOW);

  test("on Linux the checkout is the systemd unit's WorkingDirectory", async () => {
    const { src, commit } = await source();
    const m = await machine("linux", { spaceHome: false, work: "" });
    await mkdir(join(m.home, ".config", "systemd", "user"), { recursive: true });
    await writeFile(join(m.home, ".config", "systemd", "user", "ai-space.service"), `[Service]\nWorkingDirectory=%h/checkout\nEnvironment=SPACE_HOME=${m.ws}\n`);
    const c1 = await commit("good");
    expect(await push(src, m)).toContain(`result: ok commit=${c1}`);
    expect(await readFile(join(m.home, "checkout", ".deploy"), "utf8")).toContain(`commit=${c1}`);
  }, SLOW);
});

describe.skipIf(WINDOWS)("deploy/update-hook.sh", () => {
  test("replaces ai-space's own hook when it differs, leaves another one alone", async () => {
    const ws = join(root, "ws");
    const hooks = join(ws, "repos", "ai-space.git", "hooks");
    await mkdir(hooks, { recursive: true });
    const old = "#!/bin/bash\n# Bare-repo hook for git-push deploys: <workspace>/repos/ai-space.git/hooks/post-receive (chmod +x).\necho old\n";
    await writeFile(join(hooks, "post-receive"), old);
    const other = join(root, "elsewhere.git");
    await mkdir(join(other, "hooks"), { recursive: true });
    await writeFile(join(other, "hooks", "post-receive"), "#!/bin/sh\necho mine\n");
    const run = () => sh(root, ["bash", join(REPO, "deploy", "update-hook.sh"), ws, other]);

    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("updated");
    expect(r.out).toContain("is not ai-space's own");
    expect(await readFile(join(hooks, "post-receive"), "utf8")).toBe(await readFile(HOOK, "utf8"));
    expect((await stat(join(hooks, "post-receive"))).mode & 0o111).toBe(0o111);
    expect(await readFile(join(other, "hooks", "post-receive"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    // Current already: nothing to do, nothing said about it.
    expect((await run()).out).not.toContain("updated");
  }, SLOW);

  test("the hook a deploy runs in (the installer's starting directory) is updated too", async () => {
    const bare = join(root, "custom.git");
    await mkdir(join(bare, "hooks"), { recursive: true });
    await writeFile(join(bare, "hooks", "post-receive"), "#!/bin/bash\n# Bare-repo hook for git-push deploys: old\n");
    const r = await sh(root, ["bash", join(REPO, "deploy", "update-hook.sh"), join(root, "no-workspace"), bare]);
    expect(r.code).toBe(0);
    expect(await readFile(join(bare, "hooks", "post-receive"), "utf8")).toBe(await readFile(HOOK, "utf8"));
  }, SLOW);
});

describe.skipIf(WINDOWS)("bun run deploy", () => {
  /** A checkout with two deploy remotes, `a` and `b`, and the repository's own pre-push hook. */
  async function setup() {
    const s = await source();
    const a = await machine("a");
    const b = await machine("b");
    await git(s.src, "remote", "add", "a", a.bare);
    await git(s.src, "remote", "add", "b", b.bare);
    // The real pre-push hook: it runs `bun run check` (which fails in this repository) unless it
    // recognises the commit bun run deploy checked already.
    await git(s.src, "config", "core.hooksPath", join(REPO, ".githooks"));
    const checks = join(root, "checks");
    const lines: string[] = [];
    let pushed = "";
    // A run that fails unexpectedly shows its summary and the pushes' output in the assertion.
    const run = async (o: { remotes?: string[]; dryRun?: boolean; expect?: number } = {}) => {
      pushed = "";
      const r = await deploy({ cwd: s.src, env: gitEnv(), check: ["sh", "-c", `echo checked >> ${JSON.stringify(checks)}`], out: (l) => lines.push(l), passthrough: (c) => { pushed += c; }, pushTimeoutMs: 15_000, healthWaitMs: 2000, healthIntervalMs: 50, ...o });
      if (o.expect !== undefined && r.code !== o.expect) expect({ code: r.code, summary: lines.join("\n"), pushed }).toEqual({ code: o.expect, summary: "", pushed: "" });
      return r;
    };
    const checked = async () => (await readFile(checks, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
    return { ...s, a, b, run, lines, checked };
  }

  test("the canary first, then the rest; the check runs once and the pre-push hook does not repeat it", async () => {
    const { src, commit, a, b, run, lines, checked } = await setup();
    await git(src, "config", "ai-space.deployRemotes", "b, a");
    await git(src, "config", "ai-space.a.healthUrl", `http://127.0.0.1:${a.port}/healthz`);
    const c1 = await commit("good");
    const r = await run({ expect: 0 });
    expect(r.results.map((x) => [x.remote, x.status, x.after])).toEqual([["b", "ok", c1], ["a", "ok", c1]]);
    expect(r.results[1]!.detail).toContain("healthUrl agrees");
    expect(lines[0]).toContain("b first, alone, as the canary");
    expect(await checked()).toBe(1);
    expect((await health(a))?.commit).toBe(c1);
    expect((await health(b))?.commit).toBe(c1);
    expect(lines.join("\n")).toMatch(new RegExp(`a\\s+${c1.slice(0, 12)}\\s+ok`));
  }, SLOW);

  test("a failing canary stops the rest: rolled back there, never pushed to the others", async () => {
    const { commit, a, b, run, lines } = await setup();
    const c1 = await commit("good");
    await run({ remotes: ["a", "b"], expect: 0 });
    const c2 = await commit("broken");
    const r = await run({ remotes: ["a", "b"] });
    expect(r.code).toBe(1);
    expect(r.results.map((x) => [x.remote, x.status, x.after])).toEqual([["a", "failed", c1], ["b", "skipped", c1]]);
    expect(r.results[0]!.detail).toContain("its hook reported rolled-back");
    expect(await mainOf(a)).toBe(c1);
    expect(await mainOf(b)).toBe(c1);
    expect((await health(b))?.commit).toBe(c1);
    expect(lines.join("\n")).toContain("not pushed: an earlier remote failed");
    expect(c2).not.toBe(c1);
  }, SLOW);

  test("a remote already at the commit is not pushed again", async () => {
    const { commit, run, checked } = await setup();
    const c1 = await commit("good");
    await run({ remotes: ["a"], expect: 0 });
    const r = await run({ remotes: ["a", "b"], expect: 0 });
    expect(r.results.map((x) => [x.remote, x.status, x.after])).toEqual([["a", "unchanged", c1], ["b", "ok", c1]]);
    expect(await checked()).toBe(2);
  }, SLOW);

  test("--dry-run prints the plan and pushes nothing, checks nothing", async () => {
    const { commit, a, run, lines, checked } = await setup();
    const c1 = await commit("good");
    const r = await run({ remotes: ["a", "b"], dryRun: true });
    expect(r.code).toBe(0);
    expect(r.results.map((x) => [x.remote, x.status, x.detail])).toEqual([["a", "planned", "push"], ["b", "planned", "push"]]);
    expect(lines.join("\n")).toContain("1. a (canary): main is absent -> push");
    expect(lines.join("\n")).toContain("dry run: nothing checked, nothing pushed");
    expect(await checked()).toBe(0);
    expect((await sh(a.bare, ["git", "rev-parse", "-q", "--verify", "refs/heads/main"])).code).not.toBe(0);
    expect(c1).toBeTruthy();
  }, SLOW);

  test("refuses without remotes, with an unknown one, and with tracked changes", async () => {
    const { src, commit, run, lines, checked } = await setup();
    await commit("good");
    expect((await run()).code).toBe(1);
    expect(lines.at(-1)).toContain("git config ai-space.deployRemotes");
    expect((await run({ remotes: ["nope"] })).code).toBe(1);
    expect(lines.at(-1)).toContain("nope is not a remote");
    await writeFile(join(src, "mode"), "changed");
    expect((await run({ remotes: ["a"] })).code).toBe(1);
    expect(lines.at(-1)).toContain("tracked files have changes");
    expect(await checked()).toBe(0);
  }, SLOW);
});
