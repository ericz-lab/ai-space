import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp, WINDOWS } from "../testing.ts";
import type { WorktreeCaller } from "./api.ts";
import { createChangesRoutes } from "./changes-api.ts";
import { type CommentView, CommentService, CommentStore, reviewMessage } from "./comments.ts";
import { DIFF_LIMITS, type DiffFile, excerptOf, parseSection, readDiff } from "./diff.ts";
import { seenText } from "./seen-lines.ts";
import { WorktreeService } from "./service.ts";
import { type Worktree, WorktreeStore } from "./store.ts";

/**
 * The Changes part (docs/worktrees.md#changes) on real git repositories in a temporary folder: a
 * worktree with committed, staged, unstaged and untracked work against its base; binary and large
 * files; the branch's diff once the directory is gone; comments kept as drafts, sent as one order;
 * and the routes for the owner and a turn's run token.
 */

setDefaultTimeout(60_000);

let root = "";
let repo = "";
let db: Database;
let service: WorktreeService;
let comments: CommentService;
let w: Worktree;
const orders: { topic: number; text: string }[] = [];
let topicState: string | undefined = "done";
let delegationRunning = false;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}

const lines = (n: number, prefix = "line") => `${Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n")}\n`;
const file = (files: DiffFile[], path: string) => {
  const f = files.find((x) => x.path === path);
  if (!f) throw new Error(`${path} not in the diff: ${files.map((x) => x.path).join(", ")}`);
  return f;
};

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "space-changes-")));
  repo = join(root, "platform");
  await mkdir(repo);
  await git(repo, "init", "-q");
  await Bun.write(join(repo, "app.ts"), lines(20));
  await Bun.write(join(repo, "gone.txt"), "bye\n");
  await Bun.write(join(repo, "old-name.txt"), lines(10, "kept"));
  await Bun.write(join(repo, "logo.bin"), new Uint8Array([1, 0, 2, 0, 3]));
  await Bun.write(join(repo, "big.txt"), lines(10));
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "base");
  db = new Database(":memory:");
  service = new WorktreeService({ store: new WorktreeStore(db), home: root });
  comments = new CommentService(new CommentStore(db), {
    order: async (topic, text) => {
      orders.push({ topic, text });
      return { order: 40 + orders.length };
    },
    topicState: () => topicState,
    runningDelegation: () => (delegationRunning ? { label: "Delegation #3", agent: "space/engineer" } : undefined),
  });
  w = (await service.add({ repo, name: "review" }, { topicId: 7, delegationId: 3, agent: "space/engineer" })).worktree;
  const p = w.path;
  // Committed on the branch: an edit, a rename, a deletion, a binary change, a large file.
  const app = lines(20).split("\n");
  app[4] = "line 5 changed";
  app.splice(10, 0, "inserted after 10");
  await Bun.write(join(p, "app.ts"), app.join("\n"));
  await git(p, "mv", "old-name.txt", "new-name.txt");
  await git(p, "rm", "-q", "gone.txt");
  await Bun.write(join(p, "logo.bin"), new Uint8Array([1, 0, 2, 0, 4, 5]));
  await Bun.write(join(p, "big.txt"), lines(DIFF_LIMITS.fileLines + 10, "big"));
  await git(p, "add", "-A");
  await git(p, "commit", "-q", "-m", "work");
  // Not committed: staged new file, unstaged edit without a final newline, untracked text, binary and too-large files.
  await Bun.write(join(p, "staged.ts"), "export const a = 1;\n");
  await git(p, "add", "staged.ts");
  await Bun.write(join(p, "app.ts"), `${app.join("\n")}tail without newline`);
  await Bun.write(join(p, "notes.md"), "# Notes\n\nfirst\nsecond\n");
  await Bun.write(join(p, "shot.png"), new Uint8Array([137, 80, 78, 71, 0, 0, 0, 1]));
  await Bun.write(join(p, "dump.log"), "x".repeat(DIFF_LIMITS.fileBytes + 1));
  await Bun.write(join(p, ".gitignore"), "ignored.txt\n");
  await Bun.write(join(p, "ignored.txt"), "not shown\n");
});

