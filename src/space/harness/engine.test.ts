import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assemble, type HarnessOptions } from "./assemble.ts";
import { findRecord, processBirths, sendMail, writeRecord } from "./mail.ts";
import { memoryDir } from "./memory.ts";
import { type Line, readLine } from "./protocol.ts";
import { lastWords, type Script, scriptedModel } from "./testing-model.ts";
import { serveModel } from "./testing-server.ts";
import { ModelError } from "./types.ts";

/** The parts of one process put together, in this one: what process.test.ts does not go through. */
setDefaultTimeout(15_000);

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-engine-")));
const home = join(root, "home"), cwd = join(root, "project"), person = join(root, "person");
const model = scriptedModel();
let server: ReturnType<typeof serveModel>;
const closing: (() => Promise<void>)[] = [];

beforeAll(async () => {
  for (const dir of [cwd, person]) mkdirSync(dir, { recursive: true });
  await Bun.write(join(home, "skills/greet/SKILL.md"), "---\nname: greet\ndescription: Greets somebody.\nargument-hint: <name>\n---\nSay hello to $ARGUMENTS in Latin.\n");
  server = serveModel(model);
});
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  expect(model.left()).toBe(0);
});
afterAll(() => {
  server.stop();
  rmSync(root, { recursive: true, force: true });
});

type Ev = Record<string, any>;
async function start(o: Partial<HarnessOptions> = {}) {
  const lines: Ev[] = [];
  const notes: string[] = [];
  const env = { PATH: process.env.PATH, HOME: person, ANTHROPIC_BASE_URL: server.url, ANTHROPIC_AUTH_TOKEN: "test-token", ANTHROPIC_DEFAULT_HAIKU_MODEL: "fake/small" };
  const h = await assemble({ home, cwd, env, version: "0.0.0", model: "fake/one", mode: "bypassPermissions", asks: false, partial: false, replays: true, out: (l: Line) => lines.push(l), note: (t) => notes.push(t), ...o });
  closing.push(h.close);
  const say = async (text: string) => {
    h.engine.say({ raw: text, content: [{ type: "text", text }] });
    await h.engine.idle();
    return lines.findLast((l) => l.type === "result")!;
  };
  return { ...h, lines, notes, say };
}
const script = (...steps: Script[]) => model.push(...steps);
const sent = () => JSON.stringify(model.requests.at(-1)!.messages);
/** Whether a request is of the agent that was started with these words. */
const of = (r: { messages: { content: unknown }[] }, first: string) => JSON.stringify(r.messages[0]!.content).includes(first);
const until = async (ok: () => unknown, what: string) => {
  for (let i = 0; i < 400; i++, await Bun.sleep(10)) if (ok()) return;
  throw new Error(`never came: ${what}`);
};

test("/name starts a skill: the person's words stay, its text follows for the model", async () => {
  script("Salve.");
  const { say, lines, engine } = await start();
  expect(await say("/greet Anna")).toMatchObject({ is_error: false, result: "Salve." });
  expect(sent()).toContain("Say hello to Anna in Latin.");
  expect(lines.find((l) => l.isReplay)!.message.content).toBe("/greet Anna");
  await engine.control({ type: "control_request", id: "1", subtype: "initialize", request: {} });
  expect(lines.at(-1)!.response.response.commands.at(-1)).toEqual({ name: "greet", description: "Greets somebody.", argumentHint: "<name>" });
});

test("/clear begins another session, and the old one is still there to resume", async () => {
  script("One.", "Two.", "Three.");
  const { say, engine } = await start();
  await say("the first words");
  const old = engine.sessionId;
  await say("/clear");
  expect(engine.sessionId).not.toBe(old);
  await say("later");
  expect(sent()).not.toContain("the first words");
  const again = await start({ resume: old });
  await again.say("back");
  expect(sent()).toContain("the first words");
});

test("what was saved in one conversation is known after /clear, and does not change the prompt of the one that saved it", async () => {
  const at = join(root, "cats");
  mkdirSync(at);
  script("Hello.", "Noted.", "Mochi.");
  const { say } = await start({ cwd: at });
  await say("hi");
  await Bun.write(join(memoryDir(home, at), "cat.md"), "---\nname: The cat is Mochi\ndescription: d\n---\nMochi.\n");
  await say("remember my cat");
  expect(model.requests.at(-1)!.system).toEqual(model.requests.at(-2)!.system);
  await say("/clear");
  await say("my cat?");
  expect(JSON.stringify(model.requests.at(-1)!.system)).toContain("[The cat is Mochi](cat.md)");
});

