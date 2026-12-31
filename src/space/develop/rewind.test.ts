import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAgentRoutes } from "../agents/api.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SessionStore } from "../agents/sessions.ts";
import { fakeChatBin, withoutDotenv } from "../agents/testing-chat.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { chatArgs } from "../runtimes/claude-code.ts";
import { createSessionStore } from "../harness/session.ts";
import { harnessHome } from "../runtimes/harness-transcript.ts";
import { claudeLiveArgs } from "../runtimes/claude-live.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { claudeTranscriptPath } from "../runtimes/transcripts.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createDevelopRoutes } from "./api.ts";
import { KEEP, RewindError, dropAll, isPersonLine, listPoints, plan, prune, recordUndo, restore, snapshotsOfLines } from "./rewind.ts";
import { createDevelopRewindRoutes } from "./rewind-api.ts";
import { RewindService, RewindStore } from "./rewind-service.ts";
import { DevelopService } from "./service.ts";
import { prepare, record } from "./snapshots.ts";
import { DevelopStore } from "./store.ts";

/**
 * Checkpoints and rewind (docs/develop.md#checkpoints-and-rewind) on real git repositories in a
 * temporary folder: every kind of change put back (modified, created, deleted, renamed, a mode, an
 * untracked file), ignored files and the person's index, stash, branches and commits left alone, the
 * undo point restoring the files byte for byte, every refusal leaving everything as it was, the caps
 * and pruning, which snapshot belongs to which turn (a forked session's copied history included), and
 * the routes: owner only, refused while a turn runs, a conversation rewind's next turn resuming at the
 * earlier message through the chat route.
 */

setDefaultTimeout(60_000);
const posix = process.platform !== "win32";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}

let root = "";
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-rewind-")));
});
afterAll(() => removeTemp(root));

/** `git init` without line-ending conversion (Git for Windows turns `core.autocrlf` on): the files' bytes are compared. */
async function init(dir: string): Promise<void> {
  await git(dir, "init", "-q");
  await git(dir, "config", "core.autocrlf", "false");
}

/** A repository with one commit on main: a.txt, b.txt, c.txt, run.sh, .gitignore (ignores *.log and build/). */
async function repo(name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await init(dir);
  await writeFile(join(dir, "a.txt"), "one\ntwo\nthree\n");
  await writeFile(join(dir, "b.txt"), "bee\n");
  await writeFile(join(dir, "c.txt"), "sea\n");
  await writeFile(join(dir, "run.sh"), "#!/bin/sh\necho hi\n");
  await writeFile(join(dir, ".gitignore"), "*.log\nbuild/\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "first");
  return dir;
}

/** Every file under `dir` but .git: its bytes (a link: its target) and, on POSIX, its mode. */
async function files(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string) => {
    for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === ".git") continue;
      const full = join(dir, r);
      const st = await lstat(full);
      if (st.isDirectory()) await walk(r);
      else if (st.isSymbolicLink()) out[r] = `link:${await readlink(full)}`;
      else out[r] = `${posix ? (st.mode & 0o777).toString(8) : ""}:${Buffer.from(await readFile(full)).toString("base64")}`;
    }
  };
  await walk("");
  return out;
}

