/**
 * One conversation of the assistant widget with the app's agent (docs/assistant.md#the-widget): the
 * panel's chat routes under `/_space/assistant` (and `?machine=` on another machine), followed with
 * the panel's own stream reader (run-follow.ts) and step model (space/agents/steps.ts), so a reply here is
 * what the panel's chat would show. A message sent while a turn runs goes into it (steer); one the
 * runtime cannot take waits and is sent next. Without React: the drawer subscribes.
 */
import type { Card } from "../../space/agents/cards.ts";
import { type ChatStep, ChatSteps, historySteps, type HistoryStep, ReplyActivity } from "../../space/agents/steps.ts";
import type { ShownCard } from "../ChatCards.tsx";
import { isFields } from "../../space/decode.ts";
import type { ApprovalScope } from "../../space/runtimes/types.ts";
import { requestId } from "../request-id.ts";
import { followRun, postAnswer, routeAt, steerRun, stopRunAt } from "../run-follow.ts";
import { AnswerLost, postOf, sendOnce } from "../send-once.ts";
import { type Anchor, type ChatImage, carriedParts, chatBody, parseAnchor, parseAttached, type Turn } from "./rules.ts";

export type StatusLine = { key: string; vars?: Record<string, string> } | null;
export type UserMsg = { role: "user"; text: string; images?: ChatImage[]; carried: ReturnType<typeof carriedParts>; queued?: boolean };
/** `id`: of a reply made here, which a running turn writes to wherever it stands by then. */
export type AiMsg = { role: "ai"; id?: number; steps: ChatStep[]; cards: ShownCard[]; live: boolean; status: StatusLine; note?: string; failed?: boolean; retry?: Turn; historic?: boolean; pending?: string[] };
export type Msg = UserMsg | AiMsg;

export type ConvState = {
  sid: string | null;
  msgs: Msg[];
  busy: boolean;
  /** The page context the conversation began with (sent on its first turn, or its session's stored one); null without. */
  anchor: Anchor | null;
  /** The first turn went out: the anchor is fixed now. */
  started: boolean;
  stopping: boolean;
};

const text = (v: unknown) => (typeof v === "string" ? v : "");

/** A restored transcript (`GET …/sessions/:sid`) as messages, and the anchor the session began with. */
export function fromTranscript(raw: unknown): { msgs: Msg[]; anchor: Anchor | null } {
  const o = isFields(raw) ? raw : {};
  const anchor = parseAnchor(o.context);
  let first = true;
  const msgs = (Array.isArray(o.messages) ? o.messages : []).flatMap((m): Msg[] => {
    if (!isFields(m)) return [];
    if (m.role === "user") {
      const carried = carriedParts({ context: first && !!anchor, attached: parseAttached(m.attached) });
      first = false;
      const images = Array.isArray(m.images) ? m.images.filter((i): i is ChatImage => isFields(i) && typeof i.data === "string" && typeof i.mediaType === "string" && typeof i.name === "string") : [];
      return [{ role: "user", text: text(m.text), ...(images.length ? { images } : {}), carried }];
    }
    if (m.role !== "ai") return [];
    const raws = Array.isArray(m.steps) ? m.steps.filter((s): s is HistoryStep => isFields(s) && (s.kind === "text" || s.kind === "tool" || s.kind === "notice")) : [];
    const steps = raws.length ? historySteps(raws) : text(m.text) ? [{ id: "history:0", kind: "text" as const, name: "", text: text(m.text), output: "", state: "completed" as const }] : [];
    const cards: ShownCard[] = (Array.isArray(m.cards) ? m.cards : []).filter((c): c is Card => isFields(c)).map((card, index) => ({ card, index }));
    return [{ role: "ai", steps, cards, live: false, status: null, historic: true }];
  });
  return { msgs, anchor };
}

export class Conversation {
  state: ConvState = { sid: null, msgs: [], busy: false, anchor: null, started: false, stopping: false };
  private listeners = new Set<() => void>();
  private ctrl: AbortController | null = null;
  private runId: string | null = null;
  private queue: Turn[] = [];
  private stopAsked = false;
  /** Bumped on every reset: a turn of an earlier conversation no longer writes into this one. */
  private epoch = 0;
  /** Bumped when another conversation is asked for: only the last one asked for is opened. */
  private opening = 0;
  private replies = 0;

