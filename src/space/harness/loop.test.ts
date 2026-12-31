import { describe, expect, test } from "bun:test";
import { type Incoming, INTERRUPTED, type LoopEvent, type LoopOptions, runLoop } from "./loop.ts";
import { createSessionStore, repair } from "./session.ts";
import { lastWords, type Script, scriptedModel } from "./testing-model.ts";
import { type Access, type Message, ModelError, type Tool, type ToolContext, type ToolOutcome } from "./types.ts";

const store = createSessionStore("/nowhere");
const newSession = () => store.fork(store.create({ cwd: "/work" }), { keep: false });

type Made = Partial<Tool> & { run: Tool["run"] };
const tool = (name: string, t: Made): Tool => ({
  name,
  description: name,
  schema: { type: "object", properties: {} },
  parse: (input) => (input && typeof input === "object" ? { ok: true, input } : { ok: false, error: "input must be an object" }),
  access: () => ({ kind: "none" }),
  ...t,
});
const echo = tool("Echo", { parallel: () => true, run: async (i) => ({ content: `echo ${JSON.stringify(i)}` }) });

function run(steps: Script[], over: Partial<LoopOptions> = {}, tools: Tool[] = [echo]) {
  const model = scriptedModel(steps);
  const session = over.session ?? newSession();
  session.append({ type: "message", message: { role: "user", content: [{ type: "text", text: "Do it." }] } });
  const events: LoopEvent[] = [];
  const stop = new AbortController();
  const done = runLoop({
    client: model,
    model: () => "m",
    maxTokens: () => 1000,
    system: () => ["You work."],
    tools: () => tools,
    session,
    context: { mode: () => "default" } as unknown as ToolContext,
    signal: stop.signal,
    permissions: { decide: () => ({ decision: "allow" }) },
    emit: (e) => events.push(e),
    ...over,
  });
  /** The history is one the API takes: every call has its result, and only its own. */
  const whole = () => {
    const raw = session.entries().flatMap((e) => (e.type === "message" ? [e.message] : []));
    const calls = raw.flatMap((m) => m.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])));
    const results = raw.flatMap((m) => m.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])));
    expect(results.toSorted()).toEqual(calls.toSorted());
    expect(repair(raw)).toEqual(session.context());
  };
  return { model, session, events, stop, done, whole };
}
const results = (events: LoopEvent[]) => events.flatMap((e) => (e.type === "result" ? [e] : []));
const lastSaid = (messages: Message[]) => lastWords(messages);