const mcp = (...args: string[]) => JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [join(import.meta.dir, "testing-mcp.ts"), ...args] } } });
const system = () => JSON.stringify(model.requests.at(-1)!.system);

test("why an MCP server is not there is told at once and in /status", async () => {
  const { say, notes } = await start({ mcpConfigs: [mcp("die")] });
  expect((await say("/status")).result).toMatch(/fake \(failed: its program ended with exit code 1\. Its last words: no licence found\)/);
  expect(notes).toEqual([expect.stringMatching(/^The MCP server fake is not available: [\s\S]*no licence found/)]);
  script("Hello.");
  await say("hi");
  expect(system()).toContain("Not available when this conversation started: fake.");
});

test("the model reads what an MCP server says of its tools; one that comes later is a reminder, and the prompt stays", async () => {
  script("Hello.");
  await (await start({ mcpConfigs: [mcp()] })).say("hi");
  expect(system()).toContain("fake:\\n> Say please.");

  const flag = join(root, "later");
  const { say } = await start({ mcpConfigs: [mcp("later", flag)] });
  script("Hello.");
  await say("hi");
  const before = system();
  expect(before).not.toContain("Say please.");
  await Bun.write(flag, "");
  const has = () => model.requests.at(-1)!.tools.some((t) => t.name === "mcp__fake__echo");
  for (let i = 0; i < 100 && !has(); i++) {
    script("Not yet.");
    await say("and now?");
    await Bun.sleep(10);
  }
  expect(has()).toBe(true);
  expect(sent().split("Say please.")).toHaveLength(2);
  expect(system()).toBe(before);
});

test("/clear stops the old conversation's agents and says so; its commands go on, and the new one knows them", async () => {
  script(
    { tools: [
      { name: "Agent", input: { description: "delete logs", prompt: "OLD JOB", run_in_background: true } },
      { name: "Bash", input: { command: "until [ -f go.txt ]; do sleep 0.05; done; echo built", description: "build", run_in_background: true } },
    ] },
    { when: (r) => of(r, "OLD JOB"), hang: true },
    "Both work.",
    "I see it.",
    { when: (r) => lastWords(r.messages).includes("built"), text: "It is built." },
  );
  const { say, lines, engine } = await start();
  await say("start both");
  await until(() => model.requests.some((r) => of(r, "OLD JOB")), "the agent's request");
  const asked = model.requests.length;
  const jobs = lines.filter((l) => l.subtype === "task_started").map((l) => l.task_id as string);
  const { result } = await say("/clear");
  expect(result).toContain("delete logs");
  expect(result).toContain("build");
  expect(model.requests.length).toBe(asked);
  // Under the new conversation's id, or a client would keep the list with the one that is gone.
  expect(lines.filter((l) => l.subtype === "task_updated")).toMatchObject([{ task_id: jobs[0], patch: { status: "stopped" }, session_id: engine.sessionId }]);
  await say("what runs?");
  expect(sent()).toContain(jobs[1]!);
  expect(sent()).not.toContain(jobs[0]!);
  await Bun.write(join(cwd, "go.txt"), "");
  await until(() => lines.at(-1)!.result === "It is built.", "the command's report");
  expect(sent().split("still running").length).toBe(2);
});

