import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space worktree` (docs/worktrees.md#the-command): the turn's run token when there is one, else the operator's. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_RUN_TOKEN: "srt_turn" };
const operator = { SPACE_HOME: env.SPACE_HOME, SPACE_API_URL: env.SPACE_API_URL, SPACE_API_TOKEN: "op" };
const worktree = {
  id: 4,
  repo: "/ws/app-src/notes",
  repoName: "notes",
  path: "/ws/app-src/notes-fix-button",
  branch: "fix-button",
  baseRef: "origin/main",
  baseSha: "0123456789abcdef0123456789abcdef01234567",
  topicId: 7,
  delegationId: 3,
  agent: "space/engineer",
  createdAt: new Date().toISOString(),
  removedAt: null,
  status: { exists: true, head: "89abcdef0123456789abcdef0123456789abcdef", dirty: 2, ahead: 1, behind: 0, merged: false },
};

describe("space worktree", () => {
  test("add sends an app's name as it is and a path made absolute, with the run token; prints the path first", async () => {
    const r = await runCli(["worktree", "add", "notes", "--name", "fix-button", "--base", "origin/main"], (t) => t.scripted.reply({ status: 201, body: { ok: true, worktree, fetched: true } }), { env });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/worktrees", headers: { authorization: "Bearer srt_turn" }, body: { repo: "notes", name: "fix-button", base: "origin/main" } });
    expect(r.out).toEqual(["/ws/app-src/notes-fix-button", "Worktree #4: branch fix-button from origin/main at 0123456 (fetched now); topic #7, delegation #3. Work, check and commit there; `space worktree rm 4` when done."]);
    const rel = await runCli(["worktree", "add", "./platform"], (t) => t.scripted.reply({ status: 201, body: { ok: true, worktree, fetched: false, warning: "git fetch origin failed (x)" } }), { env, cwd: "/home/u/code" });
    expect(rel.calls[0]!.body).toEqual({ repo: resolve("/home/u/code", "platform") });
    expect(rel.err).toEqual(["space: git fetch origin failed (x)"]);
  });

  test("--topic is the person's; a turn cannot give one", async () => {
    expect((await runCli(["worktree", "add", "notes", "--topic", "3"], () => {}, { env })).code).toBe(EXIT.usage);
    const r = await runCli(["worktree", "add", "notes", "--topic", "#3"], (t) => t.scripted.reply({ status: 201, body: { ok: true, worktree, fetched: null } }), { env: operator });
    expect(r.calls[0]).toMatchObject({ headers: { authorization: "Bearer op" }, body: { repo: "notes", topic: 3 } });
  });

  test("ls, show, rm and sweep", async () => {
    const ls = await runCli(["worktree", "ls", "--topic", "7", "--all"], (t) => t.scripted.reply({ status: 200, body: { ok: true, worktrees: [worktree] } }), { env });
    expect(ls.calls[0]!.url).toBe("http://127.0.0.1:8711/api/worktrees?topic=7&all=1");
    expect(ls.out[1]).toContain("↑1 ↓0 · 2 dirty");
    const show = await runCli(["worktree", "show", "#4"], (t) => t.scripted.reply({ status: 200, body: { ok: true, worktree } }), { env });
    expect(show.out[0]).toBe("Worktree #4: ↑1 ↓0 · 2 dirty");
    expect(show.out).toContain("  branch      fix-button at 89abcde");
    const rm = await runCli(["worktree", "rm", "4", "--force"], (t) => t.scripted.reply({ status: 200, body: { ok: true, worktree: { ...worktree, removedAt: new Date().toISOString() } } }), { env });
    expect(rm.calls[0]).toMatchObject({ method: "DELETE", url: "http://127.0.0.1:8711/api/worktrees/4?force=1" });
    expect(rm.out).toEqual(["Worktree #4 removed: /ws/app-src/notes-fix-button. Its branch fix-button stays."]);
    const dirty = await runCli(["worktree", "rm", "4"], (t) => t.scripted.reply({ status: 409, body: { ok: false, error: "worktree #4 has 2 changed or untracked files (a, b): commit them, or remove it with --force to lose them", reason: "dirty" } }), { env });
    expect(dirty.code).toBe(EXIT.failed);
    expect(dirty.err.join("\n")).toContain("has 2 changed or untracked files");
    const unheld = "worktree #4 has 1 commit on no branch, tag or remote (abc1234 fix): keep it with `git branch NEW-NAME` in /ws/app-src/notes-fix-button, or remove the worktree with --force to lose it";
    const lost = await runCli(["worktree", "rm", "4"], (t) => t.scripted.reply({ status: 409, body: { ok: false, error: unheld, reason: "unheld-commits" } }), { env });
    expect(lost.code).toBe(EXIT.failed);
    expect(lost.err.join("\n")).toContain(unheld);
    const sweep = await runCli(["worktree", "sweep"], (t) => t.scripted.reply({ status: 200, body: { ok: true, worktrees: [{ ...worktree, sweep: ["topic-archived", "merged"] }] } }), { env: operator });
    expect(sweep.calls[0]).toMatchObject({ url: "http://127.0.0.1:8711/api/worktrees/sweep", headers: { authorization: "Bearer op" } });
    expect(sweep.out[1]).toContain("topic archived, merged");
    expect(sweep.out.at(-1)).toStartWith("Nothing was removed");
    expect((await runCli(["worktree", "show", "x"], () => {}, { env })).code).toBe(EXIT.usage);
  });

  test("in a turn, another Space is asked for by the turn's own Space and never gets the turn's token", async () => {
    for (const [args, path] of [[["show", "4"], "/4"], [["diff", "4"], "/4/diff"], [["pr", "4"], "/4/pr/refresh"]] as const) {
      const r = await runCli(["worktree", ...args, "--url", "http://other:8700"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }), { env: { ...env, SPACE_API_TOKEN: "op" } });
      expect(r.calls.map((c) => [c.url, c.headers.authorization])).toEqual([
        ["http://127.0.0.1:8711/api/permissions/elsewhere", "Bearer srt_turn"],
        [`http://other:8700/api/worktrees${path}`, "Bearer op"],
      ]);
    }
  });
});
