import { describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commit, hook, look, repo, root, service, sh, tempRoot, windows } from "./testing-handin.ts";

/**
 * Committing a session's work (docs/develop.md#hand-in-commit-push-pull-request) on real git
 * repositories: what a commit holds and what it leaves alone, what refuses it, the repository's own
 * hooks, and the drafted message. The rest of the way, to a remote, is handin-remote.test.ts.
 */

tempRoot();

describe("commit", () => {
  test("only the ticked files: what else changed, or is staged, stays as it was", async () => {
    const dir = await repo("only");
    await writeFile(join(dir, "a.txt"), "two\n");
    await writeFile(join(dir, "b.txt"), "staged\n");
    await sh(dir, "add", "b.txt");
    await writeFile(join(dir, "new file [x].txt"), "new\n");
    await writeFile(join(dir, "new file x.txt"), "another\n");
    const s = service(dir);
    expect((await look(s)).files.map((f) => [f.path, f.status, f.untracked])).toEqual([["a.txt", "modified", false], ["b.txt", "modified", false], ["new file [x].txt", "added", true], ["new file x.txt", "added", true]]);
    // A name with a `[x]` is that one file, not a pattern.
    const op = await commit(s, "change a\n\n# not a comment\nwhy", ["a.txt", "new file [x].txt"]);
    expect(op).toMatchObject({ kind: "commit", state: "done", reason: null, commit: { subject: "change a", files: 2, extra: [] } });
    expect(await sh(dir, "show", "--name-only", "--format=%B|%an", "HEAD")).toBe("change a\n\n# not a comment\nwhy\n|Person\n\na.txt\nnew file [x].txt");
    expect(await sh(dir, "status", "--porcelain")).toBe('M  b.txt\n?? "new file x.txt"');
  });

  test("a deletion, a rename as its two files, and the first commit of a repository", async () => {
    const dir = await repo("renames");
    await sh(dir, "mv", "a.txt", "c.txt");
    await rm(join(dir, "b.txt"));
    const s = service(dir);
    expect((await look(s)).files.map((f) => [f.path, f.status])).toEqual([["a.txt", "deleted"], ["b.txt", "deleted"], ["c.txt", "added"]]);
    expect((await commit(s, "move")).state).toBe("done");
    expect(await sh(dir, "status", "--porcelain")).toBe("");
    expect(await sh(dir, "ls-files")).toBe("c.txt");

    const empty = join(root, "empty");
    await mkdir(empty);
    await sh(empty, "init", "-q");
    await sh(empty, "config", "user.name", "Person");
    await sh(empty, "config", "user.email", "person@example.com");
    await writeFile(join(empty, "x"), "x\n");
    await writeFile(join(empty, "y"), "y\n");
    expect(await commit(service(empty), "start", ["x"])).toMatchObject({ state: "done", commit: { files: 1, extra: [] } });
    expect(await sh(empty, "status", "--porcelain")).toBe("?? y");
  });

  test("a name changed in case only, where git takes both for one file: committed, what else is staged left alone", async () => {
    for (const edited of [false, true]) {
      const dir = await repo(`recased-${edited}`);
      await mkdir(join(dir, "Lib"));
      await writeFile(join(dir, "Lib", "Foo.ts"), "one\n");
      await sh(dir, "add", "-A");
      await sh(dir, "commit", "-q", "-m", "foo");
      // As on macOS and Windows, wherever the test runs.
      await sh(dir, "config", "core.ignorecase", "true");
      await sh(dir, "mv", "Lib/Foo.ts", "Lib/foo.ts");
      if (edited) await writeFile(join(dir, "Lib", "foo.ts"), "two\n");
      await writeFile(join(dir, "a.txt"), "staged\n");
      await sh(dir, "add", "a.txt");
      const s = service(dir);
      await hook(dir, "pre-commit", "exit 1");
      const before = await sh(dir, "status", "--porcelain");
      if (!windows) expect(await commit(s, "rename", ["Lib/Foo.ts", "Lib/foo.ts"])).toMatchObject({ state: "failed", reason: "hook" });
      expect(await sh(dir, "status", "--porcelain")).toBe(before);
      await hook(dir, "pre-commit", "git diff --cached --name-only --no-renames > .git/seen");
      expect(await commit(s, "rename", ["Lib/Foo.ts", "Lib/foo.ts"])).toMatchObject({ state: "done", commit: { files: 2, extra: [] } });
      if (!windows) expect(await Bun.file(join(dir, ".git", "seen")).text()).toBe("Lib/Foo.ts\nLib/foo.ts\n");
      expect((await sh(dir, "ls-tree", "-r", "--name-only", "HEAD")).split("\n")).toEqual(["Lib/foo.ts", "a.txt", "b.txt"]);
      expect(await sh(dir, "show", "HEAD:Lib/foo.ts")).toBe(edited ? "two" : "one");
      expect(await sh(dir, "status", "--porcelain")).toBe("M  a.txt");
    }
  });

  test("a file that was not listed, changed since, or is not changed any more refuses the commit", async () => {
    const dir = await repo("stamps");
    await writeFile(join(dir, "a.txt"), "two\n");
    const s = service(dir);
    const v = await look(s);
    const ask = { branch: "main", head: v.head, message: "m" };
    await expect(s.commit(1, { ...ask, files: [{ path: "b.txt", stamp: "gone" }] })).rejects.toMatchObject({ status: 409, reason: "changed" });
    await expect(s.commit(1, { ...ask, files: [{ path: "../only/a.txt", stamp: "gone" }] })).rejects.toMatchObject({ reason: "changed" });
    await writeFile(join(dir, "a.txt"), "six\n");
    await expect(s.commit(1, { ...ask, files: v.files })).rejects.toMatchObject({ status: 409, reason: "changed" });
    await expect(s.commit(1, { ...ask, files: [] })).rejects.toMatchObject({ status: 400 });
    await expect(s.commit(1, { ...ask, message: " \n", files: v.files })).rejects.toMatchObject({ status: 400 });
    // The agent committed meanwhile.
    await sh(dir, "commit", "-qam", "other");
    await expect(s.commit(1, { ...ask, files: v.files })).rejects.toMatchObject({ reason: "moved" });
    expect((await look(s)).files).toEqual([]);
    expect(await sh(dir, "log", "--format=%s")).toBe("other\nfirst");
  });

  test.skipIf(windows)("a hook that says no: its output, no commit, the index as it was", async () => {
    const dir = await repo("hook-no");
    await hook(dir, "pre-commit", `printf '\\033[31mlint: a.txt is wrong\\033[0m\\n' >&2; echo "token=[$SPACE_API_TOKEN]"; exit 1`);
    await writeFile(join(dir, "a.txt"), "two\n");
    await writeFile(join(dir, "n.txt"), "new\n");
    const s = service(dir, { env: () => ({ ...process.env, SPACE_API_TOKEN: "secret" }) });
    const op = await commit(s, "try");
    expect(op).toMatchObject({ state: "failed", reason: "hook" });
    expect(op.output).toContain("lint: a.txt is wrong");
    expect(op.output).not.toContain("\x1b");
    // A hook sees none of the Space's credentials.
    expect(op.output).toContain("token=[]");
    expect(await sh(dir, "status", "--porcelain")).toBe(" M a.txt\n?? n.txt");
    // Kept, so a page opened again shows it.
    expect((await look(s)).op).toEqual(op);
  });

  test.skipIf(windows)("a file the repository's own hook adds to the commit is named", async () => {
    const dir = await repo("hook-adds");
    await hook(dir, "pre-commit", "echo made > made.txt; git add made.txt");
    await writeFile(join(dir, "a.txt"), "two\n");
    expect(await commit(service(dir), "with a hook")).toMatchObject({ state: "done", commit: { files: 2, extra: ["made.txt"] } });
  });

  test.skipIf(windows)("a slow hook: the request answers while it runs, a second one is refused, the end is read later; past the limit it is stopped", async () => {
    const dir = await repo("hook-slow");
    await hook(dir, "pre-commit", "echo checking; while [ ! -f go ]; do sleep 0.05; done");
    await writeFile(join(dir, ".git", "info", "exclude"), "go\n");
    await writeFile(join(dir, "a.txt"), "two\n");
    const s = service(dir, { waitMs: 300 });
    const op = await commit(s, "slow");
    expect(op).toMatchObject({ state: "running", endedAt: null });
    let v = await look(s);
    for (let i = 0; i < 100 && !v.op?.output; i++) v = await (await Bun.sleep(50), look(s));
    expect(v.op).toMatchObject({ id: op.id, state: "running", output: "checking" });
    await expect(s.commit(1, { branch: "main", head: v.head, message: "again", files: v.files })).rejects.toMatchObject({ status: 409, reason: "busy" });
    await writeFile(join(dir, "go"), "");
    let last = (await look(s)).op;
    for (let i = 0; i < 100 && last?.state === "running"; i++) {
      await Bun.sleep(50);
      last = (await look(s)).op;
    }
    expect(last).toMatchObject({ id: op.id, state: "done", commit: { subject: "slow" } });

    await rm(join(dir, "go"));
    await writeFile(join(dir, "a.txt"), "three\n");
    expect(await commit(service(dir, { limitMs: 400 }), "too slow")).toMatchObject({ state: "failed", reason: "timeout" });
    expect(await sh(dir, "log", "-1", "--format=%s")).toBe("slow");
  });

  test("no name to commit as, a merge half done, files in conflict, a detached HEAD, a folder git does not know", async () => {
    const dir = await repo("states");
    await sh(dir, "config", "--unset", "user.name");
    await sh(dir, "config", "--unset", "user.email");
    await sh(dir, "config", "user.useConfigOnly", "true");
    await writeFile(join(dir, "a.txt"), "two\n");
    const env = () => ({ ...process.env, GIT_CONFIG_GLOBAL: join(root, "none"), GIT_CONFIG_NOSYSTEM: "1", EMAIL: undefined });
    expect(await commit(service(dir, { env }), "who")).toMatchObject({ state: "failed", reason: "identity" });

    await sh(dir, "config", "user.name", "Person");
    await sh(dir, "config", "user.email", "person@example.com");
    await sh(dir, "checkout", "-q", "-b", "side");
    await sh(dir, "commit", "-qam", "side");
    await sh(dir, "checkout", "-q", "main");
    await writeFile(join(dir, "a.txt"), "three\n");
    await sh(dir, "commit", "-qam", "main");
    await sh(dir, "merge", "side").catch(() => {});
    const s = service(dir);
    expect((await look(s)).blocked).toBe("conflicts");
    await expect(commit(s, "no")).rejects.toMatchObject({ status: 409, reason: "conflicts" });
    await sh(dir, "add", "a.txt");
    expect((await look(s)).blocked).toBe("merge");
    await expect(commit(s, "no")).rejects.toMatchObject({ reason: "merge" });
    await sh(dir, "merge", "--abort");

    await sh(dir, "checkout", "-q", "--detach");
    const v = await look(s);
    expect([v.branch, v.remote]).toEqual([null, null]);
    await expect(s.commit(1, { branch: "main", head: v.head, message: "m", files: [{ path: "a.txt", stamp: "x" }] })).rejects.toMatchObject({ reason: "detached" });

    const plain = join(root, "plain");
    await mkdir(plain);
    expect(await service(plain).view(1)).toEqual({ git: false, op: null });
    await expect(service(plain).push(1, { branch: "main", head: null, toDefault: true })).rejects.toMatchObject({ reason: "not-git" });
  });

  test("nothing starts while a rewind changes the files", async () => {
    const dir = await repo("rewinding");
    await writeFile(join(dir, "a.txt"), "two\n");
    await expect(commit(service(dir, { busy: () => "a rewind is changing this session's files" }), "m")).rejects.toMatchObject({ status: 409, reason: "busy" });
  });

  test("a drafted message: the chosen files' lines, never a secret file's; the model's refusal is said", async () => {
    const dir = await repo("draft");
    await writeFile(join(dir, "a.txt"), "two\n");
    await writeFile(join(dir, "b.txt"), "not chosen\n");
    await writeFile(join(dir, ".env"), "KEY=hunter2\n");
    let asked = "";
    const s = service(dir, { ask: async (prompt) => ((asked = prompt), { ok: true, text: "```\nchange a\n```" }) });
    expect((await look(s)).canDraft).toBe(true);
    expect(await s.draft(1, ["a.txt", ".env"])).toEqual({ message: "change a" });
    expect(asked).toContain("- first");
    expect(asked).toContain("+two");
    expect(asked).toContain(".env");
    expect(asked).not.toContain("hunter2");
    expect(asked).not.toContain("not chosen");
    await expect(service(dir, { ask: async () => ({ ok: false, error: "not signed in" }) }).draft(1, ["a.txt"])).rejects.toMatchObject({ status: 502, message: "not signed in" });
    await expect(service(dir).draft(1, ["a.txt"])).rejects.toMatchObject({ status: 409 });
  });
});
