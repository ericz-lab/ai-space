import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QuestionStep } from "./ChatWork.tsx";
import { answerKey, keptAnswers } from "./kept-answers.ts";

const kv = () => {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k), map };
};
const questions = [{ id: "q1", header: "", question: "Which one?", options: [{ label: "A", description: "" }, { label: "B", description: "" }], multiSelect: true }];

test("a half answer is kept per question until it is dropped, the newest twenty", () => {
  const shelf = kv();
  const book = keptAnswers(() => shelf);
  const key = answerKey("approval:codex-1", questions);
  expect(key).not.toBe(answerKey("approval:codex-1", [{ ...questions[0]!, question: "Another?" }]));
  book.keep(key, { picked: { q1: ["A"] }, typed: { q1: "half" } }, 1);
  expect(keptAnswers(() => shelf).read(key)).toEqual({ picked: { q1: ["A"] }, typed: { q1: "half" } });
  expect(book.read("other")).toEqual({ picked: {}, typed: {} });
  // Taken back: nothing to keep.
  book.keep(key, { picked: { q1: [] }, typed: { q1: "" } }, 2);
  expect(shelf.map.size).toBe(0);
  for (let i = 0; i < 25; i++) book.keep(`k${i}`, { picked: {}, typed: { q: "x" } }, i);
  expect([book.read("k4").typed, book.read("k5").typed]).toEqual([{}, { q: "x" }]);
  book.drop("k24");
  expect(book.read("k24").typed).toEqual({});
  shelf.setItem("chat.answers", "[1]");
  expect(book.read("k5").typed).toEqual({});
});

test("the card opens with what was picked and typed before", () => {
  const shelf = kv();
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: shelf, configurable: true });
  try {
    keptAnswers(() => shelf).keep(answerKey("approval:r1", questions), { picked: { q1: ["B"] }, typed: { q1: "and more" } });
    const html = renderToStaticMarkup(h(QuestionStep, { step: { id: "approval:r1", kind: "approval", name: "Ask", text: "", output: "", state: "waiting", questions }, onAnswer: async () => null }));
    expect(html).toContain('value="and more"');
    expect(html).toMatch(/aria-checked="true"[^>]*><b>B/);
  } finally {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
