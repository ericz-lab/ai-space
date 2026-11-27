/**
 * The things (Orders topics) of the connected Space, for the bridge: list, open, answer, send
 * again, delete, a screenshot. Routes as `src/space/orders/api.ts` and `src/space/agents/api.ts`
 * of the Space define them (docs/orders.md). No Electron here.
 */
import type { Decision } from "../shared/ipc.ts";
import { resendTarget, resultOf } from "../shared/things.ts";
import type { Order, Result, Topic, TopicDetail, TopicItem, TranscriptMessage } from "../shared/types.ts";
import { ApprovalTracker } from "./approvals.ts";
import type { SpaceClient } from "./space-client.ts";

const DIRECTOR_BASE = "/api/agents/space/director";
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE = 5 * 1024 * 1024;
const SAID_CONCURRENCY = 4;
const MAX_SAID = 300;

type ListAnswer = { topics?: Topic[] };
type TopicAnswer = { topic: Topic; orders: Order[] };

export class OrdersService {
  readonly approvals: ApprovalTracker;
  /** The first order's words per topic, kept while the topic's last activity is the same. */
  private said = new Map<number, { at: string; text: string }>();

  constructor(
    private readonly client: SpaceClient,
    onChange: () => void,
  ) {
    this.approvals = new ApprovalTracker(client, onChange);
  }

  /** The unarchived topics (`GET /api/orders`), with what each waits on. 404 = no Orders on this Space. */
  async list(opts: { said?: boolean } = {}): Promise<Result<TopicItem[]>> {
    const r = await this.client.json<ListAnswer>("GET", "/api/orders", undefined, { orders: true });
    if (!r.ok) {
      // A 404 from something that is not ai-space is not "unsupported".
      if (r.problem.kind === "unsupported") {
        const id = await this.client.identify();
        if (!id.ok) return id;
      }
      return r;
    }
    const topics = Array.isArray(r.data.topics) ? r.data.topics.filter(isTopic) : [];
    this.approvals.sync(topics);
    const items: TopicItem[] = topics.map((topic) => ({ topic, approvals: this.approvals.approvalsOf(topic.id) }));
    if (opts.said) await this.fillSaid(items);
    return { ok: true, data: items };
  }

  async detail(id: number): Promise<Result<TopicDetail>> {
    const r = await this.client.json<TopicAnswer>("GET", `/api/orders/topics/${id}`, undefined);
    if (!r.ok) return r;
    if (!isTopic(r.data.topic)) return { ok: false, problem: { kind: "error", message: "unexpected answer" } };
    const topic = r.data.topic;
    this.approvals.ensure(topic);
    const orders = Array.isArray(r.data.orders) ? r.data.orders.filter(isOrder) : [];
    let result: string | null = null;
    if (topic.sessionId) {
      const s = await this.client.json<{ messages?: TranscriptMessage[] }>("GET", `${DIRECTOR_BASE}/sessions/${encodeURIComponent(topic.sessionId)}`);
      // A transcript the runtime no longer has is no result, not a failure of the page.
      if (s.ok && Array.isArray(s.data.messages)) result = resultOf(s.data.messages);
    }
    if (result === null && topic.state !== "working" && topic.summary.trim()) result = topic.summary;
    return { ok: true, data: { topic, orders, result, approvals: this.approvals.approvalsOf(topic.id) } };
  }

  async answer(key: string, decision: Decision, answers?: Record<string, string[]>): Promise<Result<true>> {
    const at = this.approvals.find(key);
    if (!at) return { ok: false, problem: { kind: "gone", message: "this is no longer waiting for an answer" } };
    const r = await this.client.json("POST", `${at.base}/runs/${encodeURIComponent(at.runId)}/approvals/${encodeURIComponent(at.requestId)}`, { decision, ...(answers ? { answers } : {}) });
    if (!r.ok) return r;
    this.approvals.resolved(key);
    return { ok: true, data: true };
  }

  /** Send the topic's order again: one still waiting, else the newest (`POST /api/orders/:id/resend`). */
  async resend(topicId: number): Promise<Result<true>> {
    const d = await this.client.json<TopicAnswer>("GET", `/api/orders/topics/${topicId}`);
    if (!d.ok) return d;
    const target = resendTarget((d.data.orders ?? []).filter(isOrder));
    if (target === null) return { ok: false, problem: { kind: "gone", message: "nothing to send again" } };
    const r = await this.client.json("POST", `/api/orders/${target}/resend`, {});
    return r.ok ? { ok: true, data: true } : r;
  }

  /**
   * Delete a thing. The Space has no route that deletes a topic: the topic is archived first (so it
   * leaves every list at once), then each of its orders and their screenshots is deleted.
   */
  async remove(topicId: number): Promise<Result<true>> {
    const d = await this.client.json<TopicAnswer>("GET", `/api/orders/topics/${topicId}`);
    if (!d.ok) return d;
    const a = await this.client.json("PATCH", `/api/orders/topics/${topicId}`, { archived: true });
    if (!a.ok) return a;
    for (const o of (d.data.orders ?? []).filter(isOrder)) {
      const r = await this.client.json("DELETE", `/api/orders/${o.id}`);
      if (!r.ok && r.problem.kind !== "gone") return r;
    }
    this.said.delete(topicId);
    return { ok: true, data: true };
  }

  /** An order's screenshot as a data: URL, for an <img> under a CSP that allows only data: images. */
  async image(orderId: number): Promise<Result<string>> {
    const r = await this.client.bytes(`/api/orders/${orderId}/image`, MAX_IMAGE);
    if (!r.ok) return r;
    if (!IMAGE_TYPES.has(r.data.mime)) return { ok: false, problem: { kind: "error", message: "not a picture" } };
    return { ok: true, data: `data:${r.data.mime};base64,${Buffer.from(r.data.data).toString("base64")}` };
  }

  stop(): void {
    this.approvals.stopAll();
  }

  private async fillSaid(items: TopicItem[]): Promise<void> {
    const missing = items.filter((it) => this.said.get(it.topic.id)?.at !== it.topic.lastActiveAt).slice(0, MAX_SAID);
    let next = 0;
    const worker = async () => {
      while (next < missing.length) {
        const it = missing[next++]!;
        const d = await this.client.json<TopicAnswer>("GET", `/api/orders/topics/${it.topic.id}`);
        if (!d.ok) continue;
        const first = [...(d.data.orders ?? []).filter(isOrder)].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id)[0];
        this.said.set(it.topic.id, { at: it.topic.lastActiveAt, text: first?.text.trim() ?? "" });
      }
    };
    await Promise.all(Array.from({ length: SAID_CONCURRENCY }, worker));
    for (const it of items) {
      const s = this.said.get(it.topic.id);
      if (s?.text) it.said = s.text;
    }
  }
}

function isTopic(t: unknown): t is Topic {
  if (!t || typeof t !== "object") return false;
  const o = t as Record<string, unknown>;
  if (typeof o.id !== "number" || typeof o.title !== "string" || typeof o.state !== "string" || typeof o.lastActiveAt !== "string") return false;
  if (typeof o.summary !== "string") o.summary = "";
  return true;
}

function isOrder(o: unknown): o is Order {
  if (!o || typeof o !== "object") return false;
  const x = o as Record<string, unknown>;
  return typeof x.id === "number" && typeof x.text === "string" && typeof x.createdAt === "string";
}
