import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { type GhRunner, checkViews, lookupPr, pickedFailing } from "../worktrees/pr.ts";
import { WorktreePrs } from "../worktrees/pr-service.ts";
import { WorktreeStore } from "../worktrees/store.ts";
import { createDevelopPanelRoutes } from "./panels-api.ts";
import { PanelService } from "./panels.ts";
import { DevelopError } from "./service.ts";
import { type DevelopSession, DevelopStore } from "./store.ts";

/**
 * The Pull request tab's checks by name (docs/develop.md#panels) with a stand-in `gh` answering in the
 * shapes `gh` printed for public pull requests (read-only calls): each check's state, its times and
 * link, failing first; the tracker's row and Orders' counts unchanged, the list read only on the tab's
 * refresh; "Send failing checks" with all of them or the ones ticked.
 */

/** A database with the sessions' table, as the Server's. */
function developDb(): Database {
  const db = new Database(":memory:");
  new DevelopStore(db);
  return db;
}

const job = (run: number, id: number) => `https://github.com/acme/shop/actions/runs/${run}/job/${id}`;
/** A rollup with every kind: a pass, two failures in two workflows, one still running (GitHub's zero time for its end), a skip, a commit status pending. */
const ROLLUP = [
  { __typename: "CheckRun", completedAt: "2026-12-09T10:58:01Z", conclusion: "SUCCESS", detailsUrl: job(1, 11), name: "lint", startedAt: "2026-12-09T10:57:10Z", status: "COMPLETED", workflowName: "Lint" },
  { __typename: "CheckRun", completedAt: "2026-12-09T11:04:30Z", conclusion: "FAILURE", detailsUrl: job(2, 21), name: "test (ubuntu-latest)", startedAt: "2026-12-09T10:57:30Z", status: "COMPLETED", workflowName: "CI" },
  { __typename: "CheckRun", completedAt: "2026-12-09T11:01:00Z", conclusion: "TIMED_OUT", detailsUrl: job(2, 22), name: "test (windows-latest)", startedAt: "2026-12-09T10:57:30Z", status: "COMPLETED", workflowName: "CI" },
  { __typename: "CheckRun", completedAt: "0001-01-01T00:00:00Z", conclusion: "", detailsUrl: job(3, 31), name: "e2e", startedAt: "2026-12-09T10:59:00Z", status: "IN_PROGRESS", workflowName: "E2E" },
  { __typename: "CheckRun", completedAt: "2026-12-09T10:57:08Z", conclusion: "SKIPPED", detailsUrl: job(4, 41), name: "release", startedAt: "2026-12-09T10:57:08Z", status: "COMPLETED", workflowName: "Release" },
  { __typename: "StatusContext", context: "buildkite/shop", startedAt: "2026-12-09T10:57:14Z", state: "PENDING", targetUrl: "https://buildkite.com/acme/shop/builds/1" },
];
const prJson = (checks: unknown[] = ROLLUP) => JSON.stringify({ number: 12, url: "https://github.com/acme/shop/pull/12", title: "Fix the cart", state: "OPEN", isDraft: false, statusCheckRollup: checks });

/** A stand-in `gh` that records its calls: `pr view` answers the rollup; a job's failed log answers its own name. */
function standIn(answer: () => { code: number; out: string; err: string } = () => ({ code: 0, out: prJson(), err: "" })) {
  const calls: string[][] = [];
  const gh: GhRunner = async (_cwd, args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return answer();
    if (args[0] === "run" && args[1] === "view") return { code: 0, out: `job\tstep\t2026-12-09T11:00:00.0Z failed in job ${args[4]}`, err: "" };
    return { code: 1, out: "", err: `unexpected gh ${args.join(" ")}` };
  };
  return { gh, calls };
}

describe("gh's checks one by one", () => {
  test("each check's state, its times when GitHub has them, failing first, then pending, passing, skipped", async () => {
    const s = standIn();
    const r = await lookupPr(s.gh, "/repo", "fix-cart");
    if (r.lookup !== "found") throw new Error(r.lookup);
    expect(r.pr.checks.find((c) => c.name === "e2e")).toMatchObject({ bucket: "pending", startedAt: "2026-12-09T10:59:00.000Z" });
    expect(r.pr.checks.find((c) => c.name === "e2e")!.completedAt).toBeUndefined();
    const views = checkViews(r.pr.checks);
    expect(views.map((v) => [v.state, v.workflow, v.name, v.durationMs])).toEqual([
      ["failing", "CI", "test (ubuntu-latest)", 420_000],
      ["failing", "CI", "test (windows-latest)", 210_000],
      ["pending", "", "buildkite/shop", null],
      ["pending", "E2E", "e2e", null],
      ["passing", "Lint", "lint", 51_000],
      ["skipped", "Release", "release", null],
    ]);
    expect(views[0]).toMatchObject({ conclusion: "failure", url: job(2, 21) });
    // A pick names a check by workflow and name; only failing ones are sent.
    expect(pickedFailing(r.pr.checks, [{ name: "test (windows-latest)", workflow: "CI" }, { name: "lint", workflow: "Lint" }]).map((c) => c.name)).toEqual(["test (windows-latest)"]);
    expect(pickedFailing(r.pr.checks).map((c) => c.name)).toEqual(["test (ubuntu-latest)", "test (windows-latest)"]);
  });
});