test("a resumed conversation is told once which background work ended without a report; a fork is not", async () => {
  const shell = (description: string, command: string) => ({ name: "Bash", input: { command, description, run_in_background: true } });
  script(
    { tools: [
      { name: "Agent", input: { description: "research", prompt: "LONG JOB", name: "res", run_in_background: true } },
      shell("quick one", "until [ -f quick.txt ]; do sleep 0.05; done"),
      shell("dev server", "sleep 30"),
      shell("watcher", "sleep 31"),
    ] },
    { when: (r) => of(r, "LONG JOB"), hang: true },
    "They work.",
  );
  const first = await start();
  await first.say("start them");
  const jobs = Object.fromEntries(first.lines.filter((l) => l.subtype === "task_started").map((l) => [l.description, l.task_id as string]));
  // One is stopped and one reports; the others are what is lost.
  script({ tools: [{ name: "KillShell", input: { shell_id: jobs.watcher! } }] }, "Stopped.", "The quick one is done.");
  await first.say("stop the watcher");
  await Bun.write(join(cwd, "quick.txt"), "");
  await until(() => first.lines.at(-1)!.result === "The quick one is done.", "the quick one's report");
  const id = first.engine.sessionId;
  await first.close();

  const asked = async (o: Partial<HarnessOptions>) => {
    script("As I was told.", "Still.");
    const h = await start({ resume: id, ...o });
    await h.say("how is it going?");
    const told = () => /<system-reminder>\n(This conversation goes on in a new process[\s\S]*?)<\/system-reminder>/.exec(model.requests.at(-1)!.messages.at(-1)!.content.map((b) => (b.type === "text" ? b.text : "")).join("\n"))?.[1];
    const once = told();
    await h.say("and now?");
    expect(told()).toBeUndefined();
    await h.close();
    return once;
  };
  expect(await asked({ fork: true })).toBeUndefined();
  const told = (await asked({}))!;
  expect(told).toContain(`research, agent "res" (${jobs.research})`);
  expect(told).toContain(`dev server (${jobs["dev server"]})`);
  expect(told).not.toContain(jobs["quick one"]!);
  expect(told).not.toContain(jobs.watcher!);
  expect(await asked({})).toBeUndefined();
});

test("work of another process that still runs the conversation is not called lost, only when that process is gone", async () => {
  script({ tools: [{ name: "Agent", input: { description: "research", prompt: "FAR JOB", run_in_background: true } }] }, { when: (r) => of(r, "FAR JOB"), hang: true }, "It works.");
  const first = await start();
  await first.say("start it");
  const id = first.engine.sessionId;
  // The two run in this process here; the record says that the first is another one.
  const other = Bun.spawn(["sleep", "30"]);
  const { died: _, ...record } = findRecord(home, id)!;
  writeRecord(home, { ...record, pid: other.pid, born: processBirths([other.pid]).get(other.pid)! });

  // Each turn a process of its own, as one without `interactive` is.
  for (const text of ["how is it going?", "and now?"]) {
    script("It is at work.");
    const once = await start({ resume: id });
    await once.say(text);
    expect(sent()).not.toContain("goes on in a new process");
    await once.close();
  }
  const { say } = await start({ resume: id });
  script({ tools: [{ name: "Bash", input: { command: "sleep 30", description: "own server", run_in_background: true } }] }, "It runs.");
  await say("start the server");
  expect(sent()).not.toContain("goes on in a new process");
  other.kill();
  await other.exited;
  script("I look what is there.");
  await say("go on");
  expect(sent().match(/does not report any more:\\n- research[^"]*/)?.[0]).toBeTruthy();
  expect(sent().split("goes on in a new process")[1]).not.toContain("own server");
});

test("so it is with a command that went on into the conversation after a /clear", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 30", run_in_background: true } }] }, "It runs.", "Hello.", "It ended.");
  const { say, engine, close } = await start();
  await say("start it");
  await say("/clear");
  await say("hello");
  await close();
  await (await start({ resume: engine.sessionId })).say("and now?");
  expect(sent()).toMatch(/last one ended does not report any more:\\n- sleep 30 \(bash_\w{5}\)\\n/);
});

test("an agent works on its own messages and tools; its lines carry the call, its tokens the bill", async () => {
  await Bun.write(join(cwd, "a.txt"), "alpha\n");
  script(
    { tools: [{ name: "Agent", input: { description: "look", prompt: "Read a.txt and tell me." } }] },
    { when: (r) => of(r, "Read a.txt and tell me."), tools: [{ name: "Read", input: { file_path: join(cwd, "a.txt") } }] },
    { when: (r) => of(r, "Read a.txt and tell me."), text: "It says alpha." },
    "The agent says alpha.",
  );
  const { say, lines } = await start();
  expect(await say("have it read")).toMatchObject({ is_error: false, result: "The agent says alpha.", usage: { input_tokens: 200 }, modelUsage: { "fake/one": { inputTokens: 400 } } });
  const call = lines.find((l) => l.type === "assistant")!.message.content.find((b: Ev) => b.type === "tool_use").id;
  expect(lines.filter((l) => l.parent_tool_use_id === call).map((l) => l.type)).toEqual(["assistant", "user", "assistant"]);
  expect(sent()).toContain("It says alpha.");
});

test("an agent in the background: the turn ends, its report wakes the conversation, no line comes between", async () => {
  script(
    { tools: [{ name: "Agent", input: { description: "count", prompt: "Count slowly.", run_in_background: true } }] },
    { when: (r) => of(r, "Count slowly."), delayMs: 300, text: "I counted to three." },
    { when: (r) => lastWords(r.messages).includes("I counted to three."), text: "It counted." },
    "Started it.",
  );
  const { say, lines, engine } = await start();
  expect((await say("count")).result).toBe("Started it.");
  const from = lines.length;
  await until(() => !engine.jobsRun(), "the agent's end");
  await engine.idle();
  const after = lines.slice(from);
  expect(after.at(-1)).toMatchObject({ type: "result", result: "It counted.", origin: { kind: "task-notification" } });
  expect(after.map((l) => l.subtype ?? l.type)).toEqual(["task_updated", "background_tasks_changed", "init", "task_notification", "assistant", "success"]);
});

/** A turn that starts an agent in the background and ends, however that is, while the agent asks for its Write. */
async function cardAtTheEnd(file: string, last: Script) {
  const path = join(cwd, file), job = `Write ${file}.`;
  script(
    { tools: [{ name: "Agent", input: { description: "write", prompt: job, run_in_background: true } }] },
    { when: (r) => of(r, job), tools: [{ name: "Write", input: { file_path: path, content: "x" } }] },
    last,
  );
  const h = await start({ mode: "default", asks: true });
  const card = () => h.lines.find((l) => l.request?.subtype === "can_use_tool");
  const answer = () => {
    const line = readLine(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: card()!.request_id, response: { behavior: "allow" } } }));
    if (line.type === "control_response") h.engine.answer(line);
  };
  return { ...h, job, path, card, answer, turn: h.say("go") };
}

