import { expect, test } from "bun:test";
import { isMemoryName } from "../space/agents/memory.ts";
import { fileNameOk, scopeKey, scopePath, withMd } from "./MemorySettings.tsx";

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
