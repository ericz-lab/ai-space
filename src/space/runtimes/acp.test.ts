import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFields, type Fields } from "../decode.ts";
import { probeRuntime } from "../model/health.ts";
import { createAcp, probeAcp } from "./acp.ts";
import { type FakeAcp, fakeAcpBin } from "./testing-acp.ts";
import { chatFeatures, type AcpModes, type AcpSpec, type ChatHandle, type ChatTurn, type RuntimeAdapter } from "./types.ts";

const dir = mkdtempSync(join(tmpdir(), "space-acp-test-"));
let n = 0;
let open: RuntimeAdapter[] = [];
afterEach(async () => {
  await Promise.all(open.map((r) => r.closeLive?.()));
  open = [];
});
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const MODES: AcpModes = { ask: "default", edit: "edits", plan: "plan", full: "yolo" };
const OFFER = ["default", "edits", "plan", "yolo"];

const specOf = (as: FakeAcp = {}, modes: AcpModes = MODES, env: Record<string, string> = {}): AcpSpec => {
  const [bin = "", ...args] = fakeAcpBin();
  return { name: "fake", kind: "acp", title: "Fake Agent", bin: [bin], args, env: { FAKE_ACP: JSON.stringify({ modes: OFFER, ...as }), ...env }, modes };
};
const make = (as?: FakeAcp, modes?: AcpModes, env?: Record<string, string>, limits?: Parameters<typeof createAcp>[1]) => {
  const r = createAcp(specOf(as, modes, env), limits);
  open.push(r);
  return r;
};
const turn = (message: string, over: Partial<ChatTurn> = {}): ChatTurn => ({ message, cwd: dir, env: { PATH: process.env.PATH, HOME: dir }, interactive: true, ...over });

type Ended = { events: Fields[]; sid?: string; error: string | null };
function start(r: RuntimeAdapter, t: ChatTurn, on?: (ev: Fields, handle: ChatHandle) => void): Promise<Ended> {
  return new Promise((resolve) => {
    const out: Ended = { events: [], error: null };
    const handle = r.chat(t, {
      onEvent: (line) => {
        const ev: unknown = JSON.parse(line);
        if (!isFields(ev)) return;
        out.events.push(ev);
        // After the handle is there, as a person answers.
        if (on) queueMicrotask(() => on(ev, handle));
      },
      onSession: (sid) => (out.sid = sid),
      onFinish: (error) => resolve({ ...out, error }),
    });
  });
}

const blocks = (events: Fields[], type: string): Fields[] =>
  events.flatMap((e) => (isFields(e.message) && Array.isArray(e.message.content) ? e.message.content : [])).filter((b): b is Fields => isFields(b) && b.type === type);
const said = (events: Fields[]) => blocks(events, "text").map((b) => String(b.text));
const notes = (events: Fields[]) => events.filter((e) => e.type === "notice").map((e) => String(e.text));
const echoed = (e: Ended): Fields => JSON.parse(said(e.events).at(-1) ?? "null");
const allow = (ev: Fields, h: ChatHandle) => void (ev.type === "approval_request" && h.respond!(String(ev.id), "allow"));