for (const stopped of [false, true]) {
  test(`an agent's card that is open when the turn ${stopped ? "is stopped" : "ends"} is taken back and refused, and its report comes`, async () => {
    const asked = Promise.withResolvers<string>();
    const { lines, engine, card, turn, job, path } = await cardAtTheEnd(`open-${stopped}.txt`, stopped ? { hang: true } : () => asked.promise);
    await until(card, "the card");
    script({ when: (r) => of(r, job) && lastWords(r.messages).includes("Nobody can be asked now"), text: "I could not write it." }, { when: (r) => lastWords(r.messages).includes("I could not write it."), text: "It is not written." });
    if (stopped) engine.interrupt();
    else asked.resolve("Started it.");
    await turn;
    await until(() => lines.at(-1)!.result === "It is not written.", "the turn its report begins");
    const from = lines.findIndex((l) => l.type === "result");
    // Nothing of the agent's own between the turns: it would open one that never ends.
    expect(lines.slice(from + 1).map((l) => l.subtype ?? l.type)).toEqual(["control_cancel_request", "task_updated", "background_tasks_changed", "init", "task_notification", "assistant", "success"]);
    expect(lines[from + 1]!.request_id).toBe(card()!.request_id);
    expect(await Bun.file(path).exists()).toBe(false);
  });
}

test("a card stays open when a message that waits begins the next turn at once", async () => {
  const first = Promise.withResolvers<string>(), second = Promise.withResolvers<string>();
  let last = false;
  const { lines, engine, card, answer, turn, job, path } = await cardAtTheEnd("later.txt", () => {
    last = true;
    return first.promise;
  });
  await until(() => last && card(), "the card, and the turn's last request");
  script(() => second.promise, { when: (r) => of(r, job), text: "Written." });
  engine.say(message("and hurry"));
  first.resolve("Started it.");
  await until(() => sent().includes("and hurry"), "the next turn");
  answer();
  await until(() => !engine.agentsRun(), "the agent's end");
  expect(await Bun.file(path).text()).toBe("x");
  script("It is written.");
  second.resolve("I hurry.");
  await turn;
  expect(lines.some((l) => l.type === "control_cancel_request")).toBe(false);
});

test("a stop reaches the agent that is waited for", async () => {
  script({ tools: [{ name: "Agent", input: { description: "wait", prompt: "Wait for ever." } }] }, { when: (r) => of(r, "Wait for ever."), hang: true });
  const { engine, lines } = await start();
  engine.say({ raw: "go", content: [{ type: "text", text: "go" }] });
  await until(() => model.requests.some((r) => of(r, "Wait for ever.")), "the agent's request");
  const from = performance.now();
  engine.interrupt();
  await engine.idle();
  expect(performance.now() - from).toBeLessThan(1_000);
  expect(lines.at(-1)).toMatchObject({ type: "result", subtype: "error_during_execution", result: "" });
});

