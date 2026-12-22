import type { ReplyPort } from "../notify/reply.ts";
import type { OrdersService } from "./service.ts";
import type { OrdersStore } from "./store.ts";
import { orderUrl } from "./types.ts";

/**
 * A topic as a notification's reply target (docs/notify.md#replying-from-the-inbox): what the inbox
 * thread shows of it, a reply that becomes an order in it, and the approvals and questions it waits
 * on, answered from the thread. The `needs-you` notification names its topic so.
 */
export function topicReplyPort(orders: Pick<OrdersService, "submit" | "waitingOn" | "answer">, store: Pick<OrdersStore, "topic" | "topicUrl">): ReplyPort {
  const topicOf = (target: Parameters<ReplyPort["view"]>[0]) => {
    if (target.kind !== "topic") throw new Error("not a topic");
    return target.topic;
  };
  return {
    async view(target) {
      const topic = store.topic(topicOf(target));
      if (!topic) return undefined;
      return { title: topic.title, state: topic.state, url: store.topicUrl(topic.id), waiting: orders.waitingOn(topic.id) };
    },
    async reply(target, text) {
      const id = topicOf(target);
      if (!store.topic(id)) throw new Error(`topic ${id} no longer exists`);
      const { order } = await orders.submit({ text, topicId: id, via: "inbox" });
      return { text: `order #${order.id}`, how: "order", order: order.id, url: orderUrl(order.id) };
    },
    async answer(target, run, request, decision, answers) {
      return orders.answer(topicOf(target), run, request, decision, answers);
    },
  };
}