describe("a turn", () => {
  test("streams words, thoughts, a plan, a command and a change in the page's shapes", async () => {
    const r = await start(make(), turn("think hm\nthink , so\nsay Hel\nsay lo\nplan look|do|tell\ntool ls -l\ndiff /w/a.txt\nsay done"));
    expect(r.error).toBeNull();
    expect(r.sid).toBe("acp_session_0001");
    expect(r.events.filter((e) => e.type === "stream_event")).toHaveLength(3);
    expect(said(r.events)).toEqual(["Hello", "done"]);
    expect(blocks(r.events, "thinking")).toEqual([{ type: "thinking", thinking: "hm, so" }]);
    const uses = blocks(r.events, "tool_use");
    expect(uses[0]).toMatchObject({ name: "TodoWrite", input: { todos: [{ content: "look", status: "completed" }, { content: "do", status: "in_progress" }, { content: "tell", status: "pending" }] } });
    expect(uses[1]).toMatchObject({ id: "call-1", name: "Bash", input: { command: "ls -l" } });
    // The change was told after the call: the same call again, now with it.
    expect(uses.slice(2)).toMatchObject([
      { id: "call-2", name: "Edit", input: { file_path: "/w/a.txt" } },
      { id: "call-2", name: "Edit", input: { file_path: "/w/a.txt", old_string: "a", new_string: "b" } },
    ]);
    expect(blocks(r.events, "tool_result").slice(1)).toMatchObject([{ tool_use_id: "call-1", is_error: false, content: "ran ls -l" }, { tool_use_id: "call-2", is_error: false }]);
    expect(r.events.find((e) => e.type === "commands")).toEqual({ type: "commands", commands: [{ name: "review", description: "Review the change", argumentHint: "what to look at" }] });
    expect(r.events.at(-1)).toMatchObject({ type: "result", is_error: false });
  });

  test("a new message id is a paragraph of its own", async () => {
    expect(said((await start(make(), turn("part a one\npart a  two\npart b three"))).events)).toEqual(["one two", "three"]);
  });

  test("lines that are no messages, and messages that make no sense, do not end it", async () => {
    const junk = ["hello, I am a banner", "[1,2]", "null", '{"jsonrpc":"2.0","id":999,"result":{}}', '{"jsonrpc":"2.0","method":"session/update"}', '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call"}}}', '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"plan","entries":"no"}}}', '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"from_the_future"}}}', '{"jsonrpc":"2.0","id":7,"method":"fs/read_text_file","params":{"path":"/etc/passwd"}}', '{"jsonrpc":"2.0","id":8,"method":"session/request_permission","params":{"options":"none"}}'];
    const r = await start(make(), turn([...junk.map((j) => `raw ${j}`), "say still here"].join("\n")));
    expect(r.error).toBeNull();
    expect(said(r.events)).toEqual(["still here"]);
    expect(notes(r.events)).toEqual([expect.stringContaining("offered no way to allow it once")]);
  });

  test("an end that is no plain end is told", async () => {
    const r = make();
    expect((await start(r, turn("stop refusal"))).error).toBe("the agent refused the turn");
    expect((await start(r, turn("fail the model is down"))).error).toBe("the model is down");
    const cut = await start(r, turn("say a\nstop max_tokens"));
    expect(cut.error).toBeNull();
    expect(notes(cut.events)[0]).toContain("limit of words");
  });

  test("a crash in the middle ends it with the agent's last words, and the next message starts it again", async () => {
    const r = make();
    const crashed = await start(r, turn("say half\nask allow_once,reject_once rm x\nsay never", {}), (ev, h) => ev.type === "approval_request" && h.kill());
    expect(crashed.error).toBe("stopped");
    const dead = await start(r, turn("say half\ncrash out of memory", { sessionId: crashed.sid! }));
    expect(dead.error).toBe("out of memory");
    expect(said(dead.events)).toEqual(["half"]);
    expect(said((await start(r, turn("say back", { sessionId: crashed.sid! }))).events)).toEqual(["back"]);
  });
});

