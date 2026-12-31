import { afterAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionStore, directoryName, NO_RESULT, repair } from "./session.ts";
import type { Block, Message, Session } from "./types.ts";

const root = mkdtempSync(join(tmpdir(), "harness-session-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let homes = 0;
const fresh = () => {
  const home = join(root, `home${homes++}`);
  return { home, store: createSessionStore(home) };
};
const cwd = join(root, "work");
mkdirSync(cwd);

const user = (...content: (string | Block)[]): Message => ({ role: "user", content: content.map((c) => (typeof c === "string" ? { type: "text", text: c } : c)) });
const assistant = (...content: (string | Block)[]): Message => ({ ...user(...content), role: "assistant" });
const call = (id: string, name = "Read"): Block => ({ type: "tool_use", id, name, input: { a: 1 } });
const result = (id: string, content = `of ${id}`): Block => ({ type: "tool_result", tool_use_id: id, content });
const say = (s: Session, message: Message) => s.append({ type: "message", message });
const words = (messages: Message[]) => messages.map((m) => `${m.role}: ${m.content.map((b) => (b.type === "text" ? b.text : b.type === "tool_use" ? `call ${b.id}` : b.type === "tool_result" ? `result ${b.tool_use_id}` : b.type)).join(" | ")}`);
const fileOf = (home: string, id: string) => join(home, "sessions", directoryName(cwd), `${id}.jsonl`);

test("a folder name is one directory's own, also when only its Chinese part differs, and the same by every way there", () => {
  expect(directoryName("/x/项目")).not.toBe(directoryName("/x/工具"));
  expect(directoryName("/x/my app")).toMatch(/^([A-Z]-)?x-my-app-[0-9a-f]{10}$/);
  expect(directoryName("/")).toMatch(/^([A-Z]-)?[0-9a-f]{10}$/);
  expect(directoryName(`/${"long/".repeat(80)}`).length).toBeLessThan(60);
  symlinkSync(cwd, join(root, "link"), "dir");
  expect(directoryName(join(root, "link"))).toBe(directoryName(cwd));
});

test("a conversation is stored as it goes on and opened again, thinking and pictures included", () => {
  const { home, store } = fresh();
  const s = store.create({ cwd, name: "bot" });
  expect(existsSync(home)).toBe(false);
  const picture: Block = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
  say(s, user("look", picture));
  s.append({ type: "message", message: assistant({ type: "thinking", thinking: "", signature: "sig" }, call("a")), model: "m", usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 } });
  s.append({ type: "message", message: user({ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "x" }, picture], is_error: true }), meta: true });
  s.append({ type: "message", message: user("and this"), steer: true });
  s.append({ type: "todos", todos: [{ content: "Do", activeForm: "Doing", status: "in_progress" }] });
  const again = store.open(join(root, "link"), s.head.id)!;
  expect(again.head).toEqual(s.head);
  expect(again.entries()).toEqual(s.entries());
  expect(again.context()).toEqual(s.context());
  if (process.platform !== "win32") expect(statSync(fileOf(home, s.head.id)).mode & 0o077).toBe(0);
});

test("opening writes nothing and knows only what is there", () => {
  const { home, store } = fresh();
  expect(store.open(cwd, "nobody")).toBeNull();
  expect(store.open(cwd, "../../etc/passwd")).toBeNull();
  expect(store.latest(cwd)).toBeNull();
  expect(existsSync(home)).toBe(false);
  expect(() => store.create({ cwd, id: "../x" })).toThrow("cannot be a session id");
  say(store.create({ cwd, id: "mine" }), user("hi"));
  expect(() => store.create({ cwd, id: "mine" })).toThrow("resume it");
});

test("a line cut off by a crash is lost alone, and the conversation goes on after it", () => {
  const { home, store } = fresh();
  const s = store.create({ cwd, id: "s" });
  say(s, user("one"));
  say(s, assistant("two"));
  say(s, user("three"));
  const file = fileOf(home, "s");
  truncateSync(file, statSync(file).size - 20);
  const before = readFileSync(file, "utf8");
  const again = store.open(cwd, "s")!;
  expect(words(again.context())).toEqual(["user: one", "assistant: two"]);
  expect(readFileSync(file, "utf8")).toBe(before);
  say(again, user("three again"));
  expect(words(store.open(cwd, "s")!.context())).toEqual(["user: one", "assistant: two", "user: three again"]);
});

