import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactAt, compactSession, contextTokens, needsCompact, trimOldResults } from "./compact.ts";
import { Fit } from "./fit.ts";
import { reminder } from "./loop.ts";
import { estimateTokens } from "./model.ts";
import { cutMiddle } from "./output.ts";
import { createSessionStore } from "./session.ts";
import { expandSkill, loadSkills, skillTool } from "./skills.ts";
import { testContext } from "./testing-context.ts";
import { lastWords, type Script, scriptedModel } from "./testing-model.ts";
import { type Block, type Message, ModelError, type Session, type TokenUsage } from "./types.ts";

const root = mkdtempSync(join(tmpdir(), "harness-compact-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const store = createSessionStore(root);

const user = (...content: (string | Block)[]): Message => ({ role: "user", content: content.map((c) => (typeof c === "string" ? { type: "text", text: c } : c)) });
const assistant = (...content: (string | Block)[]): Message => ({ ...user(...content), role: "assistant" });
const call = (id: string, name = "Read", input: unknown = { file_path: `/${id}` }): Block => ({ type: "tool_use", id, name, input });
const result = (id: string, content = `of ${id}`, is_error?: boolean): Block => ({ type: "tool_result", tool_use_id: id, content, ...(is_error ? { is_error } : {}) });
const say = (s: Session, message: Message, more: { usage?: TokenUsage; meta?: boolean } = {}) => s.append({ type: "message", message, ...more });
const session = (...messages: Message[]) => {
  const s = store.create({ cwd: root });
  for (const m of messages) say(s, m);
  return s;
};
const env = (window: number) => ({ SPACE_HARNESS_CONTEXT: String(window) });
const compact = (s: Session, steps: Script[], more: Partial<Parameters<typeof compactSession>[1]> = {}) => {
  const client = scriptedModel(steps);
  return { client, done: compactSession(s, { client, model: "m", trigger: "auto", todos: [], signal: new AbortController().signal, ...more }) };
};
/** Every call answered in the next message, roles by turns. */
const valid = (messages: Message[]) => {
  expect(messages[0]?.role).toBe("user");
  messages.forEach((m, i) => {
    if (i) expect(m.role).not.toBe(messages[i - 1]!.role);
    const asked = i ? messages[i - 1]!.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])) : [];
    expect(m.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : []))).toEqual(asked);
  });
};
const text = (m: Message | undefined) => (m?.content ?? []).map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");

test("the size is what the vendor counted, and an estimate of what came after", () => {
  const s = session(user("x".repeat(3300)));
  expect(contextTokens(s, ["y".repeat(3300)])).toBeGreaterThan(2000);
  say(s, assistant("ok"), { usage: { input_tokens: 50, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0, output_tokens: 10 } });
  expect(contextTokens(s, ["y".repeat(3300)])).toBe(5060);
  say(s, user("z".repeat(3300)));
  expect(contextTokens(s)).toBeGreaterThan(6050);
  say(s, assistant("ok"), { usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } });
  expect(contextTokens(s)).toBeGreaterThan(6050);
  s.append({ type: "compact", summary: "short", trigger: "auto", preTokens: 1, kept: [] });
  expect(contextTokens(s)).toBeLessThan(500);
});

test("it is due near the limit, not when only the system prompt is big", () => {
  expect(compactAt("deepseek-flash")).toBe(967_000);
  expect(compactAt("m", env(20_000))).toBe(15_000);
  const s = session(user("a".repeat(33_000)));
  expect(needsCompact(s, { model: "m", env: env(20_000) })).toBe(false);
  say(s, assistant("b".repeat(20_000)));
  expect(needsCompact(s, { model: "m", env: env(20_000) })).toBe(true);
  expect(needsCompact(s, { model: "m" })).toBe(false);
  expect(needsCompact(session(user("hi")), { model: "m", env: env(20_000), system: ["s".repeat(80_000)] })).toBe(false);
});

