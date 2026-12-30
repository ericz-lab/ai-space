import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { type WorktreeCaller, createWorktreeRoutes } from "./api.ts";
import { type WorktreeView, WorktreeService } from "./service.ts";
import { WorktreeStore } from "./store.ts";

/**
 * The worktree service on real git repositories in a temporary folder (docs/worktrees.md): an
 * "upstream" bare repository, an app's checkout cloned from it under `app-src/`, and a repository
 * with no remote; then the routes as the panel and a turn's run token reach them.
 */

setDefaultTimeout(30_000);

let root = "";
let home = "";
let upstream = "";
let app = "";
let local = "";
let db: Database;
let store: WorktreeStore;
let service: WorktreeService;
const events: { name: string; data: Record<string, unknown> }[] = [];
const archived = new Set<number>();

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}

async function commit(cwd: string, file: string, text: string): Promise<string> {
  await Bun.write(join(cwd, file), text);
  await git(cwd, "add", file);
  await git(cwd, "commit", "-q", "-m", `change ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

const binding = (b: Partial<WorktreeCaller> = {}): WorktreeCaller => ({ topicId: null, delegationId: null, agent: null, ...b });

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "space-worktrees-")));
  home = join(root, "ws");
  await mkdir(join(home, "app-src"), { recursive: true });
  // Upstream with one commit on main, then the app's checkout cloned from it.
  upstream = join(root, "upstream.git");
  await git(root, "init", "-q", "--bare", upstream);
  const seed = join(root, "seed");
  await git(root, "clone", "-q", upstream, seed);
  await commit(seed, "README.md", "one\n");
  await git(seed, "push", "-q", "origin", "HEAD:main");
  app = join(home, "app-src", "notes");
  await git(root, "clone", "-q", upstream, app);
  // Upstream moves on after the clone: a worktree starts from what a fetch brings.
  await commit(seed, "README.md", "two\n");
  await git(seed, "push", "-q", "origin", "HEAD:main");
  // A repository with no remote.
  local = join(root, "platform");
  await mkdir(local);
  await git(local, "init", "-q");
  await commit(local, "a.txt", "a\n");
  db = new Database(":memory:");
  store = new WorktreeStore(db);
  service = new WorktreeService({ store, home, topicArchived: (id) => archived.has(id), publish: (name, data) => events.push({ name, data }) });
});

afterAll(async () => {
  db.close();
  await removeTemp(root);
});

describe("add", () => {
  test("an app by its name: fetched, branched from the remote's default branch beside the checkout, recorded with its turn, published", async () => {
    const before = await git(app, "rev-parse", "HEAD");
    const tip = await git(upstream, "rev-parse", "main");
    expect(tip).not.toBe(before);
    const r = await service.add({ repo: "notes", name: "fix-button" }, binding({ topicId: 7, delegationId: 3, agent: "space/engineer" }));
    expect(r.fetched).toBe(true);
    expect(r.worktree).toMatchObject({ repo: app, path: `${app}-fix-button`, branch: "fix-button", baseRef: "origin/main", baseSha: tip, topicId: 7, delegationId: 3, agent: "space/engineer", removedAt: null });
    expect(await git(r.worktree.path, "rev-parse", "HEAD")).toBe(tip);
    expect(await git(r.worktree.path, "branch", "--show-current")).toBe("fix-button");
    // No upstream is set: a push names its branch itself.
    expect(await git(app, "config", "--get-regexp", "^branch\\.fix-button\\.").catch(() => "")).toBe("");
    // The main checkout stays where it was.
    expect(await git(app, "rev-parse", "HEAD")).toBe(before);
    expect(await git(app, "branch", "--show-current")).toBe("main");
    expect(events.at(-1)).toEqual({ name: "worktree.created", data: { id: r.worktree.id, repo: app, path: `${app}-fix-button`, branch: "fix-button", base: "origin/main", baseSha: tip, topic: 7, delegation: 3, agent: "space/engineer" } });
    // From inside the worktree, the repository is the same main checkout.
    const again = await service.add({ repo: r.worktree.path, name: "second" }, binding());
    expect(again.worktree).toMatchObject({ repo: app, path: `${app}-second` });
  });

  test("a default name from the topic, the delegation or the time, made free with a number", async () => {
    const a = await service.add({ repo: "notes" }, binding({ topicId: 12 }));
    const b = await service.add({ repo: "notes" }, binding({ topicId: 12 }));
    const c = await service.add({ repo: "notes" }, binding({ delegationId: 9 }));
    const d = await service.add({ repo: "notes" }, binding());
    expect([a.worktree.branch, b.worktree.branch, c.worktree.branch]).toEqual(["topic-12", "topic-12-2", "delegation-9"]);
    expect(d.worktree.branch).toMatch(/^work-[0-9a-z]+$/);
  });

  test("refuses a taken or unusable name, and what is not a checkout", async () => {
    const refused = async (input: Parameters<WorktreeService["add"]>[0]) => service.add(input, binding()).then(() => ({ status: 0, reason: "" }), (e: { status: number; reason: string }) => ({ status: e.status, reason: e.reason }));
    expect(await refused({ repo: "notes", name: "fix-button" })).toEqual({ status: 409, reason: "path-taken" });
    await git(app, "branch", "taken");
    expect(await refused({ repo: "notes", name: "taken" })).toEqual({ status: 409, reason: "branch-taken" });
    for (const name of ["Fix", "-x", "a/b", "a..b", "x.lock", ""]) expect((await refused({ repo: "notes", name })).reason).toBe("bad-name");
    expect(await refused({ repo: "nope" })).toEqual({ status: 404, reason: "no-repo" });
    expect(await refused({ repo: "relative/path" })).toEqual({ status: 400, reason: "bad-repo" });
    expect(await refused({ repo: upstream })).toEqual({ status: 400, reason: "bare" });
    expect(await refused({ repo: root })).toEqual({ status: 400, reason: "not-git" });
    expect(await refused({ repo: "notes", name: "x1", base: "no-such-ref" })).toEqual({ status: 400, reason: "bad-base" });
    expect(await refused({ repo: "notes", name: "x2", base: "--upload-pack=x" })).toEqual({ status: 400, reason: "bad-base" });
    // Nothing was left behind by the refusals.
    expect(await git(app, "branch", "--list", "x1", "x2")).toBe("");
  });

  test("a repository with no remote branches from its local default branch; --base names another", async () => {
    const r = await service.add({ repo: local, name: "docs" }, binding());
    expect(r).toMatchObject({ fetched: null, worktree: { repo: local, path: `${local}-docs`, baseRef: "main" } });
    await git(local, "tag", "v1");
    await commit(local, "b.txt", "b\n");
    const t = await service.add({ repo: local, name: "from-tag", base: "v1" }, binding());
    expect(t.worktree).toMatchObject({ baseRef: "v1", baseSha: await git(local, "rev-parse", "v1^{commit}") });
  });

  test("a fetch that fails leaves the last fetched ref, with a warning", async () => {
    const broken = join(root, "broken");
    await git(root, "clone", "-q", upstream, broken);
    await git(broken, "remote", "set-url", "origin", join(root, "missing.git"));
    const r = await service.add({ repo: broken, name: "offline" }, binding());
    expect(r.fetched).toBe(false);
    expect(r.warning).toContain("git fetch origin failed");
    expect(r.worktree.baseRef).toBe("origin/main");
  });

  test("a failure says its cause: git's own, or what the repository's hook said; nothing is left behind", async () => {
    const refused = (name: string) => service.add({ repo: local, name }, binding()).then(() => "", (e: Error) => e.message);
    await git(local, "branch", "area/one");
    expect(await refused("area")).toMatch(/^git worktree add failed: .*refs\/heads\/area\/one/);
    const hook = join(local, ".git", "hooks", "post-checkout");
    await Bun.write(hook, "#!/bin/sh\necho installing >&2\necho 'no network for the packages' >&2\nexit 3\n");
    await chmod(hook, 0o755);
    expect(await refused("hooked")).toBe("git worktree add failed: the repository's post-checkout hook ended with 3: no network for the packages");
    await rm(hook);
    expect(await git(local, "branch", "--list", "area", "hooked")).toBe("");
    expect(await git(local, "worktree", "list")).not.toContain("hooked");
  });
});

describe("status, remove and the sweep", () => {
  test("ahead, behind, dirty and merged as git tells them", async () => {
    const r = await service.add({ repo: "notes", name: "status" }, binding({ topicId: 20 }));
    expect(await service.status(r.worktree)).toEqual({ exists: true, head: r.worktree.baseSha, dirty: 0, ahead: 0, behind: 0, merged: false });
    await commit(r.worktree.path, "feature.txt", "f\n");
    await Bun.write(join(r.worktree.path, "scratch.txt"), "s");
    await Bun.write(join(r.worktree.path, "README.md"), "edited\n");
    let s = await service.status(r.worktree);
    expect([s.ahead, s.behind, s.dirty, s.merged]).toEqual([1, 0, 2, false]);
    // The branch is merged upstream and fetched: merged.
    await git(r.worktree.path, "push", "-q", "origin", "status:main");
    await git(app, "fetch", "-q", "origin");
    await git(r.worktree.path, "checkout", "-q", "--", "README.md");
    await rm(join(r.worktree.path, "scratch.txt"));
    s = await service.status(r.worktree);
    expect([s.ahead, s.behind, s.dirty, s.merged]).toEqual([0, 0, 0, true]);
  });

  test("remove refuses a dirty tree without force, keeps the branch, prunes a directory already gone", async () => {
    const r = await service.add({ repo: "notes", name: "to-remove" }, binding({ topicId: 21 }));
    await Bun.write(join(r.worktree.path, "new.txt"), "n");
    await Bun.write(join(r.worktree.path, "README.md"), "changed\n");
    const dirty = await service.remove(r.worktree.id).catch((e: { status: number; reason: string; message: string }) => e);
    expect(dirty).toMatchObject({ status: 409, reason: "dirty" });
    expect((dirty as { message: string }).message).toContain("2 changed or untracked files (README.md, new.txt)");
    const gone = await service.remove(r.worktree.id, { force: true });
    expect(gone.removedAt).toBeNumber();
    expect(await Bun.file(join(r.worktree.path, "new.txt")).exists()).toBe(false);
    expect(await git(app, "branch", "--list", "to-remove")).toContain("to-remove");
    expect(events.at(-1)).toEqual({ name: "worktree.removed", data: { id: r.worktree.id, repo: app, path: r.worktree.path, branch: "to-remove", topic: 21, forced: true } });
    expect(await service.remove(r.worktree.id).catch((e: { reason: string }) => e.reason)).toBe("removed");
    // A directory deleted by hand: pruned, recorded as removed.
    const m = await service.add({ repo: "notes", name: "deleted-by-hand" }, binding());
    await rm(m.worktree.path, { recursive: true, force: true });
    await service.remove(m.worktree.id);
    expect(await git(app, "worktree", "list", "--porcelain")).not.toContain("deleted-by-hand");
  });

  test("remove refuses while an agent works in it, but not to that agent's own turn", async () => {
    const at = binding({ topicId: 22, delegationId: 5, agent: "space/engineer" });
    const { worktree: w } = await service.add({ repo: "notes", name: "occupied" }, at);
    await Bun.write(join(w.path, "half.txt"), "h");
    const asked: unknown[] = [];
    const guarded = new WorktreeService({ store, home, worker: (x, by) => (asked.push([x.id, by]), by?.delegationId === 5 ? undefined : "delegation #5 (space/engineer)") });
    const refusal = (opts: Parameters<WorktreeService["remove"]>[1]) => guarded.remove(w.id, opts).then(() => null, (e: { status: number; reason: string; message: string }) => e);
    // Said before the changed file: committing it is not the person's to do now.
    const no = await refusal({});
    expect(no).toMatchObject({ status: 409, reason: "working" });
    expect(no!.message).toBe(`delegation #5 (space/engineer) is working in worktree #${w.id}: wait for it to end or stop it, then remove the worktree`);
    expect(await refusal({ by: at })).toMatchObject({ reason: "dirty" });
    expect(asked).toEqual([[w.id, null], [w.id, at]]);
    expect(await refusal({ force: true })).toBeNull();
  });

  test("a clean tree with submodules is removed; work only a submodule holds is refused", async () => {
    const refusal = (id: number) => service.remove(id).then(() => null, (e: { status: number; reason: string; message: string }) => e);
    const allow = ["-c", "protocol.file.allow=always"];
    const lib = join(root, "lib");
    await mkdir(lib);
    await git(lib, "init", "-q");
    await commit(lib, "l.txt", "l\n");
    const main = join(root, "with-sub");
    await mkdir(main);
    await git(main, "init", "-q");
    await git(main, ...allow, "submodule", "--quiet", "add", lib, "libs/x");
    await git(main, "commit", "-q", "-m", "submodule");
    const make = async (name: string) => {
      const { worktree } = await service.add({ repo: main, name }, binding());
      await git(worktree.path, ...allow, "submodule", "--quiet", "update", "--init");
      return { w: worktree, sub: join(worktree.path, "libs", "x") };
    };
    const clean = await make("clean");
    expect(await refusal(clean.w.id)).toBeNull();
    expect(await Bun.file(join(clean.sub, "l.txt")).exists()).toBe(false);
    // A file changed in it, also when the repository's settings hide that.
    const { w, sub } = await make("busy");
    await git(main, "config", "submodule.libs/x.ignore", "all");
    await Bun.write(join(sub, "l.txt"), "edited\n");
    expect(await refusal(w.id)).toMatchObject({ status: 409, reason: "dirty" });
    await git(sub, "checkout", "-q", "--", "l.txt");
    // A commit on the submodule's own branch goes with the tree, even once the submodule is not checked out any more.
    await git(sub, "checkout", "-q", "-b", "mine");
    await commit(sub, "new.txt", "n\n");
    await git(sub, "checkout", "-q", "--detach", "origin/main");
    const no = await refusal(w.id);
    expect(no).toMatchObject({ status: 409, reason: "unheld-commits" });
    expect(no!.message).toContain(`the submodule libs/x of worktree #${w.id} has 1 commit that is on none of its remote branches or tags`);
    expect(no!.message).toContain("change new.txt");
    await git(w.path, "submodule", "--quiet", "deinit", "--all");
    expect(await refusal(w.id)).toMatchObject({ reason: "unheld-commits" });
    await git(w.path, "submodule", "--quiet", "update", "--init");
    await git(sub, "push", "-q", "origin", "mine");
    expect(await refusal(w.id)).toBeNull();
    // A stash is only in the submodule too; --force goes past it.
    const s = await make("stashed");
    await Bun.write(join(s.sub, "l.txt"), "later\n");
    await git(s.sub, "stash", "-q");
    expect(await refusal(s.w.id)).toMatchObject({ reason: "unheld-commits" });
    expect((await service.remove(s.w.id, { force: true })).removedAt).toBeNumber();
  });

  test("a worktree on a disk that is away stays registered while others are made and removed", async () => {
    const away = join(root, "disk", "elsewhere");
    await git(app, "worktree", "add", "-q", "-b", "elsewhere", away);
    await rename(join(root, "disk"), join(root, "unmounted"));
    const a = await service.add({ repo: "notes", name: "meanwhile" }, binding());
    await service.remove(a.worktree.id);
    const b = await service.add({ repo: "notes", name: "meanwhile-gone" }, binding());
    await rm(b.worktree.path, { recursive: true, force: true });
    await service.restore(b.worktree.id);
    await rm(b.worktree.path, { recursive: true, force: true });
    await service.remove(b.worktree.id);
    const listed = await git(app, "worktree", "list", "--porcelain");
    expect(listed).toContain("elsewhere");
    expect(listed).not.toContain("meanwhile");
    await rename(join(root, "unmounted"), join(root, "disk"));
    expect(await git(away, "status", "--porcelain")).toBe("");
  });

  test("remove refuses commits no branch, tag or remote holds, names them, and lets them go with force or once kept", async () => {
    const refusal = (id: number) => service.remove(id).then(() => null, (e: { status: number; reason: string; message: string }) => e);
    const { worktree: w } = await service.add({ repo: "notes", name: "detached" }, binding());
    await git(w.path, "checkout", "-q", "--detach");
    await commit(w.path, "one.txt", "1");
    const tip = await commit(w.path, "two.txt", "2");
    const no = await refusal(w.id);
    expect(no).toMatchObject({ status: 409, reason: "unheld-commits" });
    expect(no!.message).toContain(`has 2 commits on no branch, tag or remote (${tip.slice(0, 7)}`);
    expect(no!.message).toContain("change two.txt");
    expect(no!.message).toContain(`\`git branch NEW-NAME\` in ${w.path}`);
    expect(await Bun.file(join(w.path, "two.txt")).exists()).toBe(true);
    expect(store.get(w.id)!.removedAt).toBeNull();
    // Another branch holds them: HEAD is still detached, and the tree can go.
    await git(w.path, "branch", "kept");
    expect(await refusal(w.id)).toBeNull();
    expect(await git(app, "rev-parse", "kept")).toBe(tip);
    // So do a tag and a remote ref; --force goes past the refusal.
    for (const hold of ["tag", "remote", "force"]) {
      const { worktree: x } = await service.add({ repo: "notes", name: `held-${hold}` }, binding());
      await git(x.path, "checkout", "-q", "--detach");
      await commit(x.path, `${hold}.txt`, hold);
      expect(await refusal(x.id)).toMatchObject({ reason: "unheld-commits" });
      if (hold === "tag") await git(x.path, "tag", "-a", "-m", "keep", "held");
      if (hold === "remote") await git(x.path, "push", "-q", "origin", "HEAD:refs/heads/pushed");
      expect((await service.remove(x.id, { force: hold === "force" })).removedAt).toBeNumber();
    }
  });

  test("remove refuses a rebase or merge not finished, with the commits made in it", async () => {
    const refusal = (id: number) => service.remove(id).then(() => null, (e: { status: number; reason: string; message: string }) => e);
    const { worktree: w } = await service.add({ repo: "notes", name: "rebasing" }, binding());
    await commit(w.path, "r1.txt", "1");
    await commit(w.path, "r2.txt", "2");
    // `--exec false` stops after the first commit, with a clean tree and HEAD on a commit of the branch.
    await git(w.path, "rebase", "-q", "--exec", "false", "HEAD~2").catch(() => "");
    const paused = await refusal(w.id);
    expect(paused).toMatchObject({ status: 409, reason: "in-progress" });
    expect(paused!.message).toContain("is in the middle of a rebase");
    await commit(w.path, "extra.txt", "x");
    const made = await refusal(w.id);
    expect(made).toMatchObject({ status: 409, reason: "unheld-commits" });
    expect(made!.message).toContain("is in the middle of a rebase and has 1 commit on no branch, tag or remote");
    expect(made!.message).toContain("git rebase --continue");
    await git(w.path, "rebase", "--abort");
    expect(await refusal(w.id)).toBeNull();
    // A merge that changes no file leaves a clean status and waits all the same.
    const { worktree: m } = await service.add({ repo: "notes", name: "merging" }, binding());
    await commit(m.path, "m.txt", "m");
    await git(m.path, "merge", "-q", "--no-commit", "-s", "ours", "rebasing");
    expect(await refusal(m.id)).toMatchObject({ reason: "in-progress", message: expect.stringContaining("in the middle of a merge") });
    await git(m.path, "merge", "--abort");
    expect(await refusal(m.id)).toBeNull();
  });

  test("the sweep lists an archived topic's, a merged branch's and a missing directory's worktrees, and removes nothing", async () => {
    const old = await service.add({ repo: "notes", name: "old-topic" }, binding({ topicId: 30 }));
    archived.add(30);
    const missing = await service.add({ repo: "notes", name: "missing" }, binding());
    await rm(missing.worktree.path, { recursive: true, force: true });
    const fresh = await service.add({ repo: "notes", name: "fresh" }, binding({ topicId: 31 }));
    const swept = await service.sweep();
    const reasons = (id: number) => swept.find((w) => w.id === id)?.sweep;
    expect(reasons(old.worktree.id)).toEqual(["topic-archived"]);
    expect(reasons(missing.worktree.id)).toEqual(["missing"]);
    expect(reasons(fresh.worktree.id)).toBeUndefined();
    // The merged one from the status test.
    expect(swept.some((w) => w.branch === "status" && w.sweep?.includes("merged"))).toBe(true);
    expect(store.get(old.worktree.id)!.removedAt).toBeNull();
    expect(await Bun.file(join(old.worktree.path, "README.md")).exists()).toBe(true);
  });
});

