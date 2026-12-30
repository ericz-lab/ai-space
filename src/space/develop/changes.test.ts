import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { appendFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GhRunner } from "../worktrees/pr.ts";
import type { Worktree } from "../worktrees/store.ts";
import { gitFacts, sessionDiff } from "./changes.ts";
import { listTree, readFile } from "./files.ts";
import { PanelService } from "./panels.ts";
import { listPoints, plan, pointOf, restore } from "./rewind.ts";
import { seenText } from "../worktrees/seen-lines.ts";
import { prepare, record } from "./snapshots.ts";
import { type DevelopSession, DevelopStore } from "./store.ts";
import { cloned, repo, root, sh, tempRoot, windows } from "./testing-handin.ts";

/**
 * Where the Develop page's reading of a repository went wrong (docs/develop.md#panels), on real ones
 * in a temporary folder: a branch that took in a newer base, files with odd names, repositories
 * inside the tree, a file written again under a comment, a status git cannot read, a branch name used twice.
 */

tempRoot();

const commitAll = async (dir: string, message: string) => {
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", message);
  return sh(dir, "rev-parse", "HEAD");
};

/** A panel service over one session, id 1, in `cwd`. */
function panels(cwd: string, gh?: GhRunner, worktree?: Worktree): PanelService {
  const db = new Database(":memory:");
  new DevelopStore(db);
  const session: DevelopSession = { id: 1, projectId: 1, cwd, worktreeId: worktree?.id ?? null, sid: null, forkSid: null, title: "", runtime: null, model: null, permission: "ask", effort: null, state: "idle", runId: null, pinned: false, archived: false, unread: false, createdAt: 0, lastActiveAt: 0 };
  return new PanelService({ db, session: () => session, worktree: () => worktree, log: () => {}, ...(gh ? { gh } : {}) });
}

describe("the base scope of a worktree whose branch took in a newer base", () => {
  for (const how of ["rebase", "merge"] as const) {
    test(`after a ${how}: the branch's own work only`, async () => {
      const { dir } = await cloned(`base-${how}`);
      const baseSha = await sh(dir, "rev-parse", "HEAD");
      const t = { id: 1, cwd: dir, worktree: { baseRef: "origin/main", baseSha } };
      const paths = async () => (await sessionDiff(t, "base")).files.map((f) => f.path);
      await writeFile(join(dir, "mine.txt"), "mine\n");
      await commitAll(dir, "mine");
      expect(await paths()).toEqual(["mine.txt"]);
      // Others' work arrives on the base.
      await sh(dir, "checkout", "-q", "main");
      await writeFile(join(dir, "theirs.txt"), "theirs\n");
      const theirs = await commitAll(dir, "theirs");
      await sh(dir, "push", "-q", "origin", "main");
      await sh(dir, "checkout", "-q", "work");
      // Not taken in yet: the base stays.
      expect((await sessionDiff(t, "base")).from.sha).toBe(baseSha);
      await sh(dir, ...(how === "rebase" ? ["rebase", "-q", "origin/main"] : ["merge", "-q", "--no-edit", "origin/main"]));
      expect(await paths()).toEqual(["mine.txt"]);
      expect(await gitFacts(t)).toMatchObject({ base: { ref: "origin/main", sha: theirs, how: "worktree" } });
      // Merged there with a merge commit: still this branch's work.
      await sh(dir, "checkout", "-q", "main");
      await sh(dir, "merge", "-q", "--no-ff", "--no-edit", "work");
      await sh(dir, "push", "-q", "origin", "main");
      await sh(dir, "checkout", "-q", "work");
      expect(await paths()).toEqual(["mine.txt"]);
    });
  }

  test("a base branch that is gone leaves the recorded commit", async () => {
    const dir = await repo("base-gone");
    const baseSha = await sh(dir, "rev-parse", "HEAD");
    expect((await sessionDiff({ id: 1, cwd: dir, worktree: { baseRef: "origin/gone", baseSha } }, "base")).from.sha).toBe(baseSha);
  });
});