test("the summary replaces the earlier part, the latest messages stay whole, and what the harness knows is added word for word", async () => {
  const s = session(
    user("Build the parser. The port is 48731."),
    assistant(call("w", "Write", { file_path: "/p/parser.ts" }), call("e", "Edit", { file_path: "/p/broken.ts" })),
    user(result("w"), result("e", "no such file", true)),
    assistant("x".repeat(9000)),
    user("Use tabs, please."),
    assistant(call("r")),
    user(result("r")),
  );
  say(s, user("<system-reminder>steps</system-reminder>"), { meta: true });
  const whole = s.context();
  const { client, done } = compact(s, ["The parser is half done."], { system: ["sys"], tools: [{ name: "Read", description: "", input_schema: { type: "object", properties: {} } }], focus: "the port", todos: [{ content: "Write tests", activeForm: "Writing tests", status: "in_progress" }] });
  const { summary, kept, preTokens, postTokens } = await done;
  expect(summary).toStartWith("The parser is half done.");
  expect(summary).toContain("- Build the parser. The port is 48731.");
  expect(summary).toContain("- /p/parser.ts");
  expect(summary).not.toContain("broken.ts");
  expect(summary).toContain("- [in_progress] Write tests");
  expect(summary).not.toContain("system-reminder");
  expect(postTokens).toBeLessThan(preTokens);
  expect(kept).toBe(4);
  // Kept whole, so it is not said twice.
  expect(summary).not.toContain("Use tabs");
  const context = store.open(root, s.head.id)!.context();
  valid(context);
  expect(text(context[0])).toContain("Use tabs, please.");
  expect(context.slice(1).map((m) => m.content[0]!.type)).toEqual(["tool_use", "tool_result"]);
  // The conversation itself with one more question: the vendor's cache matches.
  const [asked] = client.requests;
  expect(asked!.system).toEqual(["sys"]);
  expect(asked!.tools.length).toBe(1);
  expect(asked!.messages.slice(0, -1)).toEqual(whole.slice(0, -1));
  expect(lastWords(asked!.messages)).toContain("keep this above all: the port");
  valid(asked!.messages);
});

test("a call is never cut from its results, also when they came one by one with words between", async () => {
  for (const size of [1, 200, 900, 1600, 2300, 3000, 5000]) {
    const s = session(user("go ".repeat(300)));
    for (let i = 0; i < 8; i++) {
      say(s, assistant(call(`a${i}`), call(`b${i}`)));
      say(s, user(result(`a${i}`, "r".repeat(size))));
      say(s, user("also this"));
      say(s, user(result(`b${i}`, "r".repeat(size))));
    }
    await compact(s, [{ text: "S", when: () => true, times: Number.POSITIVE_INFINITY }], { env: env(30_000) }).done;
    valid(s.context());
  }
});

test("one message bigger than what may be kept goes into the summary", async () => {
  const s = session(user("go"), assistant(call("a")), user(result("a", "r".repeat(200_000))));
  expect((await compact(s, ["S"]).done).kept).toBe(0);
  expect(s.context().length).toBe(1);
});

test("a long message the model has not answered yet stays whole, one that would fill the window is cut", async () => {
  for (const [length, whole] of [[50_000, true], [400_000, false]] as const) {
    const s = session(user("hello"), assistant(call("a")), user(result("a", "r".repeat(150_000))), assistant("w ".repeat(50_000)));
    const wish = `first item ${"x ".repeat(length / 2)}last item`;
    say(s, user(wish));
    say(s, user("<system-reminder>steps</system-reminder>"), { meta: true });
    await compact(s, [{ text: "S", when: () => true, times: Number.POSITIVE_INFINITY }], { env: env(128_000) }).done;
    expect(text(s.context()[0]).includes(wish)).toBe(whole);
    expect(text(s.context()[0])).toContain("first item");
    expect(needsCompact(s, { model: "m", env: env(128_000) })).toBe(false);
    valid(s.context());
  }
});