afterAll(async () => {
  db.close();
  await removeTemp(root);
});

describe("the diff", () => {
  test("committed and uncommitted work against the base, untracked files included, ignored ones not", async () => {
    const d = await readDiff(w);
    expect(d.source).toBe("worktree");
    expect(d.base).toEqual({ ref: w.baseRef, sha: w.baseSha });
    expect(d.head).toBe(await git(w.path, "rev-parse", "HEAD"));
    expect(d.files.map((f) => [f.path, f.status, f.untracked])).toEqual([
      [".gitignore", "added", true],
      ["app.ts", "modified", false],
      ["big.txt", "modified", false],
      ["dump.log", "added", true],
      ["gone.txt", "deleted", false],
      ["logo.bin", "modified", false],
      ["new-name.txt", "renamed", false],
      ["notes.md", "added", true],
      ["shot.png", "added", true],
      ["staged.ts", "added", false],
    ]);
    expect(d.more).toBe(0);
    const app = file(d.files, "app.ts");
    expect([app.additions, app.deletions]).toEqual([3, 1]);
    // One hunk around line 5 and the insertion after line 10, one at the end; both numbers per line.
    const changed = app.hunks.flatMap((h) => h.lines).filter((l) => l.kind !== "context");
    expect(changed).toContainEqual({ kind: "del", old: 5, new: null, text: "line 5" });
    expect(changed).toContainEqual({ kind: "add", old: null, new: 5, text: "line 5 changed" });
    expect(changed).toContainEqual({ kind: "add", old: null, new: 11, text: "inserted after 10" });
    expect(changed).toContainEqual({ kind: "add", old: null, new: 22, text: "tail without newline", noEol: true });
    expect(file(d.files, "new-name.txt")).toMatchObject({ oldPath: "old-name.txt", additions: 0, deletions: 0, hunks: [] });
    expect(file(d.files, "gone.txt")).toMatchObject({ deletions: 1, hunks: [{ oldStart: 1, newStart: 0, lines: [{ kind: "del", old: 1, new: null, text: "bye" }] }] });
    expect(file(d.files, "staged.ts")).toMatchObject({ additions: 1, untracked: false });
    expect(file(d.files, "notes.md")).toMatchObject({ additions: 4, deletions: 0, hunks: [{ header: "@@ -0,0 +1,4 @@", lines: [{ kind: "add", new: 1, text: "# Notes" }, { text: "" }, { text: "first" }, { text: "second" }] }] });
  });

  test("binary and large files are named and counted, not shown", async () => {
    const d = await readDiff(w);
    expect(file(d.files, "logo.bin")).toMatchObject({ binary: true, omitted: "binary", additions: null, hunks: [] });
    expect(file(d.files, "shot.png")).toMatchObject({ binary: true, omitted: "binary", hunks: [] });
    expect(file(d.files, "big.txt")).toMatchObject({ omitted: "large", additions: DIFF_LIMITS.fileLines + 10, deletions: 10, hunks: [] });
    expect(file(d.files, "dump.log")).toMatchObject({ omitted: "large", additions: null, hunks: [] });
    expect(d.totals.files).toBe(10);
    // Counted only: the same totals, no lines.
    const c = await readDiff(w, { counts: true });
    expect(c.totals).toEqual(d.totals);
    expect(c.files.flatMap((f) => f.hunks)).toEqual([]);
  });

  test("only names files: a renamed one with its former path", async () => {
    const d = await readDiff(w, { only: ["old-name.txt", "new-name.txt"] });
    expect(d.files.map((f) => [f.path, f.status])).toEqual([["new-name.txt", "renamed"]]);
    expect((await readDiff(w, { only: ["notes.md"] })).files.map((f) => f.path)).toEqual(["notes.md"]);
  });

  test("the patch text read stops at the total; the files after it are named only", async () => {
    const dir = join(root, "budget");
    await mkdir(dir);
    await git(dir, "init", "-q");
    await Bun.write(join(dir, "seed"), "x\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", "seed");
    const b = (await service.add({ repo: dir, name: "many" }, { topicId: null, delegationId: null, agent: null })).worktree;
    // Twelve files of 2,000 lines of 100 characters: each under the per-file limits, all together past the total.
    const row = "y".repeat(99);
    for (let i = 0; i < 12; i++) await Bun.write(join(b.path, `f${String(i).padStart(2, "0")}.txt`), `${Array.from({ length: 2000 }, () => row).join("\n")}\n`);
    await git(b.path, "add", "-A");
    const d = await readDiff(b);
    expect(d.files).toHaveLength(12);
    expect(d.files[0]!.hunks).toHaveLength(1);
    expect(d.files[0]!.omitted).toBeUndefined();
    expect(d.files.at(-1)!.omitted).toBe("budget");
    expect(d.files.every((f) => f.additions === 2000)).toBe(true);
    // Not added to git yet, the same files stop at the same total.
    await git(b.path, "reset", "-q");
    const u = await readDiff(b);
    expect(u.files.every((f) => f.untracked && f.additions === 2000)).toBe(true);
    expect(u.files[0]!.hunks).toHaveLength(1);
    expect(u.files.filter((f) => f.omitted === "budget").map((f) => f.path)).toEqual(["f10.txt", "f11.txt"]);
  });

  // The stand-in for git is a shell script.
  test.skipIf(WINDOWS)("a patch git did not finish is not shown as whole", async () => {
    const real = Bun.which("git")!;
    const bin = join(root, "bin");
    await mkdir(bin);
    // Everything but the patch is git's own; the patch stops in the middle of its last file and git fails.
    await Bun.write(join(bin, "git"), `#!/bin/sh\ncase " $* " in\n*" --patch "*) "${real}" "$@" | head -n 12; exit 1;;\n*) exec "${real}" "$@";;\nesac\n`);
    await chmod(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const d = await readDiff(w, { only: ["app.ts"] });
      expect(file(d.files, "app.ts")).toMatchObject({ omitted: "budget", hunks: [], additions: 3, deletions: 1 });
    } finally {
      process.env.PATH = path;
    }
  });

  for (const how of ["rebase", "merge"] as const) {
    test(`after a ${how} of a newer base: the branch's own work only, also once its directory is gone`, async () => {
      const t = (await service.add({ repo, name: `took-${how}` }, { topicId: 7, delegationId: null, agent: null })).worktree;
      await Bun.write(join(t.path, `own-${how}.txt`), "mine\n");
      await git(t.path, "add", "-A");
      await git(t.path, "commit", "-q", "-m", "own");
      await Bun.write(join(repo, `others-${how}.txt`), "theirs\n");
      await git(repo, "add", "-A");
      await git(repo, "commit", "-q", "-m", "others");
      const tip = await git(repo, "rev-parse", "HEAD");
      expect((await readDiff(t)).base.sha).toBe(t.baseSha);
      await git(t.path, ...(how === "rebase" ? ["rebase", "-q", "main"] : ["merge", "-q", "--no-edit", "main"]));
      const d = await readDiff(t);
      expect([d.base.sha, d.files.map((f) => f.path)]).toEqual([tip, [`own-${how}.txt`]]);
      await comments.add(t, { path: `own-${how}.txt`, side: "new", startLine: 1, endLine: 1, body: "Why?" });
      expect((await comments.send(t)).message).toContain(`against main at ${tip.slice(0, 7)}`);
      const gone = await readDiff(await service.remove(t.id, { force: true }));
      expect([gone.source, gone.base.sha, gone.files.map((f) => f.path)]).toEqual(["branch", tip, [`own-${how}.txt`]]);
    });
  }

  test("once the directory is gone, the branch's committed changes; when the branch is gone too, 409", async () => {
    const other = (await service.add({ repo, name: "gone-later" }, { topicId: 7, delegationId: null, agent: null })).worktree;
    await Bun.write(join(other.path, "app.ts"), lines(21));
    await git(other.path, "commit", "-q", "-am", "one more line");
    await Bun.write(join(other.path, "loose.txt"), "never committed\n");
    const removed = await service.remove(other.id, { force: true });
    const d = await readDiff(removed);
    expect(d.source).toBe("branch");
    expect(d.files.map((f) => [f.path, f.additions, f.deletions])).toEqual([["app.ts", 1, 0]]);
    await git(repo, "branch", "-D", "gone-later");
    await expect(readDiff(removed)).rejects.toMatchObject({ status: 409, reason: "gone" });
  });

  test("a hunk's lines; an excerpt of a range with context, cut in the middle when long", () => {
    const p = parseSection(["index 1..2 100644", "--- a/x", "+++ b/x", "@@ -1,3 +1,3 @@ fn", " a", "-b", "+B", "\\ No newline at end of file", " c"]);
    expect(p.hunks[0]!.lines).toEqual([
      { kind: "context", old: 1, new: 1, text: "a" },
      { kind: "del", old: 2, new: null, text: "b" },
      { kind: "add", old: null, new: 2, text: "B", noEol: true },
      { kind: "context", old: 3, new: 3, text: "c" },
    ]);
    expect(parseSection(["Binary files a/x and b/x differ"]).binary).toBe(true);
    expect(excerptOf(p, "new", 2, 2, { context: 0 })!.text).toBe("@@ -1,3 +1,3 @@ fn\n+B\n\\ No newline at end of file");
    expect(excerptOf(p, "old", 2, 2, { context: 1 })!.text).toBe("@@ -1,3 +1,3 @@ fn\n a\n-b\n+B\n\\ No newline at end of file");
    expect(excerptOf(p, "new", 1, 9)).toBeUndefined();
    const long = parseSection(["@@ -0,0 +1,50 @@", ...Array.from({ length: 50 }, (_, i) => `+${i + 1}`)]);
    const text = excerptOf(long, "new", 1, 50, { maxLines: 9 })!.text.split("\n");
    expect(text).toEqual(["@@ -0,0 +1,50 @@", "+1", "+2", "+3", "+4", " … 42 lines left out …", "+47", "+48", "+49", "+50"]);
  });
});