  /** `base`: the routes' base (rules.ts `baseFor`); `model`: what a new turn names; `t`: a panel string in the page's language. */
  constructor(readonly base: string, private model: () => string, private t: (key: string) => string, private onSettled?: () => void) {}

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private set(patch: Partial<ConvState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of [...this.listeners]) fn();
  }
  private updateAi(id: number | undefined, epoch: number, fn: (m: AiMsg) => AiMsg) {
    if (epoch !== this.epoch || id === undefined) return;
    const index = this.state.msgs.findLastIndex((m) => m.role === "ai" && m.id === id);
    const cur = this.state.msgs[index];
    if (!cur || cur.role !== "ai") return;
    const msgs = this.state.msgs.slice();
    msgs[index] = fn(cur);
    this.set({ msgs });
  }

  /** Sends a turn: a new one, or into the running one (steer); a message the running turn cannot take waits. */
  async send(turn: Turn): Promise<void> {
    const carried = carriedParts({ context: !!turn.context, attached: turn.attach ?? null });
    if (turn.context) this.set({ anchor: turn.context });
    if (this.state.busy) {
      const epoch = this.epoch;
      const failed = this.runId ? await steerRun(this.base, this.runId, turn.message, turn.images, turn.attach).catch((e: unknown) => e) : "no run yet";
      if (failed instanceof AnswerLost) {
        // Neither the running turn's nor the next one's for sure: the person decides, with Retry.
        if (epoch === this.epoch) this.set({ msgs: [...this.state.msgs, { role: "user", text: turn.message, ...(turn.images?.length ? { images: turn.images } : {}), carried }, { role: "ai", steps: [], cards: [], live: false, status: null, note: `⚠️ ${this.t("chat.mayHave")}`, failed: true, retry: turn }] });
        return;
      }
      if (!failed) {
        // Shown in the running reply only, as the panel does: waiting until the agent reads it, then as the
        // reply's own steer step. A bubble of its own would repeat it, below the reply it went into.
        const live = this.state.msgs.findLast((m) => m.role === "ai" && m.live);
        if (live?.role === "ai") this.updateAi(live.id, this.epoch, (m) => ({ ...m, pending: [...(m.pending ?? []), turn.message || `🖼 ×${turn.images?.length ?? 0}`] }));
        return;
      }
      if (epoch !== this.epoch) return;
      // The turn ended while it was asked: nothing is left to wait for.
      if (!this.state.busy) return this.send(turn);
      this.queue.push(turn);
      this.pushUser({ role: "user", text: turn.message, ...(turn.images?.length ? { images: turn.images } : {}), carried, queued: true });
      return;
    }
    this.pushUser({ role: "user", text: turn.message, ...(turn.images?.length ? { images: turn.images } : {}), carried });
    await this.drain(turn);
  }

  private pushUser(m: UserMsg) {
    this.set({ msgs: [...this.state.msgs, m], started: true });
  }

  /** Sends a failed turn again, as it was (its context too while the conversation has no session yet). */
  async retry(index: number): Promise<void> {
    const m = this.state.msgs[index];
    if (!m || m.role !== "ai" || !m.retry || this.state.busy) return;
    const turn = { ...m.retry, ...(this.state.sid ? { context: undefined } : {}) };
    this.set({ msgs: this.state.msgs.filter((_, i) => i !== index) });
    await this.drain(turn);
  }

  private async drain(first: Turn) {
    this.set({ busy: true });
    let next: Turn | undefined = first;
    while (next) {
      const epoch = this.epoch;
      await this.runTurn(next, epoch);
      if (epoch !== this.epoch) return;
      next = this.nextQueued();
    }
    this.set({ busy: false, stopping: false });
    this.onSettled?.();
  }

  /** Takes the message that waited longest, its bubble no longer marked; a stop asked of the turn before is over. */
  private nextQueued(): Turn | undefined {
    const next = this.queue.shift();
    if (!next) return undefined;
    const msgs = this.state.msgs.map((m) => (m.role === "user" && m.queued && m.text === next.message ? { ...m, queued: false } : m));
    this.set({ msgs, stopping: false });
    return next;
  }

  /** What a run's events do to its reply, for a turn sent here and for one followed; `failed`: the run ended in an error. */
  private reader(id: number, epoch: number, steps: ChatSteps) {
    const activity = new ReplyActivity();
    const upd = (fn: (m: AiMsg) => AiMsg) => this.updateAi(id, epoch, fn);
    let failed = false;
    const handle = (ev: Record<string, unknown>) => {
      steps.apply(ev as Parameters<ChatSteps["apply"]>[0]);
      const snapshot = steps.snapshot();
      const status = activity.next(ev as Parameters<ReplyActivity["next"]>[0], snapshot);
      upd((m) => ({ ...m, steps: snapshot, ...(status !== undefined ? { status: status && (status.key === "chat.running" ? { key: status.key, vars: { name: status.name } } : { key: status.key }) } : {}) }));
      if (ev.type === "cards" && Array.isArray(ev.cards)) {
        const token = typeof ev.token === "string" ? ev.token : undefined;
        const shown: ShownCard[] = ev.cards.filter((c): c is Card => isFields(c)).map((card, i) => ({ card, index: i, ...(token ? { token } : {}) }));
        upd((m) => ({ ...m, cards: [...m.cards, ...shown] }));
      } else if (ev.type === "steer") {
        upd((m) => {
          const pending = m.pending ?? [];
          const at = pending.findIndex((p) => p.trim() === text(ev.text).trim());
          return { ...m, pending: pending.filter((_, i) => i !== (at >= 0 ? at : 0)) };
        });
      } else if (ev.type === "approval_request") {
        upd((m) => ({ ...m, status: { key: Array.isArray(ev.questions) && ev.questions.length ? "chat.waitingAnswer" : "chat.waitingApproval" } }));
      } else if (ev.type === "system" && ev.subtype === "init" && typeof ev.session_id === "string") {
        if (epoch === this.epoch) this.set({ sid: ev.session_id });
      } else if (ev.type === "result") {
        if (typeof ev.session_id === "string" && epoch === this.epoch) this.set({ sid: ev.session_id });
        if (ev.is_error) { failed = true; upd((m) => ({ ...m, note: text(ev.result) || text(ev.subtype) || "error" })); }
      } else if (ev.type === "error") {
        if (ev.status === "stopped") upd((m) => ({ ...m, note: "chat.interrupted" }));
        else { failed = true; upd((m) => ({ ...m, note: `⚠️ ${text(ev.error)}` })); }
      }
    };
    return { handle, failed: () => failed };
  }

  private async runTurn(turn: Turn, epoch: number) {
    const id = ++this.replies;
    this.set({ msgs: [...this.state.msgs, { role: "ai", id, steps: [], cards: [], live: true, status: { key: "chat.starting" } }] });
    const steps = new ChatSteps();
    const ctrl = (this.ctrl = new AbortController());
    this.runId = null;
    this.stopAsked = false;
    const upd = (fn: (m: AiMsg) => AiMsg) => this.updateAi(id, epoch, fn);
    const { handle, failed } = this.reader(id, epoch, steps);
    let broken = false;
    const reconnecting = () => upd((m) => ({ ...m, status: { key: "chat.reconnecting" } }));
    // Asked for again after its answer was lost, it is the same message still.
    const request = turn.requestId ?? requestId();
    let again = turn;
    try {
      await followRun(this.base, null, handle, {
        signal: ctrl.signal,
        start: (signal) =>
          sendOnce(postOf(routeAt(this.base, "/chat"), chatBody(turn, this.state.sid, this.model()), request), { signal, onLost: reconnecting }),
        onResponse: (run) => {
          this.runId ||= run;
          if (this.stopAsked && this.runId) void stopRunAt(this.base, this.runId).catch(() => {});
        },
        onRetry: reconnecting,
        lost: () => this.t("chat.streamLost"),
      });
    } catch (e) {
      const err = e as Error;
      if (err.name === "AbortError") upd((m) => ({ ...m, note: "chat.detached" }));
      else {
        broken = true;
        const unknown = err instanceof AnswerLost;
        again = { ...turn, requestId: unknown ? request : undefined };
        upd((m) => ({ ...m, note: `⚠️ ${unknown ? this.t("chat.mayHave") : err.message || String(err)}` }));
      }
    }
    steps.finish();
    const snapshot = steps.snapshot();
    upd((m) => ({ ...m, steps: snapshot, live: false, status: null, pending: [], ...(broken || failed() ? { failed: true, retry: again } : {}) }));
    if (this.ctrl === ctrl) this.ctrl = null;
    this.runId = null;
  }

  /** Stops the running turn on the Space; before the Space named it, as soon as it does. */
  async stop(): Promise<string | null> {
    if (!this.state.busy) return null;
    this.queue = [];
    this.set({ stopping: true, msgs: this.state.msgs.filter((m) => !(m.role === "user" && m.queued)) });
    if (!this.runId) { this.stopAsked = true; return null; }
    try { await stopRunAt(this.base, this.runId); return null; } catch (e) { this.set({ stopping: false }); return (e as Error).message; }
  }

  answer(requestId: string, decision: "allow" | "deny", answers?: Record<string, string[]>, scope?: ApprovalScope): Promise<string | null> {
    if (!this.runId) return Promise.resolve("no run");
    return postAnswer(this.base, this.runId, requestId, decision, answers, scope);
  }

  /** Opens a past conversation: its transcript and the anchor it began with; a turn running on it is followed. */
  async restore(sid: string): Promise<void> {
    // What is open now stays, its running turn too, until the other one has come.
    const mine = ++this.opening;
    const r = await fetch(routeAt(this.base, `/sessions/${encodeURIComponent(sid)}`));
    const raw: unknown = await r.json().catch(() => null);
    // A new conversation, or another past one, was opened meanwhile.
    if (mine !== this.opening) return;
    if (!r.ok) throw new Error((isFields(raw) && typeof raw.error === "string" && raw.error) || `HTTP ${r.status}`);
    const { msgs, anchor } = fromTranscript(raw);
    this.detach();
    this.set({ sid, msgs, anchor, started: true, busy: false, stopping: false });
    void this.followRunning(sid);
  }

  /** A turn still running on the session (begun before the page reloaded, or elsewhere): followed from its start. */
  private async followRunning(sid: string) {
    const epoch = this.epoch;
    const r = await fetch(routeAt(this.base, "/runs?recent=1800")).catch(() => null);
    const raw: unknown = r ? await r.json().catch(() => null) : null;
    const runs = isFields(raw) && Array.isArray(raw.runs) ? raw.runs.filter(isFields) : [];
    const run = runs.find((x) => x.status === "running" && (x.sessionId === sid || x.sid === sid));
    if (!run || typeof run.id !== "string" || epoch !== this.epoch) return;
    const message = text(run.message);
    // The transcript may already hold the running turn: cut it at the turn's own message.
    const own = message.trim();
    const at = own ? this.state.msgs.findLastIndex((m) => m.role === "user" && m.text.includes(own)) : -1;
    const msgs = at >= 0 ? this.state.msgs.slice(0, at) : this.state.msgs;
    // The transcript's own copy of the message, when it has one, keeps its marks (the context it carried, its pictures).
    const cut = at >= 0 ? this.state.msgs[at] : undefined;
    const mine: UserMsg = cut?.role === "user" ? { ...cut, text: message } : { role: "user", text: message, carried: [] };
    this.set({ msgs: message ? [...msgs, mine] : msgs, busy: true });
    const id = ++this.replies;
    this.set({ msgs: [...this.state.msgs, { role: "ai", id, steps: [], cards: [], live: true, status: { key: "chat.reconnecting" } }] });
    const steps = new ChatSteps();
    const { handle, failed } = this.reader(id, epoch, steps);
    const ctrl = (this.ctrl = new AbortController());
    this.runId = run.id;
    try {
      await followRun(this.base, run.id, handle, { signal: ctrl.signal });
    } catch { /* left or lost: what came is shown */ }
    steps.finish();
    this.updateAi(id, epoch, (m) => ({ ...m, steps: steps.snapshot(), live: false, status: null, pending: [], ...(failed() ? { failed: true } : {}) }));
    if (epoch !== this.epoch) return;
    this.runId = null;
    const next = this.nextQueued();
    if (next) await this.drain(next);
    else this.set({ busy: false, stopping: false });
  }

  /** Lets go of the running turn's stream (the turn goes on on the Space). */
  detach() {
    this.epoch++;
    this.opening++;
    this.ctrl?.abort();
    this.ctrl = null;
    this.runId = null;
    this.queue = [];
  }

  /** A new conversation: the running turn is left to finish on the Space. */
  reset() {
    this.detach();
    this.set({ sid: null, msgs: [], busy: false, anchor: null, started: false, stopping: false });
  }
}
