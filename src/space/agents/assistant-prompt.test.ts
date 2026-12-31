import { expect, test } from "bun:test";
import { join } from "node:path";
import { spaceAgentPrompt } from "./assistant-prompt.ts";
import type { Workspace } from "../workspace.ts";

test("Space Assistant is told to publish finished work to W-Pages, by a skill file that exists", async () => {
  const skills = join(import.meta.dir, "..", "..", "..", "skills");
  const prompt = spaceAgentPrompt({ home: "/ws" } as Workspace, skills);
  expect(prompt).not.toContain("space browser");
  const file = join(skills, "publish-page", "SKILL.md");
  expect(prompt).toContain(file);
  expect(await Bun.file(file).exists()).toBe(true);
  expect(prompt).toContain("`space pages publish`");
  // What stays out of it: an answer, and a format or a place the person names.
  expect(prompt).toContain("Not for an answer that fits in the conversation, nor when the person names a file format");
});

test("where there is a browser, it is told to hand sign-ins and checks to the person", () => {
  const prompt = spaceAgentPrompt({ home: "/ws" } as Workspace, undefined, true);
  expect(prompt).toContain("`space browser open URL");
  expect(prompt).toContain("never fill or solve it: `space browser ask ID");
});
