/**
 * A new thing (or a follow-up to one) from the capsule or the thread's composer:
 * `POST /api/orders { text, id, via, topic?, image? }`
 * (src/space/orders/api.ts), the owner's route. `id` is a UUID made once per thing and kept for the
 * retry, so a request that reached the Space but whose answer was lost is not filed twice (the
 * Space answers a repeated id with the first order). A network failure is retried once at once,
 * with the same id. No Electron here.
 */
import type { Problem, Result } from "../shared/types.ts";
import type { SpaceClient } from "./space-client.ts";

/** `image`: one picture (the composer's), base64, sent with the words. */
export type SendRequest = { text: string; id: string; via: "voice" | "type"; topic?: number; image?: { mediaType: string; data: string } };
export type Sent = { orderId: number; label: string; topic: number | null; created: boolean };

export const MAX_TEXT = 20_000;

const retryable = (p: Problem) => p.kind === "offline" || p.kind === "not-found" || (p.kind === "error" && (p.status === undefined || p.status >= 500));

export async function sendOrder(client: SpaceClient, req: SendRequest): Promise<Result<Sent>> {
  const text = req.text.trim();
  if (!text) return { ok: false, problem: { kind: "error", message: "empty" } };
  const body = { text: text.slice(0, MAX_TEXT), id: req.id, via: req.via, ...(req.topic !== undefined ? { topic: req.topic } : {}), ...(req.image ? { image: req.image } : {}) };
  const once = () => client.json<{ order?: { id?: unknown; topic?: unknown }; label?: unknown; created?: unknown }>("POST", "/api/orders", body, { orders: true, timeoutMs: 20_000 });
  let r = await once();
  if (!r.ok && retryable(r.problem)) r = await once();
  if (!r.ok) {
    // The topic it followed up was deleted meanwhile: the words become a new thing.
    if (req.topic !== undefined && r.problem.kind === "unsupported" && /unknown topic/i.test(r.problem.message ?? "")) {
      const { topic: _drop, ...rest } = req;
      return sendOrder(client, rest);
    }
    // A 404 from something that is not ai-space is not "this Space has no Orders".
    if (r.problem.kind === "unsupported") {
      const id = await client.identify();
      if (!id.ok) return id;
    }
    return r;
  }
  const order = r.data.order ?? {};
  if (typeof order.id !== "number") return { ok: false, problem: { kind: "error", message: "unexpected answer" } };
  return { ok: true, data: { orderId: order.id, label: typeof r.data.label === "string" ? r.data.label : `#${order.id}`, topic: typeof order.topic === "number" ? order.topic : null, created: r.data.created !== false } };
}
