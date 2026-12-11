import { describe, expect, test } from "bun:test";
import type { ModelService } from "./service.ts";
import { type SpaceCall, answerText, spaceCall } from "./space-call.ts";

type Fake = Pick<ModelService, "run" | "overBudget" | "recordRefused">;

const call: SpaceCall = { prompt: "Name this", system: "Answer briefly.", model: "basic", mode: "slim", tag: "test-tag", tools: [], timeoutMs: 1000, maxTokens: 10, thinking: 0 };

function fake(opts: { refusal?: string; answer?: { ok: true; text: string } | { ok: false; error: string }; throws?: string } = {}) {
  const runs: { app: string; input: unknown; signal?: AbortSignal }[] = [];
  const refused: { app: string; call: unknown; message: string }[] = [];
  const model: Fake = {
    run: (async (app: string, input: unknown, signal?: AbortSignal) => {
      runs.push({ app, input, ...(signal ? { signal } : {}) });
      if (opts.throws) throw new Error(opts.throws);
      return { outcome: opts.answer ?? { ok: true, text: "A title" }, call: {} };
    }) as unknown as Fake["run"],
    overBudget: (() => (opts.refusal ? { message: opts.refusal, budget: { resetsAt: 0 } } : undefined)) as unknown as Fake["overBudget"],
    recordRefused: ((app: string, c: unknown, refusal: { message: string }) => {
      refused.push({ app, call: c, message: refusal.message });
      return {};
    }) as unknown as Fake["recordRefused"],
  };
  return { model, runs, refused };
}

describe("spaceCall", () => {
  test("runs the call as the Space with the caller's model and signal, and returns the text", async () => {
    const f = fake();
    const signal = new AbortController().signal;
    expect(await spaceCall(f.model, call, { signal })).toEqual({ ok: true, text: "A title" });
    expect(f.runs).toEqual([{ app: "space", input: call, signal }]);
  });

  test("a failed outcome and a call that throws are both an error, never a throw", async () => {
    expect(await spaceCall(fake({ answer: { ok: false, error: "rate limited" } }).model, call)).toEqual({ ok: false, error: "rate limited" });
    expect(await spaceCall(fake({ throws: "no runtime" }).model, call)).toEqual({ ok: false, error: "no runtime" });
  });

  test("without budget, a used-up budget is not asked: the call runs", async () => {
    const f = fake({ refusal: "the Space's daily budget is used up" });
    expect(await spaceCall(f.model, call)).toEqual({ ok: true, text: "A title" });
    expect(f.refused).toEqual([]);
  });

  test("with budget, a used-up budget refuses before any runtime and records the refused call", async () => {
    const f = fake({ refusal: "the Space's daily budget is used up" });
    expect(await spaceCall(f.model, call, { budget: true })).toEqual({ ok: false, error: "the Space's daily budget is used up", budget: true });
    expect(f.runs).toEqual([]);
    expect(f.refused).toEqual([{ app: "space", call: { tag: "test-tag", model: "basic", mode: "slim", promptChars: "Name this".length }, message: "the Space's daily budget is used up" }]);
  });

  test("with budget and room left, the call runs", async () => {
    const f = fake();
    expect(await spaceCall(f.model, call, { budget: true })).toEqual({ ok: true, text: "A title" });
    expect(f.runs.length).toBe(1);
  });

  test("answerText is the text or undefined", () => {
    expect(answerText({ ok: true, text: "x" })).toBe("x");
    expect(answerText({ ok: false, error: "e" })).toBeUndefined();
  });
});