describe("the routes", () => {
  const tokens = new Map<string, WorktreeCaller>([
    ["srt_engineer", { topicId: 40, delegationId: 5, agent: "space/engineer" }],
    ["srt_other", { topicId: 41, delegationId: 6, agent: "space/engineer" }],
    ["srt_chat", { topicId: null, delegationId: null, agent: "space/assistant" }],
    ["srt_lonely", { topicId: null, delegationId: 8, agent: "space/engineer" }],
  ]);
  const routes = () =>
    createWorktreeRoutes({
      service,
      runCaller: (t) => tokens.get(t) ?? (t.startsWith("srt_") ? "stale" : undefined),
      owner: async (req) => (req.headers.get("x-app") ? Response.json({ ok: false, error: "not the owner" }, { status: 403 }) : undefined),
    });
  let base = "";
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: routes() as never });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.stop(true));
  const call = async (token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as { ok: boolean; worktree: WorktreeView; worktrees: WorktreeView[]; error?: string; reason?: string; fetched?: boolean } };
  };

  test("a run token's worktree is bound to its topic and delegation; it reaches only its own", async () => {
    const made = await call("srt_engineer", "POST", "/api/worktrees", { repo: "notes", name: "via-token" });
    expect(made.status).toBe(201);
    expect(made.body.worktree).toMatchObject({ repoName: "notes", branch: "via-token", topicId: 40, delegationId: 5, agent: "space/engineer", status: { exists: true, dirty: 0, ahead: 0 } });
    const id = made.body.worktree.id;
    expect((await call("srt_engineer", "POST", "/api/worktrees", { repo: "notes", topic: 1 })).status).toBe(403);
    expect((await call("srt_engineer", "GET", "/api/worktrees?topic=30")).body.worktrees.map((w) => w.id)).toEqual([id]);
    expect((await call("srt_engineer", "GET", `/api/worktrees/${id}`)).status).toBe(200);
    expect((await call("srt_other", "GET", `/api/worktrees/${id}`)).status).toBe(403);
    expect((await call("srt_other", "DELETE", `/api/worktrees/${id}`)).status).toBe(403);
    expect((await call("srt_other", "GET", "/api/worktrees")).body.worktrees).toEqual([]);
    // No topic: its delegation's.
    const lonely = await call("srt_lonely", "POST", "/api/worktrees", { repo: "notes", name: "lonely" });
    expect((await call("srt_lonely", "GET", "/api/worktrees")).body.worktrees.map((w) => w.id)).toEqual([lonely.body.worktree.id]);
    // A token whose turn ended, the sweep, an app.
    expect((await call("srt_ended", "GET", "/api/worktrees")).status).toBe(401);
    expect((await call("srt_engineer", "GET", "/api/worktrees/sweep")).status).toBe(403);
    expect((await call("app-token", "GET", "/api/worktrees", undefined, { "x-app": "notes" })).status).toBe(403);
    // The turn removes its own.
    const removed = await call("srt_engineer", "DELETE", `/api/worktrees/${id}`);
    expect(removed).toMatchObject({ status: 200, body: { worktree: { id, removedAt: expect.any(String) } } });
    expect((await call("srt_engineer", "GET", "/api/worktrees")).body.worktrees).toEqual([]);
    expect((await call("srt_engineer", "GET", "/api/worktrees?all=1")).body.worktrees.map((w) => w.id)).toEqual([id]);
  });

  test("a chat's turn, of neither a topic nor a delegation, reaches every worktree but not the sweep", async () => {
    const theirs = await call("srt_engineer", "POST", "/api/worktrees", { repo: "notes", name: "of-a-topic" });
    const made = await call("srt_chat", "POST", "/api/worktrees", { repo: "notes", name: "from-a-chat" });
    expect(made.body.worktree).toMatchObject({ topicId: null, delegationId: null, agent: "space/assistant" });
    const ids = (await call("srt_chat", "GET", "/api/worktrees")).body.worktrees.map((w) => w.id);
    expect(ids).toEqual(expect.arrayContaining([theirs.body.worktree.id, made.body.worktree.id]));
    expect((await call("srt_chat", "GET", "/api/worktrees?topic=40")).body.worktrees.map((w) => w.id)).toEqual([theirs.body.worktree.id]);
    expect((await call("srt_chat", "GET", "/api/worktrees/sweep")).status).toBe(403);
    for (const w of [theirs, made]) expect((await call("srt_chat", "DELETE", `/api/worktrees/${w.body.worktree.id}`)).status).toBe(200);
  });

  test("the owner gives a topic, lists by topic, sees the sweep, and gets 409 dirty without force", async () => {
    const made = await call(null, "POST", "/api/worktrees", { repo: "notes", name: "by-person", topic: 50 });
    expect(made.body.worktree).toMatchObject({ topicId: 50, delegationId: null, agent: null });
    expect((await call(null, "GET", "/api/worktrees?topic=50")).body.worktrees.map((w) => w.branch)).toEqual(["by-person"]);
    expect((await call(null, "GET", "/api/worktrees?topic=x")).status).toBe(400);
    expect((await call(null, "POST", "/api/worktrees", { repo: 3 })).status).toBe(400);
    expect((await call(null, "GET", "/api/worktrees/sweep")).body.worktrees.length).toBeGreaterThan(0);
    await Bun.write(join(made.body.worktree.path, "x.txt"), "x");
    expect(await call(null, "DELETE", `/api/worktrees/${made.body.worktree.id}`)).toMatchObject({ status: 409, body: { reason: "dirty" } });
    expect((await call(null, "DELETE", `/api/worktrees/${made.body.worktree.id}?force=1`)).status).toBe(200);
    expect((await call(null, "GET", "/api/worktrees/999")).status).toBe(404);
  });
});

describe("the store", () => {
  test("keeps removed rows, lists by topic and delegation, newest first", () => {
    const s = new WorktreeStore(new Database(":memory:"));
    const row = { repo: "/r", path: "/r-a", branch: "a", baseRef: "main", baseSha: "abc", topicId: 1, delegationId: 2, agent: null };
    const a = s.create(row);
    const b = s.create({ ...row, path: "/r-b", branch: "b" });
    expect(s.list({ topicId: 1 }).map((w) => w.id)).toEqual([b.id, a.id]);
    s.markRemoved(a.id);
    expect(s.list({ delegationId: 2 }).map((w) => w.id)).toEqual([b.id]);
    expect(s.list({ delegationId: 2, removed: true }).map((w) => w.id)).toEqual([b.id, a.id]);
    expect(s.get(a.id)!.removedAt).toBeNumber();
  });
});
