import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryDir, memoryProject, mountMemory } from "./memory.ts";

const base = await realpath(await mkdtemp(join(tmpdir(), "harness-memory-")));
afterAll(() => rm(base, { recursive: true, force: true }));
const home = join(base, "home");

test("one memory for a project, its folders and its worktrees", async () => {
  const repo = join(base, "repo");
  const tree = join(base, "tree");
  await mkdir(join(repo, ".git/worktrees/tree"), { recursive: true });
  await mkdir(join(repo, "src"), { recursive: true });
  await Bun.write(join(tree, ".git"), `gitdir: ${join(repo, ".git/worktrees/tree")}\n`);
  await Bun.write(join(base, "sub/.git"), "gitdir: ../repo/.git/modules/sub\n");
  expect(memoryProject(join(repo, "src"))).toBe(repo);
  expect(memoryProject(tree)).toBe(repo);
  expect(memoryProject(join(base, "sub"))).toBe(join(base, "sub"));
  expect(memoryDir(home, tree)).toBe(memoryDir(home, repo));
  expect(memoryDir(home, repo)).not.toBe(memoryDir(home, join(base, "sub")));
});

test("the index comes from the facts' own files", async () => {
  const cwd = join(base, "facts");
  await mkdir(cwd);
  const first = await mountMemory({ home, cwd });
  expect(first.text).toContain("(empty: nothing saved yet)");
  expect(first.text).toContain(first.dir);
  await Bun.write(join(first.dir, "port.md"), "---\nname: Dev port\ndescription: the server runs on 4310\n---\nIt is 4310.\n");
  expect((await mountMemory({ home, cwd })).text).toContain("- [Dev port](port.md) — the server runs on 4310");
});

test("what a model wrote straight into the index is kept as a fact", async () => {
  const cwd = join(base, "hand");
  await mkdir(cwd);
  const { dir } = await mountMemory({ home, cwd });
  await Bun.write(join(dir, "MEMORY.md"), "# Memory\n- The person likes tabs\n- [Gone](gone.md) — old\n");
  expect((await mountMemory({ home, cwd })).text).toContain("- [Notes](notes.md)");
  const notes = await Bun.file(join(dir, "notes.md")).text();
  expect(notes).toContain("- The person likes tabs");
  expect(notes).not.toContain("gone.md");
  // A line added to the index the harness made is kept too, and nothing twice.
  await Bun.write(join(dir, "MEMORY.md"), `${await Bun.file(join(dir, "MEMORY.md")).text()}- Tests run on port 9\n`);
  await mountMemory({ home, cwd });
  await mountMemory({ home, cwd });
  expect((await Bun.file(join(dir, "notes.md")).text()).match(/port 9|likes tabs/g)).toEqual(["likes tabs", "port 9"]);
});

test("a fact under a name the index cannot take gets one it can", async () => {
  const cwd = join(base, "names");
  await mkdir(cwd);
  const { dir, text } = await mountMemory({ home, cwd });
  expect(text).toContain("a-z, 0-9 and -");
  const names = ["my dog.md", "my-dog.md", "用户的猫.md", "用户的鸟.md", "Café..log.md", "fine_1.md", "记忆 memory.md"];
  await Promise.all(names.map((n) => Bun.write(join(dir, n), `---\nname: About ${n}\ndescription: d\n---\nbody of ${n}\n`)));
  const { text: index } = await mountMemory({ home, cwd });
  const files = Object.fromEntries([...index.matchAll(/^- \[About (.+)\]\((\S+)\)/gm)].map((m) => [m[1]!, m[2]!]));
  expect(files).toMatchObject({ "my dog.md": "my-dog-2.md", "my-dog.md": "my-dog.md", "Café..log.md": "Cafe.log.md", "fine_1.md": "fine_1.md" });
  expect([files["用户的猫.md"], files["用户的鸟.md"], files["记忆 memory.md"]].sort()).toEqual(["fact-2.md", "fact-3.md", "fact.md"]);
  for (const n of names) expect(await Bun.file(join(dir, files[n]!)).text()).toContain(`body of ${n}`);
  expect((await mountMemory({ home, cwd })).text).toBe(index);
});

test("a long index is cut and says so", async () => {
  const cwd = join(base, "long");
  await mkdir(cwd);
  const { dir } = await mountMemory({ home, cwd });
  await Promise.all(Array.from({ length: 250 }, (_, i) => Bun.write(join(dir, `f${i}.md`), `---\nname: F${i}\ndescription: d\n---\nx\n`)));
  expect((await mountMemory({ home, cwd })).text).toContain("Cut here: the index has 251 lines");
});
