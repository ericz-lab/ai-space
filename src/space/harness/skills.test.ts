import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandSkill, loadSkills, skillsText, skillTool, type Skill } from "./skills.ts";
import type { ToolContext, ToolOutcome } from "./types.ts";

const base = await realpath(await mkdtemp(join(tmpdir(), "harness-skills-")));
afterAll(() => rm(base, { recursive: true, force: true }));
let n = 0;
let home = "";
let repo = "";
beforeEach(async () => {
  home = join(base, `${++n}`, "home");
  repo = join(base, `${n}`, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
});
const skill = (dir: string, front: string, body = "Do it.") => Bun.write(join(dir, "SKILL.md"), `---\n${front}\n---\n${body}\n`);
const load = (dirs: string[] = []) => loadSkills({ cwd: repo, home, dirs });
const call = async (skills: Skill[], input: unknown): Promise<ToolOutcome> => {
  const tool = skillTool(() => skills);
  const parsed = tool.parse(input);
  if (!parsed.ok) return { isError: true, content: parsed.error };
  return tool.run(parsed.input, {} as ToolContext);
};

test("from the home, the project and named folders; the later place wins", async () => {
  await skill(join(home, "skills/a"), "name: a\ndescription: home a");
  await skill(join(home, "skills/b"), "name: b\ndescription: home b");
  await skill(join(repo, ".claude/skills/b"), "name: b\ndescription: project b");
  await skill(join(repo, ".agents/skills/group/c"), "name: c\ndescription: grouped");
  await skill(join(base, `${n}/extra/a`), "name: a\ndescription: extra a");
  await skill(join(base, `${n}/one`), "name: single\ndescription: a skill's own folder");
  const got = await load([join(base, `${n}/extra`), join(base, `${n}/one`), join(base, "missing")]);
  expect(got.map((s) => `${s.name}: ${s.description}`)).toEqual(["a: extra a", "b: project b", "c: grouped", "single: a skill's own folder"]);
});

test("front matter people really write", async () => {
  await skill(join(repo, ".claude/skills/colon"), "description: Use when: the build fails, or \"it\" hangs");
  await skill(join(repo, ".claude/skills/block"), "name: Not A Valid Name!\ndescription: >\n  folded\n  text\nargument-hint: \"[file]\"");
  await Bun.write(join(repo, ".claude/skills/none/SKILL.md"), "# Title\n\nWhat it does.\n");
  await skill(join(repo, ".claude/skills/mine"), "description: x\ndisable-model-invocation: true # only by hand");
  await skill(join(repo, ".claude/skills/theirs"), "description: y\nuser-invocable: false");
  const got = Object.fromEntries((await load()).map((s) => [s.name, s]));
  expect(got.colon!.description).toContain("Use when: the build fails");
  expect(got.block).toMatchObject({ description: "folded text", argumentHint: "[file]" });
  expect(got.none!.description).toBe("What it does.");
  expect([got.mine!.model, got.mine!.person, got.theirs!.model, got.theirs!.person]).toEqual([false, true, true, false]);
  const text = skillsText(Object.values(got));
  expect(text).toContain("- theirs: y");
  expect(text).not.toContain("mine");
  expect(skillsText([got.mine!])).toBe("");
});

test.skipIf(process.platform === "win32")("a linked skill folder works; another file is no SKILL.md", async () => {
  await skill(join(base, `${n}/real`), "name: linked\ndescription: d");
  await Bun.write(join(base, `${n}/key`), "PRIVATE");
  await mkdir(join(repo, ".claude/skills/bad"), { recursive: true });
  await symlink(join(base, `${n}/real`), join(repo, ".claude/skills/linked"));
  await symlink(join(base, `${n}/key`), join(repo, ".claude/skills/bad/SKILL.md"));
  expect((await load()).map((s) => s.name)).toEqual(["linked"]);
});

test("many skills stay inside the budget: shorter descriptions, then names, then a count", () => {
  const many = (count: number): Skill[] => Array.from({ length: count }, (_, i) => ({ name: `skill-${i}`, description: "word ".repeat(180), file: "", dir: "", model: true, person: true }));
  expect(skillsText(many(3))).toContain("word ".repeat(150));
  const some = skillsText(many(60));
  expect(some).toContain("…");
  expect(some.length).toBeLessThan(17_000);
  const all = skillsText(many(5_000));
  expect(all).toMatch(/\d+ more are not shown/);
  expect(all.length).toBeLessThan(17_000);
});

test("the tool gives the body, its folder and the arguments", async () => {
  await skill(join(repo, ".claude/skills/plain"), "description: d", "Read notes.md.");
  await skill(join(repo, ".claude/skills/args"), "description: d", "Fix $ARGUMENTS first $ARGUMENTS[1] in ${CLAUDE_SKILL_DIR}; keep $1.");
  const all = await load();
  const plain = await call(all, { skill: "/plain", args: "now" });
  expect(plain.isError).toBeUndefined();
  expect(plain.content).toContain(`Base directory of this skill: ${join(repo, ".claude/skills/plain")}`);
  expect(plain.content).toContain("Arguments: now");
  expect(plain.content).toContain("Read notes.md.");
  expect(plain.content).not.toContain("description:");
  expect((await call(all, { name: "args one 'two words'" })).content).toContain("Fix one 'two words' first two words in");
  expect((await call(all, { skill: "args", args: "a $& b" })).content).toContain("Fix a $& b first $& in");
});

test("a wrong name, the person's own skill and no skills are told in words", async () => {
  await skill(join(repo, ".claude/skills/mine"), "description: x\ndisable-model-invocation: true");
  await skill(join(repo, ".claude/skills/other"), "description: y");
  const all = await load();
  expect(await call(all, { skill: "nope" })).toMatchObject({ isError: true, content: expect.stringContaining("The skills are: other.") });
  expect(await call(all, { skill: "mine" })).toMatchObject({ isError: true, content: expect.stringContaining("typing /mine") });
  expect(await call([], { skill: "x" })).toMatchObject({ isError: true });
  expect(await call(all, {})).toMatchObject({ isError: true, content: expect.stringContaining("skill is missing") });
  expect((await call(all, { skill: "list" })).content).toBe("- other: y");
});

test("a folder with a space in its name is a skill that can be called", async () => {
  await skill(join(repo, ".claude/skills/PDF Tools"), "description: d", "Merge them.");
  await skill(join(repo, ".claude/skills/PDF"), "description: e", "Another.");
  const all = await load();
  expect(all.map((s) => s.name)).toEqual(["PDF", "PDF-Tools"]);
  for (const name of ["PDF-Tools", "PDF Tools", "/pdf tools"]) expect((await call(all, { skill: name })).content).toContain("Merge them.");
  expect((await call(all, { skill: "PDF-Tools a.pdf" })).content).toContain("Arguments: a.pdf");
  expect((await expandSkill(all, "/PDF-Tools a.pdf"))!.text).toContain("Merge them.");
});

test("/name typed by the person", async () => {
  await skill(join(repo, ".claude/skills/mine"), "description: x\ndisable-model-invocation: true", "Body.");
  await skill(join(repo, ".claude/skills/theirs"), "description: y\nuser-invocable: false");
  const all = await load();
  const got = await expandSkill(all, "/mine the\nwhole rest");
  expect(got!.skill.name).toBe("mine");
  expect(got!.text).toContain("Arguments: the\nwhole rest");
  expect(got!.text).toContain("Body.");
  expect((await expandSkill(all, "/MINE"))!.skill.name).toBe("mine");
  for (const text of ["/theirs", "/status", "/usr/bin/x is broken", "mine", "/"]) expect(await expandSkill(all, text)).toBeNull();
});