test("another session's message is read before the next step of a running turn, and wakes a waiting conversation", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.4", description: "wait" } }] }, "Read it.", "Got it.");
  const { engine, say, lines } = await start();
  const turn = say("work");
  await until(() => lines.some((l) => l.type === "assistant"), "the call");
  sendMail(home, { to: engine.sessionId, from: "other-session", text: "The tests are red." });
  expect((await turn).result).toBe("Read it.");
  expect(sent()).toContain("The tests are red.");
  sendMail(home, { to: engine.sessionId, from: "other-session", text: "The tests are green." });
  await until(() => lines.at(-1)!.result === "Got it.", "the turn it wakes");
  expect(sent()).toContain("The tests are green.");
  expect(lines.filter((l) => l.isReplay && l.origin).map((l) => l.message.content.includes("<task-notification>"))).toEqual([true, true]);
});

test("a session it starts works in a process of its own, and its report wakes the conversation", async () => {
  script(
    { tools: [{ name: "StartSession", input: { name: "helper", prompt: "Say what you are." } }] },
    { when: (r) => of(r, "Say what you are."), text: "I am the helper." },
    { when: (r) => lastWords(r.messages).includes("I am the helper."), text: "It answered." },
    "Started.",
  );
  const { say, lines } = await start();
  expect((await say("start one")).result).toBe("Started.");
  await until(() => lines.at(-1)!.result === "It answered.", "the child's report");
});

test("a hook of the person's settings refuses a call; settings that cannot be read end the start", async () => {
  const settings = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo 'no shells here' >&2; exit 2" }] }] } });
  script({ tools: [{ name: "Bash", input: { command: "echo hi", description: "hi" } }] }, "It is refused.");
  const { say } = await start({ settings });
  await say("run it");
  expect(sent()).toContain("no shells here");
  expect(start({ settings: "{ broken" })).rejects.toThrow("--settings");
});

/** A UserPromptSubmit hook that lets no message with SECRET through. */
const noSecrets = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "grep -q SECRET && { echo 'no secrets' >&2; exit 2; } || echo 'the hook saw it'" }] }] } });

test("a message a hook held back never reaches the model, also not with the next one or after a restart", async () => {
  script("Hello.", "Still here.");
  const { say, lines, engine } = await start({ settings: noSecrets });
  const asked = model.requests.length;
  expect(await say("my SECRET is 1")).toMatchObject({ is_error: false, result: expect.stringContaining("no secrets") });
  expect(model.requests.length).toBe(asked);
  // Nothing was said yet, but the client has the id.
  await (await start({ resume: engine.sessionId })).say("/status");
  expect(lines.filter((l) => l.isReplay).map((l) => l.message.content)).toEqual(["my SECRET is 1"]);
  await say("hello");
  expect(sent()).toContain("the hook saw it");
  expect(sent()).not.toContain("SECRET");
  await (await start({ resume: engine.sessionId })).say("and now?");
  expect(sent()).toContain("hello");
  expect(sent()).not.toContain("SECRET");
});

test("the hook judges a message added to a running turn too", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.3", description: "wait" } }] }, "Heard one.");
  const { say, lines, engine } = await start({ settings: noSecrets });
  const turn = say("work");
  await until(() => lines.some((l) => l.type === "assistant"), "the call");
  for (const text of ["the SECRET is 2", "and be quick"]) engine.say(message(text));
  expect((await turn).result).toBe("Heard one.");
  expect(sent()).not.toContain("SECRET");
  expect(sent()).toContain("and be quick");
  expect(sent().match(/the hook saw it/g)).toHaveLength(2);
  expect(repliedTo(lines).sort()).toEqual(["and be quick", "the SECRET is 2", "work"]);
  expect(lines.some((l) => l.message?.model === "<synthetic>" && l.message.content[0].text.includes("no secrets"))).toBe(true);
});

test("a stop while the hook thinks leaves the message to a turn of its own", async () => {
  const slow = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "grep -q SECRET && { sleep 0.5; echo 'no secrets' >&2; exit 2; } || exit 0" }] }] } });
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.2", description: "wait" } }] });
  const { say, lines, engine } = await start({ settings: slow });
  const turn = say("work");
  await until(() => lines.some((l) => l.type === "assistant"), "the call");
  engine.say(message("the SECRET is 3"));
  await until(() => lines.some((l) => l.type === "user" && l.message.content[0]?.type === "tool_result"), "its result");
  await Bun.sleep(50);
  engine.interrupt();
  expect((await turn).result).toContain("no secrets");
  expect(repliedTo(lines)).toEqual(["work", "the SECRET is 3"]);
  expect(await Bun.file(fileOf(engine.sessionId)).text()).not.toContain("SECRET");
});

