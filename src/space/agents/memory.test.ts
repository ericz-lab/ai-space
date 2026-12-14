import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INDEX_HEADER, INDEX_MAX_CHARS, INDEX_MAX_LINES, MEMORY_FILE_MAX_BYTES, buildIndex, capIndex, deleteMemory, indexedOn, isMemoryFile, isMemoryName, listMemory, memoryDir, memoryMeta, memoryPath, memoryPrompt, mountMemory, readIndex, readMemory, refreshIndex, scopeOf, writeMemory } from "./memory.ts";

const tmp = () => mkdtemp(join(tmpdir(), "memory-"));
const fact = (name: string, description: string, extra = "") => `---\nname: ${name}\ndescription: ${description}\n${extra}---\nbody\n`;

test("a scope's directory: the workspace's memory/, an app's beside its data, none for none", () => {
  const ws = { home: "/w", data: "/w/data" };
  expect(memoryDir(ws, scopeOf("notes", "shared")!)).toBe(join("/w", "memory"));
  expect(memoryDir(ws, scopeOf("notes", "app")!)).toBe(join("/w/data", "notes", "memory"));
  expect(scopeOf("notes", "none")).toBeNull();
});

test("only flat .md names are memory files, and local/<name>.md for this machine's own", () => {
  for (const ok of ["MEMORY.md", "user-prefers-zh.md", "a.b_c.md"]) expect(isMemoryName(ok)).toBe(true);
  for (const bad of ["../x.md", "a/b.md", ".hidden.md", "x.txt", "x", "a..b.md", "", "%2e%2e.md", `${"a".repeat(120)}.md`]) expect(isMemoryName(bad)).toBe(false);
  expect(isMemoryFile("local/ports.md")).toBe(true);
  expect(isMemoryFile("a.md")).toBe(true);
  for (const bad of ["local/MEMORY.md", "local/../a.md", "local/a/b.md", "other/a.md", "local/", "local/.x.md"]) expect(isMemoryFile(bad)).toBe(false);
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
  const p = memoryPrompt({ kind: "shared" }, "/w/memory", "- [Prefers Chinese](prefers-zh.md) — answer in Chinese", "box");
  expect(p).toContain("the directory /w/memory");
  expect(p).toContain("shared with every agent");
  expect(p).toContain("One fact per file");
  expect(p).toContain("Never write secrets");
  expect(p).toContain("- [Prefers Chinese](prefers-zh.md)");
  // The rules of the shared memory, which travels to every machine.
  expect(p).toContain("MEMORY.md is generated from the files' frontmatter: do not write it");
  expect(p).toContain('(this machine is "box")');
  expect(p).toContain("must carry `machine:`");
  expect(p).toContain("<workspace>/apps/x");
  expect(p).toContain("by tier (basic, junior, intermediate)");
  expect(p).toContain(`${join("/w/memory", "local")}/`); // the platform's separator: backslashes on Windows
  expect(memoryPrompt({ kind: "app", app: "notes" }, "/d", "")).toContain("(empty: no memories yet)");
  expect(memoryPrompt({ kind: "app", app: "notes" }, "/d", "")).toContain('agents of the app "notes"');
  // An app's memory stays on its machine: no machine rules.
  expect(memoryPrompt({ kind: "app", app: "notes" }, "/d", "")).not.toContain("machine:");
  const cut = memoryPrompt({ kind: "shared" }, "/d", Array.from({ length: 300 }, (_, i) => `- l${i}`).join("\n"));
  expect(cut).toContain("it has 300 lines");
  expect(cut).not.toContain("- l250");
});

test("mounting makes the directory and generates its index from the facts", async () => {
  const home = await tmp();
  const ws = { home, data: join(home, "data") };
  const first = await mountMemory(ws, { kind: "app", app: "notes" });
  expect(first.dir).toBe(join(home, "data", "notes", "memory"));
  // No facts, no index file.
  expect(await readdir(first.dir)).toEqual([]);
  await Bun.write(join(first.dir, "a.md"), fact("A", "the a fact"));
  // A hand-written index is replaced by the generated one.
  await Bun.write(join(first.dir, "MEMORY.md"), "- [Stale](gone.md) — written by hand\n");
  const second = await mountMemory(ws, { kind: "app", app: "notes" });
  expect(second.prompt).toContain("- [A](a.md) — the a fact");
  expect(second.prompt).not.toContain("gone.md");
  expect(await readIndex(first.dir)).toBe(`${INDEX_HEADER}\n- [A](a.md) — the a fact\n`);
});