test("when the request itself is too long, it is written out and asked in smaller parts until they fit", async () => {
  const s = session(user("The code word is BLUEFIN."), assistant(call("a")), user(result("a", `start${"r".repeat(200_000)}end`)), assistant("seen"), user("go on"));
  const limit = 20_000;
  const { client, done } = compact(s, [
    {
      when: (r) => estimateTokens(r.messages, r.system, r.tools) > limit,
      times: Number.POSITIVE_INFINITY,
      error: new ModelError("overflow", "prompt is too long"),
    },
    ...Array.from({ length: 12 }, (_, i) => `H${i}`),
  ]);
  const { summary } = await done;
  expect(summary).toMatch(/^H\d+\n/);
  const read = client.requests.filter((r) => estimateTokens(r.messages, r.system, r.tools) <= limit).map((r) => lastWords(r.messages));
  expect(read.length).toBe(Number(/\d+/.exec(summary)![0]) + 1);
  expect(read[0]).toContain("BLUEFIN");
  expect(read[1]).toContain("<handover_so_far>\nH0\n");
  expect(read.at(-1)).toContain("go on");
  expect(client.requests.at(-1)!.tools).toEqual([]);
  valid(s.context());
});

test("a fact in the middle of any long result, or only in the agent's thinking, reaches the model", async () => {
  // Measured with deepseek-flash (eval task compact-overflow): results cut in the middle sent the agent back to every file.
  const file = (i: number) => `${"before ".repeat(1800)}\ncode-${i}-needle\n${"after ".repeat(1800)}`;
  const s = session(user("Collect the codes."), ...[1, 2, 3, 4, 5, 6].flatMap((i) => [assistant({ type: "thinking", thinking: `Station ${i} noted.`, signature: "s" }, call(`c${i}`)), user(result(`c${i}`, file(i)))]), assistant("all read"), user("and?"));
  const { client, done } = compact(s, ["ONE", "TWO", "THREE", "FOUR", "FIVE"], { env: env(40_000) });
  await done;
  const seen = client.requests.map((r) => lastWords(r.messages)).join("\n");
  for (const i of [1, 2, 3, 4, 5, 6]) {
    expect(seen).toContain(`code-${i}-needle`);
    expect(seen).toContain(`Station ${i} noted.`);
  }
  for (const r of client.requests) expect(estimateTokens(r.messages, r.system) + r.maxTokens).toBeLessThan(40_000);
});

test("a conversation known to be over the limit is not sent as it is, and far over it long results are cut, never what was said", async () => {
  const s = session(user("go"), ...Array.from({ length: 40 }, (_, i) => [assistant(`word ${i} said`, call(`c${i}`)), user(result(`c${i}`, `line ${i} `.repeat(1500)))]).flat(), assistant("done"), user("next?"));
  const { client, done } = compact(s, Array.from({ length: 9 }, () => "S"), { env: env(30_000) });
  await done;
  expect(client.requests.length).toBeWithin(2, 8);
  for (const r of client.requests) expect(estimateTokens(r.messages, r.system) + r.maxTokens).toBeLessThan(30_000);
  const seen = client.requests.map((r) => lastWords(r.messages)).join("\n");
  expect(seen).toContain("characters left out");
  for (let i = 0; i < 40; i++) expect(seen).toContain(`word ${i} said`);
  valid(s.context());
});

test("a model that can read none of it still leaves a conversation that goes on", async () => {
  const s = session(user("Fix /a/b.ts"), assistant(call("w", "Write", { file_path: "/a/b.ts" })), user(result("w")), assistant("ok"), user("and now?"));
  const { summary } = await compact(s, [{ times: Number.POSITIVE_INFINITY, when: () => true, error: new ModelError("overflow", "too long") }]).done;
  expect(summary).toContain("No summary could be made");
  expect(summary).toContain("- Fix /a/b.ts");
  expect(summary).toContain("/a/b.ts");
  valid(s.context());
});

test("a model that calls a tool instead of writing is asked again without tools", async () => {
  const s = session(user("go"), assistant("a"), user("b"));
  const { client, done } = compact(s, [{ text: "Let me look.", tools: [{ name: "Read", input: {} }] }, "S"]);
  expect((await done).summary).toStartWith("S");
  expect(client.requests[1]!.tools).toEqual([]);
});

