import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINDOWS, removeTemp } from "../testing.ts";
import { git, gitError } from "./git.ts";

/** The git runner on a real repository whose post-checkout hook is slow, or leaves something running. */

setDefaultTimeout(30_000);

let root = "";
let repo = "";
const hook = async (body: string) => {
  const file = join(repo, ".git", "hooks", "post-checkout");
  await Bun.write(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
};
const add = (name: string, timeoutMs?: number) => git(repo, ["worktree", "add", "-b", name, join(root, name)], timeoutMs);
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "space-git-")));
  repo = join(root, "repo");
  await git(root, ["init", "-q", repo]);
  await git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "first"]);
});
afterAll(() => removeTemp(root));

describe.skipIf(WINDOWS)("a post-checkout hook", () => {
  test("that leaves a process holding git's output does not keep the answer", async () => {
    await hook(`sleep 25 &\necho $! > '${root}/left.pid'`);
    const started = Date.now();
    const r = await add("left");
    expect(r.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
    // It is the hook's own background work: git succeeded, so it goes on.
    const pid = Number(await Bun.file(join(root, "left.pid")).text());
    expect(alive(pid)).toBe(true);
    process.kill(pid);
  });

  test("that runs past the time limit is ended with git, and the answer says why", async () => {
    await hook(`echo $$ > '${root}/slow.pid'\nsleep 25`);
    const started = Date.now();
    const r = await add("slow", 1_500);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(r).toMatchObject({ code: 124, timedOut: true });
    expect(gitError(r)).toBe("it took longer than 2 s and was stopped");
    expect(alive(Number(await Bun.file(join(root, "slow.pid")).text()))).toBe(false);
  });
});

test.skipIf(WINDOWS)("git stopped at the limit takes its lock files with it", async () => {
  // The clean filter keeps `git add` waiting while it holds the index's lock.
  await rm(join(repo, ".git", "hooks", "post-checkout"), { force: true });
  await git(repo, ["config", "filter.slow.clean", "sleep 25"]);
  await Bun.write(join(repo, ".gitattributes"), "*.slow filter=slow\n");
  await Bun.write(join(repo, "a.slow"), "a\n");
  expect(await git(repo, ["add", "a.slow"], 1_000)).toMatchObject({ timedOut: true });
  expect((await readdir(join(repo, ".git"))).filter((f) => f.endsWith(".lock"))).toEqual([]);
});

test("gitError names the cause, not the progress before it", () => {
  const of = (err: string, more = {}) => gitError({ code: 128, out: "", err, ...more });
  expect(of("Preparing worktree (new branch 'fix')\nfatal: cannot lock ref 'refs/heads/fix': 'refs/heads/fix/one' exists")).toBe("cannot lock ref 'refs/heads/fix': 'refs/heads/fix/one' exists");
  expect(of("warning: something old\nerror: pathspec 'x' did not match")).toBe("pathspec 'x' did not match");
  // Git's own last line says less than ssh's before it.
  expect(of("ssh: Could not resolve hostname example.invalid\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights")).toBe("ssh: Could not resolve hostname example.invalid");
  expect(of("fatal: Could not read from remote repository.")).toBe("Could not read from remote repository.");
  expect(of("Preparing worktree (new branch 'x')")).toBe("Preparing worktree (new branch 'x')");
  expect(of("")).toBe("git exited with 128");
});