/** What a restore must never change: the index, HEAD, branches and tags, the stash. */
async function personState(dir: string) {
  return {
    index: await git(dir, "ls-files", "--stage"),
    staged: await git(dir, "--no-optional-locks", "diff", "--cached", "--name-status"),
    head: await git(dir, "rev-parse", "HEAD"),
    branch: await git(dir, "symbolic-ref", "HEAD"),
    refs: await git(dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/remotes"),
    stash: await git(dir, "stash", "list"),
  };
}

/** Session `session`'s next turn snapshot of `dir` now. */
async function snap(dir: string, session: number, runId = `run-${Math.random().toString(36).slice(2, 8)}`) {
  const p = await prepare(dir);
  const r = await record(p!, session, runId);
  // As the routes read it back: with the branch and the instant its message body carries.
  return (await listPoints(dir, session)).find((x) => x.id === `turn:${r.n}`)!;
}

describe("restoring the files", () => {
  test("every kind of change goes back; ignored files, the index, HEAD, branches, the stash and commits stay; undo restores byte for byte", async () => {
    const dir = await repo("kinds");
    await git(dir, "stash", "list");
    // The person had something stashed and an untracked file of their own before the turn.
    await writeFile(join(dir, "a.txt"), "stashed\n");
    await git(dir, "stash", "-q");
    await writeFile(join(dir, "mine.txt"), "my notes\n");
    const before = await files(dir);
    const s1 = await snap(dir, 7);

    // What the later turns did: modify, create (untracked, in a new folder), delete, rename, change a
    // mode, write an ignored file, stage a change, and commit a new file.
    await writeFile(join(dir, "a.txt"), "one\nTWO\nthree\nfour\n");
    await mkdir(join(dir, "src", "deep"), { recursive: true });
    await writeFile(join(dir, "src", "deep", "new.ts"), "export const x = 1;\n");
    await rm(join(dir, "b.txt"));
    await git(dir, "mv", "c.txt", "d.txt");
    // Git keeps the executable bit only: the change flips it and leaves the other bits as the umask made them.
    if (posix) await chmod(join(dir, "run.sh"), (await lstat(join(dir, "run.sh"))).mode & 0o777 | 0o111);
    await writeFile(join(dir, "debug.log"), "ignored output\n");
    await mkdir(join(dir, "build"), { recursive: true });
    await writeFile(join(dir, "build", "out.js"), "ignored build\n");
    await writeFile(join(dir, "e.txt"), "committed later\n");
    await git(dir, "add", "e.txt");
    await git(dir, "commit", "-q", "-m", "a commit made after the turn");
    await git(dir, "add", "a.txt");
    const commit = await git(dir, "rev-parse", "HEAD");
    const later = await files(dir);
    const person = await personState(dir);

    const p = await plan(dir, dir, s1);
    expect(p.refusal).toBeNull();
    expect(p.commitsAfter).toBe(1);
    const by = Object.fromEntries(p.files.map((f) => [f.path, f.action]));
    expect(by).toEqual({ "a.txt": "change", "b.txt": "restore", "c.txt": "restore", "d.txt": "remove", "e.txt": "remove", "src/deep/new.ts": "remove", ...(posix ? { "run.sh": "change" } : {}) });
    expect(p.counts).toEqual({ change: posix ? 2 : 1, remove: 3, restore: 2 });
    // The staged paths the rewind writes stay staged: said in the preview.
    expect(p.staged).toEqual(["a.txt"]);
    expect(p.files.find((f) => f.path === "a.txt")).toMatchObject({ additions: 1, deletions: 2 });

    const done = await restore(dir, dir, 7, s1, "rewind to before turn 1");
    expect(done.exact).toBe(true);
    const now = await files(dir);
    // The tracked and untracked files are as they were before the turn ...
    for (const f of ["a.txt", "b.txt", "c.txt", "run.sh", ".gitignore", "mine.txt"]) expect(now[f]).toBe(before[f]);
    expect(now["d.txt"]).toBeUndefined();
    expect(now["e.txt"]).toBeUndefined();
    expect(now["src/deep/new.ts"]).toBeUndefined();
    // ... the folders that held only removed files are gone, the ignored files are there untouched ...
    expect(await lstat(join(dir, "src")).catch(() => null)).toBeNull();
    expect(now["debug.log"]).toBe(later["debug.log"]);
    expect(now["build/out.js"]).toBe(later["build/out.js"]);
    // ... and the index, HEAD, the branch, the commit made since and the stash are as they were.
    expect(await personState(dir)).toEqual(person);
    expect(await git(dir, "cat-file", "-t", commit)).toBe("commit");

    // Undo: the undo point taken just before puts every file back, byte for byte and mode for mode.
    const undo = (await listPoints(dir, 7)).find((x) => x.id === done.undo.id)!;
    expect(undo).toMatchObject({ kind: "undo", trigger: "rewind to before turn 1", branch: "refs/heads/main" });
    const back = await restore(dir, dir, 7, undo, "undo rewind");
    expect(back.exact).toBe(true);
    expect(await files(dir)).toEqual(later);
    expect(await personState(dir)).toEqual(person);
    // Each restore kept the files as they were first: two undo points now.
    expect((await listPoints(dir, 7)).filter((x) => x.kind === "undo").map((x) => x.n)).toEqual([1, 2]);
  });

  test.skipIf(!posix)("a symbolic link and a file that became one go back", async () => {
    const dir = await repo("links");
    await symlink("a.txt", join(dir, "to-a"));
    const before = await files(dir);
    const s1 = await snap(dir, 1);
    await rm(join(dir, "to-a"));
    await writeFile(join(dir, "to-a"), "now a file\n");
    await rm(join(dir, "b.txt"));
    await symlink("c.txt", join(dir, "b.txt"));
    const done = await restore(dir, dir, 1, s1, "t");
    expect(done.exact).toBe(true);
    expect(await files(dir)).toEqual(before);
  });

  test("only files under the session's directory change in a project inside its repository", async () => {
    const dir = await repo("sub");
    await mkdir(join(dir, "app"), { recursive: true });
    await writeFile(join(dir, "app", "x.txt"), "x1\n");
    const s1 = await snap(dir, 1);
    await writeFile(join(dir, "app", "x.txt"), "x2\n");
    await writeFile(join(dir, "app", "y.txt"), "y\n");
    await writeFile(join(dir, "a.txt"), "outside changed\n");
    const p = await plan(dir, join(dir, "app"), s1);
    expect(p.prefix).toBe("app");
    expect(p.files.map((f) => f.path).sort()).toEqual(["app/x.txt", "app/y.txt"]);
    await restore(dir, join(dir, "app"), 1, s1, "t");
    expect(await readFile(join(dir, "app", "x.txt"), "utf8")).toBe("x1\n");
    expect(await lstat(join(dir, "app", "y.txt")).catch(() => null)).toBeNull();
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("outside changed\n");
  });

  test("line endings come back as they were where git converts them (core.autocrlf)", async () => {
    const dir = await repo("crlf");
    await git(dir, "config", "core.autocrlf", "true");
    // A file git checked out converted, one an agent wrote with "\n", one with "\r\n" that git has not seen.
    await rm(join(dir, "b.txt"));
    await git(dir, "checkout", "--", "b.txt");
    await writeFile(join(dir, "lf.txt"), "lf\n");
    await writeFile(join(dir, "crlf.txt"), "crlf\r\n");
    const before = await files(dir);
    expect(before["b.txt"]).toEndWith(Buffer.from("bee\r\n").toString("base64"));
    const s1 = await snap(dir, 1);
    for (const f of ["a.txt", "b.txt", "lf.txt", "crlf.txt"]) await writeFile(join(dir, f), "changed\n");
    const done = await restore(dir, dir, 1, s1, "t");
    expect(done.exact).toBe(true);
    expect(await files(dir)).toEqual(before);
  });

  test("a repository without a commit yet", async () => {
    const dir = join(root, "empty");
    await mkdir(dir, { recursive: true });
    await init(dir);
    await writeFile(join(dir, "first.txt"), "1\n");
    const s1 = await snap(dir, 1);
    expect(s1.head).toBeNull();
    await writeFile(join(dir, "first.txt"), "2\n");
    await writeFile(join(dir, "second.txt"), "2\n");
    const done = await restore(dir, dir, 1, s1, "t");
    expect(done.exact).toBe(true);
    expect(await readFile(join(dir, "first.txt"), "utf8")).toBe("1\n");
    expect(await lstat(join(dir, "second.txt")).catch(() => null)).toBeNull();
  });
});

describe("untracked files too large for a snapshot", () => {
  const LARGE = 21 * 1024 * 1024;
  const size = async (dir: string, f: string) => (await lstat(join(dir, f)).catch(() => null))?.size ?? null;

  test("none is written to the repository; a rewind neither removes, overwrites nor claims one, whichever side of the limit it was on", async () => {
    const dir = await repo("large");
    await writeFile(join(dir, "always.bin"), "");
    await truncate(join(dir, "always.bin"), LARGE);
    await writeFile(join(dir, "shrinks.bin"), "");
    await truncate(join(dir, "shrinks.bin"), LARGE);
    await writeFile(join(dir, "deleted.bin"), "");
    await truncate(join(dir, "deleted.bin"), LARGE);
    await writeFile(join(dir, "grows.txt"), "small then\n");
    const s1 = await snap(dir, 1);
    expect(s1.leftOut).toEqual(["always.bin", "deleted.bin", "shrinks.bin"]);
    expect((await git(dir, "ls-tree", "-r", "--name-only", s1.tree)).split("\n")).not.toContain("always.bin");

    await truncate(join(dir, "always.bin"), LARGE + 1);
    await writeFile(join(dir, "shrinks.bin"), "small now\n");
    await rm(join(dir, "deleted.bin"));
    await truncate(join(dir, "grows.txt"), LARGE);
    await writeFile(join(dir, "new.bin"), "");
    await truncate(join(dir, "new.bin"), LARGE);
    await writeFile(join(dir, "a.txt"), "changed\n");
    const large = async () => Object.fromEntries(await Promise.all(["always.bin", "shrinks.bin", "deleted.bin", "grows.txt", "new.bin"].map(async (f) => [f, await size(dir, f)])));
    const now = await large();

    const p = await plan(dir, dir, s1);
    expect(p.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(p.leftOut).toEqual([{ path: "always.bin", gone: false }, { path: "deleted.bin", gone: true }, { path: "grows.txt", gone: false }, { path: "new.bin", gone: false }, { path: "shrinks.bin", gone: false }]);
    const done = await restore(dir, dir, 1, s1, "t");
    expect(done).toMatchObject({ exact: true, differ: [] });
    expect(await large()).toEqual(now);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    // Undo leaves them alone too.
    const undo = (await listPoints(dir, 1)).find((x) => x.id === done.undo.id)!;
    expect(undo.leftOut).toEqual(["always.bin", "grows.txt", "new.bin"]);
    expect((await restore(dir, dir, 1, undo, "undo")).exact).toBe(true);
    expect(await large()).toEqual(now);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("changed\n");
  });

  test("a large tracked file still goes back, and a name git would read as a pattern is left out as itself", async () => {
    const dir = await repo("large-tracked");
    await truncate(join(dir, "b.txt"), LARGE);
    await writeFile(join(dir, "[ab].txt"), "");
    await truncate(join(dir, "[ab].txt"), LARGE);
    const s1 = await snap(dir, 1);
    expect(s1.leftOut).toEqual(["[ab].txt"]);
    await writeFile(join(dir, "b.txt"), "bee\n");
    await restore(dir, dir, 1, s1, "t");
    expect(await size(dir, "b.txt")).toBe(LARGE);
  });
});

describe("refusals leave everything as it was", () => {
  const refused = async (dir: string, s: Awaited<ReturnType<typeof snap>>, reason: string) => {
    const filesBefore = await files(dir);
    const pointsBefore = (await listPoints(dir, 1)).length;
    const err = await restore(dir, dir, 1, s, "t").then(() => null, (e: RewindError) => e);
    expect(err).toBeInstanceOf(RewindError);
    expect(err?.reason).toBe(reason);
    expect(err?.status).toBe(409);
    expect(await files(dir)).toEqual(filesBefore);
    // No undo point either: nothing was done.
    expect((await listPoints(dir, 1)).length).toBe(pointsBefore);
    return err!;
  };

  test("HEAD on another branch than when the snapshot was taken", async () => {
    const dir = await repo("branch");
    const s1 = await snap(dir, 1);
    await git(dir, "checkout", "-q", "-b", "other");
    await writeFile(join(dir, "a.txt"), "on other\n");
    expect((await refused(dir, s1, "branch-changed")).message).toContain("other");
    // Back on main the same snapshot can be restored.
    await git(dir, "checkout", "-q", "-f", "main");
    expect((await plan(dir, dir, s1)).refusal).toBeNull();
  });

  test("a merge in progress, then conflicts in the index", async () => {
    const dir = await repo("merge");
    await git(dir, "checkout", "-q", "-b", "side");
    await writeFile(join(dir, "a.txt"), "side\n");
    await git(dir, "commit", "-q", "-am", "side");
    await git(dir, "checkout", "-q", "main");
    await writeFile(join(dir, "a.txt"), "main\n");
    await git(dir, "commit", "-q", "-am", "main");
    const s1 = await snap(dir, 1);
    await git(dir, "merge", "-q", "side").catch(() => "conflict");
    await refused(dir, s1, "in-progress");
    await git(dir, "merge", "--abort");
    expect((await plan(dir, dir, s1)).refusal).toBeNull();
  });

  test("a branch moved back past the snapshot's commit", async () => {
    const dir = await repo("reset");
    await writeFile(join(dir, "a.txt"), "second\n");
    await git(dir, "commit", "-q", "-am", "second");
    const s1 = await snap(dir, 1);
    await git(dir, "reset", "-q", "--hard", "HEAD~1");
    await refused(dir, s1, "history-moved");
  });

  test("an ignored file where the snapshot has a file", async () => {
    const dir = await repo("ignored");
    await mkdir(join(dir, "keep"), { recursive: true });
    await writeFile(join(dir, "keep", "notes.txt"), "tracked\n");
    const s1 = await snap(dir, 1);
    await rm(join(dir, "keep", "notes.txt"));
    await writeFile(join(dir, ".gitignore"), "*.log\nbuild/\nkeep/\n");
    await writeFile(join(dir, "keep", "secret.txt"), "ignored now\n");
    // keep/notes.txt must come back, but keep/ is an ignored folder holding a file: it is left alone and the restore says so.
    await mkdir(join(dir, "keep", "notes.txt"), { recursive: true });
    await writeFile(join(dir, "keep", "notes.txt", "inside.txt"), "ignored\n");
    await refused(dir, s1, "ignored-in-the-way");
  });

  test("the files changed since the preview", async () => {
    const dir = await repo("stale");
    const s1 = await snap(dir, 1);
    await writeFile(join(dir, "a.txt"), "x\n");
    const p = await plan(dir, dir, s1);
    await writeFile(join(dir, "a.txt"), "y\n");
    const err = await restore(dir, dir, 1, s1, "t", { expect: p.now }).then(() => null, (e: RewindError) => e);
    expect(err?.reason).toBe("changed");
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("y\n");
  });
});

describe("housekeeping", () => {
  test("a session's turns without a snapshot are kept for the page, the newest 200, and go with it", () => {
    const db = new Database(":memory:");
    const sessions = new DevelopStore(db);
    const store = new RewindStore(db);
    const project = sessions.addProject("/p", "p");
    const s = sessions.addSession({ projectId: project.id, cwd: "/p", worktreeId: null, title: "", model: null, permission: "ask", effort: null });
    for (let i = 1; i <= 201; i++) store.addMissed(s.id, { runId: `r${i}`, at: i, why: i % 2 ? "late" : "failed" });
    expect(store.missed(s.id)).toHaveLength(200);
    expect(store.missed(s.id).slice(0, 2)).toEqual([{ runId: "r201", at: 201, why: "late" }, { runId: "r200", at: 200, why: "failed" }]);
    sessions.removeSession(s.id);
    expect(store.missed(s.id)).toEqual([]);
  });

  test("the caps drop the oldest undo points first, never the newest; a deleted session's refs all go", async () => {
    const dir = await repo("caps");
    for (let i = 0; i < 4; i++) await snap(dir, 3);
    const tree = await git(dir, "write-tree");
    for (let i = 0; i < 5; i++) await recordUndo(dir, 3, { tree, leftOut: [] }, `undo ${i}`);
    expect(await prune(dir, 3, { undo: 2, turns: 3 })).toEqual(["undo:1", "undo:2", "undo:3", "turn:1"]);
    expect((await listPoints(dir, 3)).map((p) => p.id)).toEqual(["turn:2", "turn:3", "turn:4", "undo:4", "undo:5"]);
    // A cap of 0 still keeps the newest.
    await prune(dir, 3, { undo: 0, turns: 0 });
    expect((await listPoints(dir, 3)).map((p) => p.id)).toEqual(["turn:4", "undo:5"]);
    expect(KEEP).toEqual({ undo: 20, turns: 200 });
    await snap(dir, 4);
    expect(await dropAll(dir, 3)).toBe(2);
    expect(await listPoints(dir, 3)).toEqual([]);
    // Another session's refs are not touched.
    expect((await listPoints(dir, 4)).length).toBe(1);
  });
});

test("a line is the person's by what they wrote, not by its first character", () => {
  const line = (content: unknown) => ({ type: "user", message: { content } });
  expect(isPersonLine(line("<div> does not centre"))).toBe(true);
  expect(isPersonLine(line([{ type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "go on" }]))).toBe(true);
  expect(isPersonLine(line("<system-reminder>x</system-reminder>"))).toBe(false);
});

describe("which snapshot belongs to which turn", () => {
  const user = (uuid: string, at: number, content: unknown = `msg ${uuid}`) => ({ type: "user", uuid, timestamp: new Date(at).toISOString(), message: { content } });
  const reply = (uuid: string, at: number) => ({ type: "assistant", uuid, timestamp: new Date(at).toISOString(), message: { content: [{ type: "text", text: "ok" }] } });

  test("by time, per session: copied and older turns get none, a steered message and a tool result get none, a turn without its line leaves its snapshot unplaced", () => {
    const lines = [
      // Copied from the conversation this session was forked from, or from before snapshots existed.
      user("u0", 1_000), reply("a0", 1_500),
      // Turn with snapshot 1 (taken at 10_000).
      user("u1", 10_100), reply("a1", 10_200),
      { type: "user", uuid: "r1", timestamp: new Date(10_300).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] } },
      user("steer", 10_400, "and also this"),
      reply("a1b", 10_500),
      // Snapshot 2 (20_000): its turn failed before the runtime wrote the message. Snapshot 3 (30_000): this turn.
      user("u3", 30_100), reply("a3", 30_200),
      user("meta", 30_300, "<command-name>/compact</command-name>"),
    ];
    const map = snapshotsOfLines(lines, [{ n: 1, atMs: 10_000 }, { n: 2, atMs: 20_000 }, { n: 3, atMs: 30_000 }]);
    expect([...map.entries()]).toEqual([[2, 1], [7, 3]]);
  });

  test("a forked session: its own snapshots start after the copied history", () => {
    const copied = [user("p1", 1_000), reply("pa1", 1_100), user("p2", 2_000), reply("pa2", 2_100)];
    const own = [user("f1", 50_100), reply("fa1", 50_200)];
    expect([...snapshotsOfLines([...copied, ...own], [{ n: 1, atMs: 50_000 }]).entries()]).toEqual([[4, 1]]);
  });
});

