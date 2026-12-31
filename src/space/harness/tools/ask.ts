import { fieldsOrNull } from "../../decode.ts";
import type { Tool } from "../types.ts";
import { failed } from "./define.ts";
import { unwrapped } from "./plan.ts";

/**
 * `AskUserQuestion`: a card with options, in the middle of a turn. The permission step shows it (`access` is the
 * person's) and gives the input back with `answers`, the question's words to the chosen labels, as Claude Code's
 * protocol has it (`runtimes/claude-live.ts`); the tool only puts the answers into words.
 */

type Question = { question: string; header: string; options: { label: string; description: string }[]; multiSelect: boolean };
type AskInput = { questions: Question[]; answers?: Record<string, string> };

const MAX_QUESTIONS = 4;
/** The card has room for so many (`agentQuestions` in runtimes/live.ts). */
const MAX_OPTIONS = 12;

const EXAMPLE = '{"questions": [{"question": "Where should the cache live?", "header": "Cache", "options": [{"label": "In memory", "description": "Fast, gone after a restart"}, {"label": "SQLite", "description": "Survives a restart"}]}]}';
const text = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

function readQuestion(raw: unknown, n: number): Question | string {
  const q = fieldsOrNull(unwrapped(raw));
  const question = text(q?.question) || text(q?.text) || text(q?.prompt);
  if (!q || !question) return `question ${n} has no words: put the full question in "question"`;
  const listed = unwrapped(q.options ?? q.choices);
  const options = (Array.isArray(listed) ? listed : []).flatMap((o) => {
    const f = fieldsOrNull(o);
    const label = f ? text(f.label) || text(f.value) || text(f.title) || text(f.name) : text(o);
    // The card always has a field for an answer of their own.
    return label && !/^(other|其他|其它)[\s.…:]*$/i.test(label) ? [{ label, description: text(f?.description) }] : [];
  });
  const own = options.filter((o, i) => options.findIndex((p) => p.label === o.label) === i);
  if (own.length < 2) return `question ${n} needs at least 2 different options (the person can always type another answer). If the answer is open, ask it in your reply instead and end your turn`;
  if (own.length > MAX_OPTIONS) return `question ${n} has ${own.length} options: give the best 2 to 4`;
  return { question, header: text(q.header) || question.slice(0, 12), options: own, multiSelect: q.multiSelect === true || q.multiSelect === "true" || q.multi_select === true };
}

function readInput(raw: unknown): AskInput | string {
  const input = fieldsOrNull(unwrapped(raw));
  const given = unwrapped(input?.questions);
  const list = Array.isArray(given) ? given : fieldsOrNull(given) ? [given] : input?.question ? [input] : [];
  if (!list.length) return `questions is missing. Send it like this: ${EXAMPLE}`;
  if (list.length > MAX_QUESTIONS) return `${list.length} questions are too many for one card: ask at most ${MAX_QUESTIONS}, those that change what you do next, and decide the rest yourself`;
  const questions: Question[] = [];
  for (const [i, one] of list.entries()) {
    const q = readQuestion(one, i + 1);
    if (typeof q === "string") return q;
    // The answers come back by the question's words.
    if (!questions.some((o) => o.question === q.question)) questions.push(q);
  }
  const answers = fieldsOrNull(input?.answers);
  if (!answers) return { questions };
  return { questions, answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k.trim(), Array.isArray(v) ? v.map(text).filter(Boolean).join(", ") : text(v)])) };
}

export function askTool(): Tool {
  return {
    name: "AskUserQuestion",
    description: [
      "Ask the person to choose, on a card with buttons, and wait for the answer. Use it in the middle of work when you cannot go on well without a decision that is theirs: what they want, which of several real ways, something that cannot be undone.",
      "Do not use it for what the files, a command or common practice can tell you, for permission (the harness asks that itself), or to ask whether a plan is all right (ExitPlanMode does). When one way is clearly best, take it and say so.",
      "- 1 to 4 questions in one call, each with 2 to 4 options that differ in what you will do. Put the option you recommend first and add \"(recommended)\" to its label, in the person's language.",
      "- label: a few words. description: what follows from choosing it.",
      "- Do not add an option like \"Other\": the person can always type their own answer.",
      "- multiSelect: true when several options can be true together.",
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: MAX_QUESTIONS,
          items: {
            type: "object",
            properties: {
              question: { type: "string", description: "The whole question, in the person's language" },
              header: { type: "string", description: "Its subject in one or two words, for the card's tab" },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 4,
                items: { type: "object", properties: { label: { type: "string", description: "The choice in a few words" }, description: { type: "string", description: "What follows from it" } }, required: ["label", "description"] },
              },
              multiSelect: { type: "boolean", description: "Whether several options may be chosen; false when left out" },
            },
            required: ["question", "header", "options"],
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
    parse(raw) {
      const input = readInput(raw);
      return typeof input === "string" ? { ok: false, error: `The person was not asked: ${input}.` } : { ok: true, input };
    },
    access: () => ({ kind: "person" }),
    async run(raw) {
      const { questions, answers = {} } = raw as AskInput;
      if (!questions.some((q) => answers[q.question])) return failed("The person gave no answer. Do not ask the same again: take the way you would recommend and say so in your answer, or stop here if it cannot be undone.");
      const lines = questions.map((q) => `- ${q.question}\n  ${answers[q.question] ? `Answer: ${answers[q.question]}` : "Not answered: decide this yourself and say what you chose."}`);
      return { content: `The person answered:\n${lines.join("\n")}\nGo on with these answers.`, detail: { questions, answers } };
    },
  };
}
