import { expect, test } from "bun:test";
import type { ConversationList, ConversationView } from "../conversations/types.ts";
import { LATELY_MS, workGlance, workList, workTask } from "./list.ts";

const NOW = Date.UTC(2026, 11, 30, 12);
const row = (id: string, over: Partial<ConversationView> = {}): ConversationView => ({ id, machine: id.includes("/") ? id.slice(0, id.indexOf("/")) : null, source: "chat", agent: "space/assistant", sid: `s-${id}`, ref: null, app: null, title: id, state: "done", runId: `r-${id}`, unread: true, pinned: false, archived: false, parentId: null, createdAt: 1, lastActiveAt: NOW - 1000, ...over });
const ask = (text: string, over = {}) => ({ id: "r/1", kind: "permission" as const, text, count: 1, ...over });
const list = (...conversations: ConversationView[]): ConversationList => ({ conversations, machines: [{ name: "mac", online: true, heardAt: NOW - 2000 }, { name: "david", online: false, heardAt: NOW - 600_000, error: "timed out" }] }) as ConversationList;
const at = { here: "phone", now: NOW };
const ids = (l: ConversationList) => {
  const w = workList(l, at);
  return { waiting: w.waiting.map((x) => x.id), running: w.running.map((x) => x.id), done: w.done.map((x) => x.id) };
};

test("what waits, runs and ended lately, newest first, each with its machine", () => {
  const l = list(
    row("mac/a", { state: "needs-you", since: NOW - 5000, ask: ask("Bash: bun test", { zh: "跑测试" }), project: "ai-space", title: "Fix  the\nlogin" }),
    row("b", { state: "needs-you", since: NOW - 1000 }),
    row("mac/c", { state: "working", since: NOW - 9000, plan: { text: "Write the tests", done: 2, of: 5 } }),
    row("david/d", { state: "failed" }),
    row("e", { state: "idle", stopped: true, lastActiveAt: NOW - 3000 }),
    row("old", { lastActiveAt: NOW - LATELY_MS }),
    row("never ran", { runId: null }),
    row("put away", { state: "needs-you", archived: true }),
  );
  expect(ids(l)).toEqual({ waiting: ["b", "mac/a"], running: ["mac/c"], done: ["david/d", "e"] });
  const w = workList(l, at);
  expect(w.waiting[1]).toEqual({
    id: "mac/a", group: "waiting", machine: "mac", place: "mac", online: true, heardAt: new Date(NOW - 2000).toISOString(), title: "Fix the login", project: "ai-space", agent: "space/assistant",
    since: new Date(NOW - 5000).toISOString(), ask: { kind: "permission", text: "Bash: bun test", zh: "跑测试", count: 1 }, unread: true, url: "/#/work/mac%2Fa",
  });
  // It asked in words: the conversation is where it is answered.
  expect(w.waiting[0]).toMatchObject({ place: "phone", machine: null, online: true, url: "/#/talk/b" });
  expect(w.waiting[0]!.ask).toBeUndefined();
  expect(w.running[0]!.plan).toEqual({ text: "Write the tests", done: 2, of: 5 });
  expect(w.done.map((x) => [x.outcome, x.online])).toEqual([["failed", false], ["stopped", true]]);
  expect(w.machines).toEqual([
    { name: null, title: "phone", online: true, heardAt: new Date(NOW).toISOString() },
    { name: "mac", title: "mac", online: true, heardAt: new Date(NOW - 2000).toISOString() },
    { name: "david", title: "david", online: false, heardAt: new Date(NOW - 600_000).toISOString(), error: "timed out" },
  ]);
  expect(w.counts).toEqual({ waiting: 2, running: 1, done: 2 });
});

test("the counts for a locked screen carry no word of the work", () => {
  expect(workGlance(list(row("a", { state: "needs-you", ask: ask("secret") })), NOW)).toEqual({ ok: true, version: 1, asOf: new Date(NOW).toISOString(), counts: { waiting: 1, running: 0, done: 0 } });
});

test("a turn nobody talks with is left out, unless only the person can answer it", () => {
  const quiet = { quiet: true as const };
  expect(ids(list(
    row("runs", { ...quiet, state: "working" }),
    row("ended", quiet),
    row("its app answers", { ...quiet, state: "needs-you", ask: ask("Bash: ls") }),
    row("the space asks", { ...quiet, state: "needs-you", ask: ask("May it?", { own: true }) }),
    row("mac/delegate", { ...quiet, state: "needs-you", ask: ask("Bash: ls"), railParentId: "gone" }),
  ))).toEqual({ waiting: ["the space asks", "mac/delegate"], running: [], done: [] });
});

test("one piece of work is one row, whatever it was split into", () => {
  const topic = row("t", { source: "topic", state: "working" });
  expect(ids(list(topic, row("child", { parentId: "t", state: "working" }), row("over", { parentId: "t" })))).toEqual({ waiting: [], running: ["t"], done: [] });
  // The topic asks what its delegate here asks.
  expect(ids(list({ ...topic, state: "needs-you", ask: ask("Bash: ls") }, row("child", { parentId: "t", state: "needs-you", ask: ask("Bash: ls") })))).toEqual({ waiting: ["t"], running: [], done: [] });
  // What a delegate on another machine asks, only that one can say.
  expect(ids(list({ ...topic, state: "needs-you" }, row("mac/child", { railParentId: "t", state: "needs-you", ask: ask("Bash: ls") })))).toEqual({ waiting: ["mac/child"], running: [], done: [] });
  // A chat's delegate asks for itself.
  expect(ids(list(row("chat", { state: "working" }), row("child", { parentId: "chat", state: "needs-you", ask: ask("Bash: ls") })))).toEqual({ waiting: ["child"], running: ["chat"], done: [] });
});

test("conversations that name each other as their start end the search", () => {
  expect(ids(list(row("a", { parentId: "b", state: "working" }), row("b", { parentId: "a", state: "needs-you" })))).toEqual({ waiting: ["b"], running: [], done: [] });
});

test("one conversation is a task also when the list has left it out", () => {
  expect(workTask("old", list(row("old", { lastActiveAt: 5 })), at)).toMatchObject({ id: "old", group: "done", outcome: "done" });
  expect(workTask("nope", list(), at)).toBeUndefined();
});
