import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, readFile as readBytes, realpath, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import type { GhRunner } from "../worktrees/pr.ts";
import type { Worktree } from "../worktrees/store.ts";
import { ChangesError, defaultBranch } from "./changes.ts";
import { DevelopCli } from "./cli.ts";
import { PanelService, type PanelServiceOptions } from "./panels.ts";
import type { MissedSnapshot } from "./rewind-service.ts";
import { createDevelopPanelRoutes } from "./panels-api.ts";
import { PreviewService } from "./preview.ts";
import { DevelopError, DevelopService } from "./service.ts";
import { SNAPSHOT_REFS, list, treeNow } from "./snapshots.ts";
import { type DevelopSession, DevelopStore } from "./store.ts";

/**
 * The Develop page's panels (docs/develop.md#panels) on real git repositories in a temporary folder:
 * the three scopes of Changes, the snapshot before a turn (which must leave the person's index,
 * working tree, stash list and branches as they were), comments sent as one message, the files with
 * traversal and symlink escapes refused, and the pull request through a stand-in `gh`.
 */

setDefaultTimeout(30_000);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}

let root = "";
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-panels-")));
});
afterAll(() => removeTemp(root));

let nextId = 1;
/** A repository with one commit on main: `a.txt`, `.gitignore` (ignores `*.log`). */
async function repo(name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q");
  await writeFile(join(dir, "a.txt"), "one\ntwo\nthree\n");
  await writeFile(join(dir, ".gitignore"), "*.log\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "first");
  return dir;
}

/** A panel service over sessions in `cwds` (ids 1, 2, …), with a worktree record for some. */
function service(sessions: Record<number, { cwd: string; worktree?: Worktree }>, gh?: GhRunner, more: Partial<PanelServiceOptions> = {}) {
  const db = new Database(":memory:");
  new DevelopStore(db); // the sessions' table
  const session = (id: number): DevelopSession => {
    const s = sessions[id];
    if (!s) throw new DevelopError(404, `no develop session #${id}`);
    return { id, projectId: 1, cwd: s.cwd, worktreeId: s.worktree?.id ?? null, sid: null, forkSid: null, title: "", runtime: null, model: null, permission: "ask", effort: null, state: "idle", runId: null, pinned: false, archived: false, unread: false, createdAt: 0, lastActiveAt: 0 };
  };
  const worktree = (id: number) => Object.values(sessions).find((s) => s.worktree?.id === id)?.worktree;
  return new PanelService({ db, session, worktree, log: () => {}, ...(gh ? { gh } : {}), ...more });
}

/** Everything of the person's a snapshot must not touch. */
async function personState(dir: string) {
  const gitDir = await git(dir, "rev-parse", "--absolute-git-dir");
  return {
    index: Buffer.from(await readBytes(join(gitDir, "index"))).toString("base64"),
    // --no-optional-locks: the check itself must not refresh the index it compares.
    status: await git(dir, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"),
    stash: await git(dir, "stash", "list"),
    branches: await git(dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes", "refs/tags"),
    head: await git(dir, "rev-parse", "HEAD"),
    files: await git(dir, "ls-files", "-s"),
    worktree: (await Promise.all(["a.txt", "b.txt", "new.txt", "debug.log"].map((f) => readBytes(join(dir, f), "utf8").catch(() => null)))).join("|"),
  };
}

describe("turn snapshots", () => {
  test("taken before a turn and kept once it starts, the person's index, files, stash and branches untouched", async () => {
    const dir = await repo("snap");
    await writeFile(join(dir, "b.txt"), "staged\n");
    await git(dir, "add", "b.txt");
    await writeFile(join(dir, "a.txt"), "one\nTWO\nthree\n");
    await writeFile(join(dir, "new.txt"), "untracked\n");
    await writeFile(join(dir, "debug.log"), "ignored\n");
    const p = service({ [nextId]: { cwd: dir } });
    const id = nextId++;
    const before = await personState(dir);
    await p.beforeTurn({ id, cwd: dir });
    await p.turnStarted(id, "run-abc");
    expect(await personState(dir)).toEqual(before);

    const snaps = await list(dir, id);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ n: 1, ref: `${SNAPSHOT_REFS}/${id}/1`, runId: "run-abc", head: before.head });
    // The tree holds the staged, the changed and the untracked file, and not the ignored one.
    const names = (await git(dir, "ls-tree", "-r", "--name-only", snaps[0]!.tree)).split("\n");
    expect(names.sort()).toEqual([".gitignore", "a.txt", "b.txt", "new.txt"]);
    expect(await git(dir, "show", `${snaps[0]!.tree}:a.txt`)).toBe("one\nTWO\nthree");
    // No branch points at it, and HEAD did not move.
    expect(await git(dir, "branch", "--contains", snaps[0]!.commit)).toBe("");
  });

  test("a file changed in the tick its index entry was written, at the same size, is seen", async () => {
    const dir = await repo("snap-racy");
    // Only the modification time tells then: the change time cannot be set by a test.
    await git(dir, "config", "core.trustctime", "false");
    const tick = 1_700_000_000;
    await utimes(join(dir, "a.txt"), tick, tick);
    await git(dir, "add", "a.txt");
    await writeFile(join(dir, "a.txt"), "one\nTWO\nthree\n");
    await utimes(join(dir, "a.txt"), tick, tick);
    await utimes(join(dir, ".git", "index"), tick, tick);
    expect(await git(dir, "show", `${(await treeNow(dir)).tree}:a.txt`)).toBe("one\nTWO\nthree");
  });

  test("a turn that never starts (a fork, a refusal) keeps nothing; a directory git does not know has none", async () => {
    const dir = await repo("snap-none");
    const plain = join(root, "plain-snap");
    await mkdir(plain);
    const p = service({ 900: { cwd: dir }, 901: { cwd: plain } });
    await p.beforeTurn({ id: 900, cwd: dir });
    await p.beforeTurn({ id: 900, cwd: dir });
    await p.turnStarted(900, "run-1");
    await p.turnStarted(900, "run-2");
    expect((await list(dir, 900)).map((s) => s.runId)).toEqual(["run-1"]);
    await p.beforeTurn({ id: 901, cwd: plain });
    await p.turnStarted(901, "run-3");
  });

  test("only the newest 200 turns keep theirs, without asking for a prune", async () => {
    const dir = await repo("snap-cap");
    const p = service({ 910: { cwd: dir } });
    const tree = (await treeNow(dir)).tree;
    const commit = await git(dir, "commit-tree", "-m", "space develop: session 910, turn 1, run r", tree);
    for (let n = 1; n <= 201; n++) await git(dir, "update-ref", `${SNAPSHOT_REFS}/910/${n}`, commit);
    await p.beforeTurn({ id: 910, cwd: dir });
    await p.turnStarted(910, "run-202");
    const kept = (await list(dir, 910)).map((s) => s.n);
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([200, 3, 202]);
  });

  test("a turn whose snapshot was given up on, or failed, is told once it starts; one with a snapshot is not", async () => {
    const dir = await repo("snap-missed");
    const missed: [number, MissedSnapshot][] = [];
    const more = { missed: (id: number, m: MissedSnapshot) => void missed.push([id, m]), now: () => 5 };
    const late = service({ 911: { cwd: dir } }, undefined, { ...more, snapshotWaitMs: 0 });
    await late.beforeTurn({ id: 911, cwd: dir });
    expect(missed).toEqual([]);
    await late.turnStarted(911, "run-late");
    await service({ 911: { cwd: dir } }, undefined, more).beforeTurn({ id: 911, cwd: dir });
    const p = service({ 911: { cwd: dir } }, undefined, more);
    await p.beforeTurn({ id: 911, cwd: dir });
    await p.turnStarted(911, "run-ok");
    await writeFile(join(dir, ".git", "index"), "not an index");
    await p.beforeTurn({ id: 911, cwd: dir });
    await p.turnStarted(911, "run-failed");
    expect(missed).toEqual([[911, { runId: "run-late", at: 5, why: "late" }], [911, { runId: "run-failed", at: 5, why: "failed" }]]);
  });

  test("a repository without a commit yet gets a snapshot with no parent", async () => {
    const dir = join(root, "unborn");
    await mkdir(dir);
    await git(dir, "init", "-q");
    await writeFile(join(dir, "x.txt"), "x\n");
    const p = service({ 902: { cwd: dir } });
    await p.beforeTurn({ id: 902, cwd: dir });
    await p.turnStarted(902, "r");
    const [s] = await list(dir, 902);
    expect(s).toMatchObject({ n: 1, head: null });
    expect(await git(dir, "status", "--porcelain")).toBe("?? x.txt");
  });
});

describe("the turn's hooks", () => {
  test("the chat route's turn() takes the snapshot and started() keeps it under the session's next ref", async () => {
    const dir = await repo("hooks");
    const db = new Database(":memory:");
    const store = new DevelopStore(db);
    let develop: DevelopService | undefined;
    const panels = new PanelService({ db, session: (id) => develop!.session(id), worktree: () => undefined, log: () => {} });
    develop = new DevelopService({ store, worktrees: { add: async () => ({ id: 0, path: "", branch: "" }), get: () => undefined }, runs: { get: () => null, waiting: () => [], watch: () => () => {} }, turns: { before: (s) => panels.beforeTurn(s), started: (id, runId) => void panels.turnStarted(id, runId) } });
    const project = await develop.addProject(dir);
    const s = await develop.createSession({ projectId: project.id, mode: "checkout" });
    expect(await develop.turn(s.id)).toMatchObject({ ok: true, cwd: dir });
    develop.started(s.id, { id: "run-hook", message: "go", runtime: "claude" });
    for (let i = 0; i < 100 && !(await list(dir, s.id)).length; i++) await Bun.sleep(20);
    expect((await list(dir, s.id)).map((x) => [x.n, x.runId])).toEqual([[1, "run-hook"]]);
    develop.close();
  });
});

describe("changes", () => {
  let dir = "";
  let id = 0;
  let p: PanelService;
  beforeAll(async () => {
    dir = await repo("changes");
    // A branch with one commit on it, and work not committed.
    await git(dir, "checkout", "-q", "-b", "feature");
    await writeFile(join(dir, "c.txt"), "committed on the branch\n");
    await git(dir, "add", "c.txt");
    await git(dir, "commit", "-q", "-m", "c");
    await writeFile(join(dir, "a.txt"), "one\n2\nthree\n");
    await writeFile(join(dir, "u.txt"), "untracked\n");
    id = nextId++;
    p = service({ [id]: { cwd: dir } });
  });

  test("uncommitted: the working tree and index against HEAD, untracked included", async () => {
    const d = await p.diff(id, "uncommitted");
    expect(d.files.map((f) => [f.path, f.status, f.untracked])).toEqual([
      ["a.txt", "modified", false],
      ["u.txt", "added", true],
    ]);
    expect(d.from.label).toBe("HEAD");
    const a = d.files[0]!;
    expect(a.hunks[0]!.lines.filter((l) => l.kind !== "context").map((l) => [l.kind, l.old, l.new, l.text])).toEqual([
      ["del", 2, null, "two"],
      ["add", null, 2, "2"],
    ]);
  });

  test("base: everything against the merge-base with the default branch (no remote: the local main)", async () => {
    expect(await defaultBranch(dir)).toBe("main");
    const d = await p.diff(id, "base");
    expect(d.files.map((f) => f.path)).toEqual(["a.txt", "c.txt", "u.txt"]);
    expect(d.from.label).toBe("main");
    const facts = await p.facts(id);
    if (!facts.git) throw new Error("expected git");
    expect(facts).toMatchObject({ branch: "feature", upstream: null, ahead: null, base: { ref: "main", how: "merge-base" }, baseNote: null, changed: 2, prefix: "" });
    expect(facts.changedPaths.sort()).toEqual(["a.txt", "u.txt"]);
  });

  test("a remote's default branch comes first, and ahead/behind follow the upstream", async () => {
    const remote = join(root, "changes-remote.git");
    await git(root, "init", "-q", "--bare", remote);
    await git(dir, "remote", "add", "origin", remote);
    await git(dir, "push", "-q", "origin", "main", "feature");
    await git(dir, "branch", "-q", "--set-upstream-to=origin/feature");
    await git(dir, "remote", "set-head", "origin", "main");
    expect(await defaultBranch(dir)).toBe("origin/main");
    await git(dir, "commit", "-q", "--allow-empty", "-m", "local only");
    const facts = await p.facts(id);
    expect(facts).toMatchObject({ git: true, upstream: "origin/feature", ahead: 1, behind: 0, base: { ref: "origin/main" } });
  });

  test("on the default branch itself the base is HEAD and the note says so", async () => {
    const d2 = await repo("on-main");
    const q = service({ 950: { cwd: d2 } });
    const f = await q.facts(950);
    expect(f).toMatchObject({ git: true, branch: "main", base: { ref: "main" } });
    expect(f.git && f.baseNote).toContain("same as uncommitted");
  });

  test("a worktree session's base is the worktree's own base commit", async () => {
    const main = await repo("wt-main");
    const baseSha = await git(main, "rev-parse", "HEAD");
    const wt = join(root, "wt-main-work");
    await git(main, "worktree", "add", "-q", "-b", "work", wt);
    await writeFile(join(wt, "w.txt"), "w\n");
    await git(wt, "add", "w.txt");
    await git(wt, "commit", "-q", "-m", "w");
    const record: Worktree = { id: 77, repo: main, path: wt, branch: "work", baseRef: "main", baseSha, topicId: null, delegationId: null, agent: null, createdAt: 0, removedAt: null };
    const q = service({ 951: { cwd: wt, worktree: record } });
    const d = await q.diff(951, "base");
    expect(d.from).toEqual({ label: "main", sha: baseSha });
    expect(d.files.map((f) => f.path)).toEqual(["w.txt"]);
    // The snapshot of a worktree session is in the repository's shared refs.
    await q.beforeTurn({ id: 951, cwd: wt });
    await q.turnStarted(951, "wt-run");
    expect((await list(main, 951)).map((s) => s.runId)).toEqual(["wt-run"]);
  });

  test("turn: what one turn changed, against the next turn's snapshot or the files now", async () => {
    const d3 = await repo("turns");
    const q = service({ 952: { cwd: d3 } });
    await expect(q.diff(952, "turn")).rejects.toMatchObject({ status: 409, reason: "no-turns" });
    // Turn 1 changes a.txt; turn 2 adds n.txt (and the person's edit of a.txt before turn 1 is not turn 1's).
    await writeFile(join(d3, "a.txt"), "before the turns\n");
    await q.beforeTurn({ id: 952, cwd: d3 });
    await q.turnStarted(952, "t1");
    await writeFile(join(d3, "a.txt"), "turn one\n");
    await q.beforeTurn({ id: 952, cwd: d3 });
    await q.turnStarted(952, "t2");
    await writeFile(join(d3, "n.txt"), "turn two\n");
    const one = await q.diff(952, "turn", 1);
    expect(one.files.map((f) => [f.path, f.status])).toEqual([["a.txt", "modified"]]);
    expect(one.files[0]!.hunks[0]!.lines.map((l) => l.text)).toEqual(["before the turns", "turn one"]);
    expect(one.to.label).toBe("before turn 2");
    const latest = await q.diff(952, "turn");
    expect(latest.turn).toBe(2);
    expect(latest.files.map((f) => [f.path, f.status])).toEqual([["n.txt", "added"]]);
    expect(latest.turns.map((t) => t.runId)).toEqual(["t1", "t2"]);
    await expect(q.diff(952, "turn", 9)).rejects.toMatchObject({ status: 404, reason: "no-turn" });
  });

  test("turn: a file that outgrew the snapshots is named, not shown as deleted", async () => {
    const dir = await repo("turn-large");
    await writeFile(join(dir, "run.txt"), "start\n");
    const p = service({ 960: { cwd: dir } });
    await p.beforeTurn({ id: 960, cwd: dir });
    await p.turnStarted(960, "r1");
    await truncate(join(dir, "run.txt"), 21 * 1024 * 1024);
    await writeFile(join(dir, "a.txt"), "one\n");
    const d = await p.diff(960, "turn");
    expect(d.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(d.totals).toEqual({ files: 1, additions: 0, deletions: 2 });
    expect(d.leftOut).toEqual(["run.txt"]);
  });

  test("a directory git does not know: the scopes say so", async () => {
    const plain = join(root, "plain");
    await mkdir(plain, { recursive: true });
    const q = service({ 953: { cwd: plain } });
    expect(await q.facts(953)).toEqual({ git: false, pr: null });
    for (const scope of ["uncommitted", "base", "turn"] as const) await expect(q.diff(953, scope)).rejects.toBeInstanceOf(ChangesError);
    await expect(q.diff(953, "uncommitted")).rejects.toMatchObject({ status: 409, reason: "not-git" });
  });
});

describe("comments", () => {
  test("drafts on lines of a scope, one message in reviewMessage's format, marked sent when the page sent it", async () => {
    const dir = await repo("comments");
    await writeFile(join(dir, "a.txt"), "one\n2\nthree\nfour\n");
    const p = service({ 960: { cwd: dir } });
    await expect(p.commentsMessage(960)).rejects.toMatchObject({ status: 409, reason: "no-drafts" });
    const c = await p.addComment(960, { scope: "uncommitted", path: "a.txt", side: "new", startLine: 2, endLine: 4, body: "Name the number" });
    expect(c).toMatchObject({ state: "draft", scope: "uncommitted", turn: null });
    expect(c.hunk).toContain("+2");
    await expect(p.addComment(960, { scope: "uncommitted", path: "zzz.txt", side: "new", startLine: 1, endLine: 1, body: "x" })).rejects.toMatchObject({ reason: "not-in-diff" });
    await expect(p.addComment(960, { scope: "uncommitted", path: "a.txt", side: "new", startLine: 1, endLine: 1, body: "  " })).rejects.toMatchObject({ status: 400 });
    const { message, ids } = await p.commentsMessage(960);
    expect(ids).toEqual([c.id]);
    expect(message).toStartWith("Review of this session's changes: 1 comment from the person on its diff.");
    expect(message).toContain(`Directory: ${dir} (branch main)`);
    expect(message).toContain("1. a.txt, lines 2–4\n```diff\n");
    expect(message).toContain("Comment: Name the number");
    expect(p.markSent(960, ids)).toBe(1);
    expect(p.comments.list(960)[0]!.state).toBe("sent");
    // Editing a sent one makes it a draft again; another session's comment is not this one's.
    expect(p.editComment(960, c.id, "Again").state).toBe("draft");
    expect(() => p.removeComment(961, c.id)).toThrow();
  });
});

test("a session's comments, preview address and CLI stretches go with it, with its project too", () => {
  const db = new Database(":memory:");
  const store = new DevelopStore(db);
  const opts = { db, session: (id: number) => store.session(id)!, worktree: () => undefined, log: () => {} };
  const { comments } = new PanelService(opts);
  const preview = new PreviewService({ ...opts, home: root, apps: () => [], spacePorts: () => [] });
  new DevelopCli({ db, store, dataDir: root, log: () => {} } as unknown as ConstructorParameters<typeof DevelopCli>[0]);
  const project = store.addProject(root, "p");
  const add = () => {
    const s = store.addSession({ projectId: project.id, cwd: root, worktreeId: null, title: "", model: null, permission: "ask", effort: null });
    comments.create({ sessionId: s.id, scope: "uncommitted", turn: null, path: "a.txt", oldPath: null, side: "new", startLine: 1, endLine: 1, body: "why?", hunk: "+one" });
    preview.setAddress(s.id, "http://localhost:5173/");
    db.run("INSERT INTO develop_cli (session_id, started_at, runtime) VALUES (?, 1, 'claude')", [s.id]);
    return s.id;
  };
  const left = () => ["develop_comments", "develop_preview", "develop_cli"].map((t) => db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${t}`).get()!.n);
  const first = add();
  add();
  store.removeSession(first);
  expect(left()).toEqual([1, 1, 1]);
  store.removeProject(project.id);
  expect(left()).toEqual([0, 0, 0]);
  db.close();
});

describe("files", () => {
  let dir = "";
  let p: PanelService;
  beforeAll(async () => {
    dir = await repo("files");
    await mkdir(join(dir, "src", "deep"), { recursive: true });
    await writeFile(join(dir, "src", "deep", "x.ts"), "export const x = 1;\n");
    await writeFile(join(dir, "app.log"), "ignored\n");
    await mkdir(join(dir, "build"));
    await writeFile(join(dir, ".gitignore"), "*.log\nbuild/\n");
    await writeFile(join(dir, "bin.dat"), new Uint8Array([1, 0, 2, 3]));
    await writeFile(join(dir, "pic.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1]));
    await writeFile(join(dir, "big.txt"), "x".repeat(600 * 1024));
    await writeFile(join(root, "secret.txt"), "outside\n");
    if (process.platform !== "win32") {
      await symlink(join(root, "secret.txt"), join(dir, "out-link"));
      await symlink(root, join(dir, "out-dir"));
      await symlink(join(dir, "a.txt"), join(dir, "in-link"));
      await symlink(join(dir, ".git"), join(dir, "src", "deep", "meta"));
    }
    p = service({ 970: { cwd: dir } });
  });

  test("one level at a time, directories first, ignored marked, .git never listed", async () => {
    const t = await p.tree(970, "");
    const names = t.entries.map((e) => e.name);
    expect(names).not.toContain(".git");
    expect(names.slice(0, 2)).toEqual(["build", "src"]);
    expect(t.entries.find((e) => e.name === "app.log")?.ignored).toBe(true);
    expect(t.entries.find((e) => e.name === "build")?.ignored).toBe(true);
    expect(t.entries.find((e) => e.name === "a.txt")).toMatchObject({ kind: "file", ignored: false, size: 14 });
    const deep = await p.tree(970, "src");
    expect(deep.entries.map((e) => [e.path, e.kind])).toEqual([["src/deep", "dir"]]);
    await expect(p.tree(970, ".git")).rejects.toMatchObject({ status: 404 });
  });

  test("a file's text with its size, binary named not shown, a picture marked, text cut at the cap", async () => {
    expect(await p.file(970, "src/deep/x.ts")).toMatchObject({ path: "src/deep/x.ts", size: 20, binary: false, text: "export const x = 1;\n", truncated: false });
    expect(await p.file(970, "bin.dat")).toMatchObject({ binary: true, text: null, image: null });
    expect(await p.file(970, "pic.png")).toMatchObject({ image: "image/png", text: null });
    const big = await p.file(970, "big.txt");
    expect(big.truncated).toBe(true);
    expect(big.text?.length).toBe(big.limit);
    const raw = await p.raw(970, "pic.png");
    expect(raw.headers.get("content-type")).toBe("image/png");
    expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
    await expect(p.raw(970, "a.txt")).rejects.toMatchObject({ status: 415 });
    // Any file to save, the way the viewer cannot show it.
    const saved = await p.download(new Request("http://x/"), 970, "pic.png");
    expect([saved.status, saved.headers.get("content-type"), saved.headers.get("content-disposition")]).toEqual([200, "application/octet-stream", `attachment; filename="pic.png"; filename*=UTF-8''pic.png`]);
    for (const path of ["gone.pdf", "../outside.pdf", ".git/config"]) expect(await (await p.download(new Request("http://x/"), 970, path)).json()).toMatchObject({ ok: false, reason: "gone" });
  });

  test("traversal, .git and absolute paths outside are refused", async () => {
    for (const bad of ["../secret.txt", "src/../../secret.txt", join(root, "secret.txt"), ".git/config", ".GIT/config", "src/\0x"]) {
      await expect(p.file(970, bad)).rejects.toMatchObject({ status: 404 });
    }
    await expect(p.tree(970, "..")).rejects.toMatchObject({ status: 404 });
  });

  test.skipIf(process.platform === "win32")("a symlink that leaves the directory is listed as outside and refused; one inside is read", async () => {
    const t = await p.tree(970, "");
    expect(t.entries.find((e) => e.name === "out-link")).toMatchObject({ link: true, outside: true, kind: "other" });
    expect(t.entries.find((e) => e.name === "out-dir")).toMatchObject({ link: true, outside: true });
    expect(t.entries.find((e) => e.name === "in-link")).toMatchObject({ link: true, outside: false, kind: "file" });
    await expect(p.file(970, "out-link")).rejects.toMatchObject({ status: 404 });
    await expect(p.tree(970, "out-dir")).rejects.toMatchObject({ status: 404 });
    await expect(p.file(970, "out-dir/secret.txt")).rejects.toMatchObject({ status: 404 });
    await expect(p.file(970, "src/deep/meta/config")).rejects.toMatchObject({ status: 404 });
    await expect(p.tree(970, "src/deep/meta")).rejects.toMatchObject({ status: 404 });
    expect((await p.file(970, "in-link")).text).toBe("one\ntwo\nthree\n");
  });
});

describe("pull request", () => {
  const prJson = (checks: unknown[]) => JSON.stringify({ number: 12, url: "https://github.com/o/r/pull/12", title: "Fix it", state: "OPEN", isDraft: false, statusCheckRollup: checks });
  test("a checkout's branch is looked up with gh, kept for the badge, and its failing checks become one message", async () => {
    const dir = await repo("pr");
    await git(dir, "checkout", "-q", "-b", "fix");
    const calls: string[][] = [];
    const gh: GhRunner = async (_cwd, args) => {
      calls.push(args);
      if (args[0] === "pr") return { code: 0, out: prJson([{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example/1", workflowName: "CI" }]), err: "" };
      return { code: 1, out: "", err: "unexpected" };
    };
    const p = service({ 980: { cwd: dir } }, gh);
    expect(await p.pr(980)).toEqual({ kind: "checkout", branch: "fix", pr: null });
    const r = await p.refreshPr(980);
    expect(r.pr).toMatchObject({ lookup: "found", number: 12, checksState: "failing", checks: { failing: 1, passing: 0, pending: 0 } });
    expect(calls[0]).toEqual(["pr", "view", "--json", "number,url,title,state,isDraft,headRefOid,statusCheckRollup", "--", "fix"]);
    expect((await p.facts(980)).pr).toEqual({ number: 12, checks: "failing" });
    const m = await p.prMessage(980, "checks");
    expect(m.count).toBe(1);
    expect(m.message).toContain(`branch fix checked out in ${dir}, has 1 failing check.`);
    expect(m.message).toContain("fix in that directory");
    // On another branch it is that branch's no longer; back on the first it is known still.
    await git(dir, "checkout", "-q", "-b", "next");
    expect(await p.pr(980)).toEqual({ kind: "checkout", branch: "next", pr: null });
    expect((await p.facts(980)).pr).toBeNull();
    expect([p.lastPr(980, "next"), p.lastPr(980, "fix")?.number]).toEqual([null, 12]);
  });

  test("no pull request for the branch, and a detached HEAD, say so", async () => {
    const dir = await repo("pr-none");
    const p = service({ 981: { cwd: dir } }, async () => ({ code: 1, out: "", err: 'no pull requests found for branch "main"' }));
    expect((await p.refreshPr(981)).pr).toMatchObject({ lookup: "none", number: null });
    await expect(p.prMessage(981, "comments")).rejects.toMatchObject({ status: 409, reason: "none" });
    await git(dir, "checkout", "-q", "--detach");
    await expect(p.refreshPr(981)).rejects.toMatchObject({ reason: "detached" });
  });
});

describe("routes", () => {
  test("the owner's only; bad scopes and ids are 400; the message is answered, not sent", async () => {
    const dir = await repo("routes");
    await writeFile(join(dir, "a.txt"), "changed\n");
    const p = service({ 990: { cwd: dir } });
    let caller: string | null = null;
    const routes = createDevelopPanelRoutes({ panels: p, callerApp: async () => caller });
    const call = async (path: string, method: "GET" | "POST" | "PATCH" | "DELETE" = "GET", body?: unknown, params: Record<string, string> = {}) => {
      const [pattern, handler] = Object.entries(routes).find(([k]) => k === path)!;
      const req = Object.assign(new Request(`http://x${pattern}`.replace(":id", params.id ?? "990") + (params.q ?? ""), { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), { params: { id: "990", ...params } });
      const r = await handler[method]!(req);
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    expect((await call("/api/develop/sessions/:id/diff", "GET", undefined, { q: "?scope=uncommitted" })).body.diff).toMatchObject({ scope: "uncommitted", totals: { files: 1 } });
    expect((await call("/api/develop/sessions/:id/diff", "GET", undefined, { q: "?scope=everything" })).status).toBe(400);
    expect((await call("/api/develop/sessions/:id/diff", "GET", undefined, { id: "nope" })).status).toBe(400);
    expect((await call("/api/develop/sessions/:id/git", "GET", undefined, { id: "5" })).status).toBe(404);
    expect((await call("/api/develop/sessions/:id/file", "GET", undefined, { q: "?path=../x" })).status).toBe(404);
    const added = await call("/api/develop/sessions/:id/comments", "POST", { scope: "uncommitted", path: "a.txt", side: "new", start: 1, end: 1, body: "why?" });
    expect(added.status).toBe(201);
    const msg = await call("/api/develop/sessions/:id/comments/message");
    expect(msg.body).toMatchObject({ ok: true, ids: [(added.body.comment as { id: number }).id] });
    // Answering the message marks nothing.
    expect(((await call("/api/develop/sessions/:id/comments")).body.comments as { state: string }[])[0]!.state).toBe("draft");
    expect((await call("/api/develop/sessions/:id/comments/sent", "POST", { ids: ["x"] })).status).toBe(400);
    expect((await call("/api/develop/sessions/:id/comments/sent", "POST", { ids: msg.body.ids })).body.sent).toBe(1);
    caller = "some-app";
    expect((await call("/api/develop/sessions/:id/git")).status).toBe(403);
  });
});
