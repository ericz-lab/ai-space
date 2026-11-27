/**
 * What a thing waits on, read from the runs themselves: the Space's topic list says a topic
 * `needs-you` and gives `asking` lines, but the approval's id (needed to answer it) only travels
 * on the run's event stream (`approval_request` / `approval_resolved`,
 * `GET /api/agents/:app/:agent/runs/:id/events?after=<seq>`). For every needs-you topic this
 * follows the Director's run, and each delegation of it that is `waiting` (a delegate's approval
 * is answered on the delegate's own run, docs/orders.md#in-the-chat-view). No Electron here.
 */
import type { Approval, Delegation, Question, Topic } from "../shared/types.ts";
import type { SpaceClient } from "./space-client.ts";
import { SseParser } from "./sse.ts";

const DIRECTOR = "space/director";
const RETRY_MS = 10_000;
const MAX_FOLLOWS = 16;

/** The route base of an agent's runs: this Space's, or a peer's through the hub. */
export function agentBase(agent: string, machine?: string | null): string | null {
  const parts = agent.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const [app, name] = parts.slice(-2) as [string, string];
  const enc = encodeURIComponent;
  return `${machine ? `/api/peers/${enc(machine)}` : "/api"}/agents/${enc(app)}/${enc(name)}`;
}

type Target = { id: string; topicId: number; base: string; runId: string; delegate: boolean };

/** The runs to follow for a list of topics. */
export function followTargets(topics: readonly Topic[]): Target[] {
  const out: Target[] = [];
  for (const tp of topics) {
    if (tp.state !== "needs-you" || tp.archived) continue;
    if (tp.runId) out.push({ id: `${DIRECTOR}:${tp.runId}`, topicId: tp.id, base: agentBase(DIRECTOR)!, runId: tp.runId, delegate: false });
    for (const d of tp.delegations ?? ([] as Delegation[])) {
      if (d.state !== "waiting" || !d.to?.runId) continue;
      const base = agentBase(d.to.agent, d.to.machine || null);
      if (base) out.push({ id: `${base}:${d.to.runId}`, topicId: tp.id, base, runId: d.to.runId, delegate: true });
    }
  }
  return out.slice(0, MAX_FOLLOWS);
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

function questionsOf(v: unknown): Question[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Question[] = [];
  for (const q of v) {
    if (!q || typeof q !== "object") continue;
    const o = q as Record<string, unknown>;
    out.push({
      id: str(o.id) || str(o.question),
      header: str(o.header),
      question: str(o.question),
      multiSelect: o.multiSelect === true,
      options: Array.isArray(o.options) ? o.options.filter((x) => x && typeof x === "object").map((x) => ({ label: str((x as Record<string, unknown>).label), description: str((x as Record<string, unknown>).description) })) : [],
    });
  }
  return out.length ? out : undefined;
}

/** Apply one run event to the open approvals of that run (keyed by request id). */
export function applyEvent(open: Map<string, Approval>, ev: unknown, target: Pick<Target, "id" | "topicId" | "delegate">): boolean {
  if (!ev || typeof ev !== "object") return false;
  const e = ev as Record<string, unknown>;
  const id = str(e.id);
  if (e.type === "approval_request" && id) {
    if (open.has(id)) return false;
    const questions = questionsOf(e.questions);
    open.set(id, { key: `${target.id}#${id}`, topicId: target.topicId, requestId: id, tool: str(e.tool), title: str(e.title), detail: str(e.detail), ...(questions ? { questions } : {}), delegate: target.delegate });
    return true;
  }
  if (e.type === "approval_resolved" && id) return open.delete(id);
  return false;
}

type Follow = Target & { open: Map<string, Approval>; ctrl: AbortController; ended: boolean; failedAt: number };

export class ApprovalTracker {
  private follows = new Map<string, Follow>();

  constructor(
    private readonly client: SpaceClient,
    private readonly onChange: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** Follow what the topics wait on now; stop following what they no longer do. */
  sync(topics: readonly Topic[]): void {
    const wanted = new Map(followTargets(topics).map((t) => [t.id, t]));
    for (const [id, f] of this.follows) {
      if (!wanted.has(id)) {
        f.ctrl.abort();
        this.follows.delete(id);
        if (f.open.size) this.onChange();
      }
    }
    for (const [id, t] of wanted) {
      const f = this.follows.get(id);
      if (f && (f.ended || !f.failedAt || this.now() - f.failedAt < RETRY_MS)) continue;
      if (f) this.follows.delete(id);
      this.start(t);
    }
  }

  /** Also follow what one topic waits on (an opened thing), leaving the other follows as they are. */
  ensure(topic: Topic): void {
    for (const t of followTargets([topic])) {
      const f = this.follows.get(t.id);
      if (f && (f.ended || !f.failedAt || this.now() - f.failedAt < RETRY_MS)) continue;
      if (f) this.follows.delete(t.id);
      this.start(t);
    }
  }

  approvalsOf(topicId: number): Approval[] {
    const out: Approval[] = [];
    for (const f of this.follows.values()) if (f.topicId === topicId) out.push(...f.open.values());
    return out;
  }

  /** Where an approval is answered, from its key; undefined when it is not open (any more). */
  find(key: string): { base: string; runId: string; requestId: string } | undefined {
    for (const f of this.follows.values()) {
      for (const a of f.open.values()) if (a.key === key) return { base: f.base, runId: f.runId, requestId: a.requestId };
    }
    return undefined;
  }

  /** It was answered here: drop it without waiting for the stream to say so. */
  resolved(key: string): void {
    for (const f of this.follows.values()) {
      for (const [rid, a] of f.open) if (a.key === key) f.open.delete(rid);
    }
  }

  stopAll(): void {
    for (const f of this.follows.values()) f.ctrl.abort();
    this.follows.clear();
  }

  private start(t: Target): void {
    const f: Follow = { ...t, open: new Map(), ctrl: new AbortController(), ended: false, failedAt: 0 };
    this.follows.set(t.id, f);
    void this.run(f);
  }

  private async run(f: Follow): Promise<void> {
    const parser = new SseParser();
    let tries = 0;
    while (!f.ctrl.signal.aborted && !f.ended) {
      try {
        const r = await this.client.stream(`${f.base}/runs/${encodeURIComponent(f.runId)}/events?after=${parser.lastSeq}`, f.ctrl.signal);
        parser.reset();
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          tries = 0;
          let changed = false;
          for (const ev of parser.push(dec.decode(value, { stream: true }))) {
            if ((ev as { type?: unknown })?.type === "done") {
              f.ended = true;
              if (f.open.size) {
                f.open.clear();
                changed = true;
              }
            } else if (applyEvent(f.open, ev, f)) changed = true;
          }
          if (changed) this.onChange();
        }
      } catch (e) {
        if (f.ctrl.signal.aborted) return;
        const status = (e as { problem?: { status?: number } }).problem?.status;
        // An unknown run (404) has nothing to wait on; anything else is tried again later.
        if (status === 404) f.ended = true;
        else if (++tries > 3) {
          f.failedAt = this.now();
          return;
        }
      }
      if (!f.ended && !f.ctrl.signal.aborted) await new Promise((res) => setTimeout(res, 500 * (tries + 1)));
    }
  }
}