test("damaged lines in the middle, a missing head and unknown entries do not lose the rest", () => {
  const { home, store } = fresh();
  const s = store.create({ cwd, id: "s" });
  for (const m of [user("one"), assistant("two"), user("three"), assistant("four")]) say(s, m);
  const file = fileOf(home, "s");
  const lines = readFileSync(file, "utf8").split("\n");
  lines[0] = lines[0]!.slice(3);
  lines[2] = "\u0000\u0000{";
  lines.splice(4, 0, '{"type":"newer","uuid":"x","parent":null,"at":"2026-12-30T00:00:00Z"}', "[1]", "");
  writeFileSync(file, lines.join("\n"));
  const again = store.open(cwd, "s")!;
  expect(again.head.id).toBe("s");
  expect(words(again.context())).toEqual(["user: one | three", "assistant: four"]);
  writeFileSync(file, "not a session");
  expect(store.open(cwd, "s")).toBeNull();
});

test("two processes that write to one session make two branches and no broken line", async () => {
  const { home, store } = fresh();
  say(store.create({ cwd, id: "s" }), user("start"));
  const script = join(root, "writer.ts");
  writeFileSync(
    script,
    `import { createSessionStore } from ${JSON.stringify(join(import.meta.dir, "session.ts"))};
const [home, cwd, who] = process.argv.slice(2);
const s = createSessionStore(home).open(cwd, "s");
// Both have read the session before either writes: one that opens it later goes on after the other's lines.
console.log("open");
await Bun.stdin.text();
for (let i = 0; i < 60; i++) s.append({ type: "message", message: { role: i % 2 ? "user" : "assistant", content: [{ type: "text", text: who + i + "x".repeat(20000) }] } });`,
  );
  const both = ["a", "b"].map((who) => Bun.spawn([process.execPath, script, home, cwd, who], { stdin: "pipe", stdout: "pipe", stderr: "inherit" }));
  await Promise.all(both.map((p) => p.stdout.getReader().read()));
  for (const p of both) p.stdin.end();
  expect(await Promise.all(both.map((p) => p.exited))).toEqual([0, 0]);
  const lines = readFileSync(fileOf(home, "s"), "utf8").split("\n").filter(Boolean);
  // On Linux one can see the other's write half done, take it for a crash and begin with an empty line, which readers skip.
  expect(lines.length).toBe(2 + 120);
  for (const l of lines) JSON.parse(l);
  const branch = words(store.open(cwd, "s")!.context()).slice(1);
  expect(branch.length).toBe(60);
  expect(new Set(branch.map((w) => w.split(": ")[1]![0])).size).toBe(1);
});

test("what another process added is read again, but never in the place of what this one has said since", () => {
  const { store } = fresh();
  const s = store.create({ cwd, id: "s" });
  say(s, user("one"));
  say(s, assistant("two"));
  s.reread!();
  const other = store.open(cwd, "s")!;
  say(other, user("the code is 42"));
  say(other, assistant("noted"));
  s.reread!();
  expect(words(s.context())).toEqual(["user: one", "assistant: two", "user: the code is 42", "assistant: noted"]);
  say(s, user("which code?"));
  expect(words(store.open(cwd, "s")!.context()).at(-1)).toBe("user: which code?");
  // Both went on at the same time.
  say(other, user("theirs"));
  s.reread!();
  expect(words(s.context()).at(-1)).toBe("user: which code?");
});