test("a failure or a stop leaves the conversation as it was", async () => {
  const s = session(user("go"), assistant("a"), user("b"));
  const before = s.entries();
  await expect(compact(s, [{ error: new ModelError("auth", "invalid key") }]).done).rejects.toThrow("invalid key");
  const stop = new AbortController();
  const { client, done } = compact(s, [{ hang: true }], { signal: stop.signal });
  await client.asked(1);
  stop.abort();
  expect(await done.catch((e: ModelError) => e.kind)).toBe("aborted");
  expect(s.entries()).toEqual(before);
  await expect(compact(session(user("only this")), []).done).rejects.toThrow("nothing to compact");
});

test("a summary the model refuses, for another reason than its length, is a failure and takes nothing away", async () => {
  const always = { when: () => true, times: Number.POSITIVE_INFINITY };
  const cases: [Script, string][] = [
    [{ ...always, error: new ModelError("bad_request", "model: typo (HTTP 404)") }, "model: typo (HTTP 404)"],
    [{ ...always, text: "" }, "no summary"],
    [{ ...always, text: "I can't help with that.", stopReason: "refusal" }, "declined"],
  ];
  for (const [step, why] of cases) {
    const s = session(user("go"), assistant("a"), user("b"));
    const before = s.entries();
    const { client, done } = compact(s, [step]);
    await expect(done).rejects.toThrow(why);
    expect(s.entries()).toEqual(before);
    // As it is, written out, and once more in a smaller part.
    expect(client.requests.length).toBe(3);
  }
  // Too long, said in words nobody knows: a smaller part is read.
  const s = session(user("go"), assistant("a".repeat(100_000)), user("b"));
  const { done } = compact(s, [{ when: (r) => estimateTokens(r.messages) > 20_000, times: Number.POSITIVE_INFINITY, error: new ModelError("bad_request", "E1234") }, { ...always, text: "S" }], { env: env(60_000) });
  expect((await done).summary).toStartWith("S");
});

test("a summary cut at the output limit is asked for again, shorter; one that is cut every time says so", async () => {
  const half = { text: "## Goal\nBuild it.\n## Decisions\nUse the st", stopReason: "max_tokens" as const };
  const s = session(user("go"), assistant("a"), user("b"));
  const { client, done } = compact(s, [half, "WHOLE"], { effort: "high" });
  expect((await done).summary).toStartWith("WHOLE");
  expect(client.requests.map((r) => r.effort)).toEqual(["high", "low"]);
  expect(lastWords(client.requests[1]!.messages)).toContain("cut off");
  const again = compact(session(user("go"), assistant("a"), user("b")), [half, half, half]);
  expect((await again.done).summary).toStartWith(`${half.text}\n\n(This handover was cut off here`);
  // Nothing but thinking, every time.
  await expect(compact(session(user("go"), assistant("a"), user("b")), Array.from({ length: 3 }, () => ({ thinking: "hm", stopReason: "max_tokens" as const }))).done).rejects.toThrow("output limit");
});

test("thinking and tags around a summary go, the same words within it stay", async () => {
  const of = async (said: string) => (await compact(session(user("go"), assistant("a"), user("b")), [said]).done).summary.split("\n\n## What the person")[0];
  expect(await of("<think>which port?</think>\n<summary>\n## Goal\nPort 1.\n</summary>")).toBe("## Goal\nPort 1.");
  const words = "## Goal\nStrip `<think>` from answers.\n## Facts\nPort 48731, and a `</summary>` tag.\n## Checked\nA text with `</think>` passes.";
  expect(await of(words)).toBe(words);
});

test("what is said while the summary is written is kept", async () => {
  const s = session(user("go"), assistant("a"), user("b"), assistant("c"));
  await compact(s, [
    () => {
      say(s, user("and mind the gap"));
      return "S";
    },
  ]).done;
  expect(text(s.context().at(-1))).toEndWith("and mind the gap");
  valid(s.context());
});

