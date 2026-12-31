import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { folderReminder, Instructions, instructionsText, MAX_FILE_CHARS, MAX_TOTAL_CHARS, projectRoot } from "./instructions.ts";

const base = await realpath(await mkdtemp(join(tmpdir(), "harness-instructions-")));
afterAll(() => rm(base, { recursive: true, force: true }));
let n = 0;
let home = "";
let repo = "";
beforeEach(async () => {
  home = join(base, `${++n}`, "home");
  repo = join(base, `${n}`, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(home, { recursive: true });
});
const put = (path: string, text: string) => Bun.write(path, text);
const load = (cwd = repo) => Instructions.load({ cwd, home, userHome: join(dirname(home), "user") });
const texts = (files: { text: string }[]) => files.map((f) => f.text);

test("the home's, then every folder's from the root down to the working directory", async () => {
  await put(join(home, "AGENTS.md"), "home");
  await put(join(repo, "AGENTS.md"), "root agents");
  await put(join(repo, "CLAUDE.md"), "root claude");
  await put(join(repo, "pkg/AGENTS.md"), "pkg");
  await put(join(repo, "pkg/deep/CLAUDE.md"), "deep");
  await put(join(repo, "other/AGENTS.md"), "other");
  const cwd = join(repo, "pkg/deep");
  expect(projectRoot(cwd)).toBe(repo);
  const got = await load(cwd);
  expect(texts(got.files)).toEqual(["home", "root agents", "root claude", "pkg", "deep"]);
  const text = instructionsText(got.files);
  expect(text.indexOf("root agents")).toBeLessThan(text.indexOf("deep"));
  expect(text).toContain(`<instructions path="${join(repo, "pkg/AGENTS.md")}">`);
  expect(instructionsText([])).toBe("");
});

test("outside a repository only the working directory's own", async () => {
  await rm(join(repo, ".git"), { recursive: true });
  await put(join(repo, "AGENTS.md"), "above");
  await put(join(repo, "a/AGENTS.md"), "own");
  expect(texts((await load(join(repo, "a"))).files)).toEqual(["own"]);
});

test.skipIf(process.platform === "win32")("one file is given once: as a link, as an import, as a copy", async () => {
  await put(join(repo, "AGENTS.md"), "rules");
  await symlink("AGENTS.md", join(repo, "CLAUDE.md"));
  expect(texts((await load()).files)).toEqual(["rules"]);
  await rm(join(repo, "CLAUDE.md"));
  await put(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
  expect(texts((await load()).files)).toEqual(["rules"]);
  await put(join(repo, "CLAUDE.md"), "rules\n");
  expect(texts((await load()).files)).toEqual(["rules"]);
  // One that says something of its own stays.
  await put(join(repo, "CLAUDE.md"), "@AGENTS.md\n\nUse Bun.");
  expect(texts((await load()).files)).toEqual(["rules", "@AGENTS.md\n\nUse Bun."]);
});

test("imports: beside the file, nested, in a circle; not in code, not a person or a package", async () => {
  await put(join(repo, "AGENTS.md"), "See @docs/a.md, thanks @eric and @types/node.\n`@docs/no.md`\n```\n@docs/no.md\n```\n");
  await put(join(repo, "docs/a.md"), "a: @b.md");
  await put(join(repo, "docs/b.md"), "b: @a.md");
  await put(join(repo, "docs/no.md"), "never");
  const files = (await load()).files;
  expect(files.map((f) => f.path)).toEqual([join(repo, "AGENTS.md"), join(repo, "docs/a.md"), join(repo, "docs/b.md")]);
});

test("imports stop at a depth", async () => {
  await put(join(repo, "AGENTS.md"), "0 @f1.md");
  for (let i = 1; i < 8; i++) await put(join(repo, `f${i}.md`), `${i} @f${i + 1}.md`);
  const got = texts((await load()).files);
  expect(got).toHaveLength(6);
  expect(got.at(-1)).toContain("too many files");
});

test.skipIf(process.platform === "win32")("a project's file cannot bring in one from outside the project; the person's own can", async () => {
  const secret = join(dirname(home), "user/.ssh/id");
  await put(secret, "PRIVATE");
  await put(join(repo, "AGENTS.md"), "x @~/.ssh/id");
  await symlink(secret, join(repo, "CLAUDE.md"));
  const got = await load();
  expect(instructionsText(got.files)).not.toContain("PRIVATE");
  expect(texts(got.files).join()).toContain("leads outside the project");
  await put(join(home, "AGENTS.md"), "mine @~/.ssh/id");
  expect(texts((await load()).files)).toContain("PRIVATE");
});

test("a long file is cut and says so; the nearest keep their room", async () => {
  await put(join(repo, "AGENTS.md"), "r".repeat(MAX_FILE_CHARS + 5));
  const dirs = ["a", "a/b", "a/b/c"];
  for (const [i, d] of dirs.entries()) await put(join(repo, d, "AGENTS.md"), String(i).repeat(MAX_FILE_CHARS - 10));
  const got = (await load(join(repo, "a/b/c"))).files;
  expect(got).toHaveLength(4);
  expect(got[3]!.text).toHaveLength(MAX_FILE_CHARS - 10);
  expect(got[0]!.text).toContain(`Read ${join(repo, "AGENTS.md")} for the rest`);
  expect(texts(got).join("").length).toBeLessThan(MAX_TOTAL_CHARS + 1_000);
});

test("a folder's own files come with the first touch of a file in it, once", async () => {
  await put(join(repo, "AGENTS.md"), "root");
  await put(join(repo, "src/AGENTS.md"), "src rules");
  await put(join(repo, "src/deep/CLAUDE.md"), "deep rules");
  await put(join(repo, "src/deep/x.ts"), "1");
  const got = await load();
  expect(await got.touch([join(repo, "README.md"), join(base, "elsewhere/x")])).toEqual([]);
  const files = await got.touch([join(repo, "src/deep/x.ts")]);
  expect(files.map((f) => [f.text, f.scope])).toEqual([["src rules", "folder"], ["deep rules", "folder"]]);
  expect(folderReminder(files)).toContain("deep rules");
  expect(await got.touch([join(repo, "src/deep"), join(repo, "src/new/not-yet.ts")])).toEqual([]);
  expect(folderReminder([])).toBe("");
});

test("an empty and a binary file say nothing", async () => {
  await put(join(repo, "AGENTS.md"), "  \n");
  await put(join(repo, "CLAUDE.md"), "a\0b");
  expect((await load()).files).toEqual([]);
});
