import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createJobs } from "../jobs.ts";
import { forAgent, testTeam } from "../testing-team.ts";
import { ModelError } from "../types.ts";
import { bashOutputTool, killShellTool } from "./bash.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
const team = (opts: Parameters<typeof testTeam>[0] = {}) => {
  const t = testTeam(opts);
  made.push(t.ctx.cwd, t.ctx.home);
  return t;
};
const until = async (ok: () => unknown) => {
  for (const end = Date.now() + 4000; !ok(); await Bun.sleep(10)) if (Date.now() > end) throw new Error("it did not happen in time");
};
const board = (input: Record<string, unknown>) => ({ name: "Board", input });
const members = [{ name: "api", role: "the server", prompt: "Write the server." }, { name: "ui", role: "the page", prompt: "Write the page." }];
type Detail = { members: { name: string; ok: boolean; error?: string; usage?: { input_tokens: number } }[]; tasks: { id: number; state: string; owner: string | null }[]; posts: { author: string; text: string }[] };

describe("Swarm", () => {
  test("members share tasks and findings, and the caller gets it all", async () => {
    const t = team({
      steps: [
        forAgent("api", { tools: [board({ action: "claim" }), board({ action: "post", text: "the port is 4000" })] }, /Your part/),
        forAgent("api", { tools: [board({ action: "done", id: 1, text: "server.ts" })] }),
        forAgent("api", { text: "The server is there." }),
        forAgent("ui", { tools: [board({ action: "wait", seconds: 5 })], delayMs: 60 }, /Your part/),
        forAgent("ui", { tools: [board({ action: "claim", id: 2 })] }, /the port is 4000/),
        forAgent("ui", { tools: [board({ action: "done", text: "page.html" })] }),
        forAgent("ui", { text: "The page is there." }),
      ],
    });
    const r = await t.use("Swarm", { goal: "A small site", members, tasks: ["the server", "the page"] });
    expect(r.isError).toBeUndefined();
    expect(r.text).toStartWith("The swarm has ended. 2 of 2 members finished. Check the result");
    expect(r.text).toContain("## api\nThe server is there.");
    expect(r.text).toContain("## ui\nThe page is there.");
    expect(r.text).toContain('- #1 the server: done by "api": server.ts\n- #2 the page: done by "ui": page.html');
    expect(r.text).toContain("- api: the port is 4000");
    const first = t.model.requests.find((q) => q.system.join().includes('the agent "ui"'))!;
    const prompt = JSON.stringify(first.messages);
    for (const words of ["A small site", "the server", "(you): the page", "Write the page."]) expect(prompt).toContain(words);
    expect(prompt).not.toContain("Write the server.");
    expect(first.tools.map((x) => x.name)).toEqual(["Agent", "SendMessage", "Board"]);
    expect((r.detail as Detail).members[0]!.usage!.input_tokens).toBe(300);
    // The one who started it can still look.
    expect((await t.use("Board", { action: "list" })).text).toContain('"api" (has ended)');
    expect((await t.use("Board", { action: "claim" })).text).toContain("Only a member");
  });

  test("a member that fails is named, and its task goes to another", async () => {
    const t = team({
      steps: [
        forAgent("api", { tools: [board({ action: "claim", id: 1 })] }, /Your part/),
        forAgent("api", { error: new ModelError("other", "broken") }),
        forAgent("ui", { tools: [board({ action: "claim", id: 1 })], delayMs: 80 }, /Your part/),
        forAgent("ui", { text: "I took over." }, /#1 is yours/),
      ],
    });
    const r = await t.use("Swarm", { goal: "g", members, tasks: ["the one"] });
    expect(r.text).toStartWith("The swarm has ended. 1 of 2 members finished; 1 of 1 tasks are NOT done.");
    expect(r.text).toContain("## api\nDID NOT FINISH: broken");
    expect(r.text).toContain('#1 the one: OPEN ("ui" had it');
  });

  test("members that all wait for each other are let go", async () => {
    const wait = { tools: [board({ action: "list" })] };
    const t = team({
      steps: ["api", "ui"].flatMap((n) => [forAgent(n, wait, /Your part/), forAgent(n, { tools: [board({ action: "wait", seconds: 3 })] }, /^Tasks/), forAgent(n, { tools: [board({ action: "wait", seconds: 3 })], times: 5 }, /^Tasks/), forAgent(n, { text: `${n} decided` })]),
    });
    const started = Date.now();
    const r = await t.use("Swarm", { goal: "g", members });
    expect((r.detail as Detail).members.every((m) => m.ok)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(JSON.stringify(t.model.requests.map((q) => q.messages))).toMatch(/Every other member waits too|No other member is at work/);
  });

  test("one that waits on the board hears a message that is sent to it, and so does who started the swarm", async () => {
    const jobs = createJobs();
    const t = team({
      over: { jobs },
      steps: [
        forAgent("ui", { tools: [board({ action: "list" })] }, /Your part/),
        forAgent("ui", { tools: [board({ action: "wait", seconds: 20 })] }, /^Tasks/),
        forAgent("ui", { text: "It is 4000." }, /the port is 4000/),
        forAgent("api", { tools: [{ name: "SendMessage", input: { to: "ui", message: "the port is 4000" } }], delayMs: 60 }, /Your part/),
        forAgent("api", { tools: [{ name: "SendMessage", input: { to: "main", message: "a question" } }], delayMs: 250 }, /^Sent/),
        forAgent("api", { text: "…", hang: true }, /^Sent/),
      ],
    });
    const started = Date.now();
    await t.use("Swarm", { goal: "g", members, run_in_background: true });
    await until(() => t.spawner.list().find((a) => a.name === "ui")?.running === false);
    expect((await t.use("Board", { action: "wait", seconds: 20 })).text).toStartWith("A message came for you");
    expect(Date.now() - started).toBeLessThan(5000);
    await jobs.stopAll();
  });

  test("a member asked to go on after the swarm finishes its task on the board", async () => {
    const t = team({
      steps: [
        forAgent("api", { tools: [board({ action: "claim", id: 1 })] }, /Your part/),
        forAgent("api", { text: "Half of it." }, /#1 is yours/),
        forAgent("ui", { text: "ok" }, /Your part/),
        forAgent("api", { tools: [board({ action: "claim", id: 1 })] }, /Finish #1/),
        forAgent("api", { tools: [board({ action: "done", id: 1, text: "server.ts" })] }, /#1 is yours/),
        forAgent("api", { text: "All of it." }, /#1 is done/),
      ],
    });
    expect((await t.use("Swarm", { goal: "g", members, tasks: ["the server"] })).text).toContain("1 of 1 tasks are NOT done");
    expect((await t.use("SendMessage", { to: "api", message: "Finish #1." })).text).toStartWith("All of it.");
    const { text } = await t.use("Board", { action: "list" });
    expect(text).toContain('- #1 the server: done by "api": server.ts');
    expect(text).toContain('Members: "api" (has ended), "ui" (has ended)');
  });

  test("the results of finished tasks come when the board is looked at, not with every answer", async () => {
    const tasks = Array.from({ length: 20 }, (_, i) => `task ${i + 1}`);
    const seen = (text: string) => text.match(/result \d+/g)?.length ?? 0;
    const t = team({
      steps: [
        forAgent("ui", { text: "…", hang: true }),
        forAgent("api", { tools: tasks.slice(1).flatMap((_, i) => [board({ action: "claim" }), board({ action: "done", text: `result ${i + 1}` })]) }, /Your part/),
        forAgent("api", { tools: [board({ action: "claim" }), board({ action: "post", text: "nearly" }), board({ action: "list" })] }, /#19 is done/),
        forAgent("api", { text: "done" }),
      ],
    });
    const stop = new AbortController();
    const running = t.use("Swarm", { goal: "g", members, tasks }, { signal: stop.signal });
    const last = () => t.model.requests.find((r) => r.messages.length === 5);
    await until(last);
    stop.abort();
    await running;
    const answers = last()!.messages.at(-1)!.content.map((b) => (b.type === "tool_result" ? String(b.content) : ""));
    expect(answers.map(seen)).toEqual([0, 0, 19]);
    expect(answers[0]).toContain('Tasks:\n- #20 task 20: "api" works on it\n(19 more are done; action "list" shows their results)');
  });

  test("a stop ends all of them", async () => {
    const t = team({ steps: [forAgent("api", { text: "…", hang: true }), forAgent("ui", { text: "…", hang: true })] });
    const stop = new AbortController();
    const running = t.use("Swarm", { goal: "g", members }, { signal: stop.signal });
    await t.model.asked(2);
    stop.abort();
    const r = await running;
    expect(r.isError).toBe(true);
    expect(r.text).toContain("DID NOT FINISH: it was stopped");
  });

  test("in the background it is one job", async () => {
    const reports: string[] = [];
    const jobs = createJobs({ onReport: (_, report) => reports.push(report) });
    const t = team({ over: { jobs }, steps: [{ text: "ok", times: 2, when: () => true }] });
    const r = await t.use("Swarm", { goal: "g", members, run_in_background: true });
    expect(r.text).toContain("started in the background");
    await jobs.wait(jobs.list()[0]!.id, 2000);
    expect(reports[0]).toStartWith("The swarm has ended. 2 of 2");
  });

  test("stopped in the background, it still hands over the reports that are there", async () => {
    const jobs = createJobs();
    const t = team({ over: { jobs }, tools: [killShellTool, bashOutputTool], steps: [forAgent("api", { text: "The whole report of api." }), forAgent("ui", { text: "…", hang: true })] });
    await t.use("Swarm", { goal: "g", members, run_in_background: true });
    await until(() => t.spawner.list().find((a) => a.name === "api")?.running === false);
    const { id } = jobs.list()[0]!;
    const r = await t.use("KillShell", { shell_id: id });
    expect(r.text).toContain("## api\nThe whole report of api.");
    expect(r.text).toContain("## ui\nDID NOT FINISH: it was stopped");
    expect((await t.use("BashOutput", { bash_id: id })).text).toContain("The whole report of api.");
  });

  test("input: lists as text are read, what is wrong is said", () => {
    const tool = team().tools.find((x) => x.name === "Swarm")!;
    expect(tool.parse({ goal: "g", members: JSON.stringify(members), tasks: '["a", {"title": "b"}, 3]' })).toMatchObject({ ok: true, input: { members, tasks: ["a", "b"] } });
    const wrong = (input: unknown) => (tool.parse(input) as { error: string }).error;
    expect(wrong({ goal: "g" })).toContain("members must be a list");
    expect(wrong({ goal: "g", members: [members[0]] })).toContain("at least 2 members");
    expect(wrong({ goal: "g", members: Array(9).fill(members[0]) })).toContain("at most 8 members, not 9");
    expect(wrong({ goal: "g", members: [members[0], members[0]] })).toContain('Two members are named "api"');
    expect(wrong({ goal: "g", members: [members[0], { name: "x" }] })).toContain("Member 2: ");
    expect(wrong({ members })).toContain("goal is missing");
  });
});

test("Board without a swarm says so", async () => {
  expect((await team().use("Board", { action: "list" })).text).toContain("There is no board");
  expect((await team().use("Board", { action: "post" })).text).toContain('"post" needs text');
});
