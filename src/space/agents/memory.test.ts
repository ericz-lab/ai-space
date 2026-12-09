import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INDEX_MAX_CHARS, INDEX_MAX_LINES, MEMORY_FILE_MAX_BYTES, capIndex, deleteMemory, isMemoryName, listMemory, memoryDir, memoryMeta, memoryPath, memoryPrompt, mountMemory, readMemory, scopeOf, writeMemory } from "./memory.ts";

const tmp = () => mkdtemp(join(tmpdir(), "memory-"));

test("a scope's directory: the workspace's memory/, an app's beside its data, none for none", () => {
  const ws = { home: "/w", data: "/w/data" };
  expect(memoryDir(ws, scopeOf("notes", "shared")!)).toBe(join("/w", "memory"));
  expect(memoryDir(ws, scopeOf("notes", "app")!)).toBe(join("/w/data", "notes", "memory"));
  expect(scopeOf("notes", "none")).toBeNull();
});

test("only flat .md names are memory files", () => {
  for (const ok of ["MEMORY.md", "user-prefers-zh.md", "a.b_c.md"]) expect(isMemoryName(ok)).toBe(true);
  for (const bad of ["../x.md", "a/b.md", ".hidden.md", "x.txt", "x", "a..b.md", "", "%2e%2e.md", `${"a".repeat(120)}.md`]) expect(isMemoryName(bad)).toBe(false);
});

test("the index is cut at its line and character limits, on a whole line", () => {
  const long = Array.from({ length: INDEX_MAX_LINES + 5 }, (_, i) => `- [m${i}](m${i}.md) — hook`).join("\n");
  const a = capIndex(long);
  expect(a.truncated).toBe(true);
  expect(a.lines).toBe(INDEX_MAX_LINES + 5);
  expect(a.text.split("\n")).toHaveLength(INDEX_MAX_LINES);
  const wide = Array.from({ length: 50 }, () => `- ${"x".repeat(400)}`).join("\n");
  const b = capIndex(wide);
  expect(b.truncated).toBe(true);
  expect(b.text.length).toBeLessThanOrEqual(INDEX_MAX_CHARS);
  expect(b.text.endsWith("x")).toBe(true);
  expect(capIndex("")).toEqual({ text: "", lines: 0, truncated: false });
  expect(capIndex("- [a](a.md)\n").truncated).toBe(false);
});

test("the prompt names the directory, the rules and the index, and says when the index is cut", () => {
  const p = memoryPrompt({ kind: "shared" }, "/w/memory", "- [Prefers Chinese](prefers-zh.md) — answer in Chinese");
  expect(p).toContain("the directory /w/memory");
  expect(p).toContain("shared with every agent");
  expect(p).toContain("One fact per file");
  expect(p).toContain("Never write secrets");
  expect(p).toContain("- [Prefers Chinese](prefers-zh.md)");
  expect(memoryPrompt({ kind: "app", app: "notes" }, "/d", "")).toContain("(empty: no memories yet)");
  expect(memoryPrompt({ kind: "app", app: "notes" }, "/d", "")).toContain('agents of the app "notes"');
  const cut = memoryPrompt({ kind: "shared" }, "/d", Array.from({ length: 300 }, (_, i) => `- l${i}`).join("\n"));
  expect(cut).toContain("it has 300 lines");
  expect(cut).not.toContain("- l250");
});

test("mounting makes the directory and reads its index", async () => {
  const home = await tmp();
  const ws = { home, data: join(home, "data") };
  const first = await mountMemory(ws, { kind: "app", app: "notes" });
  expect(first.dir).toBe(join(home, "data", "notes", "memory"));
  expect(await readdir(first.dir)).toEqual([]);
  await writeMemory(first.dir, "MEMORY.md", "- [A](a.md) — the a fact\n");
  expect((await mountMemory(ws, { kind: "app", app: "notes" })).prompt).toContain("- [A](a.md) — the a fact");
});

test("files are listed with their titles, the index first, and whether the index names them", async () => {
  const dir = await tmp();
  await writeMemory(dir, "MEMORY.md", "- [Zeta](zeta.md) — z\n");
  await writeMemory(dir, "zeta.md", "---\nname: Zeta fact\ndescription: when z\n---\nz is last\n");
  await writeMemory(dir, "alpha.md", "# Alpha heading\n\ntext\n");
  await Bun.write(join(dir, "notes.txt"), "not memory");
  await mkdir(join(dir, "sub.md"));
  await symlink("/etc/hostname", join(dir, "link.md"));
  const files = await listMemory(dir);
  expect(files.map((f) => f.name)).toEqual(["MEMORY.md", "alpha.md", "zeta.md"]);
  expect(files[1]).toMatchObject({ title: "Alpha heading", description: "", indexed: false });
  expect(files[2]).toMatchObject({ title: "Zeta fact", description: "when z", indexed: true });
  expect(await listMemory(join(dir, "missing"))).toEqual([]);
});

test("reads and writes refuse paths out of the directory, links and oversized files", async () => {
  const dir = await tmp();
  await expect(memoryPath(dir, "../escape.md")).rejects.toThrow("invalid memory file name");
  await expect(writeMemory(dir, "../escape.md", "x")).rejects.toThrow("invalid");
  await symlink("/etc/hostname", join(dir, "link.md"));
  await expect(readMemory(dir, "link.md")).rejects.toThrow("not a plain file");
  await expect(writeMemory(dir, "link.md", "x")).rejects.toThrow("not a plain file");
  await expect(writeMemory(dir, "big.md", "x".repeat(MEMORY_FILE_MAX_BYTES + 1))).rejects.toMatchObject({ status: 413 });
  await expect(readMemory(dir, "absent.md")).rejects.toMatchObject({ status: 404 });
  await writeMemory(dir, "ok.md", "fine");
  expect(await readMemory(dir, "ok.md")).toBe("fine");
  // No temporary file is left behind.
  expect((await readdir(dir)).sort()).toEqual(["link.md", "ok.md"]);
});

test("deleting a fact drops its index line too", async () => {
  const dir = await tmp();
  await writeMemory(dir, "MEMORY.md", "- [A](a.md) — a\n- [B](b.md) — b\n");
  await writeMemory(dir, "a.md", "a");
  await deleteMemory(dir, "a.md");
  expect(await readMemory(dir, "MEMORY.md")).toBe("- [B](b.md) — b\n");
  await expect(deleteMemory(dir, "a.md")).rejects.toMatchObject({ status: 404 });
});

test("a frontmatter's name wins over the heading", () => {
  expect(memoryMeta('---\nname: "Quoted"\ndescription: d\n---\n# H\n')).toEqual({ title: "Quoted", description: "d" });
  expect(memoryMeta("plain")).toEqual({ title: "", description: "" });
});
