import { expect, test } from "bun:test";
import { isMemoryName } from "../space/agents/memory.ts";
import { afterSave, type Draft, fileNameOk, isDirty, scopeKey, scopePath, withMd } from "./MemorySettings.tsx";

test("a scope's menu key and API path", () => {
  expect(scopeKey({ scope: "shared" })).toBe("shared");
  expect(scopeKey({ scope: "app", app: "notes" })).toBe("app:notes");
  expect(scopePath("shared")).toBe("/api/memory/shared");
  expect(scopePath("app:notes")).toBe("/api/memory/apps/notes");
});

test("a new file's name gets .md and is checked as the server checks it", () => {
  expect(withMd(" prefers-zh ")).toBe("prefers-zh.md");
  expect(withMd("a.md")).toBe("a.md");
  for (const name of ["a.md", "MEMORY.md", "x_y-z.1.md", "../a.md", ".a.md", "a/b.md", "a..b.md", "a.txt", ""]) expect(fileNameOk(name)).toBe(isMemoryName(name));
});

test("what was typed while a save ran stays unsaved, and another file opened meanwhile stays open", () => {
  const sent: Draft = { name: "a.md", text: "one", isNew: false, saved: "", base: "h0" };
  const after = afterSave({ ...sent, text: "one two" }, sent, "a.md", "h1");
  expect(after).toEqual({ name: "a.md", text: "one two", isNew: false, saved: "one", base: "h1" });
  expect(isDirty(after)).toBe(true);
  expect(isDirty(afterSave(sent, sent, "a.md", "h1"))).toBe(false);
  const other: Draft = { ...sent, name: "b.md" };
  expect(afterSave(other, sent, "a.md", "h1")).toBe(other);
  // A new file takes the name it was saved under.
  const fresh: Draft = { name: "c", text: "x", isNew: true, saved: "", base: null };
  expect(afterSave(fresh, fresh, "c.md", "h2")).toMatchObject({ name: "c.md", isNew: false, saved: "x", base: "h2" });
  expect(isDirty({ name: "", text: "", isNew: true, saved: "", base: null })).toBe(false);
});