describe("comments", () => {
  test("a draft on a range keeps the hunk's text; lines not in one hunk are refused", async () => {
    const c = await comments.add(w, { path: "app.ts", side: "new", startLine: 5, endLine: 5, body: "  Say why  " });
    expect(c).toMatchObject({ worktreeId: w.id, path: "app.ts", side: "new", startLine: 5, endLine: 5, body: "Say why", state: "draft", orderId: null });
    expect(c.hunk.split("\n")[0]).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@/);
    expect(c.hunk).toContain("+line 5 changed");
    expect(c.hunk).toContain(" line 4\n-line 5\n+line 5 changed");
    const old = await comments.add(w, { path: "gone.txt", side: "old", startLine: 1, endLine: 1, body: "keep this file" });
    expect(old.hunk).toBe("@@ -1 +0,0 @@\n-bye");
    const renamed = await comments.add(w, { path: "notes.md", side: "new", startLine: 3, endLine: 4, body: "one line" });
    expect(renamed.hunk).toBe("@@ -0,0 +1,4 @@\n+# Notes\n+\n+first\n+second");
    await expect(comments.add(w, { path: "app.ts", side: "new", startLine: 5, endLine: 18, body: "x" })).rejects.toMatchObject({ status: 400, reason: "not-in-diff" });
    await expect(comments.add(w, { path: "nope.ts", side: "new", startLine: 1, endLine: 1, body: "x" })).rejects.toMatchObject({ status: 400 });
    await expect(comments.add(w, { path: "app.ts", side: "new", startLine: 5, endLine: 5, body: " " })).rejects.toMatchObject({ status: 400 });
    expect(comments.list(w).map((x) => [x.path, x.startLine])).toEqual([["app.ts", 5], ["gone.txt", 1], ["notes.md", 3]]);
  });

  test("send: every draft as one order in the topic; sent ones stay; an edit makes one a draft again", async () => {
    const before = orders.length;
    const r = await comments.send(w);
    expect(orders.length).toBe(before + 1);
    expect(r).toMatchObject({ topic: 7, sent: 3, order: 40 + orders.length, topicState: "done" });
    const msg = orders.at(-1)!;
    expect(msg.topic).toBe(7);
    expect(msg.text).toBe(r.message);
    expect(msg.text.split("\n").slice(0, 3)).toEqual([
      `Review of worktree #${w.id}: 3 comments from the person on its diff.`,
      `Worktree: ${w.path} (branch review, against ${w.baseRef} at ${w.baseSha.slice(0, 7)}).`,
      "Change the code there as the comments ask, check it, commit, and say in your reply what you did about each.",
    ]);
    expect(msg.text).toContain("\n\n2. gone.txt, removed line 1\n```diff\n@@ -1 +0,0 @@\n-bye\n```\nComment: keep this file");
    expect(msg.text).toContain("\n\n3. notes.md, lines 3–4\n```diff\n");
    expect(comments.list(w).every((c) => c.state === "sent" && c.orderId === r.order && c.sentAt !== null)).toBe(true);
    await expect(comments.send(w)).rejects.toMatchObject({ status: 409, reason: "no-drafts" });
    const first = comments.list(w)[0]!;
    const edited = comments.edit(w, first.id, "Say why, in a comment");
    expect(edited).toMatchObject({ state: "draft", orderId: null, sentAt: null, body: "Say why, in a comment" });
    // A delegation of the worktree still running: the message tells the topic's lead to pass it on.
    delegationRunning = true;
    topicState = "working";
    const again = await comments.send(w);
    delegationRunning = false;
    expect(again).toMatchObject({ sent: 1, topicState: "working" });
    expect(again.message).toContain("Delegation #3 (space/engineer) made this worktree and is still running: pass these comments on to it with `space delegate say 3`");
    comments.remove(w, first.id);
    expect(comments.list(w)).toHaveLength(2);
    expect(() => comments.remove(w, first.id)).toThrow();
  });

  test("a comment on lines that were written again since they were shown is refused", async () => {
    const t = (await service.add({ repo, name: "stale" }, { topicId: 7, delegationId: null, agent: null })).worktree;
    const write = (above: string[], last: string) => Bun.write(join(t.path, "app.ts"), [...above, ...lines(19).trimEnd().split("\n"), last, ""].join("\n"));
    await write([], "mine");
    const seen = seenText(file((await readDiff(t)).files, "app.ts").hunks[0]!.lines, "new", 20, 20)!;
    const at = { path: "app.ts", side: "new", startLine: 20, endLine: 20, body: "Why?", seen } as const;
    expect((await comments.add(t, at)).hunk).toContain("+mine");
    await write(["one", "two"], "mine");
    await expect(comments.add(t, at)).rejects.toMatchObject({ status: 409, reason: "stale" });
    expect((await comments.add(t, { ...at, startLine: 22, endLine: 22 })).hunk).toContain("+mine");
    await write([], "other");
    await expect(comments.add(t, at)).rejects.toMatchObject({ status: 409, reason: "stale" });
  });

  test("a worktree without a topic has nowhere to send", async () => {
    const lone = (await service.add({ repo, name: "lone" }, { topicId: null, delegationId: null, agent: null })).worktree;
    await Bun.write(join(lone.path, "app.ts"), lines(21));
    await comments.add(lone, { path: "app.ts", side: "new", startLine: 21, endLine: 21, body: "why?" });
    await expect(comments.send(lone)).rejects.toMatchObject({ status: 409, reason: "no-topic" });
  });

  test("the message: a fence longer than the excerpt's backticks; too long is cut, then refused", () => {
    const base = { id: 1, repo: "/r", path: "/r-x", branch: "x", baseRef: "main", baseSha: "abcdef0123" };
    const one = { path: "a.md", oldPath: null, side: "new" as const, startLine: 1, endLine: 1, body: "b", hunk: "@@ -0,0 +1 @@\n+```js" };
    expect(reviewMessage(base, [one])).toContain("\n````diff\n@@ -0,0 +1 @@\n+```js\n````\n");
    const long = { ...one, hunk: ["@@ -0,0 +1,400 @@", ...Array.from({ length: 400 }, () => `+${"z".repeat(60)}`)].join("\n") };
    expect(reviewMessage(base, [long]).split("\n").filter((l) => l.startsWith("+")).length).toBe(8);
    expect(() => reviewMessage(base, Array.from({ length: 6 }, () => ({ ...one, body: "w".repeat(3_500) })))).toThrow(/limit is 19000/);
  });
});