describe("the loop", () => {
  test("runs the tools an answer calls and ends with the answer that calls none", async () => {
    const r = run([{ text: "First.", tools: [{ name: "Echo", input: { a: 1 } }] }, "Done."]);
    expect(await r.done).toMatchObject({ reason: "done", text: "Done.", turns: 2, toolCalls: 1, usage: { input_tokens: 200, output_tokens: 20 } });
    expect(lastSaid(r.model.requests[1]!.messages)).toBe('echo {"a":1}');
    expect(r.events.filter((e) => e.type !== "stream").map((e) => e.type)).toEqual(["assistant", "result", "assistant"]);
    r.whole();
  });

  test("calls that may run side by side do, the others wait their turn", async () => {
    const log: string[] = [];
    const slow = (name: string, parallel: boolean) =>
      tool(name, {
        parallel: () => parallel,
        async run(i) {
          const { n } = i as { n: number };
          log.push(`+${n}`);
          await Bun.sleep(15);
          log.push(`-${n}`);
          return { content: String(n) };
        },
      });
    const r = run([{ tools: [1, 2, 3, 4, 5].map((n) => ({ name: n === 3 ? "Write" : "Read", input: { n } })) }, "ok"], {}, [slow("Read", true), slow("Write", false)]);
    await r.done;
    expect(log).toEqual(["+1", "+2", "-1", "-2", "+3", "-3", "+4", "+5", "-4", "-5"]);
  });

  test("an unknown tool, bad input and a thrown error go back to the model as errors", async () => {
    const boom = tool("Boom", { run: () => Promise.reject(new Error("no luck")) });
    const r = run([{ tools: [{ name: "echo", input: {} }, { name: "Echo", input: "x" }, { name: "Boom", input: {} }, { name: "Other", input: {} }] }, "ok"], {}, [echo, boom]);
    expect((await r.done).reason).toBe("done");
    expect(results(r.events).map((e) => [e.block.is_error, e.block.content])).toEqual([
      [true, "There is no tool named echo. Its name is Echo."],
      [true, "Echo was not run, its input cannot be used: input must be an object"],
      [true, "Boom failed: no luck"],
      [true, "There is no tool named Other. Your tools: Echo, Boom."],
    ]);
    r.whole();
  });

  test("what of an input did not count is said beside the result", async () => {
    const part = tool("Part", { parse: () => ({ ok: true, input: {}, note: 'Part has no parameter "x".' }), run: async () => ({ content: "ran" }) });
    const r = run([{ tools: [{ name: "Part", input: { x: 1 } }] }, "Done."], {}, [part]);
    await r.done;
    expect(lastSaid(r.model.requests[1]!.messages)).toBe('ran\n\n<system-reminder>\nPart has no parameter "x".\n</system-reminder>');
  });

  test("a call whose id was used before gets one of its own, for the tool, the history and every line about it", async () => {
    const seen: string[] = [];
    const look = tool("Read", { run: async (_i, ctx) => (seen.push(ctx.toolUseId), { content: "ok" }) });
    const twice = { tools: [{ name: "Read", input: {}, id: "call_0" }, { name: "Read", input: {}, id: "call_1" }] };
    const r = run([twice, twice, "Done.", twice, "Done."], {}, [look]);
    await r.done;
    await run([], { client: r.model, session: r.session }, [look]).done;
    expect(seen.slice(0, 2)).toEqual(["call_0", "call_1"]);
    expect(new Set(seen).size).toBe(6);
    expect(r.events.flatMap((e) => (e.type === "assistant" ? e.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])) : []))).toEqual(seen.slice(0, 4));
    expect(results(r.events).map((e) => e.block.tool_use_id)).toEqual(seen.slice(0, 4));
    r.whole();
  });

  test("an agent's calls have ids of their own from the first on: its long results lie beside the conversation's", async () => {
    const seen: string[] = [];
    const look = tool("Read", { run: async (_i, ctx) => (seen.push(ctx.toolUseId), { content: "ok" }) });
    for (const id of ["a", "b"]) await run([{ tools: [{ name: "Read", input: {}, id: "call_0" }] }, "Done."], { context: { mode: () => "default", agent: { id, name: id, depth: 1 } } as unknown as ToolContext }, [look]).done;
    expect(new Set([...seen, "call_0"]).size).toBe(3);
  });

  test("a call cut off at the output limit is not run; the whole ones before it are", async () => {
    const ran: unknown[] = [];
    const t = tool("Write", { run: async (i) => (ran.push(i), { content: "written" }) });
    const r = run([{ tools: [{ name: "Write", input: { f: 1 } }, { name: "Write", input: { f: 2 } }], stopReason: "max_tokens" }, "ok"], {}, [t]);
    await r.done;
    expect(ran).toEqual([{ f: 1 }]);
    expect(results(r.events)[1]!.block).toMatchObject({ is_error: true, content: expect.stringContaining("output limit") });
    r.whole();
  });

  test("a text cut off at the output limit goes on; thinking alone is told to act", async () => {
    const r = run([{ text: "The first ha", stopReason: "max_tokens" }, "lf."]);
    expect(await r.done).toMatchObject({ reason: "done", text: "The first half." });
    expect(lastSaid(r.model.requests[1]!.messages)).toContain("Go on exactly where it stopped");
    const t = run([{ thinking: "hm", stopReason: "max_tokens" }, "Answer."]);
    expect((await t.done).text).toBe("Answer.");
    expect(lastSaid(t.model.requests[1]!.messages)).toContain("all of it was thinking");
  });

  test("the pieces of a continued answer are one text, up to the next tool call", async () => {
    const cut = (text: string) => ({ text, stopReason: "max_tokens" as const });
    const r = run([cut("One, "), { thinking: "hm", stopReason: "max_tokens" }, cut("two,\n"), "three."]);
    expect(await r.done).toMatchObject({ reason: "done", text: "One, two,\nthree." });
    const t = run([cut("I look at "), { text: "a file.", tools: [{ name: "Echo", input: {} }] }, "Done."], { maxTurns: 2 });
    expect(await t.done).toMatchObject({ reason: "max_turns", text: "I look at a file." });
    const u = run([cut("I look at "), { text: "a file.", tools: [{ name: "Echo", input: {} }] }, "Done."]);
    expect(await u.done).toMatchObject({ reason: "done", text: "Done." });
    const stopped = run([cut("One, "), { text: "two", hang: true }]);
    await stopped.model.asked(2);
    await Bun.sleep(5);
    stopped.stop.abort();
    expect(await stopped.done).toMatchObject({ reason: "aborted", text: "One, two" });
  });

  test("an answer that is still cut after the last try says so", async () => {
    const r = run([{ text: "a", stopReason: "max_tokens", times: 4 }]);
    expect(await r.done).toMatchObject({ reason: "done", text: "aaaa\n\n[The answer is not whole: it was cut off at the model's output limit 4 times.]" });
  });

  test("an empty answer is asked for once more, then the run ends", async () => {
    const r = run([{ thinking: "nothing" }, "Here."]);
    expect(await r.done).toMatchObject({ reason: "done", text: "Here." });
    const twice = run([{ content: [] }, { content: [] }]);
    expect(await twice.done).toMatchObject({ reason: "error", error: "The model gave an empty answer twice." });
  });

  test("the same failing call gets a hint and at last ends the turn", async () => {
    const no = tool("Bash", { run: async () => ({ content: "exit 1", isError: true }) });
    const r = run([{ tools: [{ name: "Bash", input: { command: "x" } }], when: () => true, times: Infinity }], {}, [no]);
    expect(await r.done).toMatchObject({ reason: "stuck", error: "Stopped: the agent made the same Bash call 6 times and it failed every time." });
    expect(results(r.events).map((e) => String(e.block.content).includes("Sending it again will fail again"))).toEqual([false, false, true, true, true, true]);
    r.whole();
  });

  test("two empty answers after some work are an error, and no old words pass for the result", async () => {
    const work = { text: "First I look.", tools: [{ name: "Echo", input: {} }] };
    const r = run([work, { content: [] }, { thinking: "hm" }]);
    expect(await r.done).toMatchObject({ reason: "error", text: "", error: "The model gave an empty answer twice, after 1 tool call. What was done stays, but there is no final answer." });
    const begun = run([work, { text: "Findings 1 to 40", stopReason: "max_tokens" }, { content: [] }, { content: [] }]);
    expect(await begun.done).toMatchObject({ reason: "error", text: "Findings 1 to 40" });
    // It had answered, and has nothing to add to that.
    const answered = run([work, "The report.", { content: [] }, { content: [] }], { unfinished: () => "steps are open" });
    expect(await answered.done).toMatchObject({ reason: "done", text: "The report." });
  });

  test("a failure is the same whatever its words, as long as nothing was changed since the last one", async () => {
    let n = 0;
    const no = tool("Bash", { access: () => ({ kind: "command", command: "bun test" }), run: async () => ({ content: `1 fail\nRan 1 test in ${++n}.21ms`, isError: true }) });
    const r = run([{ tools: [{ name: "Bash", input: {} }], when: () => true, times: Infinity }], {}, [no]);
    expect(await r.done).toMatchObject({ reason: "stuck", error: "Stopped: the agent made the same Bash call 6 times and it failed every time." });
    expect(results(r.events).map((e) => String(e.block.content).includes("Sending it again will fail again"))).toEqual([false, false, true, true, true, true]);
  });

  test("what an agent, a job, another session or the person did between two failures is a change too", async () => {
    let n = 0;
    const no = () => tool("Bash", { access: () => ({ kind: "command", command: "bun test" }), run: async () => ({ content: `${++n} fail`, isError: true }) });
    const others: Record<string, Tool> = {
      Agent: tool("Agent", { run: async (i) => ({ content: `mended ${JSON.stringify(i)}` }) }),
      Swarm: tool("Swarm", { run: async (i) => ({ content: `mended ${JSON.stringify(i)}` }) }),
      AskUserQuestion: tool("AskUserQuestion", { access: () => ({ kind: "person" }), run: async (i) => ({ content: `started it ${JSON.stringify(i)}` }) }),
      TodoWrite: tool("TodoWrite", { run: async (i) => ({ content: JSON.stringify(i) }) }),
    };
    const ends: Record<string, string> = {};
    for (const [name, other] of Object.entries(others)) {
      const steps = Array.from({ length: 8 }, (_, i): Script[] => [{ tools: [{ name: "Bash", input: {} }] }, { tools: [{ name, input: { i } }] }]).flat();
      ends[name] = (await run([...steps, "Done."], {}, [no(), other]).done).reason;
    }
    for (const kind of ["job", "mail", "person", "reminder"] as const) {
      const incoming = () => [{ kind, content: [{ type: "text" as const, text: "try again" }] }];
      ends[kind] = (await run([{ tools: [{ name: "Bash", input: {} }], times: 8 }, "Done."], { incoming }, [no()]).done).reason;
    }
    expect(ends).toEqual({ Agent: "done", Swarm: "done", AskUserQuestion: "done", TodoWrite: "stuck", job: "done", mail: "done", person: "done", reminder: "stuck" });
  });

  test("a command that failed may have changed something first, but once: the same one again is no change", async () => {
    let n = 0;
    const bash = tool("Bash", { access: (i) => ({ kind: "command", command: (i as { command: string }).command }), run: async () => ({ content: `${++n} fail`, isError: true }) });
    const steps = (edit: (i: number) => string) => Array.from({ length: 8 }, (_, i): Script[] => ["bun test", edit(i)].map((command) => ({ tools: [{ name: "Bash", input: { command } }] }))).flat();
    const ends = [(i: number) => `sed -i s/a/${i}/ x && bun run typecheck`, () => "sed -i s/a/b/ x && bun run typecheck", (i: number) => `cat /nope${i}`].map(async (edit) => (await run([...steps(edit), "Done."], {}, [bash]).done).reason);
    expect(await Promise.all(ends)).toEqual(["done", "stuck", "stuck"]);
  });

  test("a check that is run again after each change is work, not a loop: red with other words, red with the same, green", async () => {
    const rounds = 14;
    const write = tool("Write", { access: () => ({ kind: "write", paths: ["/work/a"] }), run: async () => ({ content: "written" }) });
    const answers: Record<string, (n: number) => ToolOutcome> = {
      fewer: (n) => ({ content: `${rounds - n} tests fail`, isError: true }),
      same: () => ({ content: "exit 1", isError: true }),
      green: () => ({ content: "" }),
    };
    for (const [name, answer] of Object.entries(answers)) {
      let n = 0;
      const check = tool("Bash", { access: () => ({ kind: "command", command: "bun test" }), run: async () => answer(++n) });
      const steps = Array.from({ length: rounds }, (_, i): Script[] => [{ tools: [{ name: "Write", input: { i } }] }, { tools: [{ name: "Bash", input: {} }] }]).flat();
      const r = run([...steps, "Done."], {}, [write, check]);
      expect([name, (await r.done).reason]).toEqual([name, "done"]);
      expect(results(r.events).some((e) => String(e.block.content).includes("This same call") || String(e.block.content).includes("You made this same call"))).toBe(false);
    }
  });

  test("what changes nothing, fails, or is itself a repeat gives a failing call no new count", async () => {
    const no = tool("Bash", { access: () => ({ kind: "command", command: "bun test" }), run: async () => ({ content: "exit 1", isError: true }) });
    const between = [
      tool("Look", { access: () => ({ kind: "command", command: "git status" }), run: async () => ({ content: String(Math.random()) }) }),
      tool("Look", { access: () => ({ kind: "read", paths: ["/work/a"] }), run: async () => ({ content: String(Math.random()) }) }),
      tool("Look", { access: () => ({ kind: "write", paths: ["/work/a"] }), run: async () => ({ content: "not found", isError: true }) }),
    ];
    for (const other of between) {
      const r = run(Array.from({ length: 6 }, (_, i): Script[] => [{ tools: [{ name: "Look", input: { i } }] }, { tools: [{ name: "Bash", input: {} }] }]).flat(), {}, [other, no]);
      expect(await r.done).toMatchObject({ reason: "stuck", toolCalls: 12 });
    }
    // The same write over and over: only its first one was a change.
    const write = tool("Write", { access: () => ({ kind: "write", paths: ["/work/a"] }), run: async () => ({ content: "written" }) });
    const r = run([{ tools: [{ name: "Write", input: {} }, { name: "Bash", input: {} }], when: () => true, times: Infinity }], {}, [write, no]);
    expect(await r.done).toMatchObject({ reason: "stuck", toolCalls: 12 });
  });

  test("a long answer's file, named after the call, does not make it another answer", async () => {
    const no = tool("Bash", { run: async (_i, ctx) => ({ content: `exit 1, all of it in /outputs/${ctx.toolUseId}.txt`, isError: true }) });
    const r = run([{ tools: [{ name: "Bash", input: {} }], when: () => true, times: Infinity }], {}, [no]);
    expect(await r.done).toMatchObject({ reason: "stuck", toolCalls: 6 });
  });

  test("useless changes with the same failing call between them end the turn too, only later", async () => {
    let i = 0;
    const write = tool("Write", { access: () => ({ kind: "write", paths: ["/work/a"] }), run: async () => ({ content: "written" }) });
    const no = tool("Bash", { run: async () => ({ content: `failed in ${i} ms`, isError: true }) });
    const r = run(Array.from({ length: 200 }, () => () => ({ tools: [{ name: "Write", input: { i: i++ } }, { name: "Bash", input: {} }] })), {}, [write, no]);
    expect(await r.done).toMatchObject({ reason: "stuck", error: "Stopped: the agent made the same Bash call 50 times and it failed every time." });
  });

  test("after a compaction the agent may look again at what it no longer sees", async () => {
    let asked = 0;
    const compaction = { messages: () => [], due: () => ++asked === 6, run: async () => ({ preTokens: 1 }) };
    const no = tool("Bash", { run: async () => ({ content: "exit 1", isError: true }) });
    const r = run([{ tools: [{ name: "Bash", input: {} }], times: 10 }, "Done."], { compaction }, [no]);
    expect(await r.done).toMatchObject({ reason: "done", toolCalls: 10 });
  });

  describe("a tool call that comes as text", () => {
    const dsml = (name: string) => `<｜DSML｜tool_calls>\n<｜DSML｜invoke name="${name}">\n<｜DSML｜parameter name="a" string="true">1</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>`;
    const plain = '<invoke name="Echo">\n<parameter name="a">1</parameter>\n</invoke>';

    test("is not run, only pointed out", async () => {
      for (const markup of [dsml("Echo"), plain, `<function_calls>\n${plain}\n</function_calls>`, `<minimax:tool_call>\n${plain}\n</minimax:tool_call>`]) {
        const r = run([`Let me look.\n\n${markup}`, { tools: [{ name: "Echo", input: { a: 1 } }] }, "Done."]);
        expect(await r.done).toMatchObject({ reason: "done", text: "Done.", toolCalls: 1, turns: 3 });
        expect(lastSaid(r.model.requests[1]!.messages)).toContain("a call of Echo as text, so nothing was run");
        r.whole();
      }
    });

    test("twice in a row, then the turn ends as an error", async () => {
      const r = run([dsml("Echo"), dsml("Echo"), dsml("Echo")]);
      expect(await r.done).toMatchObject({ reason: "error", error: "The model wrote its call of Echo as text 3 times instead of making it, so it was not run.", toolCalls: 0 });
    });

    test("is an answer like any other when it is only shown, or names no tool of ours", async () => {
      for (const text of [`So it looks:\n\n\`\`\`xml\n${plain}\n\`\`\``, `So it looks:\n\n\`\`\`xml\n${plain}`, `So: \`${plain}\``, `${plain}\n\nThat is how a call looks.`, dsml("Other")]) {
        const r = run([text]);
        expect(await r.done).toMatchObject({ reason: "done", text, turns: 1 });
      }
    });
  });

  test("maxTurns ends it with what was said so far", async () => {
    const r = run([{ text: "Working.", tools: [{ name: "Echo", input: { a: 1 } }] }, { text: "More.", tools: [{ name: "Echo", input: { a: 2 } }] }], { maxTurns: 2 });
    expect(await r.done).toMatchObject({ reason: "max_turns", text: "More.", turns: 2 });
    r.whole();
  });

  test("what comes in while it works is read before the next model call, in order", async () => {
    const queue: Incoming[] = [];
    const t = tool("Work", {
      async run() {
        queue.push({ kind: "person", content: [{ type: "text", text: "also this" }] }, { kind: "job", content: [{ type: "text", text: "job is done" }] });
        return { content: "worked" };
      },
    });
    const r = run([{ tools: [{ name: "Work", input: {} }] }, "ok"], { incoming: () => queue.splice(0) }, [t]);
    await r.done;
    expect(r.model.requests[1]!.messages.at(-1)!.content.map((b) => (b.type === "text" ? b.text : b.type))).toEqual(["tool_result", "also this", "job is done"]);
    expect(r.session.entries().flatMap((e) => (e.type === "message" ? [[!!e.steer, !!e.meta]] : [])).slice(-3)).toEqual([[true, false], [false, true], [false, false]]);
  });

  test("open steps are asked about once, a Stop hook's objection once", async () => {
    let hooked = 0;
    const r = run(["One.", "Two.", "Three."], { unfinished: () => "steps are open", hooks: { stop: async () => (hooked++, { block: "run the tests" }) } });
    expect(await r.done).toMatchObject({ reason: "done", text: "Three." });
    expect(hooked).toBe(3);
    expect(lastSaid(r.model.requests[1]!.messages)).toContain("run the tests");
    expect(lastSaid(r.model.requests[2]!.messages)).toBe("<system-reminder>\nsteps are open\n</system-reminder>");
  });
});

