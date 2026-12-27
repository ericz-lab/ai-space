import { classifyFailure, type FailureKind } from "../../space/model/failure.ts";
import { type GatewayChoices, gatewayModelOf } from "../../space/runtimes/gateway-models.ts";
import type { Key } from "../i18n.ts";

/**
 * How a turn that failed is told (docs/unified-shell.md#as-built-the-conversation): once, by cause, in the
 * person's language, with the one thing that helps. What the runtime wrote is kept behind it. Pure.
 */

/** Whose model it was: a vendor of the model gateway, or a CLI's own account. `name` "": not known. */
export type Source = { name: string; gateway: boolean };
export type FailureAct = "sign-in" | "key" | "model" | "retry";
export type FailureWords = { kind: FailureKind; says: Key; act: FailureAct; resetsAt?: number };

/** The account behind each agent CLI, by its runtime's name as discovery gives it (`codex`, `codex-2`). */
const ACCOUNTS: Record<string, string> = { claude: "Claude", codex: "ChatGPT", dsh: "DeepSeek", agy: "Antigravity" };

/**
 * Whose model a turn ran on. `pick` is what the next message takes (a `runtime/tier`, or a gateway's); a
 * conversation stays on its kind of model, so the turn's own `ran` only names another vendor of the gateway.
 */
export function sourceOf(pick: string, gateway: GatewayChoices | undefined, ran?: string): Source {
  const picked = gatewayModelOf(pick);
  const id = picked && (gateway?.models.some((m) => m.model === ran) ? ran! : picked);
  if (id) return { name: gateway?.models.find((m) => m.model === id)?.vendor ?? id.slice(0, id.indexOf("/")), gateway: true };
  const runtime = pick.split("/")[0] ?? "";
  return { name: ACCOUNTS[runtime.replace(/-\d+$/, "")] ?? runtime, gateway: false };
}

const SAYS: Record<Exclude<FailureKind, "auth" | "other">, Key> = { credit: "talk.fail.credit", quota: "talk.fail.quota", rate: "talk.fail.rate", transport: "talk.fail.transport" };

/**
 * What to say of `error`. Claude Code runs the gateway's models too, and says "Please run /login" of a
 * vendor's key: where the model was the gateway's, a refused sign-in is always the key.
 */
export function failureWords(error: string, source: Source, now = Date.now()): FailureWords {
  const { kind, resetsAt } = classifyFailure(error, now);
  if (kind === "auth") return source.gateway ? { kind, says: "talk.fail.key", act: "key" } : { kind, says: "talk.fail.signIn", act: "sign-in" };
  if (kind === "other") return { kind, says: "talk.fail.other", act: "retry" };
  if (kind === "quota" && resetsAt !== undefined) return { kind, says: "talk.fail.quotaUntil", act: "model", resetsAt };
  return { kind, says: SAYS[kind], act: kind === "credit" || kind === "quota" ? "model" : "retry" };
}

/** A transcript has no word of its own for a turn that failed: Claude Code left its error there as the answer. */
export function errorSaid(answer: string): string {
  const text = answer.trim();
  return /^(?:API Error: |Not logged in · Please run \/login$|Invalid API key · )/.test(text) ? text : "";
}

/** Whether words of the answer only repeat the error: Claude Code writes it as its reply as well. */
export const repeatsError = (text: string, error: string): boolean => !!error && text.trim() === error.trim();
