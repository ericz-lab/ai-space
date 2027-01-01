import { expect, test } from "bun:test";
import type { AppInfo } from "../api.ts";
import { answeredSince, appOfTalk, cleanShown, openItem, standsOf } from "./app-front.ts";

test("what an app's page shows is read as the Server reads it; anything else is nothing", () => {
  const shown = cleanShown({ summary: "Note 2", items: [{ kind: "note", id: 1, title: "One" }, { kind: "note", id: 2, title: "Two", open: true, text: "the whole note" }], extra: {} });
  expect(shown).toEqual({ summary: "Note 2", items: [{ kind: "note", id: 1, title: "One" }, { kind: "note", id: 2, title: "Two", open: true }] });
  expect(openItem(shown)?.id).toBe(2);
  expect(openItem(cleanShown({ summary: "Today", items: [{ kind: "todo", id: 1, title: "One" }] }))).toBeNull();
  for (const none of [null, undefined, "Note 2", {}, { items: [] }]) expect(cleanShown(none)).toBeNull();
});

test("an app hears of an answer once: when a turn ends, or one came and went between two looks", () => {
  const at = (state: "working" | "done" | "idle" | "needs-you", lastActiveAt: number) => standsOf([{ id: "c1", state, lastActiveAt }]);
  expect(answeredSince(at("working", 1), at("done", 1))).toBe(true);
  expect(answeredSince(at("idle", 1), at("done", 2))).toBe(true);
  expect(answeredSince(standsOf([]), at("done", 1))).toBe(true);
  expect(answeredSince(at("done", 1), at("idle", 1))).toBe(false);
  expect(answeredSince(at("idle", 1), at("working", 2))).toBe(false);
  expect(answeredSince(at("done", 1), standsOf([]))).toBe(false);
});

test("a conversation is of the app on its own machine", () => {
  const apps = [{ id: "todo", name: "todo" }, { id: "hub/todo", name: "todo", peer: "hub" }, { id: "x/notes", name: "notes", connection: "x" }, { id: "box/topics", name: "topics", peer: "box", connection: "c1" }] as unknown as AppInfo[];
  expect(appOfTalk(apps, { app: "todo", machine: null })?.id).toBe("todo");
  expect(appOfTalk(apps, { app: "todo", machine: "hub" })?.id).toBe("hub/todo");
  expect(appOfTalk(apps, { app: null, machine: null })).toBeUndefined();
  expect(appOfTalk(apps, { app: "notes", machine: null })).toBeUndefined();
  expect(appOfTalk(apps, { app: "topics", machine: "box" })?.id).toBe("box/topics");
});
