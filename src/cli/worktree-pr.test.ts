import { describe, expect, test } from "bun:test";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space worktree pr` (docs/worktrees.md#pull-requests): refresh with the turn's token or the operator's; send is the person's. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_RUN_TOKEN: "srt_turn" };
const operator = { SPACE_HOME: env.SPACE_HOME, SPACE_API_URL: env.SPACE_API_URL, SPACE_API_TOKEN: "op" };
const pr = { lookup: "found", error: null, number: 12, url: "https://github.com/acme/notes/pull/12", title: "Fix the save button", state: "open", checks: { passing: 3, failing: 1, pending: 2 }, checksState: "failing", checkedAt: new Date().toISOString(), following: true };

describe("space worktree pr", () => {
  test("refreshes now and prints the state, checks and link", async () => {
    const r = await runCli(["worktree", "pr", "#4"], (t) => t.scripted.reply({ status: 200, body: { ok: true, pr } }), { env });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/worktrees/4/pr/refresh", headers: { authorization: "Bearer srt_turn" } });
    expect(r.out[0]).toBe("Worktree #4: #12 open · checks 3 passing, 1 failing, 2 pending");
    expect(r.out).toContain("  url      https://github.com/acme/notes/pull/12");
    expect(r.out.at(-1)).toEndWith("; followed on a timer");
  });

  test("a state that is not a PR is said in words", async () => {
    const none = await runCli(["worktree", "pr", "4"], (t) => t.scripted.reply({ status: 200, body: { ok: true, pr: { ...pr, lookup: "none", number: null, url: null, title: null, state: null, checks: null, checksState: "none" } } }), { env: operator });
    expect(none.out[0]).toBe("Worktree #4: no pull request for this branch");
    const stale = await runCli(["worktree", "pr", "4"], (t) => t.scripted.reply({ status: 200, body: { ok: true, pr: { ...pr, lookup: "signed-out", error: "gh is not signed in: run gh auth login" } } }), { env: operator });
    expect(stale.out[0]).toBe("Worktree #4: #12 open · checks 3 passing, 1 failing, 2 pending · not refreshed: gh is not signed in (gh is not signed in: run gh auth login)");
  });

  test("--send checks|comments with the operator's token; refused under a run token", async () => {
    const r = await runCli(["worktree", "pr", "4", "--send", "checks"], (t) => t.scripted.reply({ status: 200, body: { ok: true, order: 41, checks: ["Unit tests"] } }), { env: operator });
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/worktrees/4/pr/send", headers: { authorization: "Bearer op" }, body: { what: "checks" } });
    expect(r.out).toEqual(["Sent 1 failing check (Unit tests) to the topic as order #41."]);
    const c = await runCli(["worktree", "pr", "4", "--send", "comments"], (t) => t.scripted.reply({ status: 200, body: { ok: true, order: 42, comments: 3 } }), { env: operator });
    expect(c.out).toEqual(["Sent 3 unresolved review comments to the topic as order #42."]);
    const refused = await runCli(["worktree", "pr", "4", "--send", "checks"], (t) => t.scripted.reply({ status: 409, body: { ok: false, error: "pull request #12 has no failing check now", reason: "no-failing-checks" } }), { env: operator });
    expect(refused.code).toBe(EXIT.failed);
    expect(refused.err.join("\n")).toContain("no failing check now");
    expect((await runCli(["worktree", "pr", "4", "--send", "checks"], () => {}, { env })).code).toBe(EXIT.usage);
    expect((await runCli(["worktree", "pr", "4", "--send", "merge"], () => {}, { env: operator })).code).toBe(EXIT.usage);
  });
});
