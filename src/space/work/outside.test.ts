import { expect, test } from "bun:test";
import { OutsideSessions } from "./outside.ts";

/** What the hooks of `plugins/space-link` tell, as Claude Code 2.1.358 words it. */

const SID = "cf620501-8806-44b8-96f0-84aec5863c62";
const e = (hook_event_name: string, more: Record<string, unknown> = {}) => ({ session_id: SID, cwd: "/home/eric/shop", hook_event_name, ...more });
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command, description: "to see it pass" } });
const nobody = e("Notification", { notification_type: "permission_prompt" });

function store() {
  const clock = { now: 1_000_000, dead: false };
  const s = new OutsideSessions({ now: () => clock.now, alive: () => !clock.dead });
  const row = () => s.views()[0];
  /** A turn that asks to run a command nobody at the computer answers. */
  const asks = (command = "bun test") => {
    void s.report(e("UserPromptSubmit", { prompt_id: "p1", prompt: "Fix the login" }), { pid: 42 });
    const heard = s.report(e("PermissionRequest", { prompt_id: "p1", ...bash(command) }), { pid: 42, ask: "h1" });
    void s.report(nobody);
    return heard;
  };
  return { s, clock, row, asks, open: () => s.requests(row()!.runId!) };
}

test("a session is work from its first prompt to the end of its turn", async () => {
  const { s, row } = store();
  await s.report(e("SessionStart", { source: "startup" }));
  expect(s.views()).toEqual([]);
  await s.report(e("UserPromptSubmit", { prompt: "Fix the login", prompt_id: "p1" }));
  expect(row()).toMatchObject({ id: SID, source: "outside", agent: "outside/claude-code", title: "Fix the login", project: "shop", state: "working", runId: "p1", since: 1_000_000 });
  await s.report(e("Stop"));
  expect(row()).toMatchObject({ state: "done", unread: true });
  await s.report(e("UserPromptSubmit", { prompt: "And the logout", prompt_id: "p2" }));
  expect(row()).toMatchObject({ state: "working", runId: "p2", title: "Fix the login" });
  await s.report(e("StopFailure"));
  expect(row()).toMatchObject({ state: "failed" });
});

test("a request waits here only once nobody answered it at the computer, and hears the answer", async () => {
  const { s, row, open } = store();
  await s.report(e("UserPromptSubmit", { prompt: "Fix the login", prompt_id: "p1" }));
  const heard = s.report(e("PermissionRequest", { prompt_id: "p1", ...bash("bun test") }), { ask: "h1" });
  expect(row()).toMatchObject({ state: "working" });
  expect(open()).toEqual([]);
  await s.report(nobody);
  expect(row()).toMatchObject({ state: "needs-you" });
  expect(open()).toMatchObject([{ run: "p1", id: "h1", tool: "Bash", title: "bun test", detail: "to see it pass" }]);
  expect(s.respond("p1", "h1", "allow")).toBe(true);
  expect(await heard).toBe("allow");
  expect(row()).toMatchObject({ state: "working" });
  expect(s.answeredBefore("p1", "h1", "allow")).toBe(true);
  expect(s.answeredBefore("p1", "h1", "deny")).toBe(false);
  expect(s.respond("p1", "h1", "deny")).toBe(false);
});

test("what happens after a request says that it was answered at the computer", async () => {
  for (const after of [e("PostToolUse", bash("bun test")), e("PostToolUseFailure", bash("bun test")), e("Stop"), e("StopFailure"), e("Interrupt"), e("SessionEnd"), e("UserPromptSubmit", { prompt: "Else", prompt_id: "p2" })]) {
    const { s, asks } = store();
    const heard = asks();
    await s.report(after);
    expect(await heard).toBeNull();
    expect(s.requests("p1")).toEqual([]);
    expect(s.respond("p1", "h1", "allow")).toBe(false);
  }
  // Another call that ended meanwhile, or a subagent's, says nothing of this one.
  const { s, asks, open } = store();
  void asks();
  await s.report(e("PostToolUse", bash("ls")));
  await s.report(e("PostToolUse", { ...bash("bun test"), agent_id: "a1" }));
  expect(open()).toHaveLength(1);
});

test("a hook that ends takes its request along; one that comes back after a restart waits at once", async () => {
  const { s, row, open } = store();
  const gone = new AbortController();
  const heard = s.report(e("PermissionRequest", { prompt_id: "p1", ...bash("bun test") }), { ask: "h1", again: true, gone: gone.signal });
  expect(row()).toMatchObject({ state: "needs-you", title: "shop" });
  gone.abort();
  expect(await heard).toBeNull();
  expect(open()).toEqual([]);
});

test("a question and a plan are shown, and answered at the computer", async () => {
  const { s, open } = store();
  void s.report(e("PermissionRequest", { prompt_id: "p1", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which size?", header: "Size", multiSelect: false, options: [{ label: "Large", description: "" }] }] } }), { ask: "h1" });
  void s.report(e("PermissionRequest", { prompt_id: "p1", tool_name: "ExitPlanMode", tool_input: { plan: "# Plan" } }), { ask: "h2" });
  await s.report(nobody);
  expect(open()).toMatchObject([{ title: "Which size?", questions: [{ question: "Which size?" }], atComputer: true }, { tool: "ExitPlanMode", atComputer: true }]);
  expect(s.respond("p1", "h1", "allow")).toBe(false);
  expect(open()).toHaveLength(2);
  // Its end carries the answers, which the request did not.
  await s.report(e("PostToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [], answers: { "Which size?": "Large" } } }));
  expect(open()).toMatchObject([{ tool: "ExitPlanMode" }]);
});

test("a session whose program is gone is stopped, and one that ended long ago is forgotten", async () => {
  const { s, clock, row, asks } = store();
  const heard = asks();
  clock.dead = true;
  expect(row()).toMatchObject({ state: "idle", stopped: true });
  expect(await heard).toBeNull();
  clock.now += 25 * 3_600_000;
  expect(s.views()).toEqual([]);
});

test("a turn that waits for its subagents is not over, one that leaves a server running is", async () => {
  const { s, row } = store();
  await s.report(e("UserPromptSubmit", { prompt: "Fix the login" }));
  await s.report(e("Stop", { background_tasks: [{ type: "subagent" }] }));
  expect(row()).toMatchObject({ state: "working" });
  await s.report(e("Stop", { background_tasks: [{ type: "shell" }] }));
  expect(row()).toMatchObject({ state: "done" });
});

test("a session in a worktree is of its project, and a report of no session is refused", async () => {
  const { s, row } = store();
  await s.report(e("UserPromptSubmit", { prompt: "x", cwd: "/home/eric/shop/.claude/worktrees/quiet-otter" }));
  expect(row()).toMatchObject({ project: "shop" });
  expect(() => s.report(e("Stop", { session_id: "../x" }))).toThrow("session id");
});