describe("the Claude Code arguments of a rewound conversation", () => {
  test("a fork that ends at an earlier message: --resume, --fork-session, --resume-session-at", () => {
    const turn = { message: "m", sessionId: "s-1", fork: true, resumeAt: "a-9", cwd: "/w" } as const;
    for (const args of [claudeLiveArgs(turn), chatArgs(turn)]) {
      const i = args.indexOf("--resume");
      expect(args.slice(i, i + 5)).toEqual(["--resume", "s-1", "--fork-session", "--resume-session-at", "a-9"]);
    }
    // Without a fork it is never passed: a resume at an earlier message would cut the original.
    expect(claudeLiveArgs({ message: "m", sessionId: "s-1", resumeAt: "a-9", cwd: "/w" })).not.toContain("--resume-session-at");
  });
});

describe("the routes", () => {
  let home = "";
  let project = "";
  let base = "";
  let server: ReturnType<typeof Bun.serve>;
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  const store = new DevelopStore(db);
  const running = new Set<string>();
  let develop: DevelopService;
  let rewind: RewindService;

  beforeAll(async () => {
    home = join(root, "home");
    project = await repo("routes");
    const ws = workspacePaths(home);
    const runtimes = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: withoutDotenv(fakeChatBin("echo")), chatArgs: [] }, { name: "space", kind: "space-harness", gateway: "space" }] });
    // A run named in `running` reads as running, as the registry's would while a turn goes on.
    const runsPort = { get: (id: string) => (running.has(id) ? { status: "running" as const } : runs.get(id)) } as unknown as RunRegistry;
    rewind = new RewindService({ store, rewinds: new RewindStore(db), runs: runsPort, runtimeKind: (n) => runtimes.get(n)?.kind, claudeHome: home });
    develop = new DevelopService({ store, runs, rewind, worktrees: { add: async () => { throw new Error("no worktrees here"); }, get: () => undefined } });
    const caller = async (req: Request) => (req.headers.get("x-test-app") ? "some-app" : null);
    const routes = { ...createAgentRoutes({ ws, registry: new AppRegistry(), layout: new LayoutStore(db), sessions: new SessionStore(db), runtimes, runs, defaultModel: "sonnet", home, develop }), ...createDevelopRoutes({ service: develop, claudeHome: home, rewind, callerApp: caller }), ...createDevelopRewindRoutes({ rewind, callerApp: caller }) };
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    server.stop(true);
    develop.close();
    await runs.shutdown(0);
    db.close();
  });

  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> => {
    const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as T };
  };

  /** A session with a conversation of three turns on disk, each with its snapshot, the files changed by each. */
  async function seeded(): Promise<{ id: number; sid: string; uuids: string[] }> {
    const projectId = (await call<{ project: { id: number } }>("POST", "/api/develop/projects", { path: project })).body.project?.id ?? store.projects()[0]!.id;
    const id = (await call<{ session: { id: number } }>("POST", "/api/develop/sessions", { project: projectId, mode: "checkout" })).body.session.id;
    const sid = `cafe0000-0000-4000-8000-00000000000${id}`;
    store.updateSession(id, { sid, runtime: "claude" });
    const lines: unknown[] = [];
    const uuids: string[] = [];
    let t = Date.now() - 60_000;
    for (let k = 1; k <= 3; k++) {
      const s = await prepare(project);
      s!.at = t;
      await record(s!, id, `run-${k}`);
      uuids.push(`u${k}-${id}`);
      lines.push({ type: "user", uuid: `u${k}-${id}`, timestamp: new Date(t + 100).toISOString(), message: { content: `turn ${k}` } });
      lines.push({ type: "assistant", uuid: `a${k}-${id}`, timestamp: new Date(t + 200).toISOString(), message: { content: [{ type: "text", text: `did ${k}` }] } });
      await writeFile(join(project, `turn${k}-${id}.txt`), `by turn ${k}\n`);
      t += 10_000;
    }
    const file = claudeTranscriptPath(project, sid, home);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n"));
    return { id, sid, uuids };
  }

  test("the transcript route places each turn's snapshot on its message", async () => {
    const s = await seeded();
    const r = await call<{ events: { uuid?: string; snapshot?: number }[] }>("GET", `/api/develop/sessions/${s.id}/transcript`);
    expect(r.body.events.filter((e) => e.snapshot).map((e) => [e.uuid, e.snapshot])).toEqual([[s.uuids[0], 1], [s.uuids[1], 2], [s.uuids[2], 3]]);
  });

  test("a conversation rewind never resumes at a branch left behind in the CLI", async () => {
    const s = await seeded();
    const file = claudeTranscriptPath(project, s.sid, home);
    const lines = (await Bun.file(file).text()).split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    // Turn 3 was written after going back to turn 1's answer: turn 2 is left behind.
    const parents = [null, `u1-${s.id}`, `a1-${s.id}`, `u2-${s.id}`, `a1-${s.id}`, `u3-${s.id}`];
    await writeFile(file, lines.map((l, i) => JSON.stringify({ ...l, parentUuid: parents[i] })).join("\n"));
    expect((await call("POST", `/api/develop/sessions/${s.id}/rewind`, { turn: s.uuids[2], what: "conversation" })).status).toBe(200);
    expect(rewind.forkAt(s.id)).toBe(`a1-${s.id}`);
  });

  test("preview, rewind both, the strip's undo; refused while a turn runs and for another app", async () => {
    const s = await seeded();
    const before2 = await files(project);
    // Not for an app's token.
    expect((await call("GET", `/api/develop/sessions/${s.id}/rewind`, undefined, { "x-test-app": "1" })).status).toBe(403);
    const pv = await call<{ preview: { files: { ok: boolean }; conversation: { ok: boolean; how?: string }; plan: { now: string; counts: Record<string, number> } } }>("POST", `/api/develop/sessions/${s.id}/rewind/preview`, { turn: s.uuids[1] });
    expect(pv.body.preview.files.ok).toBe(true);
    expect(pv.body.preview.conversation).toMatchObject({ ok: true, how: "fork" });
    expect(pv.body.preview.plan.counts.remove).toBeGreaterThanOrEqual(2);

    // While a turn runs: refused, nothing changes.
    store.updateSession(s.id, { runId: "busy-run" });
    running.add("busy-run");
    const busy = await call<{ reason: string }>("POST", `/api/develop/sessions/${s.id}/rewind`, { turn: s.uuids[1], what: "both" });
    expect(busy.status).toBe(409);
    expect(busy.body.reason).toBe("running");
    expect(await files(project)).toEqual(before2);
    running.delete("busy-run");

    const done = await call<{ record: { undo: string; open: boolean; what: string } }>("POST", `/api/develop/sessions/${s.id}/rewind`, { turn: s.uuids[1], what: "both", expect: pv.body.preview.plan.now });
    expect(done.status).toBe(200);
    expect(done.body.record).toMatchObject({ what: "both", open: true });
    // The files are as before turn 2: turn 2's and 3's files are gone, turn 1's stays.
    const now = await files(project);
    expect(now[`turn1-${s.id}.txt`]).toBeDefined();
    expect(now[`turn2-${s.id}.txt`]).toBeUndefined();
    expect(now[`turn3-${s.id}.txt`]).toBeUndefined();
    // The conversation forks at turn 1's reply on the next turn; until then the transcript stops there.
    const session = store.session(s.id)!;
    expect(session).toMatchObject({ sid: null, forkSid: s.sid });
    expect(rewind.forkAt(s.id)).toBe(`a1-${s.id}`);
    const shown = (await call<{ events: { uuid?: string }[] }>("GET", `/api/develop/sessions/${s.id}/transcript`)).body.events.map((e) => e.uuid);
    expect(shown).toEqual([s.uuids[0], `a1-${s.id}`]);
    expect((await call<{ open: { id: number } | null }>("GET", `/api/develop/sessions/${s.id}/rewind`)).body.open).not.toBeNull();

    // Undo: the files and the conversation as they were.
    const undo = await call<{ exact: boolean }>("POST", `/api/develop/sessions/${s.id}/rewind/undo`);
    expect(undo.body.exact).toBe(true);
    expect(await files(project)).toEqual(before2);
    expect(store.session(s.id)).toMatchObject({ sid: s.sid, forkSid: null });
    expect((await call("POST", `/api/develop/sessions/${s.id}/rewind/undo`)).status).toBe(409);
    // Restore points list the turns and the two undo points (before the rewind, before the undo).
    const pts = (await call<{ points: { id: string; trigger: string | null }[] }>("GET", `/api/develop/sessions/${s.id}/rewind`)).body.points.map((p) => p.id).sort();
    expect(pts).toEqual(["turn:1", "turn:2", "turn:3", "undo:1", "undo:2"]);
  });

  test("a conversation of the Space harness: its own record is the transcript, and goes back to a message", async () => {
    const id = (await seeded()).id;
    const kept = createSessionStore(harnessHome()).create({ cwd: project });
    const say = (role: "user" | "assistant", text: string) => kept.append({ type: "message", message: { role, content: [{ type: "text", text }] } }).uuid;
    const written = [say("user", "one"), say("assistant", "did one"), say("user", "two"), say("assistant", "did two")];
    store.updateSession(id, { sid: kept.head.id, runtime: "space" });
    const shown = async () => (await call<{ events: { uuid?: string }[] }>("GET", `/api/develop/sessions/${id}/transcript`)).body.events.map((e) => e.uuid);
    expect(await shown()).toEqual(written);
    expect((await call("POST", `/api/develop/sessions/${id}/rewind`, { turn: written[2], what: "conversation" })).status).toBe(200);
    expect(rewind.forkAt(id)).toBe(written[1]!);
    expect(await shown()).toEqual(written.slice(0, 2));
  });

  test("a turn that starts after the preview refuses the rewind; a rewind that starts during a turn's snapshot refuses the turn", async () => {
    const s = await seeded();
    store.updateSession(s.id, { runId: "late-run" });
    const before = await files(project);
    // Not running at the preview's look, running from the next one on.
    let looks = 0;
    const late = (what: number) => new RewindService({ store, rewinds: new RewindStore(db), runs: { get: () => (++looks > what ? { status: "running" as const } : undefined) } as unknown as RunRegistry, runtimeKind: () => "claude-code", claudeHome: home });
    for (const what of ["both", "files", "conversation"] as const) {
      const others = store.sessions().filter((x) => x.id !== s.id && x.runId).length;
      looks = 0;
      await expect(late(1 + others).rewind(s.id, { turn: s.uuids[1]!, what })).rejects.toMatchObject({ status: 409, reason: "running" });
    }
    expect(await files(project)).toEqual(before);
    expect(store.session(s.id)).toMatchObject({ sid: s.sid, forkSid: null });

    let changing: string | null = null;
    const service = new DevelopService({
      store,
      runs,
      worktrees: { add: async () => { throw new Error("no worktrees here"); }, get: () => undefined },
      turns: { before: async () => { changing = "a rewind is changing this session's files"; }, started: () => {} },
      rewind: { busy: () => changing, forkAt: () => null, started: () => {}, removed: async () => {} },
    });
    expect(await service.turn(s.id)).toMatchObject({ ok: false, status: 409 });
    service.close();
  });

  test("a rewound conversation's next turn resumes at the earlier message through the chat route; the strip closes", async () => {
    const s = await seeded();
    expect((await call("POST", `/api/develop/sessions/${s.id}/rewind`, { turn: s.uuids[2], what: "conversation" })).status).toBe(200);
    const r = await fetch(`${base}/api/agents/space/developer/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "again", develop: s.id }) });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(text).toContain("--fork-session");
    expect(text).toContain("--resume-session-at");
    expect((await call<{ open: unknown }>("GET", `/api/develop/sessions/${s.id}/rewind`)).body.open).toBeNull();
  });

  test("a rewind to before the first turn starts a new conversation; restore points and prune", async () => {
    const s = await seeded();
    const pv = await call<{ preview: { conversation: { how?: string } } }>("POST", `/api/develop/sessions/${s.id}/rewind/preview`, { turn: s.uuids[0] });
    expect(pv.body.preview.conversation.how).toBe("new");
    expect((await call("POST", `/api/develop/sessions/${s.id}/rewind`, { turn: s.uuids[0], what: "conversation" })).status).toBe(200);
    expect(store.session(s.id)).toMatchObject({ sid: null, forkSid: null });
    // A restore point, files only, through the same path.
    const before = await files(project);
    await writeFile(join(project, "late.txt"), "late\n");
    const rp = await call<{ record: { what: string; undo: string } }>("POST", `/api/develop/sessions/${s.id}/restore`, { point: "turn:3" });
    expect(rp.body.record.what).toBe("restore");
    // As before turn 3: its file and the late one gone, the rest as it was.
    const { [`turn3-${s.id}.txt`]: gone, ...rest } = before;
    expect(gone).toBeDefined();
    expect(await files(project)).toEqual(rest);
    // Bad bodies.
    expect((await call("POST", `/api/develop/sessions/${s.id}/rewind`, { turn: s.uuids[0], what: "everything" })).status).toBe(400);
    expect((await call("POST", `/api/develop/sessions/${s.id}/restore`, { point: "turn:99" })).status).toBe(404);
    expect((await call("POST", `/api/develop/sessions/${s.id}/rewind/preview`, {})).status).toBe(400);
    const pr = await call<{ removed: string[] }>("POST", `/api/develop/sessions/${s.id}/snapshots/prune`, { all: true });
    expect(pr.body.removed.length).toBeGreaterThan(0);
    expect(await listPoints(project, s.id)).toEqual([]);
  });

  test("deleting a session removes its snapshots", async () => {
    const s = await seeded();
    expect((await listPoints(project, s.id)).length).toBe(3);
    expect((await call("DELETE", `/api/develop/sessions/${s.id}`)).status).toBe(200);
    for (let i = 0; i < 50 && (await listPoints(project, s.id)).length; i++) await Bun.sleep(20);
    expect(await listPoints(project, s.id)).toEqual([]);
  });

  test("a directory that is not a git repository: files cannot be rewound, said plainly", async () => {
    const plain = join(root, "plain");
    await mkdir(plain, { recursive: true });
    const projectId = (await call<{ project: { id: number } }>("POST", "/api/develop/projects", { path: plain })).body.project.id;
    const id = (await call<{ session: { id: number } }>("POST", "/api/develop/sessions", { project: projectId, mode: "checkout" })).body.session.id;
    store.updateSession(id, { sid: "cafe0000-0000-4000-8000-0000000000ff", runtime: "claude" });
    const file = claudeTranscriptPath(plain, "cafe0000-0000-4000-8000-0000000000ff", home);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ type: "user", uuid: "p1", timestamp: new Date().toISOString(), message: { content: "hi" } }));
    const pv = await call<{ preview: { files: { ok: boolean; reason: string }; conversation: { ok: boolean } } }>("POST", `/api/develop/sessions/${id}/rewind/preview`, { turn: "p1" });
    expect(pv.body.preview.files).toMatchObject({ ok: false, reason: "not-git" });
    expect(pv.body.preview.conversation.ok).toBe(true);
    expect((await call<{ reason: string }>("POST", `/api/develop/sessions/${id}/rewind`, { turn: "p1", what: "files" })).body.reason).toBe("not-git");
    expect((await call<{ git: boolean }>("GET", `/api/develop/sessions/${id}/rewind`)).body.git).toBe(false);
  });
});

describe("permissions", () => {
  test.skipIf(!posix)("a file that was there keeps its own read and write bits", async () => {
    const dir = await repo("perms");
    const s1 = (await listPoints(dir, 1)).length ? null : await snap(dir, 1);
    await writeFile(join(dir, "a.txt"), "secret now\n");
    await chmod(join(dir, "a.txt"), 0o600);
    await restore(dir, dir, 1, s1!, "t");
    expect((await lstat(join(dir, "a.txt"))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
  });
});
