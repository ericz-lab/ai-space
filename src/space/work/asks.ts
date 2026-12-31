import { type RunRegistry, RunStateError, isOwnRequest } from "../agents/runs.ts";
import type { ConversationAsk, ConversationView } from "../conversations/types.ts";
import { redact } from "../feedback/context.ts";
import { type PendingRequest, pendingOf } from "../notify/reply.ts";
import { askLine } from "../notify/turn.ts";
import type { OrdersService } from "../orders/service.ts";
import type { ApprovalDecision, ApprovalScope, QuestionAnswers } from "../runtimes/types.ts";
import { clip } from "../text.ts";
import type { AskedRequest, WorkAnswered, WorkRefusal } from "./types.ts";

/**
 * What this machine's conversations ask the person, and their answers (docs/work.md#what-is-asked). An answer
 * names what it was shown (`shown`); it is compared with what waits and given in one step, so nothing is allowed
 * that nobody saw.
 */

export class WorkError extends Error {
  constructor(
    readonly status: number,
    readonly code: WorkRefusal,
    message: string,
  ) {
    super(message);
  }
}

export type WorkAnswer = { run: string; request: string; shown: string; decision: ApprovalDecision; answers?: QuestionAnswers; scope?: ApprovalScope; /** With a refusal: what to do instead. */ message?: string };

type Asked = Pick<ConversationView, "source" | "ref" | "runId">;

const MAX_LINE = 300;

/** A digest of all of a request that is shown. */
export function shownOf(p: PendingRequest): string {
  const { run, id, tool, title, body, detail, zh, questions, scopes } = p;
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([run, id, tool, title, body ?? "", detail, zh ?? null, questions ?? null, scopes ?? null])).digest("hex").slice(0, 32);
}

export class Asks {
  constructor(private readonly opts: { runs: Pick<RunRegistry, "openRequests" | "respond" | "answeredBefore" | "steer" | "steerable">; orders: () => Pick<OrdersService, "waitingOn"> | undefined }) {}

  /** Everything a conversation waits for, oldest first. */
  requests(c: Asked): PendingRequest[] {
    // A topic's delegates ask through it. Its requests are allowed once, as from the inbox (orders/inbox.ts).
    if (c.source === "topic") return (c.ref === null ? undefined : this.opts.orders()?.waitingOn(c.ref))?.map(({ scopes: _scopes, ...p }) => p) ?? [];
    const run = c.runId;
    return run ? this.opts.runs.openRequests(run).flatMap((line) => pendingOf(run, line) ?? []) : [];
  }

  asked(c: Asked): AskedRequest[] {
    return this.requests(c).map((p) => ({ ...p, shown: shownOf(p) }));
  }

  /** The first request in a line, for the list. */
  line(c: Asked): ConversationAsk | undefined {
    const all = this.requests(c);
    const [first] = all;
    if (!first) return undefined;
    const text = (s: string) => clip(redact(s.replace(/\s+/g, " ").trim()), MAX_LINE);
    return { id: `${first.run}/${first.id}`, kind: first.questions?.length ? "question" : "permission", text: text(askLine(first)), ...(first.zh ? { zh: text(first.zh.title) } : {}), count: all.length, ...(all.some((p) => isOwnRequest(p.id)) ? { own: true as const } : {}) };
  }

  async answer(c: Asked, a: WorkAnswer): Promise<WorkAnswered> {
    const { runs } = this.opts;
    const before = runs.answeredBefore(a.run, a.request, a.decision, a.answers, a.scope);
    if (before) return { ok: true, again: true };
    const p = this.requests(c).find((x) => x.run === a.run && x.id === a.request);
    if (before === false || !p) throw new WorkError(409, "gone", "this was answered already, or no longer waits; nothing was done");
    if (shownOf(p) !== a.shown) throw new WorkError(409, "changed", "what is asked has changed since it was shown; nothing was done");
    if (a.scope && !p.scopes?.includes(a.scope)) throw new WorkError(409, "changed", `this request does not offer "${a.scope}"`);
    // Asked before the answer, which the turn goes on with at once.
    const hears = a.message !== undefined && runs.steerable(a.run);
    if (!runs.respond(a.run, a.request, a.decision, a.answers, a.scope)) throw new WorkError(409, "gone", "this no longer waits; nothing was done");
    if (a.message === undefined) return { ok: true };
    try {
      if (hears) await runs.steer(a.run, { message: a.message });
      return { ok: true, said: hears };
    } catch (e) {
      if (!(e instanceof RunStateError)) throw e;
      return { ok: true, said: false };
    }
  }
}