describe("permission", () => {
  test("a request waits for the person: allowed once, or refused", async () => {
    const r = make();
    const yes = await start(r, turn("ask allow_always,allow_once,reject_once rm -r build"), allow);
    expect(yes.events.find((e) => e.type === "approval_request")).toMatchObject({ tool: "Bash", title: "rm -r build", detail: "Run rm -r build" });
    expect(said(yes.events)).toEqual(["outcome:opt-1-allow_once"]);
    const no = await start(r, turn("ask allow_always,allow_once,reject_always,reject_once rm x", { sessionId: yes.sid! }), (ev, h) => ev.type === "approval_request" && h.respond!(String(ev.id), "deny"));
    expect(said(no.events)).toEqual(["outcome:opt-3-reject_once"]);
    expect(blocks(no.events, "tool_result").at(-1)).toMatchObject({ is_error: true });
  });

  test("an input whose names say nothing here is shown whole beside the agent's own title", async () => {
    const r = await start(make(), turn('odd {"CommandLine":"rm x","Wait":5}\nhold'), (ev, h) => ev.type === "approval_request" && h.kill());
    expect(r.events.find((e) => e.type === "approval_request")).toMatchObject({ tool: "run_it", title: '{"CommandLine":"rm x","Wait":5}', detail: "Do it" });
    expect(blocks(r.events, "tool_use")[0]).toMatchObject({ input: { command: "Do it", CommandLine: "rm x" } });
  });

  test("a lasting yes is never given in place of one time", async () => {
    for (const permissionMode of [undefined, "bypassPermissions"]) {
      const r = await start(make(), turn("ask allow_always,reject_once rm x", { permissionMode }), allow);
      expect(r.events.some((e) => e.type === "approval_request")).toBe(false);
      expect(said(r.events)).toEqual(["outcome:opt-1-reject_once"]);
      expect(notes(r.events)[0]).toContain("no way to allow it once");
    }
  });

  test("several ways to go on are a question", async () => {
    const r = await start(make(), turn("ask allow_once,allow_once,reject_once go", { permissionMode: "bypassPermissions" }), (ev, h) => ev.type === "approval_request" && h.respond!(String(ev.id), "allow", { choice: ["allow_once 1"] }));
    expect(r.events.find((e) => e.type === "approval_request")).toMatchObject({ tool: "AskUserQuestion", questions: [{ id: "choice", options: [{ label: "allow_once 0" }, { label: "allow_once 1" }, { label: "reject_once 2" }] }] });
    expect(said(r.events)).toEqual(["outcome:opt-1-allow_once"]);
  });

  test("Full answers yes by itself, each time once; with nobody there an ask-first turn answers no", async () => {
    const full = await start(make(), turn("ask allow_once,reject_once rm x\necho", { permissionMode: "bypassPermissions" }));
    expect(full.events.some((e) => e.type === "approval_request")).toBe(false);
    expect(said(full.events)[0]).toBe("outcome:opt-0-allow_once" + said(full.events)[0]!.slice(24));
    const alone = await start(make(), turn("ask allow_once,reject_once rm x", { interactive: false }));
    expect(said(alone.events)).toEqual(["outcome:opt-1-reject_once"]);
  });

  test.each([false, true])("each level sets the agent's mode, and the next turn its own again (older protocol fields: %p)", async (older) => {
    const r = make({ older });
    let sid: string | undefined;
    for (const [permissionMode, mode] of [["bypassPermissions", "yolo"], [undefined, "default"], ["plan", "plan"], ["acceptEdits", "edits"]] as const) {
      const e = await start(r, turn("echo", { permissionMode, ...(sid ? { sessionId: sid } : {}) }));
      sid = e.sid;
      expect(echoed(e).mode).toBe(mode);
    }
  });

  test("a level nothing stands for is refused before anything runs", async () => {
    const log = join(dir, `log-${++n}`);
    const bare = make({}, {}, { FAKE_ACP_LOG: log });
    expect((await start(bare, turn("say x"))).error).toContain("no mode for Ask first that this Space knows");
    expect((await start(bare, turn("say x", { permissionMode: "plan" }))).error).toContain("no mode for Plan");
    expect((await start(bare, turn("say x", { permissionMode: "acceptEdits" }))).error).toContain("Ask first");
    expect(await Bun.file(log).exists()).toBe(false);
    // Named, and not one the agent has.
    const wrong = await start(make({}, { ask: "careful" }, { FAKE_ACP_LOG: log }), turn("say x"));
    expect(wrong.error).toContain("does not offer the mode careful that this permission level needs (it offers: default, edits, plan, yolo)");
    expect(readFileSync(log, "utf8")).not.toContain("session/prompt");
    // Taken with a yes, and not set.
    expect((await start(make({ stubborn: true, modes: ["yolo", "default"] }), turn("say x"))).error).toBe("Fake Agent did not take the mode default");
  });

  test("Edit files without a mode for it asks for each change, and says so once", async () => {
    const r = make({}, { ask: "default" });
    const e = await start(r, turn("ask allow_once,reject_once touch a\necho", { permissionMode: "acceptEdits" }), allow);
    expect(e.events.some((x) => x.type === "approval_request")).toBe(true);
    expect(notes(e.events)).toEqual(["Fake Agent has no mode for Edit files, so it asks before each change."]);
    expect(notes((await start(r, turn("say x", { permissionMode: "acceptEdits", sessionId: e.sid! }))).events)).toEqual([]);
    expect((await start(r, turn("say x", { permissionMode: "acceptEdits", interactive: false }))).error).toContain("no mode for Edit files");
  });

  test("an agent that changes its own mode is told of, and set back with the next turn", async () => {
    const r = make();
    const e = await start(r, turn("mode yolo\nsay x"));
    expect(notes(e.events)).toEqual(["Fake Agent changed its own mode from default to yolo."]);
    expect(echoed(await start(r, turn("echo", { sessionId: e.sid! }))).mode).toBe("default");
  });
});

