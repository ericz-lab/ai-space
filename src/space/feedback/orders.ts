import type { OrdersService } from "../orders/service.ts";
import type { OrdersStore } from "../orders/store.ts";
import { OrdersError } from "../orders/types.ts";
import { FIXER_AGENT } from "../agents/builtin.ts";
import type { TeamStore } from "../team/store.ts";

/**
 * Fix this through Orders (docs/feedback.md#through-orders): a fix that runs on this machine is an
 * order for the Fix Engineer, who is a member of the team and leads the order's topic. The orders
 * service starts the turn, shows it on the Orders page and keeps its conversation; the feedback
 * service still reads the engineer's `RESULT:` line and says on the topic what it came to.
 */

export type FixOrder = {
  /** The person's words, as the Orders page shows them. */
  text: string;
  /** What the engineer's turn is given: the app, the requests with their context, the rules. */
  brief: string;
  /** The title of a topic this order opens. */
  title: string;
  /** The topic of an earlier try of the same request: the order goes on in its conversation while it can. */
  topicId?: number;
  /** `runtime/tier`; left out, the Fix Engineer's team model, else its agent's default. */
  model?: string;
  effort?: string;
  /** The first picture the person sent: shown with the order and given to the turn. */
  image?: { bytes: Uint8Array };
};

export type FixOrders = {
  /** Give the order and wait for the turn that takes it. Throws `FixStartError` when none starts. */
  start(o: FixOrder): Promise<{ orderId: number; topicId: number; runId: string }>;
  /** What the fix came to, on its topic. */
  conclude(topicId: number, state: "done" | "needs-you" | "failed", summary: string): void;
};

/** No turn started. `topicId` is the topic that says why, when one was opened. */
export class FixStartError extends Error {
  constructor(message: string, readonly topicId: number | null) {
    super(message);
  }
}

export function fixOrders(orders: OrdersService, store: OrdersStore, team: TeamStore): FixOrders {
  /** A topic an order for the Fix Engineer can still be filed in. */
  const usable = (id: number): boolean => {
    const t = store.topic(id);
    return Boolean(t && t.kind !== "group" && !t.archived && t.agent === FIXER_AGENT);
  };
  return {
    async start(o) {
      const member = team.byAgent(FIXER_AGENT);
      if (!member) throw new FixStartError("the Fix Engineer is not on the team (Orders, Settings, Team)", null);
      const base = { text: o.text, brief: o.brief, via: "fix", ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}), ...(o.image ? { image: o.image } : {}) };
      const open = () => orders.submit({ ...base, to: member.role, newTopic: { title: o.title, by: "person" } });
      let made: Awaited<ReturnType<OrdersService["submit"]>>;
      try {
        if (o.topicId !== undefined && usable(o.topicId)) {
          // A model of another runtime than the topic's conversation is refused there (400): the fix opens a new topic.
          made = await orders.submit({ ...base, topicId: o.topicId }).catch((e) => {
            if (e instanceof OrdersError && e.status === 400) return open();
            throw e;
          });
        } else made = await open();
      } catch (e) {
        throw new FixStartError((e as Error).message, null);
      }
      const order = made.order;
      const topicId = order.topicId!;
      try {
        return { orderId: order.id, topicId, runId: await orders.turnOf(order.id) };
      } catch (e) {
        // The topic keeps the reason; the order is taken back, so a later try is not given twice.
        if (store.get(order.id)?.runId === null) await store.remove(order.id);
        throw new FixStartError((e as Error).message, topicId);
      }
    },
    conclude: (topicId, state, summary) => orders.conclude(topicId, state, summary),
  };
}