test("a stored conversation in which every answer began again with the same call id has a new id for each when it is read", () => {
  const { store, home } = fresh();
  const s = store.create({ cwd, id: "s" });
  say(s, user("go"));
  for (const n of ["a", "b", "c"]) {
    say(s, assistant(call("call_0"), call(`own_${n}`)));
    // They came in another order.
    say(s, user(result(`own_${n}`)));
    say(s, user(result("call_0", n)));
    // What was trimmed by the shared id was every result until then.
    if (n === "b") s.append({ type: "trimmed", ids: ["call_0", "own_a"] });
  }
  const before = readFileSync(fileOf(home, "s"), "utf8");
  const read = store.open(cwd, "s")!;
  const callsOf = (of: Session) => of.context().flatMap((m) => m.content.flatMap((b) => (b.type === "tool_use" && !b.id.startsWith("own") ? [b.id] : [])));
  const [a, b, c] = callsOf(read);
  expect(a).toBe("call_0");
  expect(new Set([a, b, c]).size).toBe(3);
  for (const id of [b, c]) expect(id).toMatch(/^[\w-]{1,64}$/);
  const answers = read.context().flatMap((m) => m.content.flatMap((b) => (b.type === "tool_result" ? [[b.tool_use_id, b.content]] : [])));
  expect(answers).toEqual([[a, "a"], ["own_a", "of own_a"], [b, "b"], ["own_b", "of own_b"], [c, "c"], ["own_c", "of own_c"]] as [string, string][]);
  const trimmed = (of: Session) => of.entries().flatMap((e) => (e.type === "trimmed" ? [e.ids] : []));
  expect(trimmed(read)).toEqual([[a, b, "own_a"]] as string[][]);
  // The same names each time, in a copy and after a rewind too, and nothing is written for it.
  expect(readFileSync(fileOf(home, "s"), "utf8")).toBe(before);
  expect(store.open(cwd, "s")!.context()).toEqual(read.context());
  expect(store.open(cwd, store.fork(read).head.id)!.context()).toEqual(read.context());
  expect(callsOf(store.rewind(read, read.entries()[6]!.uuid))).toEqual([a, b] as string[]);
  // What this version trims it names exactly: the first of them does not stand for all.
  read.append({ type: "trimmed", ids: [c!] });
  s.reread!();
  expect(callsOf(s)).toEqual([a, b, c] as string[]);
  expect(trimmed(s)).toEqual([[a, b, "own_a"], [c]] as string[][]);
  const other = store.create({ cwd, id: "t" });
  say(other, user("go"));
  for (const n of ["a", "b", "c"]) (say(other, assistant(call("call_0"))), say(other, user(result("call_0", n))));
  const exact = callsOf(store.open(cwd, "t")!).slice(0, 2);
  store.open(cwd, "t")!.append({ type: "trimmed", ids: exact });
  expect(trimmed(store.open(cwd, "t")!)).toEqual([exact]);
});

test("of two branches the one the person spoke on last is opened, not the one written to last", () => {
  const { store } = fresh();
  const s = store.create({ cwd, id: "s" });
  say(s, user("first"));
  say(s, assistant(call("a")));
  // This process is left behind in its command while another one answers the person.
  const next = store.open(cwd, "s")!;
  say(next, user("second"));
  say(next, assistant("answer"));
  say(s, user(result("a")));
  s.append({ type: "message", meta: true, message: user("[Request interrupted by user]") });
  expect(words(store.open(cwd, "s")!.context()).slice(2)).toEqual(["user: result a | second", "assistant: answer"]);
});

test("a fork is a copy up to a message; the original does not hear of it", () => {
  const { home, store } = fresh();
  const s = store.create({ cwd, name: "bot" });
  say(s, user("one"));
  const at = say(s, assistant("two", call("a"), call("b")));
  say(s, user(result("a")));
  const whole = store.fork(s);
  const early = store.fork(s, { at: at.uuid });
  expect(whole.head).toMatchObject({ from: s.head.id, name: "bot" });
  expect(store.open(cwd, whole.head.id)!.entries()).toEqual(s.entries());
  expect(words(early.context())).toEqual(["user: one", "assistant: two | call a | call b", "user: result a | result b"]);
  say(early, user("other"));
  expect(s.entries().length).toBe(3);
  expect(() => store.fork(s, { at: "nothing" })).toThrow("no message nothing");

  const files = () => readdirSync(join(home, "sessions", directoryName(cwd))).length;
  const before = files();
  const aside = store.fork(s, { keep: false });
  expect(words(aside.context()).at(-1)).toBe("user: result a | result b");
  say(aside, user("by the way"));
  expect(words(aside.context()).at(-1)).toBe("user: result a | result b | by the way");
  expect(files()).toBe(before);
});

