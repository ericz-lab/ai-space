import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENTRY } from "../paths.ts";
import { ClaudeLive } from "../runtimes/claude-live.ts";
import { LivePool, MAX_EVENT_LINE } from "../runtimes/live.ts";
import type { BackgroundJob, ChatHandle, ChatTurn } from "../runtimes/types.ts";
import { lastWords, type Script, scriptedModel } from "./testing-model.ts";
import { serveModel } from "./testing-server.ts";

/**
 * The real process, `bun src/index.ts harness …`, against a scripted Messages server: driven by `ClaudeLive`, the
 * class the Server drives it with, and by hand for one message. No real model, a temporary home.
 */
setDefaultTimeout(20_000);

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-process-")));
const home = join(root, "home"), cwd = join(root, "project");
const model = scriptedModel();
let server: ReturnType<typeof serveModel>;
const { SPACE_HARNESS_CHILD: _, ...outer } = process.env;
const env = (): Record<string, string | undefined> => ({ ...outer, HOME: join(root, "person"), SPACE_HARNESS_HOME: home, SPACE_HARNESS_CONTEXT: undefined, ANTHROPIC_BASE_URL: server.url, ANTHROPIC_AUTH_TOKEN: "test-token", ANTHROPIC_API_KEY: undefined });
const bin = [process.execPath, "--no-env-file", ENTRY, "harness"];

beforeAll(async () => {
  for (const dir of [cwd, join(root, "person")]) mkdirSync(dir, { recursive: true });
  await Bun.write(join(cwd, "note.txt"), "the word is heron\n");
  server = serveModel(model);
});
const open: ClaudeLive[] = [];
afterEach(async () => {
  for (const live of open.splice(0)) {
    live.close();
    await live.whenExited;
  }
  expect(model.left()).toBe(0);
});
afterAll(() => {
  server.stop();
  rmSync(root, { recursive: true, force: true });
});

type Ev = Record<string, any>;
type Run = { events: Ev[]; handle: ChatHandle; done: Promise<string | null>; session: string; until(find: (e: Ev) => boolean): Promise<Ev> };

function follow(start: (cb: Parameters<ClaudeLive["turn"]>[1]) => ChatHandle, more: { onWake?(run: Run): void; onJobs?(jobs: BackgroundJob[]): void } = {}): Run {
  const events: Ev[] = [];
  const waits: { find(e: Ev): boolean; done(e: Ev): void }[] = [];
  const end = Promise.withResolvers<string | null>();
  const run: Run = {
    events,
    handle: { kill() {} },
    done: end.promise,
    session: "",
    until: (find) => new Promise((done) => {
      const there = events.find(find);
      if (there) done(there);
      else waits.push({ find, done });
    }),
  };
  run.handle = start({
    onEvent(line) {
      const e = JSON.parse(line) as Ev;
      events.push(e);
      for (const w of waits.filter((x) => x.find(e))) w.done(e);
    },
    onSession: (sid) => (run.session = sid),
    onFinish: end.resolve,
    ...(more.onJobs ? { onJobs: more.onJobs } : {}),
    onWake: (handle) => {
      let callbacks: Parameters<ClaudeLive["turn"]>[1] | undefined;
      const woken = follow((cb) => ((callbacks = cb), handle));
      more.onWake?.(woken);
      return callbacks!;
    },
  });
  return run;
}

function live(turn: Partial<ChatTurn> & { message: string }, more?: Parameters<typeof follow>[1], extra: string[] = []) {
  const first: ChatTurn = { cwd, env: env(), model: "fake/one", interactive: true, ...turn };
  const it = new ClaudeLive(bin, first, extra, undefined, undefined, undefined, true);
  open.push(it);
  return { live: it, run: follow((cb) => it.turn(first, cb), more), say: (message: string, then: Partial<ChatTurn> = {}) => follow((cb) => it.turn({ ...first, ...then, message }, cb), more) };
}

