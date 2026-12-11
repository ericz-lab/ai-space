import { SPACE_APP } from "../space-app.ts";
import type { ModelService } from "./service.ts";
import type { RunInput } from "./types.ts";

/**
 * The Space's own one-shot model call (docs/model.md): one request ai-space itself makes, recorded
 * under the app `space` with its tag. The caller names the model (a tier, or what `AppModels`
 * resolved for the tag) and whether the Space's daily budget may refuse the call first
 * (docs/model.md#budgets): `budget: true` checks it and records a refused call in the ledger, as
 * an app's call through the routes would be. Never throws: a failed call, a call that threw and a
 * refused one all come back as `ok: false`.
 */

export type SpaceCall = Pick<RunInput, "prompt" | "system" | "model" | "mode" | "tag" | "tools" | "timeoutMs" | "maxTokens" | "thinking">;

export type SpaceAnswer = { ok: true; text: string } | { ok: false; error: string; budget?: true };

export async function spaceCall(model: Pick<ModelService, "run" | "overBudget" | "recordRefused">, call: SpaceCall, opts: { signal?: AbortSignal; budget?: boolean } = {}): Promise<SpaceAnswer> {
  if (opts.budget) {
    const refusal = model.overBudget(SPACE_APP);
    if (refusal) {
      model.recordRefused(SPACE_APP, { tag: call.tag, model: call.model, ...(call.mode ? { mode: call.mode } : {}), promptChars: call.prompt.length }, refusal);
      return { ok: false, error: refusal.message, budget: true };
    }
  }
  const r = await model.run(SPACE_APP, call, opts.signal).catch((e: Error) => ({ outcome: { ok: false as const, error: e.message } }));
  return r.outcome.ok ? { ok: true, text: r.outcome.text } : { ok: false, error: r.outcome.error };
}

/** The answer's text, or undefined when there is none. */
export const answerText = (a: SpaceAnswer): string | undefined => (a.ok ? a.text : undefined);