test("a second compaction builds on the first and still has the person's first words", async () => {
  const s = session(user("Name it Kestrel."), assistant("x".repeat(3000)), user("b"), assistant("c"));
  await compact(s, ["FIRST"]).done;
  say(s, user("more"));
  say(s, assistant("y".repeat(3000)));
  const { client, done } = compact(s, [{ error: new ModelError("overflow", "too long") }, "SECOND"]);
  const { summary } = await done;
  expect(text(client.requests[0]!.messages[0])).toContain("FIRST");
  expect(lastWords(client.requests[1]!.messages)).toContain("FIRST");
  expect(summary).toStartWith("SECOND");
  expect(summary).toContain("- Name it Kestrel.");
  expect(text(s.context()[0])).not.toContain("FIRST");
});

test("old long results give way to a note at three quarters of the way, and stay away", () => {
  const long = "r".repeat(6600);
  const messages = [user("go"), assistant(call("old"), call("short"), call("skill", "Skill")), user(result("old", `head ${long}${long}`), result("short"), result("skill", long)), assistant(call("swarm", "Swarm"), call("sent", "SendMessage")), user(result("swarm", long.repeat(2)), result("sent", long)), assistant(call("mid")), user(result("mid", long.repeat(3))), assistant(call("new")), user(result("new", long))];
  const trimmed = new Set<string>();
  const at = { trimmed, model: "m", env: env(40_000) };
  expect(trimOldResults(messages, { ...at, tokens: 10_000 })).toBe(messages);
  const less = trimOldResults(messages, { ...at, tokens: 25_000 });
  expect([...trimmed]).toEqual(["old"]);
  valid(less);
  const note = less[2]!.content[0]!;
  expect(note.type === "tool_result" && note.content).toStartWith("[This old Read result (13,205 characters) was removed to save room. Call Read again if you need it. It began with: head rrr");
  expect(less[2]!.content.slice(1)).toEqual(messages[2]!.content.slice(1));
  // The same again although there is room now: the cache goes on matching.
  expect(trimOldResults(messages, { ...at, tokens: 5_000 })).toEqual(less);
});

test("what was trimmed is trimmed for a side question and after a resume too", () => {
  const s = session(user("go"), ...Array.from({ length: 6 }, (_, i) => [assistant(call(`c${i}`)), user(result(`c${i}`, `${i} `.repeat(9900)))]).flat());
  const fit = (of: Session) => new Fit(of, { client: scriptedModel(), env: env(40_000), model: () => "m", effort: () => undefined, todos: () => [] });
  const sent = fit(s).messages([], []);
  expect(sent).not.toEqual(s.context());
  // The vendor counted the trimmed conversation, so nothing says how long the whole one is.
  say(s, assistant("done"), { usage: { input_tokens: estimateTokens(sent), cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 } });
  for (const copy of [store.open(root, s.head.id)!, store.fork(s, { keep: false }), store.fork(s)]) {
    say(copy, user("and?"));
    const again = fit(copy);
    expect(again.due([], [])).toBe(false);
    expect(again.messages([], []).slice(0, sent.length)).toEqual(sent);
  }
});

test("what another process trimmed is trimmed here too, once it was read again", () => {
  const s = session(user("go"), assistant("ok"));
  const fit = (of: Session) => new Fit(of, { client: scriptedModel(), env: env(40_000), model: () => "m", effort: () => undefined, todos: () => [] });
  const here = fit(s);
  here.messages([], []);
  const other = store.open(root, s.head.id)!;
  say(other, user("read"));
  for (let i = 0; i < 6; i++) (say(other, assistant(call(`c${i}`))), say(other, user(result(`c${i}`, `${i} `.repeat(9900)))));
  const sent = fit(other).messages([], []);
  expect(sent).not.toEqual(other.context());
  // The vendor counted what was sent, so nothing here says how long the whole is.
  say(other, assistant("done"), { usage: { input_tokens: estimateTokens(sent), cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 } });
  s.reread!();
  say(s, user("and?"));
  expect(here.messages([], []).slice(0, sent.length)).toEqual(sent);
  // It says nothing twice.
  expect(s.entries().filter((e) => e.type === "trimmed").length).toBe(1);
});

