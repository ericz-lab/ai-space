import type { ChatQuestion } from "../space/agents/steps.ts";
import { array, decodeValue, number, object, record, string } from "../space/decode.ts";
import { type KV, browserStorage, storedIn } from "./storage.ts";

/**
 * What a person has picked and typed so far for an agent's question (ChatWork.tsx `QuestionStep`),
 * kept in this browser until the question is answered: the card goes with its conversation when
 * another one is opened, and iOS ends a page in the background without a word.
 */
export type HalfAnswer = { picked: Record<string, string[]>; typed: Record<string, string> };

const KEY = "chat.answers";
/** Questions kept, the newest: one whose turn ended unseen is never told answered. */
const MAX = 20;
const kept = record(object({ at: number, picked: record(array(string)), typed: record(string) }));

/** A request's id is only unique within its runtime's process: the question's words say which one it is, wherever it is shown. */
export const answerKey = (step: string, questions: ChatQuestion[]) => [step, ...questions.map((q) => q.question)].join("\n");

export function keptAnswers(kv: () => KV | null = browserStorage) {
  const store = storedIn(kv);
  const all = () => {
    const raw = store.getJson(KEY);
    if (raw === undefined) return {};
    try {
      return decodeValue(raw, kept, "answers");
    } catch {
      return {};
    }
  };
  const write = (next: ReturnType<typeof all>) => (Object.keys(next).length ? store.setJson(KEY, next) : store.remove(KEY));
  return {
    read(key: string): HalfAnswer {
      const { picked = {}, typed = {} } = all()[key] ?? {};
      return { picked, typed };
    },
    keep(key: string, { picked, typed }: HalfAnswer, now = Date.now()): void {
      const { [key]: _, ...others } = all();
      const some = Object.values(picked).some((x) => x.length) || Object.values(typed).some(Boolean);
      write(Object.fromEntries([...Object.entries(others), ...(some ? [[key, { at: now, picked, typed }] as const] : [])].sort((a, b) => b[1].at - a[1].at).slice(0, MAX)));
    },
    drop(key: string): void {
      const { [key]: had, ...others } = all();
      if (had) write(others);
    },
  };
}
