import { expect, test } from "bun:test";
import { agentQuestions } from "../../runtimes/live.ts";
import type { ToolContext } from "../types.ts";
import { askTool } from "./ask.ts";

const tool = askTool();
const ctx = {} as ToolContext;
const q = { question: "Which cache?", header: "Cache", options: [{ label: "Memory", description: "fast" }, { label: "SQLite", description: "stays" }] };
const parsed = (input: unknown) => {
  const p = tool.parse(input);
  if (!p.ok) throw new Error(p.error);
  return p.input as { questions: (typeof q & { multiSelect: boolean })[]; answers?: Record<string, string> };
};
const refused = (input: unknown) => {
  const p = tool.parse(input);
  return p.ok ? "" : p.error;
};

test("the card reads what the tool made of the input", () => {
  expect(agentQuestions(parsed({ questions: [q] }).questions)).toEqual([{ id: "q0", ...q, multiSelect: false }]);
  expect(tool.access({}, ctx)).toEqual({ kind: "person" });
});

test("questions as models really send them", () => {
  const want = { ...q, multiSelect: false };
  expect(parsed({ questions: JSON.stringify([q]) }).questions).toEqual([want]);
  expect(parsed({ questions: q }).questions).toEqual([want]);
  expect(parsed(q).questions).toEqual([want]);
  const loose = parsed({ questions: [{ question: "Which?", options: ["a", "b", "a", "Other", "Other..."], multiSelect: "true" }] }).questions;
  expect(loose).toEqual([{ question: "Which?", header: "Which?", options: [{ label: "a", description: "" }, { label: "b", description: "" }], multiSelect: true }]);
  // "Other machine" is a real option.
  expect(parsed({ questions: [{ question: "Where?", options: ["Here", "Other machine"] }] }).questions[0]!.options).toHaveLength(2);
});

test("no card for what is no choice", () => {
  expect(refused({})).toContain('{"questions": [');
  expect(refused({ questions: [{ options: ["a", "b"] }] })).toContain("question 1 has no words");
  expect(refused({ questions: [{ question: "Name?", options: [] }] })).toContain("at least 2 different options");
  expect(refused({ questions: [1, 2, 3, 4, 5].map((n) => ({ ...q, question: `Q${n}` })) })).toContain("too many");
});

test("the answers come back in the input and reach the model as words", async () => {
  const two = { ...q, question: "And tests?" };
  const out = await tool.run(parsed({ questions: [q, two], answers: { "Which cache?": "Memory, SQLite" } }), ctx);
  expect(out.isError).toBeUndefined();
  expect(out.content).toContain("- Which cache?\n  Answer: Memory, SQLite\n- And tests?\n  Not answered");
  expect(await tool.run(parsed({ questions: [q] }), ctx)).toMatchObject({ isError: true });
  expect(await tool.run(parsed({ questions: [q], answers: { "Which cache?": [] } }), ctx)).toMatchObject({ isError: true });
});
