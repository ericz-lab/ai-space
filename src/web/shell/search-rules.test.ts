import { expect, test } from "bun:test";
import type { SessionHit } from "../api.ts";
import { appEntry, talkEntry } from "./entries.tsx";
import { entryMatches, hitRows, searchRows } from "./search-rules.ts";
import { app, talk } from "./test-lists.ts";

const todo = appEntry(app("todo", { title: "To-do", i18n: { zh: { title: "待办" } } }), "en");
const gems = appEntry(app("gems", { title: "Gems" }), "en");
const kyoto = talkEntry(talk("c1", { title: "Five days in Kyoto" }), "Untitled");
const all = [todo, gems, kyoto];
const names = (rows: ReturnType<typeof searchRows>) => rows.map((r) => (r.kind === "ask" ? `ask ${r.text}` : r.entry.id));
const opts = { idle: [gems], hits: [], ask: true };

test("Enter opens what a name fits; the question stands last", () => {
  expect(names(searchRows("gem", all, opts))).toEqual(["gems", "ask gem"]);
  expect(names(searchRows("待办", all, opts))[0]).toBe("todo");
  expect(names(searchRows("kyoto", all, opts))[0]).toBe("c1");
});

test("words that name nothing are a question first, with the messages that hold them after", () => {
  const hits = [{ entry: kyoto, snippet: "the serif font" }];
  expect(names(searchRows("serif", all, { ...opts, hits }))).toEqual(["ask serif", "c1"]);
  expect(names(searchRows("serif", all, { ...opts, hits, ask: false }))).toEqual(["c1"]);
});

test("a conversation found by its name is not listed again for its words", () => {
  expect(names(searchRows("kyoto", all, { ...opts, hits: [{ entry: kyoto, snippet: "kyoto" }] }))).toEqual(["c1", "ask kyoto"]);
});

test("no words: the list as given", () => {
  expect(names(searchRows("  ", all, opts))).toEqual(["gems"]);
});

test("message hits are one row per conversation of this machine", () => {
  const hit = (sid: string, snippet: string) => ({ sid, agent: "space/assistant", snippet }) as SessionHit;
  const list = [talk("c1", { sid: "s1" }), talk("david/c2", { sid: "s2", machine: "david" })];
  const rows = hitRows([hit("s1", "first"), hit("s1", "second"), hit("s2", "peer"), hit("s9", "gone")], list, (c) => talkEntry(c, ""));
  expect(rows.map((r) => [r.entry.id, r.snippet])).toEqual([["c1", "first"]]);
});

test("All's filter reads names in every language, and the machine", () => {
  expect(entryMatches("待办", todo)).toBe(true);
  expect(entryMatches("david", appEntry(app("david/longreads", { peer: "david" }), "en"))).toBe(true);
  expect(entryMatches("gems", todo)).toBe(false);
});
