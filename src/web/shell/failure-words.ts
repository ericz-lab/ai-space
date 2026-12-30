import type { RunSource } from "../../space/agents/run-source.ts";
import { classifyFailure, COMPACTION_FAILED, KEY_REFUSED, tooLong, type FailureKind } from "../../space/model/failure.ts";
import type { GatewayChoices } from "../../space/runtimes/gateway-models.ts";
import type { Key } from "../i18n.ts";

/**
 * How a turn that failed is told (docs/unified-shell.md#as-built-the-conversation): once, by cause, in the
 * person's language, with the one thing that helps. What the runtime wrote is kept behind it. Pure.
 */

export type FailureAct = "sign-in" | "key" | "model" | "retry";
export type FailureWords = { kind: FailureKind; says: Key; act: FailureAct; resetsAt?: number };

/**
 * On whose account a turn ran: what its run recorded when it began, else the gateway's vendor where the turn names a
 * model of it. Never the model picked for the next message, nor the default of now: undefined, and nobody is named.
 */
export function sourceOf(recorded: RunSource | undefined, ran: string | undefined, gateway: GatewayChoices | undefined): RunSource | undefined {
  const vendor = ran && gateway?.models.find((m) => m.model === ran)?.vendor;
  // A run on a group is known by the vendor that answered in the end.
  if (vendor && (!recorded || recorded.by === "gateway")) return { by: "gateway", name: vendor };
  return recorded;
}

const SAYS: Record<Exclude<FailureKind, "auth" | "other">, Key> = { credit: "talk.fail.credit", quota: "talk.fail.quota", rate: "talk.fail.rate", transport: "talk.fail.transport" };

/**
 * What to say of `error`. Claude Code runs the gateway's models too, and says "Please run /login" of a
 * vendor's key: where the model was the gateway's, a refused sign-in is always the key. Where the account is not known
 * (an address or a key of the CLI's own, an older run), it is neither: another model is what helps for certain.
 */
export function failureWords(error: string, source: RunSource | undefined, now = Date.now()): FailureWords {
  if (tooLong(error)) return { kind: "other", says: error.startsWith(COMPACTION_FAILED) ? "talk.fail.compact" : "talk.fail.tooLong", act: "model" };
  const { kind, resetsAt } = classifyFailure(error, now);
  if (kind === "auth") {
    if (source?.by === "gateway" || error.includes(KEY_REFUSED)) return { kind, says: "talk.fail.key", act: "key" };
    return source ? { kind, says: "talk.fail.signIn", act: "sign-in" } : { kind, says: "talk.fail.auth", act: "model" };
  }
  if (kind === "other" && error.startsWith(COMPACTION_FAILED)) {
    // Too little was said to compact it: nothing to do about that, and nothing is wrong.
    return /not enough messages/i.test(error) ? { kind, says: "talk.fail.compactEarly", act: "retry" } : { kind, says: "talk.fail.compact", act: "model" };
  }
  if (kind === "other") return { kind, says: "talk.fail.other", act: "retry" };
  if (kind === "quota" && resetsAt !== undefined) return { kind, says: "talk.fail.quotaUntil", act: "model", resetsAt };
  return { kind, says: SAYS[kind], act: kind === "credit" || kind === "quota" ? "model" : "retry" };
}

/** A transcript has no word of its own for a turn that failed: Claude Code left its error there as the answer. */
export function errorSaid(answer: string): string {
  const text = answer.trim();
  return /^(?:API Error: |Not logged in · Please run \/login$|Invalid API key · |Prompt is too long$)/.test(text) ? text : "";
}

/** The words for a conversation that no longer fits, which the Develop page puts before the error; undefined for another failure. */
export function longWords(error: string): Key | undefined {
  const { says } = failureWords(error, undefined);
  return says === "talk.fail.tooLong" || says === "talk.fail.compact" || says === "talk.fail.compactEarly" ? says : undefined;
}

/** Whether words of the answer only repeat the error: Claude Code writes it as its reply as well. */
export const repeatsError = (text: string, error: string): boolean => !!error && text.trim() === error.trim();
