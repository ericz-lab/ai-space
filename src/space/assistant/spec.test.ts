import { describe, expect, test } from "bun:test";
import { parseManifest } from "../manifest/manifest.ts";
import { parsePackageManifest } from "../packages/manifest.ts";

/** The manifest's `assistant:` section (docs/assistant.md#the-manifest), as `space.yaml` and a release's spec-2 manifest read it. */

const AGENTS = "agents:\n  - { name: planner, title: Planner }\n  - { name: writer }\n";
const parse = (section: string, extra = "") => parseManifest(`name: board\n${AGENTS}${section}${extra}`, "/apps/board");

describe("the assistant section", () => {
  test("is read with its defaults: the launcher, the read-only tier, no presets", () => {
    expect(parse("assistant: { agent: planner }\n").assistant).toEqual({ agent: "planner", placement: "launcher", permission: "default", presets: [] });
    expect(parse("").assistant).toBeUndefined();
  });

  test("takes a placement, a tier of the chat route and presets, send false unless set", () => {
    const m = parse("assistant:\n  agent: writer\n  placement: inline\n  permission: acceptEdits\n  presets:\n    - { label: Plan today, prompt: Put today's tasks in order, send: true }\n    - { label: Draft, prompt: Draft a reply }\n");
    expect(m.assistant).toEqual({
      agent: "writer",
      placement: "inline",
      permission: "acceptEdits",
      presets: [{ label: "Plan today", prompt: "Put today's tasks in order", send: true }, { label: "Draft", prompt: "Draft a reply", send: false }],
    });
    for (const tier of ["default", "plan", "bypassPermissions"]) expect(parse(`assistant: { agent: planner, permission: ${tier} }\n`).assistant?.permission).toBe(tier as never);
  });

  test("refuses an agent the app does not declare, and a missing one", () => {
    expect(() => parse("assistant: { agent: someone }\n")).toThrow('assistant.agent: no agent named "someone" is declared under agents');
    expect(() => parse("assistant: { placement: inline }\n")).toThrow("assistant.agent is required");
    expect(() => parseManifest("name: board\nassistant: { agent: planner }\n", "/apps/board")).toThrow(/no agent named "planner"/);
  });

  test("refuses unknown keys, values and oversized presets like the neighbouring sections", () => {
    expect(() => parse("assistant: { agent: planner, tools: [Bash] }\n")).toThrow('assistant has unknown key "tools"');
    expect(() => parse("assistant: { agent: planner, placement: corner }\n")).toThrow("assistant.placement must be one of launcher, inline");
    expect(() => parse("assistant: { agent: planner, permission: full }\n")).toThrow("assistant.permission must be one of default, acceptEdits, bypassPermissions, plan");
    expect(() => parse("assistant: planner\n")).toThrow("assistant must be a mapping");
    expect(() => parse("assistant: { agent: planner, presets: { label: x } }\n")).toThrow("assistant.presets must be a list");
    const nine = Array.from({ length: 9 }, (_, i) => `    - { label: p${i}, prompt: q }`).join("\n");
    expect(() => parse(`assistant:\n  agent: planner\n  presets:\n${nine}\n`)).toThrow("assistant.presets: at most 8");
    expect(() => parse(`assistant: { agent: planner, presets: [{ label: ${"x".repeat(41)}, prompt: q }] }\n`)).toThrow("assistant.presets[0].label is longer than 40 characters");
    expect(() => parse(`assistant: { agent: planner, presets: [{ label: a, prompt: ${"y".repeat(2001)} }] }\n`)).toThrow("assistant.presets[0].prompt is longer than 2000 characters");
    expect(() => parse("assistant: { agent: planner, presets: [{ label: a }] }\n")).toThrow("assistant.presets[0].prompt is required");
    expect(() => parse("assistant: { agent: planner, presets: [{ label: a, prompt: b, send: yes please }] }\n")).toThrow("assistant.presets[0].send must be true or false");
    expect(() => parse("assistant: { agent: planner, presets: [{ label: a, prompt: b, model: x }] }\n")).toThrow('assistant.presets[0] has unknown key "model"');
  });

  test("its presets are translated under i18n, in their order", () => {
    const m = parse("assistant:\n  agent: planner\n  presets:\n    - { label: Plan today, prompt: Put today in order }\n    - { label: Draft, prompt: Draft a reply }\n", "i18n:\n  zh:\n    assistant:\n      presets:\n        - { label: 排今天, prompt: 帮我排今天的顺序 }\n        - { label: 起草 }\n");
    expect(m.i18n?.zh?.assistant).toEqual({ presets: [{ label: "排今天", prompt: "帮我排今天的顺序" }, { label: "起草" }] });
    expect(() => parse("assistant: { agent: planner }\n", "i18n:\n  zh:\n    assistant:\n      presets: [{ label: 多 }]\n")).toThrow("i18n.zh.assistant.presets: 1 entries for 0 presets");
    expect(() => parse("", "i18n:\n  zh:\n    assistant: { presets: [] }\n")).toThrow("i18n.zh.assistant: there is no assistant section to translate");
    expect(() => parse("assistant: { agent: planner }\n", "i18n:\n  zh:\n    assistant: { title: x }\n")).toThrow('i18n.zh.assistant has unknown key "title"');
  });

  test("a release's spec-2 manifest carries it, with the same checks", () => {
    const base = "spec: 2\nname: board\nversion: 1.0.0\nrequires: { spaceApi: 1 }\noffline: { features: [Read], online: [] }\nlaunch: { kind: static, root: web }\nagents:\n  - { name: planner }\n";
    expect(parsePackageManifest(`${base}assistant: { agent: planner, presets: [{ label: Go, prompt: Do it }] }\n`).assistant).toEqual({ agent: "planner", placement: "launcher", permission: "default", presets: [{ label: "Go", prompt: "Do it", send: false }] });
    expect(() => parsePackageManifest(`${base}assistant: { agent: ghost }\n`)).toThrow(/no agent named "ghost"/);
  });
});