describe("permission and hooks", () => {
  const asks: LoopOptions["permissions"] = { decide: (_t, i, a: Access) => ((i as { bad?: boolean }).bad ? { decision: "deny", reason: "not here" } : a.kind === "none" ? { decision: "ask", reason: "it writes" } : { decision: "allow" }) };

  test("a refusal goes back to the model, a card's answer may change the input", async () => {
    const r = run([{ tools: [{ name: "Echo", input: { bad: true } }, { name: "Echo", input: { a: 1 } }, { name: "Echo", input: { a: 2 } }] }, "ok"], {
      permissions: asks,
      ask: async ({ input, reason }) => (expect(reason).toBe("it writes"), (input as { a: number }).a === 1 ? { behavior: "allow", updatedInput: { a: 9 } } : { behavior: "deny", message: "The person said no." }),
    });
    await r.done;
    // They end in any order; the model reads them in the order of its calls.
    expect(r.model.requests[1]!.messages.at(-1)!.content.map((b) => (b.type === "tool_result" ? b.content : b))).toEqual(["not here", 'echo {"a":9}', "The person said no."]);
  });

  test("with nobody to ask the call is refused with why", async () => {
    const r = run([{ tools: [{ name: "Echo", input: {} }] }, "ok"], { permissions: asks });
    await r.done;
    expect(results(r.events)[0]!.block).toMatchObject({ is_error: true, content: expect.stringContaining("nobody can be asked in this run (it writes)") });
  });

  test("a tool can ask which files the rules hide", async () => {
    const seen: unknown[] = [];
    const look: Tool = { ...echo, name: "Look", run: async (_, ctx) => (seen.push(ctx.hides?.("/a/key"), ctx.hides?.("/a/b")), { content: "ok" }) };
    await run([{ tools: [{ name: "Look", input: {} }] }, "ok"], { permissions: { decide: () => ({ decision: "allow" }), hides: (path) => path === "/a/key" } }, [look]).done;
    expect(seen).toEqual([true, false]);
  });

  test("a hook may refuse a call, change its input, and speak behind the result", async () => {
    const r = run([{ tools: [{ name: "Echo", input: { a: 1 } }, { name: "Echo", input: { a: 2 } }] }, "ok"], {
      hooks: {
        before: async (_t, i) => ((i as { a: number }).a === 1 ? { block: "never 1" } : { input: { a: 3 } }),
        after: async () => ({ context: "formatted" }),
      },
    });
    await r.done;
    expect(results(r.events).map((e) => e.block.content)).toEqual(["Refused by a hook of this project: never 1", 'echo {"a":3}\n\n<system-reminder>\nformatted\n</system-reminder>']);
  });
});