const result = (r: Run) => r.events.findLast((e) => e.type === "result")!;
const kinds = (r: Run) => r.events.map((e) => (e.type === "system" ? e.subtype : e.type));
const outputs = (r: Run): string[] => r.events.flatMap((e) => (e.type === "user" && Array.isArray(e.message.content) ? e.message.content.flatMap((b: Ev) => (b.type === "tool_result" ? [typeof b.content === "string" ? b.content : JSON.stringify(b.content)] : [])) : []));
const script = (...steps: Script[]) => model.push(...steps);
/** The words of all messages the model was sent last. */
const sent = () => JSON.stringify(model.requests.at(-1)!.messages);
const wait: Script = { tools: [{ name: "Bash", input: { command: "sleep 30", description: "wait" } }] };

test("a turn with a tool, then another on the same process; figures are the turn's own", async () => {
  script({ text: "I look.", tools: [{ name: "Read", input: { file_path: join(cwd, "note.txt") } }] }, "It is heron.", "Still heron.");
  const { live: it, run, say } = live({ message: "Which word?" });
  expect(await run.done).toBeNull();
  expect(outputs(run)[0]).toContain("the word is heron");
  expect(run.events.some((e) => e.type === "stream_event")).toBe(true);
  expect(run.events.find((e) => e.type === "commands")!.commands.map((c: Ev) => c.name)).toEqual(["compact", "status", "btw", "clear"]);
  expect(result(run)).toMatchObject({ subtype: "success", result: "It is heron.", num_turns: 2, usage: { input_tokens: 200 } });
  const second = say("And now?");
  expect(await second.done).toBeNull();
  expect(second.session).toBe(run.session);
  expect(result(second)).toMatchObject({ result: "Still heron.", turn_usage: { input_tokens: 100 }, modelUsage: { "fake/one": { inputTokens: 300 } } });
  expect(it.sid).toBe(run.session);
});

test("a write asks, can be refused, and once allowed for the session does not ask again", async () => {
  const write = (name: string): Script => ({ tools: [{ name: "Write", input: { file_path: join(cwd, name), content: "x" } }] });
  script(write("a.txt"), "Refused.", write("b.txt"), "One.", write("c.txt"), "Two.");
  const { run, say } = live({ message: "write a", permissionMode: "default" });
  const card = await run.until((e) => e.type === "approval_request");
  expect(card).toMatchObject({ tool: "Write", scopes: ["session"] });
  expect(run.handle.respond!(card.id, "deny")).toBe(true);
  expect(await run.done).toBeNull();
  expect(outputs(run)[0]).toContain("The user declined this action.");
  expect(result(run).permission_denials).toHaveLength(1);
  const second = say("write b");
  second.handle.respond!((await second.until((e) => e.type === "approval_request")).id, "allow", undefined, "session");
  expect(await second.done).toBeNull();
  const third = say("write c");
  expect(await third.done).toBeNull();
  expect(third.events.some((e) => e.type === "approval_request")).toBe(false);
  expect(await Promise.all(["a", "b", "c"].map((n) => Bun.file(join(cwd, `${n}.txt`)).exists()))).toEqual([false, true, true]);
});