test("a turn stopped while the hook judges its message does not keep the message", async () => {
  const begun = join(root, "judging");
  const slow = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `grep -q SECRET && { touch '${begun}'; sleep 5; echo 'no secrets' >&2; exit 2; } || exit 0` }] }] } });
  const { say, lines, engine } = await start({ settings: slow });
  const asked = model.requests.length, from = performance.now();
  const turn = say("my SECRET is 4");
  while (!(await Bun.file(begun).exists())) await Bun.sleep(10);
  engine.interrupt();
  expect(await turn).toMatchObject({ is_error: true, result: "" });
  expect(performance.now() - from).toBeLessThan(3_000);
  expect(model.requests.length).toBe(asked);
  expect(repliedTo(lines)).toEqual(["my SECRET is 4"]);
  expect(lines.find((l) => l.message?.model === "<synthetic>")!.message.content[0].text).toContain("the agent does not get it");
  script("Hello.");
  await say("hello");
  expect(sent()).toContain("hello");
  expect(sent()).not.toContain("SECRET");
});

test("a turn stopped before it asked the model keeps its message when no hook judges messages", async () => {
  const other = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "exit 0" }] }] } });
  for (const settings of [undefined, other]) {
    const { say, engine } = await start(settings ? { settings } : {});
    const turn = say("fix the parser");
    engine.interrupt();
    await turn;
    script("Which one?");
    await say("the second one");
    expect(sent()).toContain("fix the parser");
  }
});

test("--tools and --disallowedTools take tools away; a rule for some calls does not", async () => {
  script("ok", "ok");
  const names = async (o: Partial<HarnessOptions>) => {
    await (await start(o)).say("hi");
    return model.requests.at(-1)!.tools.map((t) => t.name);
  };
  expect(await names({ tools: ["Read", "Bash"] })).toEqual(["Read", "Bash"]);
  const rest = await names({ disallowedTools: ["WebFetch", "Bash(rm:*)"] });
  expect(rest).not.toContain("WebFetch");
  expect(rest).toContain("Bash");
});

/** Answers every card with yes; `kept` are rules that come with it. */
const yes = (h: Awaited<ReturnType<typeof start>>, seen: Ev[]) => {
  const out = h.lines.push.bind(h.lines);
  h.lines.push = (...more: Ev[]) => {
    for (const l of more) if (l.type === "control_request") {
      seen.push(l.request);
      const rules = l.request.permission_suggestions ?? [];
      queueMicrotask(() => h.engine.answer({ type: "control_response", id: l.request_id, ok: true, response: { behavior: "allow", updatedInput: l.request.input, updatedPermissions: rules } }));
    }
    return out(...more);
  };
};

test("plan mode only reads until the person approves the plan; then the work is done", async () => {
  const file = join(cwd, "planned.txt");
  script(
    { tools: [{ name: "Write", input: { file_path: file, content: "early" } }] },
    { tools: [{ name: "ExitPlanMode", input: { plan: "Write planned.txt" } }] },
    { tools: [{ name: "Write", input: { file_path: file, content: "late" } }] },
    "Done as planned.",
  );
  const h = await start({ mode: "plan", asks: true });
  const cards: Ev[] = [];
  yes(h, cards);
  expect((await h.say("plan it")).result).toBe("Done as planned.");
  expect(cards.map((c) => c.tool_name)).toEqual(["ExitPlanMode", "Write"]);
  expect(await Bun.file(file).text()).toBe("late");
  expect(h.lines.findLast((l) => l.subtype === "status" && l.permissionMode)!.permissionMode).toBe("default");
});

test("steps left open are asked about once at the end, then the turn ends", async () => {
  const todos = [{ content: "Look", activeForm: "Looking", status: "completed" }, { content: "Fix", activeForm: "Fixing", status: "in_progress" }];
  script({ tools: [{ name: "TodoWrite", input: { todos } }] }, "I looked.", "Now all is said.");
  const { say, engine } = await start();
  expect((await say("look and fix")).result).toBe("Now all is said.");
  expect(sent()).toContain("Fix");
  expect(engine.status()).toContain("**Steps**: 1 of 2 done, now: Fix");
});