test("a rewind goes on from an earlier message in the same file", () => {
  const { home, store } = fresh();
  const s = store.create({ cwd, id: "s" });
  const one = say(s, user("one"));
  say(s, assistant("wrong"));
  const back = store.rewind(s, one.uuid);
  say(back, assistant("right"));
  expect(words(store.open(cwd, "s")!.context())).toEqual(["user: one", "assistant: right"]);
  expect(readFileSync(fileOf(home, "s"), "utf8")).toContain("wrong");
  say(store.rewind(back, null), user("anew"));
  expect(words(store.open(cwd, "s")!.context())).toEqual(["user: anew"]);
});

test("the latest session is the one last written to that has something in it", () => {
  const { home, store } = fresh();
  for (const id of ["old", "new"]) say(store.create({ cwd, id }), user(id));
  utimesSync(fileOf(home, "old"), 1, 1);
  appendFileSync(fileOf(home, "zz"), "rubbish");
  expect(store.latest(cwd)).toBe("new");
  say(store.open(cwd, "old")!, assistant("again"));
  utimesSync(fileOf(home, "new"), 1, 1);
  expect(store.latest(cwd)).toBe("old");
});

test("after a compaction the summary stands in front of the kept messages, and a second one replaces the first", () => {
  const { store } = fresh();
  const s = store.create({ cwd });
  say(s, user("goal"));
  const kept = [say(s, assistant(call("a"))), say(s, user(result("a")))].map((e) => e.uuid);
  s.append({ type: "compact", summary: "The goal was G.", trigger: "auto", preTokens: 9, kept });
  say(s, assistant("on"));
  const context = store.open(cwd, s.head.id)!.context();
  expect(words(context).slice(1)).toEqual(["assistant: call a", "user: result a", "assistant: on"]);
  expect(words(context)[0]).toContain("<summary>\nThe goal was G.\n</summary>");
  expect(words(context)[0]).toContain(`${s.head.id}.jsonl`);
  s.append({ type: "compact", summary: "Second.", trigger: "manual", preTokens: 9, kept: [] });
  say(s, user("next"));
  expect(s.context().length).toBe(1);
  expect(words(s.context())[0]).toContain("Second.");
  expect(words(s.context())[0]).not.toContain("The goal was G.");
  expect(words(s.context())[0]).toEndWith("| next");
});

test("repair: roles take turns, every call is answered next, results stand first in the order of the calls", () => {
  expect(words(repair([user("a"), user("b"), assistant("c"), assistant("d")]))).toEqual(["user: a | b", "assistant: c | d"]);
  expect(words(repair([assistant("c")]))).toEqual(["user: (The beginning of this conversation is not here.)", "assistant: c"]);
  expect(repair([])).toEqual([]);
  expect(words(repair([user("a"), assistant(call("x"), call("y")), user(result("y")), user("[Request interrupted by user]"), user(result("x")), user(result("x", "twice"))]))).toEqual(["user: a", "assistant: call x | call y", "user: result x | result y | [Request interrupted by user]"]);
  // Stopped: nothing came back, and the person says something else.
  const stopped = repair([user("a"), assistant(call("x")), user("stop")]);
  expect(stopped[2]!.content[0]).toEqual({ type: "tool_result", tool_use_id: "x", content: NO_RESULT, is_error: true });
  expect(words(repair([user("a"), assistant(call("x"))]))).toEqual(["user: a", "assistant: call x", "user: result x"]);
  // An empty answer, and a result nobody asked for.
  expect(words(repair([user("a"), assistant(), user(result("lost"))]))).toEqual(["user: a | Result of an earlier tool call: | of lost"]);
  // The same id used again later belongs to the call right before it.
  expect(words(repair([user("a"), assistant(call("x")), user(result("x")), assistant(call("x")), user("b")]))).toEqual(["user: a", "assistant: call x", "user: result x", "assistant: call x", "user: result x | b"]);
});

test("repair leaves the given messages as they were", () => {
  const given = [user("a"), user("b"), assistant(call("x"))];
  const copy = structuredClone(given);
  repair(given);
  expect(given).toEqual(copy);
});
