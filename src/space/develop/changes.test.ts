import { describe, expect, test } from "bun:test";
import { appendFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionDiff } from "./changes.ts";
import { listTree, readFile } from "./files.ts";
import { repo, root, sh, tempRoot, windows } from "./testing-handin.ts";

/**
 * Where the Develop page's reading of a repository went wrong (docs/develop.md#panels), on real ones
 * in a temporary folder: a branch that took in a newer base, files with odd names, repositories
 * inside the tree, a file written again under a comment, a status git cannot read, a branch name used twice.
 */

tempRoot();

const commitAll = async (dir: string, message: string) => {
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", message);
  return sh(dir, "rev-parse", "HEAD");
};

test.skipIf(windows)("a name git writes escaped, or a file that became a symbolic link, keeps its diff and every later one", async () => {
  const dir = await repo("odd-names");
  const odd = ['b"q.md', "back\\slash.md", "tab\there\x01é.md", "with space.md"];
  for (const f of [...odd, "link.md", "z.md"]) await writeFile(join(dir, f), "one\n");
  await commitAll(dir, "files");
  // A person's own setting changes the header git writes.
  await sh(dir, "config", "diff.noprefix", "true");
  for (const f of [...odd, "a.txt", "z.md"]) await appendFile(join(dir, f), "two\n");
  await rm(join(dir, "link.md"));
  await symlink("a.txt", join(dir, "link.md"));
  const { files } = await sessionDiff({ id: 1, cwd: dir }, "uncommitted");
  expect(files.map((f) => f.path).sort()).toEqual(["a.txt", "link.md", "z.md", ...odd].sort());
  for (const f of files) expect([f.path, f.omitted, f.hunks.flatMap((h) => h.lines).filter((l) => l.kind === "add").map((l) => l.text)]).toEqual([f.path, undefined, [f.path === "link.md" ? "a.txt" : "two"]]);
  expect(files.find((f) => f.path === "link.md")).toMatchObject({ status: "type-changed", hunks: [{ lines: [{ kind: "del", text: "one" }] }, { lines: [{ kind: "add" }] }] });
});

describe("files", () => {
  test("a name that starts with two dots is inside; .. is not", async () => {
    const dir = await repo("dots");
    await writeFile(join(root, "outside.txt"), "outside\n");
    await mkdir(join(dir, "..notes"));
    await writeFile(join(dir, "..notes", "n.txt"), "note\n");
    await writeFile(join(dir, "..todo"), "todo\n");
    expect((await listTree(dir, "..notes")).entries.map((e) => e.path)).toEqual(["..notes/n.txt"]);
    expect((await readFile(dir, "..notes/n.txt")).text).toBe("note\n");
    expect((await readFile(dir, "..todo")).text).toBe("todo\n");
    for (const bad of ["..", "../outside.txt", "..notes/../../outside.txt", join(root, "outside.txt")]) await expect(readFile(dir, bad)).rejects.toMatchObject({ status: 404 });
    if (windows) return;
    await symlink(root, join(dir, "..out"));
    await expect(readFile(dir, "..out/outside.txt")).rejects.toMatchObject({ status: 404 });
  });

  test("GBK text is read as GBK; UTF-8 stays UTF-8, and a Western file is not taken for Chinese", async () => {
    const dir = await repo("gbk");
    const read = async (bytes: number[] | Uint8Array) => {
      await writeFile(join(dir, "t.txt"), new Uint8Array(bytes));
      return (await readFile(dir, "t.txt")).text;
    };
    // "你好, 朱镕基"
    const gbk = [0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0x20, 0xd6, 0xec, 0xe9, 0x46, 0xbb, 0xf9, 0x0a];
    expect(await read(gbk)).toBe("你好, 朱镕基\n");
    expect(await read(new TextEncoder().encode("你好\n"))).toBe("你好\n");
    // "déjà vu élan" in Latin-1
    expect(await read([0x64, 0xe9, 0x6a, 0xe0, 0x20, 0x76, 0x75, 0x20, 0xe9, 0x6c, 0x61, 0x6e])).toBe("d�j� vu �lan");
    // Cut at the limit through a character.
    const long = new Uint8Array(512 * 1024 + 11).fill(0x61);
    for (let i = 1; i + 1 < long.length; i += 2) long.set([0xc4, 0xe3], i);
    const text = await read(long);
    expect([text?.slice(0, 3), text?.slice(-1), text?.length]).toEqual(["a你你", "你", 1 + (512 * 1024 - 2) / 2]);
  });
});