test.skipIf(windows)("a name git writes escaped, or a file that became a symbolic link, keeps its diff and every later one", async () => {
  const dir = await repo("odd-names");
  const odd = ['b"q.md', "back\\slash.md", "tab\there\x01é.md", "with space.md"];
  for (const f of [...odd, "link.md", "z.md"]) await writeFile(join(dir, f), "one\n");
  await commitAll(dir, "files");
  // A person's own setting changes the header git writes.
  await sh(dir, "config", "diff.noprefix", "true");
  for (const f of [...odd, "a.txt", "z.md"]) await appendFile(join(dir, f), "two\n");
  await rm(join(dir, "link.md"));
  await symlink("a.txt", join(dir, "link.md"));
  const { files } = await sessionDiff({ id: 1, cwd: dir }, "uncommitted");
  expect(files.map((f) => f.path).sort()).toEqual(["a.txt", "link.md", "z.md", ...odd].sort());
  for (const f of files) expect([f.path, f.omitted, f.hunks.flatMap((h) => h.lines).filter((l) => l.kind === "add").map((l) => l.text)]).toEqual([f.path, undefined, [f.path === "link.md" ? "a.txt" : "two"]]);
  expect(files.find((f) => f.path === "link.md")).toMatchObject({ status: "type-changed", hunks: [{ lines: [{ kind: "del", text: "one" }] }, { lines: [{ kind: "add" }] }] });
});

test("a status git cannot read is unknown, not no changes", async () => {
  const dir = await repo("bad-index");
  await writeFile(join(dir, "a.txt"), "two\n");
  expect(await gitFacts({ id: 1, cwd: dir })).toMatchObject({ changed: 1, changedError: null });
  await writeFile(join(dir, ".git", "index"), "not an index");
  expect(await gitFacts({ id: 1, cwd: dir })).toMatchObject({ changed: null, changedPaths: [], changedError: expect.stringContaining("git status failed") });
});

describe("a comment on a file written again since the page read it", () => {
  test("refused when its lines are others now; the facts tell that the diff is old", async () => {
    const dir = await repo("stale");
    const text = (first: string[]) => `${[...first, ...Array.from({ length: 20 }, (_, i) => `const v${i + 1} = ${i + 1};`)].join("\n")}\n`;
    await writeFile(join(dir, "v.ts"), text([]));
    await commitAll(dir, "v");
    await writeFile(join(dir, "v.ts"), text([]).replace("v20 = 20;", "v20 = 2000;"));
    const p = panels(dir);
    const stamp = async () => {
      const f = await p.facts(1);
      if (!f.git) throw new Error("not a repository");
      return { paths: f.changedPaths, stamp: f.changedStamp };
    };
    const at = { scope: "uncommitted", path: "v.ts", side: "new", startLine: 20, endLine: 20, body: "Why 2000?" } as const;
    const [file] = (await p.diff(1, "uncommitted")).files;
    const seen = seenText(file!.hunks[0]!.lines, "new", 20, 20)!;
    expect(seen).toContain("+const v20 = 2000;");
    expect((await p.addComment(1, { ...at, seen })).hunk).toContain("v20 = 2000");
    const before = await stamp();
    expect(await stamp()).toEqual(before);

    await writeFile(join(dir, "v.ts"), text(["// one", "// two"]).replace("v20 = 20;", "v20 = 2000;"));
    const now = await stamp();
    expect(now.paths).toEqual(before.paths);
    expect(now.stamp).not.toBe(before.stamp);
    await expect(p.addComment(1, { ...at, seen })).rejects.toMatchObject({ status: 409 });
    // Where those lines are now, they are taken.
    expect((await p.addComment(1, { ...at, startLine: 22, endLine: 22, seen })).hunk).toContain("v20 = 2000");
    // The same number, still in the diff, with another line under it.
    await writeFile(join(dir, "v.ts"), text([]).replace("v20 = 20;", "v20 = 3000;"));
    await expect(p.addComment(1, { ...at, seen })).rejects.toMatchObject({ status: 409, reason: "stale" });
  });
});