test("the index lists the facts that hold here: untagged, this machine's, then local/; others only counted", async () => {
  const dir = await tmp();
  await Bun.write(join(dir, "zh.md"), fact("Prefers Chinese", "language"));
  await Bun.write(join(dir, "gpu.md"), fact("GPU", "the card", "machine: Box\n"));
  await Bun.write(join(dir, "lid.md"), fact("Lid", "closing it", "machine: laptop\n"));
  await Bun.write(join(dir, "fan.md"), fact("Fan", "noise", "machine: mac\n"));
  await mkdir(join(dir, "local"));
  await Bun.write(join(dir, "local", "ports.md"), fact("Ports", "which ports"));
  await Bun.write(join(dir, "plain.md"), "# Heading only\n\ntext\n");
  const text = await refreshIndex(dir, "box");
  expect(text.split("\n")).toEqual([
    INDEX_HEADER,
    "- [GPU](gpu.md) — the card",
    "- [Heading only](plain.md)",
    "- [Prefers Chinese](zh.md) — language",
    "- [Ports](local/ports.md) — which ports",
    "- (2 more facts are about other machines: laptop, mac. Their files carry `machine:`; read one only when you work on that machine.)",
    "",
  ]);
  expect(await Bun.file(join(dir, "MEMORY.md")).text()).toBe(text);
  // Another machine sees its own facts, and no machine name means every fact.
  expect(await refreshIndex(dir, "laptop")).toContain("- [Lid](lid.md)");
  expect(await refreshIndex(dir, "laptop")).not.toContain("gpu.md)");
  expect(await refreshIndex(dir)).toContain("- [Fan](fan.md)");
  expect(indexedOn("Box", "box")).toBe(true);
  expect(indexedOn(undefined, "box")).toBe(true);
  expect(indexedOn("mac", "box")).toBe(false);
  // A title or description cannot break the line.
  expect(buildIndex([{ name: "x.md", size: 1, modifiedAt: 0, title: "a [b]", description: "c\nd", indexed: true }])).toContain("- [a  b ](x.md) — c d");
});

test("files are listed with their titles and machine, the index first, local/ last", async () => {
  const dir = await tmp();
  await writeMemory(dir, "zeta.md", "---\nname: Zeta fact\ndescription: when z\nmachine: other\n---\nz is last\n", "here");
  await writeMemory(dir, "alpha.md", "# Alpha heading\n\ntext\n", "here");
  await writeMemory(dir, "local/mine.md", fact("Mine", "only here"), "here");
  await Bun.write(join(dir, "notes.txt"), "not memory");
  await mkdir(join(dir, "sub.md"));
  await symlink("/etc/hostname", join(dir, "link.md"));
  const files = await listMemory(dir, "here");
  expect(files.map((f) => f.name)).toEqual(["MEMORY.md", "alpha.md", "zeta.md", "local/mine.md"]);
  expect(files[1]).toMatchObject({ title: "Alpha heading", description: "", indexed: true });
  expect(files[2]).toMatchObject({ title: "Zeta fact", description: "when z", machine: "other", indexed: false });
  expect(files[3]).toMatchObject({ title: "Mine", local: true, indexed: true });
  expect(await readMemory(dir, "local/mine.md")).toContain("only here");
  expect(await listMemory(join(dir, "missing"))).toEqual([]);
});

test("reads and writes refuse paths out of the directory, links, the index and oversized files", async () => {
  const dir = await tmp();
  await expect(memoryPath(dir, "../escape.md")).rejects.toThrow("invalid memory file name");
  await expect(writeMemory(dir, "../escape.md", "x")).rejects.toThrow("invalid");
  await symlink("/etc/hostname", join(dir, "link.md"));
  await expect(readMemory(dir, "link.md")).rejects.toThrow("not a plain file");
  await expect(writeMemory(dir, "link.md", "x")).rejects.toThrow("not a plain file");
  await expect(writeMemory(dir, "big.md", "x".repeat(MEMORY_FILE_MAX_BYTES + 1))).rejects.toMatchObject({ status: 413 });
  await expect(readMemory(dir, "absent.md")).rejects.toMatchObject({ status: 404 });
  await expect(writeMemory(dir, "MEMORY.md", "- by hand")).rejects.toThrow("generated");
  await expect(deleteMemory(dir, "MEMORY.md")).rejects.toThrow("generated");
  await writeMemory(dir, "ok.md", "fine");
  expect(await readMemory(dir, "ok.md")).toBe("fine");
  // No temporary file is left behind; the index came with the first fact.
  expect((await readdir(dir)).sort()).toEqual(["MEMORY.md", "link.md", "ok.md"]);
  // A local/ that is a link is no way out either.
  const other = await tmp();
  const linked = await tmp();
  await symlink(other, join(linked, "local"));
  await expect(writeMemory(linked, "local/x.md", "x")).rejects.toThrow("local is not a plain directory");
  expect(await listMemory(linked)).toEqual([]);
});

test("deleting a fact generates the index again without it", async () => {
  const dir = await tmp();
  await writeMemory(dir, "a.md", fact("A", "a"));
  await writeMemory(dir, "b.md", fact("B", "b"));
  expect(await readMemory(dir, "MEMORY.md")).toContain("- [A](a.md) — a");
  await deleteMemory(dir, "a.md");
  expect(await readMemory(dir, "MEMORY.md")).toBe(`${INDEX_HEADER}\n- [B](b.md) — b\n`);
  await expect(deleteMemory(dir, "a.md")).rejects.toMatchObject({ status: 404 });
  await deleteMemory(dir, "b.md");
  expect(await readMemory(dir, "MEMORY.md")).toBe("");
});

test("a frontmatter's name wins over the heading, and machine is read", () => {
  expect(memoryMeta('---\nname: "Quoted"\ndescription: d\n---\n# H\n')).toEqual({ title: "Quoted", description: "d" });
  expect(memoryMeta("---\nname: N\nmachine: box\n---\n")).toEqual({ title: "N", description: "", machine: "box" });
  expect(memoryMeta("plain")).toEqual({ title: "", description: "" });
});
