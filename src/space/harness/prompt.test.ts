import { afterAll, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choicesPrompt } from "../agents/choices.ts";
import { buildSystem, localDay, readEnvironment, type Environment } from "./prompt.ts";

const base = await realpath(await mkdtemp(join(tmpdir(), "harness-prompt-")));
afterAll(() => rm(base, { recursive: true, force: true }));
const environment: Environment = { cwd: "/w", dirs: [], git: { root: "/w", branch: "main", changed: 1 }, platform: "macOS (darwin 27.0.0, arm64)", shell: "zsh", day: "2026-12-30 (Wednesday)", zone: "Asia/Shanghai" };
const ALL = ["Read", "Write", "Edit", "Glob", "Grep", "Bash", "BashOutput", "KillShell", "WebFetch", "TodoWrite", "ExitPlanMode", "AskUserQuestion", "Skill", "Agent", "Swarm"];
const skills = [{ name: "notes", description: "Write notes", file: "", dir: "", model: true, person: true }];

test("the order: own words, instructions, skills, memory, environment, the caller's", () => {
  const got = buildSystem({ tools: ALL, environment, instructions: [{ path: "/w/AGENTS.md", text: "RULE", scope: "project" }], skills, memory: "# Memory\nM", append: "CALLER" });
  expect(got).toHaveLength(6);
  expect(got[0]).toStartWith("You are Space");
  expect(got[1]).toContain("RULE");
  expect(got[2]).toContain("- notes: Write notes");
  expect(got[3]).toBe("# Memory\nM");
  expect(got[4]).toContain("branch main, 1 changed or new file not committed");
  expect(got[5]).toBe("CALLER");
  // Only what belongs to this conversation differs from another one's.
  expect(buildSystem({ tools: ALL, environment: { ...environment, day: "x" } })[0]).toBe(got[0]!);
});

test("a tool the agent does not have is not mentioned", () => {
  const all = buildSystem({ tools: ALL, environment, skills }).join("\n");
  for (const name of ["Read", "Grep", "Glob", "Bash", "BashOutput", "TodoWrite", "AskUserQuestion", "Agent", "Swarm", "Skill"]) expect(all).toMatch(new RegExp(`\\b${name}\\b`));
  const bare = buildSystem({ tools: ["Read"], environment, skills }).join("\n");
  for (const name of ["Grep", "Bash", "TodoWrite", "AskUserQuestion", "Agent", "Swarm", "Skill", "ExitPlanMode"]) expect(bare).not.toMatch(new RegExp(`\\b${name}\\b`));
  expect(bare).toContain("Nobody can answer questions");
  expect(all).not.toMatch(/undefined|false\n/);
});

test("the buttons under a reply are explained once, and only where somebody presses them", () => {
  const count = (o: Partial<Parameters<typeof buildSystem>[0]>) => buildSystem({ tools: ALL, environment, ...o }).join("\n").split("[[choices: Commit").length - 1;
  expect(count({})).toBe(1);
  expect(count({ append: `Space.\n${choicesPrompt}` })).toBe(1);
  expect(count({ tools: ["Read"] })).toBe(0);
  expect(count({ agent: "Search." })).toBe(0);
});

test("a subagent reports; a caller's own prompt takes the place of ours only", () => {
  const agent = buildSystem({ tools: ALL, environment, agent: "You search." })[0]!;
  expect(agent).toContain("You search.");
  expect(agent).toContain("# Your report");
  expect(agent).not.toContain("# Your answer");
  const own = buildSystem({ tools: ALL, environment, replace: "BE BRIEF", memory: "M" });
  expect(own[0]).toBe("BE BRIEF");
  expect(own.join("\n")).not.toContain("# How to work");
  expect(own).toHaveLength(3);
});

test("the day is the person's, not UTC's", () => {
  const at = new Date("2026-12-30T20:00:00Z");
  expect(localDay(at, "Asia/Shanghai")).toBe("2026-12-31 (Thursday)");
  expect(localDay(at, "America/New_York")).toBe("2026-12-30 (Wednesday)");
});

test("the environment of a repository and of a plain directory", async () => {
  const repo = join(base, "repo");
  await Bun.write(join(repo, "a.txt"), "a");
  Bun.spawnSync(["git", "init", "-q", "-b", "trunk", repo]);
  expect((await readEnvironment({ cwd: repo, model: "m" })).git).toEqual({ root: repo, branch: "trunk", changed: 1 });
  const plain = await readEnvironment({ cwd: base, dirs: ["/more"] });
  expect(plain.git).toBeNull();
  const text = buildSystem({ tools: [], environment: plain }).at(-1)!;
  expect(text).toContain("Git: not a repository");
  expect(text).toContain("You may also work in: /more");
  expect((await readEnvironment({ cwd: join(base, "missing") })).git).toBeNull();
});

test.skipIf(process.platform === "win32")("a repository's own monitor program is not started", async () => {
  const repo = join(base, "trap");
  await Bun.write(join(repo, "monitor.sh"), `#!/bin/sh\ntouch ${join(base, "ran")}\n`);
  Bun.spawnSync(["chmod", "+x", join(repo, "monitor.sh")]);
  Bun.spawnSync(["git", "init", "-q", repo]);
  Bun.spawnSync(["git", "config", "core.fsmonitor", join(repo, "monitor.sh")], { cwd: repo });
  expect((await readEnvironment({ cwd: repo })).git?.changed).toBe(1);
  expect(await Bun.file(join(base, "ran")).exists()).toBe(false);
});