describe("a repository inside the tree", () => {
  test("one without a commit does not stop the snapshot; its files are not in it", async () => {
    const dir = await repo("nested-empty");
    await mkdir(join(dir, "deep", "scratch"), { recursive: true });
    await sh(join(dir, "deep", "scratch"), "init", "-q");
    await writeFile(join(dir, "deep", "scratch", "x"), "x\n");
    await writeFile(join(dir, "deep", "own.txt"), "own\n");
    const p = (await prepare(dir))!;
    expect((await sh(dir, "ls-tree", "-r", "--name-only", p.tree)).split("\n")).toEqual(["a.txt", "b.txt", "deep/own.txt"]);
  });

  test("a worktree a turn made stays when that turn is rewound, and so does one an older snapshot names", async () => {
    const dir = await repo("nested-worktree");
    await record((await prepare(dir))!, 1, "run1");
    const inner = join(dir, ".claude", "worktrees", "x");
    await sh(dir, "worktree", "add", "-q", inner, "-b", "x");
    await writeFile(join(inner, "work.txt"), "work\n");
    await writeFile(join(dir, "a.txt"), "changed\n");
    const point = await pointOf(dir, 1, "turn:1");
    const pl = await plan(dir, dir, point);
    expect([pl.refusal, pl.files.map((f) => `${f.action} ${f.path}`)]).toEqual([null, ["change a.txt"]]);
    expect(await restore(dir, dir, 1, point, "test")).toMatchObject({ exact: true, differ: [] });
    expect(await Bun.file(join(dir, "a.txt")).text()).toBe("one\n");
    expect(await Bun.file(join(inner, "work.txt")).text()).toBe("work\n");

    // As snapshots were taken before: the repository as the commit it was at.
    await sh(dir, "add", "-A");
    const tree = await sh(dir, "write-tree");
    await sh(dir, "reset", "-q");
    expect(await sh(dir, "ls-tree", "-r", tree)).toContain("160000");
    await writeFile(join(dir, "b.txt"), "changed\n");
    const old = await plan(dir, dir, { ...point, tree });
    expect([old.refusal, old.files.map((f) => f.path)]).toEqual([null, ["b.txt"]]);
    expect((await listPoints(dir, 1)).map((x) => x.id)).toEqual(["turn:1", "undo:1"]);
  });

  test("a submodule that would change still refuses", async () => {
    const dir = await repo("nested-submodule");
    const lib = await repo("nested-lib");
    await sh(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    await commitAll(dir, "lib");
    await record((await prepare(dir))!, 1, "run1");
    await sh(join(dir, "lib"), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "next");
    expect((await plan(dir, dir, await pointOf(dir, 1, "turn:1"))).refusal).toMatchObject({ reason: "submodule" });
  });
});

describe("files", () => {
  test("a name that starts with two dots is inside; .. is not", async () => {
    const dir = await repo("dots");
    await writeFile(join(root, "outside.txt"), "outside\n");
    await mkdir(join(dir, "..notes"));
    await writeFile(join(dir, "..notes", "n.txt"), "note\n");
    await writeFile(join(dir, "..todo"), "todo\n");
    expect((await listTree(dir, "..notes")).entries.map((e) => e.path)).toEqual(["..notes/n.txt"]);
    expect((await readFile(dir, "..notes/n.txt")).text).toBe("note\n");
    expect((await readFile(dir, "..todo")).text).toBe("todo\n");
    for (const bad of ["..", "../outside.txt", "..notes/../../outside.txt", join(root, "outside.txt")]) await expect(readFile(dir, bad)).rejects.toMatchObject({ status: 404 });
    if (windows) return;
    await symlink(root, join(dir, "..out"));
    await expect(readFile(dir, "..out/outside.txt")).rejects.toMatchObject({ status: 404 });
  });

  test("GBK text is read as GBK; UTF-8 stays UTF-8, and a Western file is not taken for Chinese", async () => {
    const dir = await repo("gbk");
    const read = async (bytes: number[] | Uint8Array) => {
      await writeFile(join(dir, "t.txt"), new Uint8Array(bytes));
      return (await readFile(dir, "t.txt")).text;
    };
    // "你好, 朱镕基"
    const gbk = [0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0x20, 0xd6, 0xec, 0xe9, 0x46, 0xbb, 0xf9, 0x0a];
    expect(await read(gbk)).toBe("你好, 朱镕基\n");
    expect(await read(new TextEncoder().encode("你好\n"))).toBe("你好\n");
    // "déjà vu élan" in Latin-1
    expect(await read([0x64, 0xe9, 0x6a, 0xe0, 0x20, 0x76, 0x75, 0x20, 0xe9, 0x6c, 0x61, 0x6e])).toBe("d�j� vu �lan");
    // Cut at the limit through a character.
    const long = new Uint8Array(512 * 1024 + 11).fill(0x61);
    for (let i = 1; i + 1 < long.length; i += 2) long.set([0xc4, 0xe3], i);
    const text = await read(long);
    expect([text?.slice(0, 3), text?.slice(-1), text?.length]).toEqual(["a你你", "你", 1 + (512 * 1024 - 2) / 2]);
  });
});

describe("the pull request of a branch name used before", () => {
  const pr = (state: string, head: string) => JSON.stringify({ number: 7, url: "https://github.com/o/r/pull/7", title: "Old", state, isDraft: false, headRefOid: head, statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example/1", workflowName: "CI" }] });
  const other = "a".repeat(40);
  /** `gh` with one pull request, `answer`, whose commits are `commits`. */
  const gh = (answer: { state: string; head: string; commits: string[] }): GhRunner => async (_cwd, args) => ({ code: 0, out: args.includes("commits") ? JSON.stringify({ commits: answer.commits.map((oid) => ({ oid })) }) : pr(answer.state, answer.head), err: "" });

  test("a checkout: an ended one counts only with the branch's own commit in it, an open one always", async () => {
    const { dir } = await cloned("pr-reused");
    const answer = { state: "MERGED", head: other, commits: [other] };
    const p = panels(dir, gh(answer));
    // A new branch with nothing of its own, then with a commit the old pull request never had.
    expect((await p.refreshPr(1)).pr).toMatchObject({ lookup: "none", number: null });
    await writeFile(join(dir, "a.txt"), "two\n");
    const mine = await commitAll(dir, "mine");
    expect((await p.refreshPr(1)).pr).toMatchObject({ lookup: "none", number: null });
    await expect(p.prMessage(1, "checks")).rejects.toMatchObject({ status: 409, reason: "none" });
    expect((await p.facts(1)).pr).toMatchObject({ number: null });
    answer.state = "OPEN";
    expect((await p.refreshPr(1)).pr).toMatchObject({ lookup: "found", number: 7 });
    expect((await p.prMessage(1, "checks")).count).toBe(1);
    // Its own, merged by a squash: the commit is in it though it is nowhere on main.
    Object.assign(answer, { state: "MERGED", head: mine, commits: [mine] });
    expect((await p.refreshPr(1)).pr).toMatchObject({ lookup: "found", state: "merged" });
    // Reset since: what was seen in it stays known.
    await sh(dir, "reset", "-q", "--hard", "origin/main");
    expect((await p.refreshPr(1)).pr).toMatchObject({ lookup: "found", state: "merged" });
  });

  test("a worktree: no message about an ended one that is another branch's", async () => {
    const { dir } = await cloned("pr-reused-worktree");
    const w: Worktree = { id: 5, repo: dir, path: dir, branch: "work", baseRef: "origin/main", baseSha: await sh(dir, "rev-parse", "HEAD"), topicId: null, delegationId: null, agent: null, createdAt: 0, removedAt: null };
    const answer = { state: "CLOSED", head: other, commits: [other] };
    const p = panels(dir, gh(answer), w);
    await expect(p.prMessage(1, "checks")).rejects.toMatchObject({ status: 409, reason: "none" });
    answer.state = "OPEN";
    expect((await p.prMessage(1, "checks")).count).toBe(1);
  });
});
