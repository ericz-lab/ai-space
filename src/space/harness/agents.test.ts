import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadAgentKinds, toolsFor } from "./agents.ts";
import { createJobs } from "./jobs.ts";
import { specsOf } from "./loop.ts";
import { takeMail } from "./mail.ts";
import { forAgent, testTeam } from "./testing-team.ts";
import { lastWords, type ScriptedStep } from "./testing-model.ts";
import { bashTool, killShellTool } from "./tools/bash.ts";
import { defineTool } from "./tools/define.ts";
import { baseTools } from "./tools/index.ts";
import { writeTool } from "./tools/write.ts";
import { ModelError, type PermissionMode, type Tool } from "./types.ts";

const plain = (name: string, run: Tool["run"] = async () => ({ content: `${name} ran` })): Tool => ({ name, description: name, schema: { type: "object", properties: {} }, parse: (input) => ({ ok: true, input }), access: () => ({ kind: "none" }), run });
const made: string[] = [];
const team = (opts: Parameters<typeof testTeam>[0] = {}) => {
  const t = testTeam(opts);
  made.push(t.ctx.cwd, t.ctx.home);
  return t;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
const until = async (ok: () => unknown) => {
  for (const end = Date.now() + 4000; !ok(); await Bun.sleep(5)) if (Date.now() > end) throw new Error("it did not happen in time");
};
const git = async (cwd: string, ...args: string[]) => (await Bun.$`git -c user.name=t -c user.email=t@t -c commit.gpgsign=false ${args}`.cwd(cwd).quiet()).stdout.toString().trim();
async function repo(cwd: string) {
  mkdirSync(join(cwd, "pkg"));
  writeFileSync(join(cwd, "pkg", "a.txt"), "a\n");
  await git(cwd, "init", "-q", "-b", "main");
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-qm", "first");
}
const names = (tools: Tool[]) => tools.map((t) => t.name);

describe("an agent", () => {
  test("has a context of its own and hands back its last words", async () => {
    const t = team({ tools: [plain("Echo")], steps: [{ text: "Looking.", tools: [{ name: "Echo", input: {} }] }, { text: "It is in a.ts:3." }] });
    const r = await t.use("Agent", { description: "Find it", prompt: "Where is it?", name: "finder" });
    expect(r.isError).toBeUndefined();
    expect(r.text).toStartWith("It is in a.ts:3.\n\n[agent \"finder\" (general), 1 tool call.");
    expect(r.detail).toMatchObject({ agentName: "finder", status: "completed", totalToolUseCount: 1, usage: { input_tokens: 200, output_tokens: 20 } });
    expect(t.model.requests[0]!.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Where is it?" }] }]);
    expect(t.model.requests[0]!.system.join("\n")).toContain('You are the agent "finder"');
    expect(t.runs[0]).toMatchObject({ toolUseId: expect.stringMatching(/^toolu_/), agent: { name: "finder", depth: 1 }, model: "m" });
  });

  test("several of one answer run at the same time", async () => {
    let open = 0, most = 0;
    const t = team({ tools: [plain("Slow", async () => { most = Math.max(most, ++open); await Bun.sleep(60); open--; return { content: "ok" }; })], steps: [{ tools: [{ name: "Slow", input: {} }], when: (r) => r.messages.length === 1, times: 3 }, { text: "done", times: 3 }] });
    const all = await Promise.all([1, 2, 3].map((n) => t.use("Agent", { description: "d", prompt: `p${n}` })));
    expect(all.every((r) => !r.isError)).toBe(true);
    expect(most).toBe(3);
    expect(all.map((r) => (r.detail as { agentName: string }).agentName)).toEqual(["general-1", "general-2", "general-3"]);
  });

  test("that fails says why, with what it said before", async () => {
    const t = team({ tools: [plain("Echo")], steps: [{ text: "Half way.", tools: [{ name: "Echo", input: {} }] }, { error: new ModelError("quota", "the balance is used up") }] });
    const r = await t.use("Agent", { description: "d", prompt: "p", name: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('The agent "x" failed after 1 tool call: the balance is used up');
    expect(r.text).toContain("Half way.");
  });

  test("a long report is cut, with the whole of it in a file", async () => {
    const t = team({ steps: [{ text: `begin ${"word ".repeat(10_000)} end` }] });
    const r = await t.use("Agent", { description: "d", prompt: "p" });
    expect(r.text.length).toBeLessThan(21_000);
    expect(r.text).toContain("begin");
    const path = /((?:[A-Z]:)?[\\/]\S+\.txt)/.exec(r.text)?.[1];
    expect(readFileSync(path!, "utf8").length).toBeGreaterThan(50_000);
  });

  test("a stop of the turn stops it, and it can go on later", async () => {
    const t = team({ steps: [{ text: "I begin", hang: true }, { text: "Finished now." }] });
    const stop = new AbortController();
    const running = t.use("Agent", { description: "d", prompt: "p", name: "x" }, { signal: stop.signal });
    await t.model.asked(1);
    stop.abort();
    const r = await running;
    expect(r.isError).toBe(true);
    expect(r.text).toContain("was stopped before it finished");
    const again = await t.use("SendMessage", { to: "x", message: "Go on." });
    expect(again.text).toStartWith("Finished now.");
  });

  test("an unknown kind or a bad name is refused in words that help", async () => {
    const t = team();
    expect((await t.use("Agent", { description: "d", prompt: "p", subagent_type: "wizard" })).text).toBe('There is no kind of agent "wizard". The kinds are: general, explore, plan.');
    expect((await t.use("Agent", { description: "d", prompt: "p", name: "main" })).text).toContain("is taken");
    expect((await t.use("Agent", { description: "d", prompt: "p", name: "a/b" })).text).toContain("cannot be a name");
    expect(t.spawner.list()).toEqual([]);
  });

  test("two calls of one answer cannot take the same name", async () => {
    const t = team({ steps: [{ text: "done", delayMs: 20 }] });
    const [a, b] = await Promise.all([t.use("Agent", { description: "d", prompt: "p", name: "x" }), t.use("Agent", { description: "d", prompt: "p", name: "X" })]);
    expect(a!.isError).toBeUndefined();
    expect(b!.text).toContain("is running already");
  });
});

describe("what an agent may use", () => {
  const all = ["Read", "Grep", "Bash", "Edit", "Write", "TodoWrite", "AskUserQuestion", "ExitPlanMode", "Agent", "StartSession", "ListSessions", "SendMessage", "Swarm", "Board", "mcp__db__query"].map((n) => plain(n));
  const kind = (name: string) => loadAgentKinds("/nowhere", "/nowhere").find((k) => k.name === name)!;

  test("goes by its kind and never beyond its parent's", () => {
    expect(names(toolsFor(kind("general"), all, { depth: 1, board: false }))).toEqual(["Read", "Grep", "Bash", "Edit", "Write", "TodoWrite", "Agent", "SendMessage", "mcp__db__query"]);
    expect(names(toolsFor(kind("general"), all, { depth: 2, board: true }))).toEqual(["Read", "Grep", "Bash", "Edit", "Write", "TodoWrite", "SendMessage", "Board", "mcp__db__query"]);
    expect(names(toolsFor(kind("explore"), all, { depth: 1, board: false }))).toEqual(["Read", "Grep", "Bash", "TodoWrite", "SendMessage"]);
    expect(names(toolsFor({ ...kind("general"), tools: ["Read", "Edit(src/**)", "Swarm"] }, all, { depth: 1, board: false }))).toEqual(["Read", "Edit", "SendMessage"]);
    expect(names(toolsFor({ ...kind("general"), without: ["Bash", "Agent"] }, [plain("Bash"), plain("Read")], { depth: 1, board: false }))).toEqual(["Read"]);
  });

  test("is told only of tools it has", () => {
    const own = baseTools();
    const told = (tools: Tool[]) => specsOf(tools).map((s) => JSON.stringify([s.description, s.input_schema])).join("\n");
    // With all of them each description is whole.
    expect(specsOf(own).map((s) => s.description)).toEqual(own.map((t) => t.description));
    expect(told(own)).toContain("Edit (not sed), Write (not echo or a heredoc), Grep and Glob (not grep, find or ls)");
    for (const name of ["explore", "plan"]) {
      const said = told(toolsFor(kind(name), own, { depth: 1, board: false }));
      expect(said).not.toMatch(/\b(?:Edit|Write|KillShell|BashOutput)\b|run_in_background/);
      expect(said).toContain("Read (not cat), Grep and Glob (not grep, find or ls).");
    }
    expect(told([bashTool])).not.toMatch(/\b(?:Read|Edit|Write|Grep|Glob)\b/);
  });

  test("one that only reads cannot change anything with Bash", async () => {
    const t = team({
      tools: [bashTool, writeTool],
      steps: [{ tools: [{ name: "Bash", input: { command: "echo x > made.txt" } }, { name: "Bash", input: { command: "ls -a; touch made.txt" } }, { name: "Write", input: { file_path: "made.txt", content: "x" } }] }, { tools: [{ name: "Bash", input: { command: "echo seen" } }] }, { text: "done" }],
    });
    await t.use("Agent", { description: "d", prompt: "p", subagent_type: "Explore" });
    expect(existsSync(join(t.ctx.cwd, "made.txt"))).toBe(false);
    const refused = JSON.stringify(t.model.requests[1]!.messages);
    expect(refused.match(/you are an agent that only reads/g)).toHaveLength(2);
    expect(refused).toContain("There is no tool named Write");
    expect(lastWords(t.model.requests[2]!.messages)).toContain("seen");
  });

  test("an agent of an agent has only what that one has, and the third in line does not start", async () => {
    const t = team({
      tools: [plain("Read"), plain("Bash"), plain("Write")],
      steps: [
        forAgent("one", { tools: [{ name: "Agent", input: { description: "d", prompt: "p", name: "two", run_in_background: true } }] }, /^go$/),
        forAgent("two", { text: "from two" }),
        forAgent("one", { text: "from one" }, /from two/),
      ],
    });
    mkdirSync(join(t.ctx.cwd, ".claude", "agents"), { recursive: true });
    writeFileSync(join(t.ctx.cwd, ".claude", "agents", "narrow.md"), "---\nname: narrow\ndescription: x\ntools: Read, Agent\n---\nBe narrow.");
    const r = await t.use("Agent", { description: "d", prompt: "go", subagent_type: "narrow", name: "one" });
    expect(r.text).toStartWith("from one");
    // It waited for the one it asked to run in the background: that one reports to it.
    expect(t.runs.map((a) => [a.agent.name, a.agent.depth, names(a.tools)])).toEqual([["one", 1, ["Read", "Agent", "SendMessage"]], ["two", 2, ["Read", "SendMessage"]]]);
    const deep = await t.spawner.spawn({ description: "d", prompt: "p" }, { ...t.ctx, agent: { id: "x", name: "y", depth: 2 } });
    expect(deep).toMatchObject({ isError: true, content: expect.stringContaining("too deep") });
  });
});

describe("kinds from files", () => {
  test("a project's replace the person's; Claude's own model names mean the parent's model", () => {
    const { ctx } = team();
    const file = (dir: string, name: string, text: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), text);
    };
    file(join(ctx.home, "agents"), "review.md", "---\nname: review\ndescription: the person's\nmodel: deepseek-pro\n---\nReview.");
    file(join(ctx.home, "agents"), "own.md", "---\ndescription: Use when: needed\ntools:\n  - Read\n  - Grep\nmodel: opus\nmaxTurns: 7\n---\nBe careful.");
    file(join(ctx.cwd, ".claude", "agents"), "review.md", "---\nname: review\ndescription: the project's\ndisallowedTools: Bash\n---\nReview this.");
    file(join(ctx.cwd, ".claude", "agents"), "empty.md", "---\nname: empty\n---\n");
    const kinds = loadAgentKinds(ctx.home, ctx.cwd);
    expect(names(kinds as unknown as Tool[])).toEqual(["general", "explore", "plan", "own", "review"]);
    expect(kinds[3]).toEqual({ name: "own", description: "Use when: needed", prompt: "Be careful.", tools: ["Read", "Grep"], maxTurns: 7 });
    expect(kinds[4]).toEqual({ name: "review", description: "the project's", prompt: "Review this.", without: ["Bash"] });
  });
});

describe("messages to agents", () => {
  test("one that has ended goes on with all it knew", async () => {
    const t = team({ steps: [{ text: "Blue." }, { text: "Because of the sky." }] });
    await t.use("Agent", { description: "d", prompt: "Which colour?", name: "x" });
    const r = await t.use("SendMessage", { to: "@x", message: "Why?" });
    expect(r.text).toStartWith("Because of the sky.");
    const asked = t.model.requests[1]!.messages;
    expect(asked.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(lastWords(asked)).toContain("Why?");
  });

  test("one that runs reads it before its next step, also when it was about to end", async () => {
    const t = team({ tools: [plain("Slow", async () => { await Bun.sleep(40); return { content: "ok" }; })], steps: [{ tools: [{ name: "Slow", input: {} }] }, { text: "First report.", delayMs: 60 }, { text: "Second report." }] });
    const running = t.use("Agent", { description: "d", prompt: "p", name: "x" });
    await t.model.asked(1);
    expect((await t.use("SendMessage", { to: "x", message: "also this" })).text).toContain("reads it before its next step");
    await t.model.asked(2);
    expect(JSON.stringify(t.model.requests[1]!.messages)).toContain("also this");
    await t.use("SendMessage", { to: "x", message: "and that" });
    expect((await running).text).toStartWith("Second report.\n\nIts report before a message came:\nFirst report.\n\n[agent");
    expect(lastWords(t.model.requests[2]!.messages)).toContain("and that");
  });

  test("a report it gave before a message is not lost when it then fails or says nothing", async () => {
    const after = async (...steps: ScriptedStep[]) => {
      const t = team({ tools: [plain("Echo")], steps: [{ text: "First report.", delayMs: 40 }, ...steps] });
      const running = t.use("Agent", { description: "d", prompt: "p", name: "x" });
      await t.model.asked(1);
      await t.use("SendMessage", { to: "x", message: "and that" });
      return running;
    };
    const failed = await after({ error: new ModelError("quota", "used up") });
    expect(failed).toMatchObject({ isError: true, text: expect.stringMatching(/failed after 0 tool calls: used up.*First report\./s) });
    const silent = await after({ tools: [{ name: "Echo", input: {} }] }, { text: "", times: 2 });
    expect(silent).toMatchObject({ isError: true, text: expect.stringMatching(/there is no final answer.*First report\./s) });
  });

  test("an agent reaches the conversation, and cannot wake another agent that has ended", async () => {
    const t = team({
      steps: [
        forAgent("a", { text: "a is done" }),
        forAgent("b", { tools: [{ name: "SendMessage", input: { to: "a", message: "still there?" } }, { name: "SendMessage", input: { to: "main", message: "look out" } }] }, /^p$/),
        forAgent("b", { text: "b is done" }),
      ],
    });
    await t.use("Agent", { description: "d", prompt: "p", name: "a" });
    await t.use("Agent", { description: "d", prompt: "p", name: "b" });
    expect(JSON.stringify(t.model.requests[2]!.messages)).toContain("has ended and does not read messages any more");
    expect(takeMail(t.ctx.home, t.ctx.sessionId)).toMatchObject([{ from: "b", sender: "your agent b", text: "look out" }]);
    expect(t.runs).toHaveLength(2);
  });
});

describe("in the background", () => {
  test("it is a job whose report arrives by itself, also after the turn was stopped", async () => {
    const reports: string[] = [];
    const jobs = createJobs({ onReport: (_, report) => reports.push(report) });
    const turn = new AbortController();
    const t = team({ over: { jobs, signal: turn.signal }, steps: [{ text: "Found.", delayMs: 40 }, { text: "More." }] });
    const r = await t.use("Agent", { description: "Look", prompt: "p", name: "x", run_in_background: "true" });
    expect(r.text).toContain('The agent "x" has started in the background');
    expect(jobs.list()).toMatchObject([{ kind: "agent", description: "Look", status: "running" }]);
    turn.abort();
    await jobs.wait(jobs.list()[0]!.id, 2000);
    expect(reports[0]).toStartWith("Found.");
    // Asked again, it reports the same way.
    expect((await t.use("SendMessage", { to: "x", message: "More?" })).text).toContain("works again");
    await jobs.wait(jobs.list()[1]!.id, 2000);
    expect(reports[1]).toStartWith("More.");
  });

  test("its start says what it is refused once the turn has ended", async () => {
    const start = async (mode: PermissionMode) => {
      const t = team({ over: { mode: () => mode }, steps: [{ text: "ok", times: 4 }] });
      const members = ["a", "b"].map((name) => ({ name, role: "r", prompt: "p" }));
      const all = [await t.use("Agent", { description: "d", prompt: "p", name: "x", run_in_background: true })];
      await until(() => !t.spawner.list()[0]!.running);
      all.push(await t.use("SendMessage", { to: "x", message: "m" }), await t.use("Swarm", { goal: "g", members, run_in_background: true }));
      await until(() => t.ctx.jobs.list().every((j) => j.status !== "running"));
      return all.map((r) => /Once your turn has ended.*/.exec(r.text)?.[0] ?? "");
    };
    for (const said of await start("default")) expect(said).toContain("in this mode also an edit of a file");
    for (const said of await start("acceptEdits")) expect(said).toBe("Once your turn has ended, nobody can be asked, and what needs the person's permission is refused to it.");
    expect(await start("bypassPermissions")).toEqual(["", "", ""]);
  });

  test("a stopped job stops its agent", async () => {
    const jobs = createJobs();
    const t = team({ over: { jobs }, steps: [{ text: "…", hang: true }] });
    await t.use("Agent", { description: "d", prompt: "p", run_in_background: true });
    await t.model.asked(1);
    jobs.stop(jobs.list()[0]!.id);
    await jobs.wait(jobs.list()[0]!.id, 1000);
    for (let i = 0; i < 100 && t.spawner.list()[0]!.running; i++) await Bun.sleep(5);
    expect(t.spawner.list()[0]!.running).toBe(false);
  });

  test("one that was stopped and is asked something else at once does that, and nobody else wakes it", async () => {
    const reports: string[] = [];
    const jobs = createJobs({ onReport: (_, report) => reports.push(report) });
    // A command that takes a moment to end.
    const slow = plain("Slow", (_, ctx) => new Promise((done) => ctx.signal.addEventListener("abort", () => setTimeout(() => done({ content: "ended" }), 60))));
    const t = team({ over: { jobs }, tools: [slow], steps: [{ tools: [{ name: "Slow", input: {} }] }, { text: "Did Y." }] });
    await t.use("Agent", { description: "d", prompt: "p", name: "x", run_in_background: true });
    await t.model.asked(1);
    await Bun.sleep(20);
    jobs.stop(jobs.list()[0]!.id);
    const other = t.use("SendMessage", { to: "x", message: "Do Z." }, { agent: { id: "other", name: "other", depth: 1 } });
    const both = [t.use("SendMessage", { to: "x", message: "Do Y instead." }), t.use("SendMessage", { to: "x", message: "And be quick." })];
    expect((await other).text).toContain("does not read messages any more");
    expect((await both[0]!).text).toContain("works again on your message");
    expect((await both[1]!).text).toContain("reads it before its next step");
    await jobs.wait(jobs.list()[1]!.id, 2000);
    expect(reports).toEqual([expect.stringMatching(/^Did Y\./)]);
    const read = JSON.stringify(t.model.requests[1]!.messages);
    expect(read).toContain("Do Y instead.");
    expect(read).toContain("And be quick.");
    expect(read).not.toContain("Do Z.");
  });

  test("closing the conversation stops every agent", async () => {
    const t = team({ steps: [{ text: "…", hang: true }] });
    const running = t.use("Agent", { description: "d", prompt: "p" });
    await t.model.asked(1);
    t.spawner.close();
    expect((await running).isError).toBe(true);
  });
});

describe("in a worktree", () => {
  const save = (name: string) => ({ tools: [{ name: "Put", input: { name } }] });
  const put = defineTool({
    name: "Put",
    description: "p",
    params: { name: { type: "string", required: true, about: "n" } },
    access: () => ({ kind: "none" }),
    async run(input, ctx) {
      mkdirSync(dirname(join(ctx.cwd, input.name)), { recursive: true });
      writeFileSync(join(ctx.cwd, input.name), "new\n");
      return { content: "ok" };
    },
  });

  test("its changes stay on a branch of its own, and the caller hears where", async () => {
    const t = team({ tools: [put], steps: [save("b.txt"), { text: "Added b." }] });
    await repo(t.ctx.cwd);
    const cwd = join(t.ctx.cwd, "pkg");
    writeFileSync(join(cwd, "a.txt"), "not committed\n");
    const r = await t.use("Agent", { description: "d", prompt: "p", name: "adder", isolation: "worktree" }, { cwd });
    const { worktree } = r.detail as { worktree: { path: string; branch: string } };
    expect(r.text).toContain(`on the branch ${worktree.branch} (not committed: pkg/b.txt)`);
    expect(worktree.path).toStartWith(join(t.ctx.home, "worktrees", "adder-"));
    expect(existsSync(join(worktree.path, "pkg", "b.txt"))).toBe(true);
    expect(existsSync(join(cwd, "b.txt"))).toBe(false);
    expect(readFileSync(join(worktree.path, "pkg", "a.txt"), "utf8").replace("\r", "")).toBe("a\n");
    expect(t.runs[0]!.system.join("\n")).toContain("1 changed files of");
    expect(await git(t.ctx.cwd, "branch", "--list", worktree.branch)).toContain(worktree.branch);
  });

  test("a background one that is stopped still says where its changes are", async () => {
    const t = team({ tools: [put, killShellTool], steps: [save("b.txt"), { text: "…", hang: true }] });
    await repo(t.ctx.cwd);
    await t.use("Agent", { description: "d", prompt: "p", name: "adder", isolation: "worktree", run_in_background: true });
    await t.model.asked(2);
    const r = await t.use("KillShell", { shell_id: t.ctx.jobs.list()[0]!.id });
    expect(r.text).toMatch(/^Stopped agent_\w+ \(d\)\.\n\nThe agent "adder" was stopped before it finished/);
    expect(r.text).toContain(`Its changes are in the worktree ${join(t.ctx.home, "worktrees", "adder-")}`);
  });

  test("one that changed nothing is removed with its branch, and made again when the agent goes on", async () => {
    const t = team({ tools: [put], steps: [{ text: "Nothing to do." }, save("c.txt"), { text: "Now there is." }] });
    await repo(t.ctx.cwd);
    const r = await t.use("Agent", { description: "d", prompt: "p", name: "x", isolation: "worktree" });
    expect(r.text).not.toContain("worktree");
    expect(existsSync(t.runs[0]!.cwd)).toBe(false);
    expect(await git(t.ctx.cwd, "branch", "--list")).toBe("* main");
    expect(await git(t.ctx.cwd, "worktree", "list", "--porcelain")).not.toContain("branch refs/heads/space");
    const again = await t.use("SendMessage", { to: "x", message: "Add c.txt" });
    expect(again.text).toContain("c.txt");
    expect(t.runs[1]!.cwd).toBe(t.runs[0]!.cwd);
    expect(existsSync(join(t.runs[1]!.cwd, "c.txt"))).toBe(true);
  });

  test("one with files that git leaves out of its status stays, but not for packages and build output", async () => {
    const t = team({ tools: [put], steps: [save("tmp/report.md"), { text: "In tmp/report.md." }, save("new.ts"), { text: "Made new.ts." }, save("pkg/node_modules/a.js"), { text: "Installed." }] });
    await repo(t.ctx.cwd);
    writeFileSync(join(t.ctx.cwd, ".gitignore"), "tmp/\nnode_modules/\n");
    await git(t.ctx.cwd, "add", ".gitignore");
    await git(t.ctx.cwd, "commit", "-qm", "ignore");
    await git(t.ctx.cwd, "config", "status.showUntrackedFiles", "no");
    const agent = () => t.use("Agent", { description: "d", prompt: "p", isolation: "worktree" });
    expect((await agent()).text).toContain("(ignored by git: tmp/)");
    expect(existsSync(join(t.runs[0]!.cwd, "tmp", "report.md"))).toBe(true);
    expect((await agent()).text).toContain("(not committed: new.ts)");
    expect(existsSync(join(t.runs[1]!.cwd, "new.ts"))).toBe(true);
    expect((await agent()).text).not.toContain("worktree");
    expect(existsSync(t.runs[2]!.cwd)).toBe(false);
  });

  test("the repository's hook is not run, and without a repository it does not start", async () => {
    const t = team({ steps: [{ text: "ok" }] });
    expect((await t.use("Agent", { description: "d", prompt: "p", isolation: "worktree" })).text).toContain("is not in a git repository");
    await repo(t.ctx.cwd);
    writeFileSync(join(t.ctx.cwd, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${join(t.ctx.cwd, "ran")}'\n`, { mode: 0o755 });
    expect((await t.use("Agent", { description: "d", prompt: "p", isolation: "worktree" })).isError).toBeUndefined();
    expect(existsSync(join(t.ctx.cwd, "ran"))).toBe(false);
  });
});