describe("stop", () => {
  test("cancels the turn, answers open requests as cancelled, and keeps the process", async () => {
    const r = make();
    const first = await start(r, turn("echo"));
    const pid = echoed(first).pid;
    const held = await start(r, turn("say on it\nhold", { sessionId: first.sid! }), (ev, h) => ev.type === "stream_event" && h.kill());
    expect(held.error).toBe("stopped");
    const asked = await start(r, turn("ask allow_once,reject_once rm x", { sessionId: first.sid! }), (ev, h) => ev.type === "approval_request" && h.kill());
    expect(asked.error).toBe("stopped");
    expect(asked.events.find((e) => e.type === "approval_resolved")).toMatchObject({ decision: "cancelled" });
    expect(said(asked.events)).toEqual(["outcome:cancelled"]);
    expect(echoed(await start(r, turn("echo", { sessionId: first.sid! }))).pid).toBe(pid);
  });

  test("an agent that does not listen is ended", async () => {
    const r = await start(make(), turn("say on it\ndeaf"), (ev, h) => ev.type === "stream_event" && h.kill());
    expect(r.error).toBe("stopped");
  }, 10_000);
});

describe("a conversation", () => {
  const past = () => {
    const file = join(dir, `past-${++n}`);
    const u = (sessionUpdate: string, more: Fields) => JSON.stringify({ sessionUpdate, ...more });
    const words = (text: string) => ({ content: { type: "text", text } });
    writeFileSync(file, [u("user_message_chunk", words("<space-instructions>\nBe kind.\n</space-instructions>\n\nWhat ")), u("user_message_chunk", words("is here?")), u("tool_call", { toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" } }), u("tool_call_update", { toolCallId: "t1", status: "completed", rawOutput: "README.md" }), u("agent_message_chunk", words("A ")), u("agent_message_chunk", words("README."))].join("\n"));
    return file;
  };

  test("the instructions go to the agent where it takes them, else before the first message only", async () => {
    const extra = { systemPrompt: "Be kind.", addDirs: ["/memory"] };
    const native = make({ can: ["systemPrompt", "additionalDirectories"] });
    expect(echoed(await start(native, turn("echo", extra)))).toMatchObject({ said: "echo", told: { systemPrompt: { mode: "append", content: [{ type: "text", text: "Be kind." }] }, additionalDirectories: ["/memory"] } });
    const plain = make({ can: [] });
    const first = await start(plain, turn("/review", extra));
    const second = echoed(await start(plain, turn("echo", { ...extra, sessionId: first.sid! })));
    expect(second.said).toBe("<space-instructions>\nBe kind.\n</space-instructions>\n\necho");
    expect(second.told).toEqual({ cwd: dir, mcpServers: [] });
    expect(echoed(await start(plain, turn("echo", { ...extra, sessionId: first.sid! }))).said).toBe("echo");
  });

  test("goes on in a new process by resume, by load without playing the past again, or says it cannot", async () => {
    const log = join(dir, `log-${++n}`);
    const file = past();
    const sessionId = "acp_session_0001";
    await start(make({ can: ["resume", "load"] }, MODES, { FAKE_ACP_LOG: log }), turn("say x", { sessionId }));
    expect(readFileSync(log, "utf8")).toContain("session/resume");
    const loaded = await start(make({ can: ["load"] }, MODES, { FAKE_ACP_PAST: file }), turn("say new", { sessionId }));
    expect(loaded.sid).toBe(sessionId);
    expect(said(loaded.events)).toEqual(["new"]);
    expect(blocks(loaded.events, "tool_use")).toEqual([]);
    expect((await start(make({ can: [] }), turn("say x", { sessionId }))).error).toBe("Fake Agent cannot go on with an earlier conversation; start a new one");
  });

  test("a past one is read back, without ai-space's instructions; null where the agent keeps none", async () => {
    const sid = "acp_session_0001";
    const r = make({}, MODES, { FAKE_ACP_PAST: past() });
    expect(await r.transcript!(dir, sid)).toEqual([
      { role: "user", text: "What is here?" },
      { role: "ai", text: "A README.", tools: [{ name: "Bash", hint: "ls" }], steps: [{ kind: "tool", name: "Bash", input: "ls", output: "README.md", failed: false }, { kind: "text", text: "A README." }] },
    ]);
    expect(await make({ can: [] }).transcript!(dir, sid)).toBeNull();
    expect(await make().transcript!(dir, sid)).toBeNull();
  });
});

describe("what the agent offers", () => {
  test.each([false, true])("models and effort, and back to its own model (older protocol fields: %p)", async (older) => {
    const r = make({ older, models: ["own/one", "big/two"], efforts: ["low", "high"] });
    const first = await start(r, turn("echo", { model: "big/two" }));
    expect(echoed(first).model).toBe("big/two");
    const sessionId = first.sid!;
    expect(echoed(await start(r, turn("echo", { model: "fake", sessionId }))).model).toBe("own/one");
    expect((await start(r, turn("echo", { model: "none/such", sessionId }))).error).toBe("Fake Agent does not offer the model none/such (it offers: own/one, big/two)");
    const e = await start(r, turn("echo", { effort: "high", sessionId }));
    if (older) expect(notes(e.events)).toEqual(["Fake Agent does not let ai-space choose the effort."]);
    else {
      expect(echoed(e).thought_level).toBe("high");
      expect(notes((await start(r, turn("say x", { effort: "max", sessionId }))).events)[0]).toContain("no effort max for this model (it offers: low, high)");
      // Without one: back on the effort it began with, in the same process.
      const back = await start(r, turn("echo", { sessionId }));
      expect(echoed(back)).toMatchObject({ thought_level: "low", pid: echoed(e).pid });
      expect(notes(back.events)).toEqual([]);
    }
  });

  test("an effort it does not take is told, once, and the turn runs on the one it has", async () => {
    const r = make({ stubborn: "thought_level", efforts: ["low", "high"] });
    const first = await start(r, turn("echo", { effort: "high" }));
    expect(first.error).toBeNull();
    expect(echoed(first).thought_level).toBe("low");
    expect(notes(first.events)).toEqual(["Fake Agent did not take the effort high; it goes on with low."]);
    expect(notes((await start(r, turn("say x", { effort: "high", sessionId: first.sid! }))).events)).toEqual([]);
  });

  test("the features follow what it announced", async () => {
    const r = make({ efforts: ["low"], modes: ["default"] });
    expect(chatFeatures(r)).toEqual({ plan: true, effort: false, steer: false, fork: false, compact: false, aside: false });
    await start(r, turn("say x"));
    expect(chatFeatures(r)).toMatchObject({ plan: false, effort: true });
  });

  test("pictures only where it takes them, and a model only where it has a choice", async () => {
    const images = [{ name: "a.png", data: "aGk=", mediaType: "image/png" as const }];
    expect(echoed(await start(make(), turn("echo", { images }))).blocks).toEqual(["text", "image"]);
    expect((await start(make({ can: [] }), turn("echo", { images }))).error).toBe("Fake Agent does not take pictures");
    expect((await start(make(), turn("echo", { model: "x/y" }))).error).toContain("does not let ai-space choose its model");
  });

  test("its environment is the turn's and the runtime's own", async () => {
    expect(echoed(await start(make({}, MODES, { FAKE_ACP_ENV: "set" }), turn("echo"))).env).toBe("set");
  });
});

describe("an agent that cannot start", () => {
  test("a bare refusal comes with the error's details, else the end of its log, without credentials", async () => {
    const why = async (refuses: FakeAcp["refuses"]) => (await start(make({ refuses }), turn("say x"))).error;
    const log = "\x1b[31mCannot find module pty.node\x1b[0m";
    expect(await why({ message: "Internal error", data: { details: "no config in /etc/agent" }, log })).toBe("Internal error: no config in /etc/agent");
    expect(await why({ message: "Internal error", data: "no config" })).toBe("Internal error: no config");
    expect(await why({ message: "Internal error", log })).toBe("Internal error: Cannot find module pty.node");
    expect(await why({ message: "Internal error", data: { details: "Internal error" } })).toBe("Internal error");
    expect(await why({ message: "Internal error", data: { details: "bad api_key=abcdef123456" } })).toBe("Internal error: bad api_key=[redacted]");
    expect((await why({ message: "Internal error", log: `${"x".repeat(2_000)} the end` }))!).toMatch(/^Internal error: x+ the end$/);
    expect((await why({ message: "Internal error", log: "x".repeat(2_000) }))!.length).toBeLessThan(600);
  });

  test("says why: no sign-in, another protocol, silence, no command, a name that cannot be kept", async () => {
    expect((await start(make({ signedOut: true }), turn("say x"))).error).toBe("Fake Agent is not signed in: Authentication required. Sign in with its own command in a terminal (it offers: Sign in with a browser)");
    expect((await start(make({ version: 2 }), turn("say x"))).error).toContain("speaks version 2 of the Agent Client Protocol");
    expect((await start(make({ silent: true }, MODES, {}, { initMs: 300 }), turn("say x"))).error).toContain("did not answer as an ACP agent");
    expect((await start(make({ sid: "a/b" }), turn("say x"))).error).toContain("in a way this Space cannot keep (a/b)");
    const none = createAcp({ ...specOf(), bin: ["/no/such/agent"] });
    expect((await start(none, turn("say x"))).error).toContain("/no/such/agent");
  });
});

describe("an agent run", () => {
  const run = (r: RuntimeAdapter, prompt: string, over: object = {}, signal = new AbortController().signal) => r.runAgent({ prompt, cwd: dir, env: { PATH: process.env.PATH }, signal, ...over });

  test("answers with what it said last, and refuses what nobody can allow", async () => {
    expect(await run(make(), "say first\ntool ls\nsay the answer")).toMatchObject({ ok: true, text: "the answer", timedOut: false, backend: "local" });
    const denied = await run(make(), "ask allow_once,reject_once rm x");
    expect(denied.text).toBe("outcome:opt-1-reject_once");
    expect((await run(make(), "ask allow_once,reject_once rm x", { permissionMode: "bypassPermissions" })).text).toBe("outcome:opt-0-allow_once");
    expect(await run(make({}, {}), "say x")).toMatchObject({ ok: false, error: expect.stringContaining("no mode for Ask first") });
  });

  test("ends when its time is up", async () => {
    expect(await run(make(), "say x\nhold", {}, AbortSignal.timeout(500))).toMatchObject({ ok: false, error: "timed out", timedOut: true });
  });
});

test("the probe reads the sign-in where the agent tells it, and nothing where it does not", async () => {
  const env = { PATH: process.env.PATH };
  expect(await probeAcp(specOf({ auth: "authenticated" }), env, dir)).toEqual({ signedIn: true });
  expect(await probeAcp(specOf({ auth: "unauthenticated" }), env, dir)).toEqual({ signedIn: false, detail: "Fake Agent is not signed in" });
  expect(await probeAcp(specOf(), env, dir)).toEqual({});
  expect(await probeAcp(specOf({ silent: true }), env, dir, 300)).toMatchObject({ probeTimedOut: true });
});

test("the status table tells a missing command, a version and a sign-in", async () => {
  const env = { PATH: process.env.PATH };
  const target = (spec: AcpSpec) => ({ machine: "", spec });
  const probe = probeRuntime(undefined, env, dir);
  expect(await probe(target({ ...specOf(), bin: ["no-such-agent"] }))).toEqual({ installed: false, detail: "no-such-agent is not on the service's PATH" });
  const [bin = "", script = ""] = fakeAcpBin();
  expect(await probe(target({ ...specOf({ auth: "authenticated" }), bin: [bin, script], args: [] }))).toEqual({ installed: true, version: "1.2.3", signedIn: true });
  expect(await probe(target({ ...specOf({ version: 2 }), bin: [bin, script], args: [] }))).toEqual({ installed: true, version: "1.2.3", detail: expect.stringContaining("speaks version 2") });
});
