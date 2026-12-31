import { expect, test } from "bun:test";
import { memoryMeta } from "./agents/memory.ts";
import { frontMatter } from "./frontmatter.ts";
import { skillMeta } from "./skills.ts";

const description = (yaml: string) => frontMatter(`---\nname: x\n${yaml}\nother: 1\n---\n\nbody\n`)("description");

test("a value over several lines comes whole, on one line", () => {
  for (const yaml of ["description: >-\n  Use it when\n  asked to.", "description: >\n  Use it when\n\n  asked to.\n", "description: |\n  Use it when\n  asked to.", "description: Use it when\n  asked to.", 'description: "Use it when\n  asked to."']) {
    expect(description(yaml)).toBe("Use it when asked to.");
  }
  expect(description("description: >-\r\n  Use it when\r\n  asked to.")).toBe("Use it when asked to.");
});

test("one line reads as written, YAML or not", () => {
  expect(description("description: Use it. 中文也行")).toBe("Use it. 中文也行");
  expect(description("description: 'It''s quoted'")).toBe("It's quoted");
  expect(description("description: Use when: asked to")).toBe("Use when: asked to");
  expect(description("description: [draft] not a list")).toBe("[draft] not a list");
  expect(description("description: [a, b]")).toBe("[a, b]");
  expect(description("description: `code` first")).toBe("`code` first");
  expect(description("description: Fix issue #12 or color #fff")).toBe("Fix issue #12 or color #fff");
  expect(description("description: 2026")).toBe("2026");
  expect(description("description:")).toBe("");
  expect(description("title: none")).toBe("");
});

test("a block value comes whole, also when another line is no YAML", () => {
  for (const mark of [">", "|", ">-", "|+", "> # folded"]) {
    const front = `description: ${mark}\n  Use it when\n\n  asked: to.\nargument-hint: [version] [channel]`;
    expect(description(front)).toBe("Use it when asked: to.");
    expect(description(front.replaceAll("\n", "\r\n"))).toBe("Use it when asked: to.");
  }
  expect(description("description: >\nargument-hint: [a] [b]")).toBe("");
});

test("yes or no comes without the comment behind it", () => {
  for (const other of ["other: 2", "hint: [a] [b]"]) {
    expect(description(`description: true # only by hand\n${other}`)).toBe("true");
    expect(description(`description: False\t# why\n${other}`)).toBe("False");
    expect(description(`description: true to its word # 1\n${other}`)).toBe("true to its word # 1");
  }
});

test("a byte order mark hides nothing; no front matter, nothing", () => {
  expect(frontMatter("\uFEFF---\nname: x\n---\n")("name")).toBe("x");
  expect(frontMatter("# Heading\nname: x\n")("name")).toBe("");
});

test("a skill's and a memory's description are read so, and stay bounded", () => {
  const file = (d: string) => `\uFEFF---\nname: tidy\ndescription: >-\n  ${d}\n---\n# Body\n`;
  expect(skillMeta(file("Use it when\n  asked to."), "dir")).toEqual({ name: "tidy", description: "Use it when asked to." });
  expect(memoryMeta(file("What holds\n  here."))).toEqual({ title: "tidy", description: "What holds here." });
  expect(skillMeta(file("long words ".repeat(1000)), "dir").description.length).toBeLessThanOrEqual(1536);
  expect(memoryMeta(file("long words ".repeat(1000))).description.length).toBe(400);
});