test("a question reaches the person as a card, and the answer the model", async () => {
  script({ tools: [{ name: "AskUserQuestion", input: { questions: [{ question: "Which colour?", header: "Colour", options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cold" }], multiSelect: false }] } }] }, "Blue it is.");
  const { run } = live({ message: "ask me" });
  const card = await run.until((e) => e.type === "approval_request");
  expect(card.questions[0]).toMatchObject({ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] });
  run.handle.respond!(card.id, "allow", { [card.questions[0].id]: ["Blue"] });
  expect(await run.done).toBeNull();
  expect(outputs(run)[0]).toContain("Blue");
});

test("a message added while a tool runs is read before the next step", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.4; echo slept", description: "wait" } }] }, "Heard.");
  const { run } = live({ message: "work", permissionMode: "bypassPermissions" });
  await run.until((e) => e.type === "assistant");
  await run.handle.steer!({ message: "and be quick" });
  expect(await run.done).toBeNull();
  expect(run.events.find((e) => e.type === "steer")).toMatchObject({ text: "and be quick" });
  expect(lastWords(model.requests.at(-1)!.messages)).toContain("and be quick");
  expect(result(run).result).toBe("Heard.");
});

test("pictures of more bytes than live chat reads in one line are answered", async () => {
  script("I see them.");
  const data = Buffer.alloc(3_300_000, 7).toString("base64");
  expect(data.length * 2).toBeGreaterThan(MAX_EVENT_LINE);
  const { run } = live({ message: "look", images: ["a", "b"].map((name) => ({ name, mediaType: "image/png", data })) });
  expect(await run.done).toBeNull();
  expect(result(run).result).toBe("I see them.");
  expect(model.requests.at(-1)!.messages[0]!.content.map((b) => (b.type === "image" ? b.source.data.length : b.type))).toEqual(["text", data.length, data.length]);
});

test("a turn whose words cannot be saved ends with that, also when a message was added to it", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.3", description: "wait" } }] });
  const { run } = live({ message: "work", permissionMode: "bypassPermissions" });
  await run.until((e) => e.type === "assistant");
  // A folder in the place of the conversation's file.
  const file = join(home, "sessions", readdirSync(join(home, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(`${run.session}.jsonl`))!);
  renameSync(file, `${file}.old`);
  mkdirSync(file);
  await run.handle.steer!({ message: "and this" });
  expect(await run.done).toContain("could not be saved");
  rmSync(file, { recursive: true });
});

test("a message added while the last answer is written begins another turn of the same run", async () => {
  script({ text: "First.", delayMs: 300 }, "Second.");
  const { run } = live({ message: "one" });
  await run.until((e) => e.type === "system" && e.subtype === "init");
  await run.handle.steer!({ message: "two" });
  expect(await run.done).toBeNull();
  expect(run.events.find((e) => e.type === "answered")).toMatchObject({ text: "First." });
  expect(result(run).result).toBe("Second.");
});

test("/clear added to a turn: the client hears the new conversation's id, and the next message goes on there", async () => {
  script({ text: "old answer", delayMs: 300 }, "new answer", "last");
  const pool = new LivePool();
  let opened = 0;
  const turn = (message: string, sessionId?: string) => {
    const t: ChatTurn = { cwd, env: env(), model: "fake/one", interactive: true, message, ...(sessionId ? { sessionId } : {}) };
    return follow((cb) => pool.run(t, cb, () => (opened++, new ClaudeLive(bin, t, [], undefined, undefined, undefined, true))));
  };
  try {
    const run = turn("OLD question");
    await run.until((e) => e.type === "system" && e.subtype === "init");
    const old = run.session;
    await run.handle.steer!({ message: "/clear" });
    await run.handle.steer!({ message: "NEW question" });
    expect(await run.done).toBeNull();
    expect(result(run).result).toBe("new answer");
    expect(run.session).not.toBe(old);
    const next = turn("And?", run.session);
    expect(await next.done).toBeNull();
    expect(next.session).toBe(run.session);
    expect(opened).toBe(1);
    expect(model.requests.at(-1)!.messages.map((m) => lastWords([m]))).toEqual(["NEW question", "new answer", "And?"]);
  } finally {
    await pool.closeAll();
  }
});

test("a stop ends a running command within a second and the conversation goes on; it is resumed and forked", async () => {
  script(wait, "I am back.", "Resumed.", "Forked.", "Rewound.");
  const { live: it, run, say } = live({ message: "wait", permissionMode: "bypassPermissions" });
  await run.until((e) => e.type === "assistant");
  const from = performance.now();
  run.handle.kill();
  expect(await run.done).toBe("stopped");
  expect(performance.now() - from).toBeLessThan(1_000);
  const next = say("are you there?");
  expect(await next.done).toBeNull();
  expect(sent()).toContain("tool_result");
  it.close();
  await it.whenExited;

  const resumed = live({ message: "go on", sessionId: run.session });
  expect(await resumed.run.done).toBeNull();
  expect(resumed.run.session).toBe(run.session);
  expect(sent()).toContain("are you there?");
  expect(result(resumed.run).usage.input_tokens).toBe(100);

  const forked = live({ message: "other way", sessionId: run.session, fork: true });
  expect(await forked.run.done).toBeNull();
  expect(forked.run.session).not.toBe(run.session);
  expect(sent()).toContain("go on");

  // Back to the answer before "go on".
  const answer = next.events.find((e) => e.type === "assistant")!;
  const rewound = live({ message: "again", sessionId: run.session, fork: true, resumeAt: answer.uuid });
  expect(await rewound.run.done).toBeNull();
  expect(sent()).toContain("I am back.");
  expect(sent()).not.toContain("go on");
});

test("/compact replaces the conversation by a summary, and says why when it cannot", async () => {
  script("The first answer.", "SUMMARY: they greeted.", "After it.");
  const { run, say } = live({ message: "hello there" });
  await run.done;
  const compact = say("/compact keep the greeting", { command: "compact" });
  expect(await compact.done).toBeNull();
  expect(kinds(compact)).toContain("compact_boundary");
  expect(sent()).toContain("keep the greeting");
  const after = say("more");
  expect(await after.done).toBeNull();
  expect(sent()).toContain("SUMMARY: they greeted.");
  const empty = live({ message: "/compact", command: "compact" });
  expect(await empty.run.done).toContain("nothing to compact");
});

test("/status and /btw answer while a turn runs, and leave no trace in the conversation", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.8; echo slept", description: "wait" } }] }, { when: (r) => lastWords(r.messages).includes("what is it for"), text: "For testing." }, "Finished.");
  const { run, say } = live({ message: "work", permissionMode: "bypassPermissions" });
  await run.until((e) => e.type === "assistant");
  await run.handle.steer!({ message: "/status" });
  await run.handle.steer!({ message: "/btw what is it for?" });
  const answer = await run.until((e) => e.type === "aside" && e.status === "answered" && e.question !== "/status");
  expect(answer.text).toBe("For testing.");
  expect(outputs(run)).toEqual([]);
  expect(run.events.find((e) => e.type === "aside" && e.question === "/status")!.text).toContain("fake/one");
  expect(await run.done).toBeNull();
  expect(sent()).not.toContain("what is it for");

  const asked = model.requests.length;
  const status = say("/status");
  expect(await status.done).toBeNull();
  expect(result(status).result).toContain("**Permission mode**: bypassPermissions");
  expect(model.requests.length).toBe(asked);
});

test("a background command's end wakes the conversation", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.5; echo built", description: "build", run_in_background: true } }] }, "It builds.", "It is built.");
  const woken = Promise.withResolvers<Run>();
  let jobs: BackgroundJob[] = [];
  const { run } = live({ message: "build it", permissionMode: "bypassPermissions" }, { onWake: woken.resolve, onJobs: (list) => (jobs = list) });
  expect(await run.done).toBeNull();
  expect(jobs).toMatchObject([{ kind: "bash", status: "running" }]);
  const wake = await woken.promise;
  expect(await wake.done).toBeNull();
  expect(result(wake)).toMatchObject({ result: "It is built.", origin: { kind: "task-notification" } });
  expect(sent()).toContain("built");
  expect(jobs[0]!.status).toBe("completed");
});

test("a model and a permission mode are switched between turns", async () => {
  script("One.", "Two.");
  const { live: it, run } = live({ message: "a" });
  await run.done;
  const turn: ChatTurn = { cwd, env: env(), message: "b", model: "fake/two", permissionMode: "plan", effort: "low" };
  expect(await it.switchTo(turn)).toBeNull();
  const second = follow((cb) => it.turn(turn, cb));
  expect(await second.done).toBeNull();
  expect(second.events.find((e) => e.subtype === "init")).toMatchObject({ model: "fake/two", permissionMode: "plan" });
  expect(model.requests.at(-1)!.model).toBe("fake/two");
});

test("a waiting process hears what another one added to its conversation meanwhile", async () => {
  script("A1", "B1", "42.");
  const { run, say } = live({ message: "first" });
  await run.done;
  expect(await once(["-p", "the code is 42", "--resume", run.session, "--model", "fake/one"])).toMatchObject({ out: "B1\n", code: 0 });
  expect(await say("what was the code?").done).toBeNull();
  expect(model.requests.at(-1)!.messages.map((m) => lastWords([m]))).toEqual(["first", "A1", "the code is 42", "B1", "what was the code?"]);
});

test.skipIf(process.platform === "win32")("a harness whose driver was killed ends, and does not go on with its command", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 30; echo ended > left-behind.txt", description: "wait" } }] });
  const driver = join(root, "driver.ts");
  await Bun.write(driver, `const p = Bun.spawn(JSON.parse(process.argv[2]), { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
console.log(p.pid);
p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: "work" } }) + "\\n");
p.stdin.flush();
for await (const part of p.stdout) if (new TextDecoder().decode(part).includes('"tool_use"')) console.log("tool");`);
  const args = [...bin, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--model", "fake/one", "--permission-mode", "bypassPermissions"];
  const proc = Bun.spawn([process.execPath, driver, JSON.stringify(args)], { cwd, env: env(), stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  let out = "";
  const reader = proc.stdout.getReader();
  for (let part = await reader.read(); !part.done && !(out += new TextDecoder().decode(part.value)).includes("tool"); ) part = await reader.read();
  proc.kill("SIGKILL");
  const pid = Number(out.split("\n")[0]);
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 500 && alive(); i++) await Bun.sleep(20);
  const left = alive();
  if (left) process.kill(pid, "SIGKILL");
  expect(left).toBe(false);
  expect(await Bun.file(join(cwd, "left-behind.txt")).exists()).toBe(false);
});

// ---------------------------------------------------------------- one message

async function once(args: string[], stdin?: string) {
  const proc = Bun.spawn([...bin, ...args], { cwd, env: env(), stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

test("work in the background is called lost once its process is let go, not while another one only goes on beside it", async () => {
  const isAgent = (r: { messages: { content: unknown }[] }) => JSON.stringify(r.messages[0]!.content).includes("SLOW JOB");
  script({ tools: [{ name: "Agent", input: { description: "research", prompt: "SLOW JOB", run_in_background: true } }] }, { when: isAgent, hang: true }, "Started it.", "It is at work.", "I look what is there.");
  const { live: first, run } = live({ message: "go", permissionMode: "bypassPermissions" });
  await run.done;
  expect((await once(["-p", "how is it going?", "--resume", run.session, "--model", "fake/one"])).out).toContain("It is at work.");
  expect(sent()).not.toContain("goes on in a new process");
  // As the pool starts a conversation again with other settings: the old process is still ending when the new one begins.
  first.close();
  await live({ message: "and now?", sessionId: run.session, permissionMode: "bypassPermissions" }).run.done;
  expect(sent()).toContain("does not report any more:\\n- research");
});

test("one message: text, json from stdin, stream-json; errors and exit codes", async () => {
  script("Plain.", "As JSON.", "Lines.");
  expect(await once(["-p", "hi", "--model", "fake/one"])).toMatchObject({ out: "Plain.\n", err: "", code: 0 });
  const json = await once(["-p", "--output-format", "json", "--model", "fake/one"], "hi\n");
  expect(JSON.parse(json.out)).toMatchObject({ type: "result", is_error: false, result: "As JSON.", total_cost_usd: 0 });
  const lines = (await once(["-p", "--output-format", "stream-json", "--model", "fake/one"], "hi")).out.trim().split("\n").map((l) => JSON.parse(l) as Ev);
  expect(lines.map((l) => l.type)).toEqual(["system", "assistant", "result"]);

  expect(await once(["-p", "--no-such-flag"])).toMatchObject({ out: "", err: "space harness: unknown option --no-such-flag\n", code: 2 });
  expect(await once(["-p", "hi", "--resume", "nobody", "--model", "fake/one"])).toMatchObject({ err: "space harness: No conversation found with session ID: nobody\n", code: 1 });
  script("", "");
  const empty = await once(["-p", "hi", "--output-format", "json", "--model", "fake/one"]);
  expect(empty.code).toBe(1);
  expect(JSON.parse(empty.out)).toMatchObject({ is_error: true });
});

test("one message waits for its background command, and keeps no session when told so", async () => {
  script({ tools: [{ name: "Bash", input: { command: "sleep 0.3; echo made", description: "make", run_in_background: true } }] }, "Started.", "Made.");
  const before = readdirSync(join(home, "sessions")).length;
  const files = () => readdirSync(join(home, "sessions"), { recursive: true }).length;
  const had = files();
  const r = await once(["-p", "make it", "--permission-mode", "bypassPermissions", "--no-session-persistence", "--model", "fake/one"]);
  expect(r).toMatchObject({ out: "Made.\n", code: 0 });
  expect(readdirSync(join(home, "sessions")).length).toBe(before);
  expect(files()).toBe(had);
});