test("after a stop the steps of the stopped work are not asked about", async () => {
  const todos = [{ content: "Drop the backups", activeForm: "Dropping", status: "in_progress" }];
  script({ tools: [{ name: "TodoWrite", input: { todos } }] }, { when: (r) => lastWords(r.messages).includes("Step list saved"), hang: true }, "It keeps every row of the left table.");
  const { say, engine, lines } = await start();
  const turn = say("clean the database");
  await until(() => lastWords(model.requests.at(-1)?.messages ?? []).includes("Step list saved"), "the step under way");
  engine.interrupt();
  await turn;
  const from = model.requests.length;
  expect((await say("What is a LEFT JOIN?")).result).toBe("It keeps every row of the left table.");
  expect(model.requests.length - from).toBe(1);
  expect(lines.filter((l) => l.type === "result").length).toBe(2);
});

test("a turn that ends while its agent works in the background is not asked about open steps", async () => {
  const todos = [{ content: "Research", activeForm: "Researching", status: "in_progress" }, { content: "Write it up", activeForm: "Writing", status: "pending" }];
  script(
    { tools: [{ name: "TodoWrite", input: { todos } }, { name: "Agent", input: { description: "research", prompt: "Research slowly.", run_in_background: true } }] },
    { when: (r) => of(r, "Research slowly."), hang: true },
    "It runs in the background.",
  );
  const { say } = await start();
  expect((await say("research and write it up")).result).toBe("It runs in the background.");
  await until(() => model.requests.some((r) => of(r, "Research slowly.")), "the agent's request");
});

test("tools of an MCP server are there from the first turn, and leave when it is not started", async () => {
  const config = join(root, "mcp.json");
  await Bun.write(config, JSON.stringify({ mcpServers: { mine: { command: process.execPath, args: [join(import.meta.dir, "testing-mcp.ts")] } } }));
  script("ok", "ok");
  const { say, lines } = await start({ mcpConfigs: [config] });
  await say("hi");
  expect(model.requests.at(-1)!.tools.some((t) => t.name.startsWith("mcp__mine__"))).toBe(true);
  expect(lines.find((l) => l.subtype === "init")!.mcp_servers).toEqual([{ name: "mine", status: "connected" }]);
  await (await start()).say("hi");
  expect(model.requests.at(-1)!.tools.some((t) => t.name.startsWith("mcp__"))).toBe(false);
});

test("a refusal of the model's service ends the turn with its reason, and the conversation goes on", async () => {
  const { say } = await start();
  expect(await say("nobody has a step for this")).toMatchObject({ is_error: true, result: expect.stringContaining("no step for request") });
  script("Here again.");
  expect((await say("again")).result).toBe("Here again.");
});

test("a full context is compacted before the next call, and the turn goes on", async () => {
  await Bun.write(join(cwd, "big.txt"), `${"word ".repeat(8)}\n`.repeat(1_900));
  script({ tools: [{ name: "Read", input: { file_path: join(cwd, "big.txt") } }], usage: { input_tokens: 120_000 } }, "SUMMARY: read big.txt.", "Going on.");
  const { say, lines } = await start();
  expect((await say("read the big file")).result).toBe("Going on.");
  expect(lines.filter((l) => l.type === "system").map((l) => l.subtype)).toEqual(["init", "status", "status", "compact_boundary"]);
  expect(sent()).toContain("SUMMARY: read big.txt.");
});

test("a file larger than a small window is read in parts, not again and again", async () => {
  const path = join(cwd, "large.txt"), line = "some words of a long file, one line after the other\n";
  await Bun.write(path, `${line.repeat(1_700)}THE END\n`);
  const usage = { input_tokens: 0, output_tokens: 0 };
  let reads = 0, next = 1;
  const step = (r: { messages: unknown }): Script => {
    const said = JSON.stringify(r.messages);
    if (said.includes("\\tTHE END")) return { text: "All read.", usage };
    for (const [, n] of said.matchAll(/Read with offset (\d+)/g)) next = Math.max(next, Number(n));
    reads++;
    model.push(step as Script);
    return { tools: [{ name: "Read", input: { file_path: path, offset: next } }], usage };
  };
  script({ when: (r) => JSON.stringify(r.messages.at(-1)).includes("Write a handover") && JSON.stringify(r.messages).includes("large.txt"), times: Infinity, text: "SUMMARY: large.txt is read in parts.", usage }, step as Script);
  const env = { PATH: process.env.PATH, HOME: person, ANTHROPIC_BASE_URL: server.url, ANTHROPIC_AUTH_TOKEN: "test-token", SPACE_HARNESS_CONTEXT: "32000" };
  const { say, lines } = await start({ env });
  expect(await say("read large.txt to its end")).toMatchObject({ is_error: false, result: "All read." });
  expect(reads).toBeLessThan(10);
  expect(lines.filter((l) => l.subtype === "compact_boundary").length).toBeLessThanOrEqual(2);
});

