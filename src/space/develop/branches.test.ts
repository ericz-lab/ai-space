import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRegistry } from "../agents/runs.ts";
import { removeTemp } from "../testing.ts";
import type { GhRunner } from "../worktrees/pr.ts";
import { pullRequestBase, recentBranches } from "./branches.ts";
import { DevelopService } from "./service.ts";
import { DevelopStore } from "./store.ts";

/** Start points for a new worktree session (docs/develop.md#taken-from-orca): branches, a pull request's branch, the base passed on. */

async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
}

let root = "";
let repo = "";
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-branches-")));
  repo = join(root, "repo");
  await Bun.write(join(repo, "a.txt"), "a\n");
  await git(repo, "init", "-q");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "one", "--date", "2026-01-01T00:00:00Z");
  await git(repo, "branch", "older");
  await git(repo, "checkout", "-q", "-b", "newer");
  await writeFile(join(repo, "a.txt"), "b\n");
  await git(repo, "commit", "-q", "-am", "two");
  await git(repo, "checkout", "-q", "main");
  // A remote-tracking branch and its HEAD, as a clone has them.
  await git(repo, "update-ref", "refs/remotes/origin/feature", "newer");
  await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/feature");
});
afterAll(() => removeTemp(root));

test("branches: local first, then remote-tracking without HEAD; nothing outside a repository", async () => {
  const list = await recentBranches(repo);
  expect(list.slice(0, 3).sort()).toEqual(["main", "newer", "older"]);
  expect(list.slice(3)).toEqual(["origin/feature"]);
  expect(await recentBranches(root)).toEqual([]);
});

test("a pull request's start point is its branch on origin; a fork's, a missing gh and a failure are refused", async () => {
  const gh = (out: string, code = 0, err = ""): GhRunner => async (_cwd, args) => {
    expect(args).toEqual(["pr", "view", "42", "--json", "headRefName,isCrossRepository"]);
    return { code, out, err };
  };
  expect(await pullRequestBase(gh(JSON.stringify({ headRefName: "fix/vat", isCrossRepository: false })), repo, 42)).toBe("origin/fix/vat");
  await expect(pullRequestBase(gh(JSON.stringify({ headRefName: "x", isCrossRepository: true })), repo, 42)).rejects.toThrow("comes from a fork");
  await expect(pullRequestBase(gh("", 127), repo, 42)).rejects.toThrow("gh is not installed");
  await expect(pullRequestBase(gh("", 1, "no pull requests found for branch\nmore"), repo, 42)).rejects.toThrow("pull request #42: no pull requests found for branch");
});

test("a new worktree session starts from the base given, a pull request through prBase", async () => {
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  const asked: { name?: string; base?: string }[] = [];
  const develop = new DevelopService({
    store: new DevelopStore(db),
    runs,
    worktrees: {
      add: async (r, name, base) => (asked.push({ ...(name ? { name } : {}), ...(base ? { base } : {}) }), { id: asked.length, path: r, branch: name ?? "work" }),
      get: () => undefined,
      prBase: async (_r, n) => `origin/pr-${n}`,
      branches: async () => ["main", "older"],
    },
  });
  try {
    const p = await develop.addProject(repo);
    await develop.createSession({ projectId: p.id, mode: "worktree", branch: "try", base: "older" });
    await develop.createSession({ projectId: p.id, mode: "worktree", base: "#7" });
    await develop.createSession({ projectId: p.id, mode: "worktree", base: "12" });
    await develop.createSession({ projectId: p.id, mode: "worktree" });
    expect(asked).toEqual([{ name: "try", base: "older" }, { base: "origin/pr-7" }, { base: "origin/pr-12" }, {}]);
    expect(await develop.branches(p.id)).toEqual(["main", "older"]);
  } finally {
    develop.close();
    await runs.shutdown(0);
    db.close();
  }
});
