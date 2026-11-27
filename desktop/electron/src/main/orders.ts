/**
 * The things (Orders topics) of the connected Space, for the bridge: list, open as a thread,
 * answer, stop, send again, delete, a screenshot. Routes as `src/space/orders/api.ts`,
 * `src/space/agents/api.ts` and `src/space/agents/delegations-api.ts` of the Space define them
 * (docs/orders.md). No Electron here.
 */
import type { Lang } from "../shared/i18n.ts";
import type { Decision } from "../shared/ipc.ts";
import { resendTarget } from "../shared/things.ts";
import { assembleThread, currentStep, type RunTimes, type StopTarget } from "../shared/thread.ts";
import type { Delegation, Order, Result, ThreadView, Topic, TopicItem, TranscriptMessage } from "../shared/types.ts";
import { ApprovalTracker } from "./approvals.ts";
import { LiveRuns } from "./live-runs.ts";
import type { SpaceClient } from "./space-client.ts";

const DIRECTOR_BASE = "/api/agents/space/director";
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE = 5 * 1024 * 1024;
const SAID_CONCURRENCY = 4;
const MAX_SAID = 300;
/** The Director's runs read for a thread: the newest this many, of every topic. */
const RUNS_LIMIT = 200;

type ListAnswer = { topics?: Topic[] };
type TopicAnswer = { topic: Topic; orders: Order[]; delegations?: Delegation[]; transcript?: { lines?: { at: string; who: string; text: string }[] } };
type RunAnswer = { id?: unknown; sessionId?: unknown; sid?: unknown; status?: unknown; startedAt?: unknown; finishedAt?: unknown; message?: unknown };

/** What a thread needs beside the topic: the apps' and the members' names in the page's language. */
export type ThreadContext = { lang: Lang; apps: () => Promise<Record<string, string>>; members: () => Promise<Record<string, string>> };

export class OrdersService {
  readonly approvals: ApprovalTracker;
  readonly live: LiveRuns;
  /** The first order's words per topic, kept while the topic's last activity is the same. */
  private said = new Map<number, { at: string; text: string }>();

  constructor(
    private readonly client: SpaceClient,
    onChange: () => void,
  ) {
    this.approvals = new ApprovalTracker(client, onChange);
    this.live = new LiveRuns(client, onChange);
  }

  /**
   * The unarchived topics (`GET /api/orders`), with what each waits on, the first words said in
   * each, and a working one's current step. 404 = no Orders on this Space.
   */
  async list(opts: { said?: boolean; apps?: () => Promise<Record<string, string>> } = {}): Promise<Result<TopicItem[]>> {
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
    const working = topics.filter((t) => t.state === "working" && t.runId && !t.archived);
    this.live.sync(working.map((t) => t.runId!));
    const apps = working.length && opts.apps ? await opts.apps() : {};
    const items: TopicItem[] = topics.map((topic) => {
      const live = topic.state === "working" ? this.live.turn(topic.runId) : null;
      const step = live && this.live.running(topic.runId) ? currentStep(live.calls, apps) : null;
      return { topic, approvals: this.approvals.approvalsOf(topic.id), ...(step ? { step } : {}) };
    });
    if (opts.said) await this.fillSaid(items);
    return { ok: true, data: items };
  }

  /**
   * A thing as a thread (shared/thread.ts): the topic with its orders and delegations, the
   * Director's transcript and runs of its session, what waits for the person, and the running
   * turn's work so far. A transcript or run list the Space cannot give leaves those parts out; only
   * the topic itself is required.
   */
  async detail(id: number, ctx: ThreadContext): Promise<Result<ThreadView>> {
    const r = await this.client.json<TopicAnswer>("GET", `/api/orders/topics/${id}`, undefined);
    if (!r.ok) return r;
    if (!isTopic(r.data.topic)) return { ok: false, problem: { kind: "error", message: "unexpected answer" } };
    const topic = r.data.topic;
    this.approvals.ensure(topic);
    if (topic.state === "working" && topic.runId) this.live.ensure(topic.runId);
    const orders = Array.isArray(r.data.orders) ? r.data.orders.filter(isOrder) : [];
    const delegations = Array.isArray(r.data.delegations) ? r.data.delegations.filter(isDelegation) : [];
    const sid = topic.sessionId;
    const [s, runs, apps, members] = await Promise.all([
      sid ? this.client.json<{ messages?: TranscriptMessage[] }>("GET", `${DIRECTOR_BASE}/sessions/${encodeURIComponent(sid)}`) : null,
      sid ? this.client.json<{ runs?: RunAnswer[] }>("GET", `${DIRECTOR_BASE}/runs?limit=${RUNS_LIMIT}`) : null,
      ctx.apps(),
      ctx.members(),
    ]);
    // A transcript the runtime no longer has is no thread of work, not a failure of the page.
    const messages = s?.ok && Array.isArray(s.data.messages) ? s.data.messages : null;
    const own = new Set(orders.map((o) => o.runId).filter(Boolean));
    const times: RunTimes[] = runs?.ok && Array.isArray(runs.data.runs) ? runs.data.runs.map(runTimes).filter((x): x is RunTimes & { session: string | null } => !!x && (x.session === sid || own.has(x.id))) : [];
    const imported = Array.isArray(r.data.transcript?.lines) ? r.data.transcript.lines.filter((l) => l && typeof l.text === "string" && typeof l.who === "string" && typeof l.at === "string") : [];
    const items = assembleThread({
      topic,
      orders,
      messages,
      runs: times,
      delegations,
      approvals: this.approvals.approvalsOf(topic.id),
      live: this.live.turn(topic.runId),
      imported,
      apps,
      members,
    });
    return { ok: true, data: { topic, items, resend: resendTarget(orders) } };
  }

  /** 停下: the Director's running turn (`POST <director>/runs/:id/stop`) or a helper's work (`POST /api/delegations/:id/stop`). */
  async stop(target: StopTarget): Promise<Result<true>> {
    const path = target.kind === "run" ? `${DIRECTOR_BASE}/runs/${encodeURIComponent(target.runId)}/stop` : `/api/delegations/${target.id}/stop`;
    const r = await this.client.json("POST", path, {});
    return r.ok ? { ok: true, data: true } : r;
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
   * Delete a thing (the page asked the person first). The Space has no route that deletes a topic:
   * the topic is archived first (so it leaves every list at once), then each of its orders and
   * their screenshots is deleted.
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

  stopAll(): void {
    this.approvals.stopAll();
    this.live.stopAll();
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

function isDelegation(d: unknown): d is Delegation {
  if (!d || typeof d !== "object") return false;
  const x = d as Record<string, unknown>;
  const to = x.to as Record<string, unknown> | undefined;
  return typeof x.id === "number" && typeof x.state === "string" && !!to && typeof to === "object" && typeof to.role === "string";
}

function runTimes(r: RunAnswer): (RunTimes & { session: string | null }) | null {
  if (!r || typeof r.id !== "string" || typeof r.startedAt !== "number" || typeof r.status !== "string") return null;
  const session = typeof r.sid === "string" ? r.sid : typeof r.sessionId === "string" ? r.sessionId : null;
  return { id: r.id, startedAt: r.startedAt, finishedAt: typeof r.finishedAt === "number" ? r.finishedAt : null, status: r.status, message: typeof r.message === "string" ? r.message.slice(0, 200) : "", session };
}

function isOrder(o: unknown): o is Order {
  if (!o || typeof o !== "object") return false;
  const x = o as Record<string, unknown>;
  return typeof x.id === "number" && typeof x.text === "string" && typeof x.createdAt === "string";
}
