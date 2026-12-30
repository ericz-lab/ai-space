import { describe, expect, test } from "bun:test";
import { Client } from "./client.ts";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space delegate` (docs/cli.md#delegate): the turn's run token and API address from its environment. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_RUN_TOKEN: "srt_turn" };
const delegation = { id: 3, label: "Delegation #3", state: "running", permission: "edit", to: { agent: "space/engineer", role: "engineer", title: "Engineer", session: "s-1" }, createdAt: new Date().toISOString(), endedAt: null, notes: [{ seq: 1, at: "", kind: "brief", text: "Goal: x" }, { seq: 2, at: "", kind: "say", text: "also y", taken: true, readAt: null }], delivered: null, asking: [] };

describe("space delegate", () => {
  test("start sends the brief from stdin with the run token, to the turn's Space", async () => {
    const r = await runCli(["delegate", "start", "engineer", "--brief-file", "-", "--continue", "#2", "--image", "12"], (t) => t.scripted.reply({ status: 201, body: { ok: true, delegation } }), { env, stdin: async () => "Goal: x\nWhere: app-src/notes\n" });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/delegations", headers: { authorization: "Bearer srt_turn" } });
    expect(r.calls[0]!.body).toEqual({ to: "engineer", brief: "Goal: x\nWhere: app-src/notes\n", continue: 2, images: [12] });
    expect(r.out[0]).toStartWith("Delegation #3 started: Engineer (space/engineer), permission edit.");
  });

  test("another Space is asked for by the turn's own Space and never gets the turn's token", async () => {
    const r = await runCli(["delegate", "start", "engineer", "--brief", "x", "--url", "http://other:8700"], (t) => {
      t.scripted.reply({ status: 200, body: { ok: true } });
      t.scripted.reply({ status: 201, body: { ok: true, delegation } });
    }, { env: { ...env, SPACE_API_TOKEN: "op" } });
    expect(r.calls.map((c) => [c.url, c.headers.authorization])).toEqual([
      ["http://127.0.0.1:8711/api/permissions/elsewhere", "Bearer srt_turn"],
      ["http://other:8700/api/delegations", "Bearer op"],
    ]);
  });

  test("a start the other machine never confirmed says so, and not to start it again", async () => {
    const lost = { ...delegation, unreachableSince: new Date().toISOString(), to: { ...delegation.to, machine: "david", runId: null } };
    const r = await runCli(["delegate", "start", "far", "--brief", "x"], (t) => t.scripted.reply({ status: 201, body: { ok: true, delegation: lost } }), { env });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out[0]).toStartWith("Delegation #3 started, not confirmed: david stopped answering");
    expect(r.out[0]).toContain("Do not start it again");
  });

  test("an agent that is not on the team is named by its id, in the list too; stop says what goes on", async () => {
    const to = { agent: "notes/assistant", role: "agent", title: "Notes", session: null };
    const r = await runCli(["delegate", "start", "notes/assistant", "--brief", "x"], (t) => t.scripted.reply({ status: 201, body: { ok: true, delegation: { ...delegation, to } } }), { env });
    expect(r.calls[0]!.body).toEqual({ to: "notes/assistant", brief: "x" });
    const ls = await runCli(["delegate", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, delegations: [{ ...delegation, to }] } }), { env });
    expect(ls.out.join("\n")).toContain("notes/assistant");
    const stop = await runCli(["delegate", "stop", "3"], (t) => t.scripted.reply({ status: 200, body: { ok: true, stopped: true, last: "", children: 2 } }), { env });
    expect(stop.out.at(-1)).toBe("2 it had started still run.");
  });

  test("a refused run token is not answered with a hint at the operator's", async () => {
    const r = await runCli(["delegate", "ls"], (t) => t.scripted.reply({ status: 401, body: { ok: false, error: "this run token is not valid any more: it works only while its turn runs" } }), { env });
    expect(r.err.join("\n")).toContain("not valid any more");
    expect(r.err.join("\n")).not.toContain("operator token");
  });

  test("start and say need the run token; the brief is given once", async () => {
    expect((await runCli(["delegate", "start", "engineer", "--brief", "x"], () => {}, { env: { SPACE_HOME: env.SPACE_HOME } })).code).toBe(EXIT.usage);
    expect((await runCli(["delegate", "say", "3", "x"], () => {}, { env: { SPACE_HOME: env.SPACE_HOME } })).code).toBe(EXIT.usage);
    expect((await runCli(["delegate", "start", "engineer"], () => {}, { env })).code).toBe(EXIT.usage);
    expect((await runCli(["delegate", "start", "engineer", "--brief", "x", "--brief-file", "-"], () => {}, { env })).code).toBe(EXIT.usage);
  });

  test("say: taken, or not taken with the reason (exit 1)", async () => {
    const ok = await runCli(["delegate", "say", "3", "also", "the", "label"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }), { env });
    expect(ok.code).toBe(EXIT.ok);
    expect(ok.calls[0]).toMatchObject({ url: "http://127.0.0.1:8711/api/delegations/3/steer", body: { message: "also the label" } });
    const ended = await runCli(["delegate", "say", "3", "late"], (t) => t.scripted.reply({ status: 200, body: { ok: false, reason: "ended", error: "Delegation #3 has ended" } }), { env });
    expect(ended.code).toBe(EXIT.failed);
    expect(ended.err[0]).toBe("Delegation #3: not taken (ended): Delegation #3 has ended");
    const lost = await runCli(["delegate", "say", "3", "x"], (t) => t.scripted.reply({ status: 200, body: { ok: false, reason: "unconfirmed", error: "david may have the message" } }), { env });
    expect([lost.code, lost.err[0]]).toEqual([EXIT.failed, "Delegation #3: not confirmed: david may have the message"]);
  });

  test("stop prints what the delegate had said; show prints the record and the last steps", async () => {
    const stop = await runCli(["delegate", "stop", "3"], (t) => t.scripted.reply({ status: 200, body: { ok: true, stopped: true, last: "half done" } }), { env });
    expect(stop.out).toEqual(["Delegation #3 stopped. Files it changed stay changed. What it had said:", "half done"]);
    const show = await runCli(["delegate", "show", "3"], (t) => t.scripted.reply({ status: 200, body: { ok: true, delegation, notes: delegation.notes, tail: ["Bash: bun test"] } }), { env });
    expect(show.out[0]).toStartWith("Delegation #3 → Engineer (space/engineer): running · session s-1");
    expect(show.out.slice(1)).toEqual(["  1. brief: Goal: x", "  2. say (taken, not read yet): also y", "  last steps:", "    Bash: bun test"]);
  });

  const race = {
    id: 2, label: "Race #2", to: { agent: "space/engineer", role: "engineer", title: "Engineer" }, models: ["claude/advanced", "codex/advanced"], state: "ended", createdAt: new Date().toISOString(), stoppedBy: null, delivered: "turn", picked: null,
    racers: [
      { lane: 1, model: "claude/advanced", delegation: { id: 5, label: "Delegation #5", state: "done", session: "s-5", asking: [] }, report: "saved with a temp file", worktreeName: "race-2-1", worktrees: [{ id: 7, repoName: "notes", path: "/ws/app-src/notes-race-2-1", branch: "race-2-1", baseRef: "origin/main", removed: false, stat: { files: 2, additions: 12, deletions: 3, paths: [] } }] },
      { lane: 2, model: "codex/advanced", delegation: { id: 6, label: "Delegation #6", state: "error", session: null, asking: [] }, report: "", worktreeName: "race-2-2", worktrees: [] },
    ],
  };

  test("race sends the models and the brief with the run token; two or three models", async () => {
    const r = await runCli(["delegate", "race", "engineer", "--models", "claude/advanced, codex/advanced", "--brief-file", "-"], (t) => t.scripted.reply({ status: 201, body: { ok: true, race: { ...race, state: "running", racers: [{ ...race.racers[0], delegation: { ...race.racers[0]!.delegation, state: "running" } }, race.racers[1]] } } }), { env, stdin: async () => "Goal: x\n" });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/delegations/races", headers: { authorization: "Bearer srt_turn" }, body: { to: "engineer", models: ["claude/advanced", "codex/advanced"], brief: "Goal: x\n" } });
    expect(r.out[0]).toStartWith("Race #2 started: Engineer (space/engineer) on claude/advanced, codex/advanced: Delegation #5 claude/advanced, Delegation #6 codex/advanced (error).");
    expect((await runCli(["delegate", "race", "engineer", "--models", "claude/advanced", "--brief", "x"], () => {}, { env })).code).toBe(EXIT.usage);
    expect((await runCli(["delegate", "race", "engineer", "--brief", "x"], () => {}, { env })).code).toBe(EXIT.usage);
    expect((await runCli(["delegate", "race", "engineer", "--models", "a/b,c/d", "--brief", "x"], () => {}, { env: { SPACE_HOME: env.SPACE_HOME } })).code).toBe(EXIT.usage);
  });

  test("race show, stop and pick", async () => {
    const show = await runCli(["delegate", "race", "show", "#2"], (t) => t.scripted.reply({ status: 200, body: { ok: true, race } }), { env });
    expect(show.calls[0]).toMatchObject({ method: "GET", url: "http://127.0.0.1:8711/api/delegations/races/2" });
    expect(show.out.slice(1)).toEqual([
      "  1. Delegation #5 · claude/advanced · done",
      "     worktree #7 race-2-1 at /ws/app-src/notes-race-2-1: 2 files +12 −3",
      "     report: saved with a temp file",
      "  2. Delegation #6 · codex/advanced · error",
      "     no worktree yet (to be race-2-2)",
    ]);
    const stop = await runCli(["delegate", "race", "stop", "2"], (t) => t.scripted.reply({ status: 200, body: { ok: true, stopped: true, racers: [{ id: 5, stopped: true, last: "half" }] } }), { env });
    expect(stop.out).toEqual(["Race #2 stopped. Files the racers changed stay changed; their worktrees stay.", "  Delegation #5 stopped: half"]);
    const pick = await runCli(["delegate", "race", "pick", "2", "5"], (t) => t.scripted.reply({ status: 200, body: { ok: true, race, winner: race.racers[0], losers: [race.racers[1]] } }), { env });
    expect(pick.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/delegations/races/2/pick", body: { delegation: 5 } });
    expect(pick.out).toEqual([
      "Race #2: Delegation #5 (claude/advanced) is the winner. Continue it with: space delegate start engineer --continue 5 --brief-file - (open the pull request from #7 /ws/app-src/notes-race-2-1).",
      "The other racers' worktrees, for the person to remove (never removed by themselves):",
      "  Delegation #6 (codex/advanced): no worktree",
    ]);
  });
});

test("a start waits for the person longer than Bun keeps a silent connection", async () => {
  let init: BunFetchRequestInit | undefined;
  const client = new Client({ url: "http://127.0.0.1:8711", token: "srt_turn", appToken: "" }, (async (_url: string, i?: BunFetchRequestInit) => ((init = i), Response.json({ ok: true }))) as unknown as typeof fetch);
  await client.post("/api/delegations", {}, { timeoutMs: 600_000 });
  // The request's signal is the only deadline.
  expect(init).toMatchObject({ timeout: false, signal: expect.any(AbortSignal) });
});