test("old results are trimmed when it pays, not one at every step", () => {
  const s = session(user("go"));
  const fit = new Fit(s, { client: scriptedModel(), env: env(200_000), model: () => "m", effort: () => undefined, todos: () => [] });
  let before = "";
  let changes = 0;
  let steps = 0;
  for (; !fit.due([], []); steps++) {
    const messages = fit.messages([], []);
    const now = JSON.stringify(messages);
    if (!now.startsWith(before.slice(0, -1))) changes++;
    before = now;
    // What it writes itself cannot be trimmed, so the size stays high.
    say(s, assistant(call(`w${steps}`, "Write", { file_path: `/f${steps}`, content: "code ".repeat(1500) }), call(`r${steps}`)), { usage: { input_tokens: estimateTokens(messages), output_tokens: 2300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    say(s, user(result(`w${steps}`), result(`r${steps}`, "line ".repeat(2000))));
  }
  expect(steps).toBeGreaterThan(40);
  expect(changes).toBeWithin(1, 5);
});

test("the note for a trimmed result keeps the way to its text, and sends nobody to do a thing twice", () => {
  const saved = cutMiddle("row\n".repeat(9000), 20_000, "/h/outputs/s/a b.txt");
  const names: [string, string][] = [["Bash", saved], ["mcp__git__create_issue", "y".repeat(20_000)], ["Grep", "z".repeat(20_000)]];
  const messages = [user("go"), ...names.flatMap(([name, content], i) => [assistant(call(`c${i}`, name)), user(result(`c${i}`, content))]), assistant("x".repeat(80_000)), user("next")];
  const sent = trimOldResults(messages, { tokens: 90_000, trimmed: new Set(), model: "m", env: env(128_000) });
  const [bash, issue, grep] = [2, 4, 6].map((i) => lastWords(sent.slice(0, i + 1)));
  expect(bash).toContain("The whole output is in /h/outputs/s/a b.txt: Grep it, or Read it");
  for (const note of [bash, issue]) {
    expect(note).toContain("only if it changes nothing");
    expect(note).not.toContain("again if you need it");
  }
  expect(grep).toContain("Call Grep again if you need it.");
});

test("a skill whose text went with the earlier part is named, to be loaded again", async () => {
  const dir = join(root, "skills", "release");
  await Bun.write(join(dir, "SKILL.md"), "---\nname: release\ndescription: Publishes.\n---\nNEVER publish without the dry run.\n");
  const skills = await loadSkills({ cwd: root, home: root });
  const loaded = async (name: string) => String((await skillTool(() => skills.map((s) => ({ ...s, name }))).run({ skill: name }, testContext())).content);
  const s = session(user("/release 3"));
  say(s, user(reminder((await expandSkill(skills, "/release 3"))!.text)), { meta: true });
  for (const [id, content] of [["notes", await loaded("notes")], ["none", "There is no skill"]] as const) {
    say(s, assistant(call(id, "Skill", { skill: id })));
    say(s, user(result(id, content, id === "none")));
  }
  // Quoted by something else, it is no skill in use.
  say(s, assistant(call("r")));
  say(s, user(result("r", await loaded("quoted"))));
  say(s, assistant("x".repeat(30_000)));
  say(s, assistant(call("late", "Skill", { skill: "late" })));
  say(s, user(result("late", await loaded("late"))));
  const { summary } = await compact(s, ["Half done."]).done;
  const named = summary.split("## Skills")[1]!;
  expect(named).toContain(`- release (${dir})\n- notes (${dir})`);
  expect(named).toContain("load it again with Skill");
  expect(JSON.stringify(s.context())).toContain("late");
  for (const name of ["late", "quoted", "none"]) expect(named).not.toContain(name);
  expect((await compact(session(user("go"), assistant("a"), user("b")), ["S"]).done).summary).not.toContain("## Skills");
});