describe("the tracker and the tab", () => {
  let root = "";
  let dir = "";
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-prchecks-")));
    dir = join(root, "shop");
    await mkdir(dir);
    const git = async (...args: string[]) => {
      const p = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
      if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
    };
    await git("init", "-q");
    await writeFile(join(dir, "a.txt"), "a\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "one");
    await git("checkout", "-q", "-b", "fix-cart");
  });
  afterAll(() => removeTemp(root));

  const session = (id: number, worktreeId: number | null): DevelopSession => ({ id, projectId: 1, cwd: dir, worktreeId, sid: null, forkSid: null, title: "", runtime: null, model: null, permission: "ask", effort: null, state: "idle", runId: null, pinned: false, archived: false, unread: false, createdAt: 0, lastActiveAt: 0 });

  test("a worktree: the tracker keeps its counts on the row as before; the list comes with the tab's refresh only", async () => {
    const db = developDb();
    const store = new WorktreeStore(db);
    const w = store.create({ repo: dir, path: dir, branch: "fix-cart", baseRef: "main", baseSha: "0".repeat(40), topicId: null, delegationId: null, agent: null });
    const s = standIn();
    const prs = new WorktreePrs({ db, worktree: (id) => store.get(id), gh: s.gh, ticker: false, log: () => {} });
    const p = new PanelService({ db, session: (id) => {
        if (id !== 5) throw new DevelopError(404, `no develop session #${id}`);
        return session(5, w.id);
      }, worktree: (id) => store.get(id), prs: { view: (id) => prs.view(id), refresh: (id) => prs.refresh(id), refreshChecks: (id) => prs.refreshChecks(id) }, gh: s.gh, log: () => {} });
    // The timer's lookup: counts on the row, no list.
    await prs.tick();
    expect(s.calls).toHaveLength(1);
    expect(prs.view(w.id)).toMatchObject({ checks: { passing: 1, failing: 2, pending: 2 }, checksState: "failing" });
    expect((await p.pr(5)).checkList).toBeUndefined();
    // The tab's refresh: one more `gh pr view`, the same counts, and the list.
    const r = await p.refreshPr(5);
    expect(s.calls).toHaveLength(2);
    expect(r.pr).toMatchObject({ checks: { passing: 1, failing: 2, pending: 2 } });
    expect(r.checkList!.checks.map((c) => c.name).slice(0, 2)).toEqual(["test (ubuntu-latest)", "test (windows-latest)"]);
    // Read back without asking gh again.
    expect((await p.pr(5)).checkList).toEqual(r.checkList);
    expect(s.calls).toHaveLength(2);
    expect(db.query("SELECT pr_checks_passing AS p, pr_checks_failing AS f, pr_checks_pending AS n FROM worktrees").get()).toEqual({ p: 1, f: 2, n: 2 });
    db.close();
  });

  test("a checkout: the list from the same lookup; gh signed out keeps the last list and says so; no pull request clears it", async () => {
    let answer = { code: 0, out: prJson(), err: "" };
    const s = standIn(() => answer);
    const p = new PanelService({ db: developDb(), session: () => session(6, null), worktree: () => undefined, gh: s.gh, log: () => {} });
    const first = await p.refreshPr(6);
    expect(first.checkList!.checks).toHaveLength(6);
    answer = { code: 4, out: "", err: "To get started with GitHub CLI, please run:  gh auth login" };
    const out = await p.refreshPr(6);
    expect(out.pr).toMatchObject({ lookup: "signed-out", number: 12 });
    expect(out.checkList).toEqual(first.checkList);
    answer = { code: 1, out: "", err: "API rate limit exceeded for user" };
    expect((await p.refreshPr(6)).pr).toMatchObject({ lookup: "rate-limited" });
    answer = { code: 1, out: "", err: 'no pull requests found for branch "fix-cart"' };
    const none = await p.refreshPr(6);
    expect(none.pr).toMatchObject({ lookup: "none", number: null });
    expect(none.checkList).toBeUndefined();
  });

  test("Send failing checks: all of them, or only the ticked ones, through the route", async () => {
    const s = standIn();
    const p = new PanelService({ db: developDb(), session: () => session(7, null), worktree: () => undefined, gh: s.gh, log: () => {} });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createDevelopPanelRoutes({ panels: p }) });
    const post = async (body: unknown) => {
      const r = await fetch(`http://127.0.0.1:${server.port}/api/develop/sessions/7/pr/message`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as { message?: string; count?: number; error?: string } };
    };
    try {
      const all = await post({ what: "checks" });
      expect(all.body.count).toBe(2);
      expect(all.body.message).toContain("test (ubuntu-latest)");
      expect(all.body.message).toContain("test (windows-latest)");
      const one = await post({ what: "checks", checks: [{ name: "test (windows-latest)", workflow: "CI" }] });
      expect(one.body.count).toBe(1);
      expect(one.body.message).toContain("has 1 failing check.");
      expect(one.body.message).toContain("failed in job 22");
      expect(one.body.message).not.toContain("test (ubuntu-latest)");
      // Only the ticked job's log was read.
      expect(s.calls.filter((a) => a[0] === "run").map((a) => a[4])).toEqual(["21", "22", "22"]);
      const passing = await post({ what: "checks", checks: [{ name: "lint", workflow: "Lint" }] });
      expect(passing.status).toBe(409);
      expect(passing.body.error).toContain("none of the ticked checks");
      expect((await post({ what: "checks", checks: [{ workflow: "CI" }] })).status).toBe(400);
      expect((await post({ what: "checks", checks: [] })).status).toBe(400);
      expect((await post({ what: "comments", checks: [{ name: "lint" }] })).status).toBe(400);
    } finally {
      server.stop(true);
    }
  });
});