describe("errors and stops", () => {
  test("a stop while the model speaks keeps what was said and ends at once", async () => {
    const r = run([{ text: "Half of it", hang: true }]);
    await r.model.asked(1);
    await Bun.sleep(5);
    const from = Date.now();
    r.stop.abort();
    expect(await r.done).toMatchObject({ reason: "aborted", text: "Half of it" });
    expect(Date.now() - from).toBeLessThan(200);
    expect(lastSaid(r.session.context())).toBe(INTERRUPTED);
    r.whole();
  });

  test("a stop while a tool runs that does not listen ends within a second, every call answered", async () => {
    const deaf = tool("Deaf", { run: () => new Promise(() => {}) });
    const r = run([{ tools: [{ name: "Deaf", input: {} }, { name: "Echo", input: {} }] }], {}, [deaf, echo]);
    await r.model.asked(1);
    await Bun.sleep(5);
    const from = Date.now();
    r.stop.abort();
    expect((await r.done).reason).toBe("aborted");
    expect(Date.now() - from).toBeLessThan(900);
    expect(results(r.events).map((e) => e.block.content)).toEqual([expect.stringContaining("before it finished"), expect.stringContaining("Not run")]);
    r.whole();
  });

  test("a line that breaks in the middle of an answer: nothing of it is kept and it is asked again", async () => {
    const r = run([{ text: "Half", error: new ModelError("network", "reset") }, "Whole."]);
    expect(await r.done).toMatchObject({ reason: "done", text: "Whole.", turns: 1 });
    expect(r.events.filter((e) => e.type === "again")).toMatchObject([{ attempt: 1, error: "reset" }]);
    expect(r.session.entries()).toHaveLength(2);
  });

  test("a model service that gives up in the middle of an answer is asked again, after a longer pause", async () => {
    const real = globalThis.setTimeout;
    // The pauses are looked at, not waited for.
    globalThis.setTimeout = ((f: () => void) => real(f, 0)) as unknown as typeof setTimeout;
    try {
      for (const kind of ["overloaded", "rate"] as const) {
        const busy = () => ({ text: "Half", error: new ModelError(kind, "Too busy") });
        const r = run([busy(), busy(), "Whole."]);
        expect(await r.done).toMatchObject({ reason: "done", text: "Whole.", turns: 1 });
        expect(r.events.filter((e) => e.type === "again")).toEqual([{ type: "again", attempt: 1, delayMs: 2500, error: "Too busy" }, { type: "again", attempt: 2, delayMs: 5000, error: "Too busy" }]);
        const always = run([busy(), busy(), busy(), busy()]);
        expect(await always.done).toMatchObject({ reason: "error", errorKind: kind });
        // Before its first word the client has used up its own tries.
        const early = run([{ error: new ModelError(kind, "Too busy") }]);
        expect(await early.done).toMatchObject({ reason: "error", errorKind: kind });
      }
    } finally {
      globalThis.setTimeout = real;
    }
    const auth = run([{ text: "Half", error: new ModelError("auth", "The key is not valid.") }]);
    expect((await auth.done).reason).toBe("error");
  });

  test("an answer the model refuses as too long is compacted and asked again, once", async () => {
    let compacted = 0;
    const compaction = { messages: () => [], due: () => false, run: async () => ({ preTokens: ++compacted * 100 }) };
    const over = () => ({ error: new ModelError("overflow", "too long") });
    const r = run([over(), "ok"], { compaction });
    expect((await r.done).reason).toBe("done");
    expect(r.events.filter((e) => e.type.startsWith("compact"))).toEqual([{ type: "compacting" }, { type: "compacted", trigger: "auto", preTokens: 100 }]);
    const twice = run([over(), over()], { compaction });
    expect(await twice.done).toMatchObject({ reason: "error", errorKind: "overflow", error: "too long" });
  });

  test("a compaction that fails before the limit does not end the turn, and is not tried at every step", async () => {
    let tried = 0;
    const compaction = { messages: () => [], due: () => true, run: () => (tried++, Promise.reject(new Error("no summary"))) };
    const r = run([{ tools: [{ name: "Echo", input: {} }] }, "ok"], { compaction });
    expect((await r.done).reason).toBe("done");
    expect(tried).toBe(1);
    expect(r.events.find((e) => e.type === "compact_failed")).toEqual({ type: "compact_failed", error: "no summary" });
  });

  test("any other error of the model ends the turn with its words", async () => {
    const r = run([{ error: new ModelError("auth", "The key is not valid.", 401) }]);
    expect(await r.done).toMatchObject({ reason: "error", errorKind: "auth", error: "The key is not valid.", turns: 0 });
  });
});