describe("the routes", () => {
  const owner = { authorization: "Bearer op" };
  let server: ReturnType<typeof Bun.serve>;
  const call = async (path: string, method: string, headers: Record<string, string>, body?: unknown) => {
    const res = await fetch(new URL(path, server.url), { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  beforeAll(() => {
    const runs: Record<string, WorktreeCaller | "stale"> = { srt_own: { topicId: 7, delegationId: 3, agent: "space/engineer" }, srt_other: { topicId: 9, delegationId: null, agent: "space/engineer" }, srt_chat: { topicId: null, delegationId: null, agent: "space/assistant" }, srt_old: "stale" };
    const routes = createChangesRoutes({
      service,
      comments,
      runCaller: (t) => runs[t],
      owner: async (req) => (req.headers.get("authorization") === "Bearer op" ? undefined : new Response(JSON.stringify({ ok: false, error: "owner only" }), { status: 403 })),
    });
    // Bun's own router, so `/comments/send` is seen to win over `/comments/:cid`.
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes, fetch: () => new Response(JSON.stringify({ ok: false }), { status: 404 }) });
  });
  afterAll(() => server.stop(true));

  test("the diff for the owner and for its own topic's turn; another topic's turn and an ended one are refused", async () => {
    const d = await call(`/api/worktrees/${w.id}/diff`, "GET", owner);
    expect(d.status).toBe(200);
    expect((d.body.diff as { files: unknown[] }).files.length).toBe(10);
    expect((await call(`/api/worktrees/${w.id}/diff?path=notes.md`, "GET", { authorization: "Bearer srt_own" })).body).toMatchObject({ ok: true, diff: { files: [{ path: "notes.md" }] } });
    expect((await call(`/api/worktrees/${w.id}/diff`, "GET", { authorization: "Bearer srt_other" })).status).toBe(403);
    expect((await call(`/api/worktrees/${w.id}/diff`, "GET", { authorization: "Bearer srt_old" })).status).toBe(401);
    expect((await call("/api/worktrees/999/diff", "GET", owner)).status).toBe(404);
  });

  test("comments are the person's: add, edit, send, delete; a turn's token is refused", async () => {
    for (const t of ["srt_own", "srt_chat"]) expect((await call(`/api/worktrees/${w.id}/comments`, "GET", { authorization: `Bearer ${t}` })).status).toBe(403);
    expect((await call(`/api/worktrees/${w.id}/diff`, "GET", { authorization: "Bearer srt_chat" })).status).toBe(200);
    const add = await call(`/api/worktrees/${w.id}/comments`, "POST", owner, { path: "app.ts", side: "new", start: 11, body: "why this line?" });
    expect(add.status).toBe(201);
    const c = add.body.comment as CommentView;
    expect(c).toMatchObject({ startLine: 11, endLine: 11, state: "draft" });
    expect(typeof c.createdAt).toBe("string");
    expect((await call(`/api/worktrees/${w.id}/comments`, "POST", owner, { path: "app.ts", side: "both", start: 1, body: "x" })).status).toBe(400);
    expect((await call(`/api/worktrees/${w.id}/comments/${c.id}`, "PATCH", owner, { body: "why this line, really?" })).body).toMatchObject({ comment: { body: "why this line, really?" } });
    const sent = await call(`/api/worktrees/${w.id}/comments/send`, "POST", owner);
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ ok: true, topic: 7, sent: 1 });
    expect((sent.body.comments as CommentView[]).find((x) => x.id === c.id)).toMatchObject({ state: "sent" });
    expect((await call(`/api/worktrees/${w.id}/comments/send`, "POST", owner)).body).toMatchObject({ ok: false, reason: "no-drafts" });
    expect((await call(`/api/worktrees/${w.id}/comments/${c.id}`, "DELETE", owner)).status).toBe(200);
    expect((await call(`/api/worktrees/${w.id}/comments/${c.id}`, "DELETE", owner)).status).toBe(404);
  });
});