test("a summary the model service refuses is a failure the person is told, and the conversation stays whole", async () => {
  const { say, lines, engine } = await start();
  script("The port is 48731.", "Two.", { when: (r) => r.model === "typo", times: 3, error: new ModelError("bad_request", "model: typo") }, "Still here.");
  await say("one");
  await say("two");
  await engine.control({ type: "control_request", id: "1", subtype: "set_model", request: { model: "typo" } });
  expect(await say("/compact")).toMatchObject({ is_error: true, result: expect.stringContaining("model: typo") });
  expect(lines.findLast((l) => l.compact_result)).toMatchObject({ compact_result: "failed" });
  await engine.control({ type: "control_request", id: "2", subtype: "set_model", request: { model: "fake/one" } });
  await say("go on");
  expect(sent()).toContain("The port is 48731.");
});

test("after a summary the conversation's own file may be searched without asking, and no other's", async () => {
  script("One.", "Two.", "SUMMARY.", (r) => ({ tools: [{ name: "Grep", input: { pattern: "KESTREL", path: /word for word is in (\S+\.jsonl)/.exec(r.messages.flatMap((m) => m.content.map((b) => (b.type === "text" ? b.text : ""))).join("\n"))![1], output_mode: "content" } }] }), "Found.");
  const { say, engine } = await start({ mode: "default" });
  await say("the host is KESTREL-7");
  await say("and?");
  await say("/compact");
  await say("which host?");
  const answer = lastWords(model.requests.at(-1)!.messages);
  expect(answer).toContain("the host is KESTREL-7");
  const old = [...new Bun.Glob(`sessions/*/${engine.sessionId}.jsonl`).scanSync({ cwd: home, absolute: true })][0]!;
  await say("/clear");
  script({ tools: [{ name: "Read", input: { file_path: old } }] }, "No.");
  await say("look there");
  expect(sent()).toContain("needs the person's permission");
});

test("in a window of 128,000 tokens too it is said once that a summary is near", async () => {
  const look = (tokens: number) => ({ tools: [{ name: "Glob", input: { pattern: `${tokens}*` } }], usage: { input_tokens: tokens } });
  script(look(80_000), look(95_000), look(96_000), "Done.");
  const { say, lines } = await start();
  await say("look around");
  expect(sent().split("replaced by a summary").length).toBe(2);
  expect(JSON.stringify(model.requests.at(-3)!.messages)).not.toContain("replaced by a summary");
  expect(lines.some((l) => l.subtype === "compact_boundary")).toBe(false);
});

/** The conversation's file, wherever its folder is. */
const fileOf = (id: string) => join(home, "sessions", readdirSync(join(home, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(`${id}.jsonl`))!);
const message = (text: string) => ({ raw: text, content: text ? [{ type: "text" as const, text }] : [] });
const repliedTo = (lines: Ev[]) => lines.filter((l) => l.isReplay).map((l) => l.message.content);

test("each message is said back once, also an empty one and those that cannot be saved", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.3", description: "wait" } }] }, "Read.");
  const { engine, lines, say } = await start();
  const turn = say("work");
  await until(() => lines.some((l) => l.type === "assistant"), "the call");
  for (const text of ["", "and this"]) engine.say(message(text));
  expect((await turn).result).toBe("Read.");
  expect(repliedTo(lines)).toEqual(["work", "", "and this"]);

  // A folder in the file's place: nothing can be written there any more.
  lines.length = 0;
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.3", description: "wait" } }] });
  const asked = say("again");
  await until(() => lines.some((l) => l.type === "assistant"), "the call");
  const file = fileOf(engine.sessionId);
  rmSync(file);
  mkdirSync(file);
  for (const text of ["one", "two"]) engine.say(message(text));
  expect(await asked).toMatchObject({ is_error: true, result: expect.stringContaining("could not be saved") });
  expect(repliedTo(lines)).toEqual(["again", "one", "two"]);
  rmSync(file, { recursive: true });
});
