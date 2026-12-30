import { DIRECTOR_AGENT } from "../agents/builtin.ts";
import { nextRunAt } from "../scheduler/schedule.ts";
import { isTimezone } from "../shortcuts/time.ts";
import type { TeamStore } from "../team/store.ts";
import { MAX_SCHEDULES, PROPOSE_SYSTEM, PROPOSE_TIMEOUT_MS, SCHEDULE_INTO, SCHEDULE_TICK_MS, type OrderSchedule, type Proposal, type ScheduleInto, checkScheduleText, parseOrderSchedule, parseProposal, proposePrompt, scheduleClientId, scheduleTopicTitle, tellsDone } from "./schedules.ts";
import type { OrdersStore } from "./store.ts";
import { type Order, OrdersError, type Topic, runtimeOf } from "./types.ts";

/**
 * Scheduled orders (docs/orders.md#scheduled-orders), the service side: the owner's routes over
 * `order_schedules` (orders/schedules.ts), the ticker that gives a due schedule's order, and the
 * proposal call that reads a schedule out of the person's words. An order is given through the
 * orders service (`host.submit`), checked there as a typed order is.
 */

export type ScheduledOrdersOptions = {
  store: OrdersStore;
  team: TeamStore;
  /** The orders service's parts a schedule's order goes through. */
  host: {
    submit: (input: { clientId: string; text: string; via: "schedule"; to?: string; model?: string; topicId?: number; newTopic?: { title: string; by: "schedule" } }) => Promise<{ order: Order }>;
    sessionRuntime: (topic: Topic | undefined) => string | undefined;
    leadFor: (to: unknown, filed: Topic | undefined) => Promise<{ agent: string } | null>;
    lead: (topic: Topic) => { member: { role: string } | undefined; director: boolean };
    checkModel: (model: string, topic: Topic | undefined) => void;
  };
  /** The proposal call of a scheduled order (`orders.schedule`): the model's answer, or undefined when it failed. */
  propose?: (prompt: string, system: string, signal: AbortSignal) => Promise<string | undefined>;
  proposeTimeoutMs?: number;
  /** Tell the person that a schedule's order could not be given, or (`topic`) that its turn there failed. */
  notify?: (s: OrderSchedule, reason: string, topic?: number) => Promise<void>;
  /** Tell the person that a schedule's order is done in `topic`, with the start of the answer. */
  notifyDone?: (s: OrderSchedule, answer: string, topic: number) => Promise<void>;
  /** The schedules' ticker (every 30 s and once at start); false in tests that tick by hand. */
  scheduleTicker?: boolean;
  log: (line: string) => void;
  now: () => number;
};

/** How a topic's turn ended for a scheduled order: well, failed (`started` false: the turn never began), or the person stopped it or closed the topic. */
export type ScheduledEnd = { as: "done"; answer: string } | { as: "failed"; reason: string; started: boolean } | { as: "closed" };

export class ScheduledOrders {
  private readonly store: OrdersStore;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> | null = null;

  constructor(private readonly opts: ScheduledOrdersOptions) {
    this.store = opts.store;
    this.log = opts.log;
    this.now = opts.now;
  }

  /** Scheduled orders: once now (a run missed while the service was down runs once), then every 30 s. */
  start(): void {
    if (this.opts.scheduleTicker !== false) {
      void this.tickSchedules();
      this.ticker = setInterval(() => void this.tickSchedules(), SCHEDULE_TICK_MS);
      (this.ticker as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  schedules(): OrderSchedule[] {
    return this.store.schedules.list();
  }

  /** A new scheduled order: `{ title, text, to?, model?, schedule, into?, enabled?, tellDone? }`, checked as a typed order is. */
  async createSchedule(raw: unknown): Promise<OrderSchedule> {
    const b = scheduleBody(raw, ["title", "text", "schedule"]);
    if (this.store.schedules.list().length >= MAX_SCHEDULES) throw new OrdersError(409, `at most ${MAX_SCHEDULES} scheduled orders`);
    const { title, text } = checked(() => checkScheduleText(b.title, b.text));
    const schedule = this.anchored(checked(() => parseOrderSchedule(b.schedule)));
    const to = await this.scheduleTo(b.to);
    const model = this.scheduleModel(b.model);
    const into = scheduleInto(b.into);
    if (b.enabled !== undefined && typeof b.enabled !== "boolean") throw new OrdersError(400, "enabled must be true or false");
    const enabled = b.enabled !== false;
    const nextAt = nextRunAt(schedule, this.now());
    if (nextAt === undefined) throw new OrdersError(400, "the schedule has no run left: its time is past");
    return this.store.schedules.add({ title, text, to, model, schedule, into, enabled, nextAt: enabled ? nextAt : null, tellDone: scheduleTellDone(b.tellDone) });
  }

  /**
   * Change a scheduled order; a new schedule, or one enabled again, counts its next run from now. A
   * one-time order that could not be given and is enabled again is due at once: its time is past, and
   * the order is still owed.
   */
  async patchSchedule(id: number, raw: unknown): Promise<OrderSchedule> {
    const cur = this.store.schedules.get(id);
    if (!cur) throw new OrdersError(404, `unknown schedule ${id}`);
    const b = scheduleBody(raw, []);
    const patch: Parameters<OrdersStore["schedules"]["patch"]>[1] = {};
    if (b.title !== undefined || b.text !== undefined) {
      const t = checked(() => checkScheduleText(b.title ?? cur.title, b.text ?? cur.text));
      patch.title = t.title;
      patch.text = t.text;
    }
    if (b.schedule !== undefined) patch.schedule = this.anchored(checked(() => parseOrderSchedule(b.schedule)));
    if (b.to !== undefined) {
      patch.to = await this.scheduleTo(b.to);
      // Another lead: the topic it kept adding to is not that lead's.
      if (patch.to !== cur.to) patch.topicId = null;
    }
    if (b.model !== undefined) patch.model = this.scheduleModel(b.model);
    if (b.into !== undefined) patch.into = scheduleInto(b.into);
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== "boolean") throw new OrdersError(400, "enabled must be true or false");
      patch.enabled = b.enabled;
    }
    if (b.tellDone !== undefined) patch.tellDone = scheduleTellDone(b.tellDone);
    const enabled = patch.enabled ?? cur.enabled;
    if (patch.schedule !== undefined || patch.enabled !== undefined) {
      const owed = cur.lastError !== null && cur.schedule.kind === "at" && (patch.schedule === undefined || Bun.deepEquals(patch.schedule, cur.schedule));
      const next = enabled ? (nextRunAt(patch.schedule ?? cur.schedule, this.now()) ?? (owed ? this.now() : undefined)) : undefined;
      if (enabled && next === undefined) throw new OrdersError(400, "the schedule has no run left: its time is past");
      patch.nextAt = next ?? null;
    }
    // What failed may be put right by this: the next failure is news again. One that is off keeps its reason.
    if (enabled) Object.assign(patch, { lastError: null, errorAt: null, failing: false });
    return this.store.schedules.patch(id, patch)!;
  }

  removeSchedule(id: number): void {
    if (!this.store.schedules.remove(id)) throw new OrdersError(404, `unknown schedule ${id}`);
  }

  /** Run a scheduled order now, whatever its time; its next run stays where it was. */
  async runSchedule(id: number): Promise<Order> {
    const s = this.store.schedules.get(id);
    if (!s) throw new OrdersError(404, `unknown schedule ${id}`);
    return this.runScheduled(s, crypto.randomUUID(), this.now());
  }

  /**
   * One look at the schedules: each enabled one that is due gives its order once, whatever the number
   * of slots it missed, and its next run is counted from now; an `at` disables itself after it ran.
   * One whose kept topic cannot take it now (`heldBy`) is not given either.
   * An order that could not be given leaves `lastAt` as it was and its reason in `lastError`; the next
   * run still moves on, and a failed `at` is disabled too, so a broken schedule does not retry on every
   * tick. The person is told of the first failure, not of each one after it until an order was given.
   * The order's client id comes from the schedule and the due time, so a restart cannot give it twice.
   */
  tickSchedules(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = (async () => {
      const now = this.now();
      for (const s of this.store.schedules.due(now)) {
        let reason: string | null = null;
        try {
          const clientId = scheduleClientId(s.id, s.nextAt!);
          // Given already, before a restart: that order is answered, whatever its topic waits on since.
          const held = this.store.byClientId(clientId) ? null : this.heldBy(s);
          if (held) throw new OrdersError(409, held);
          await this.runScheduled(s, clientId, now);
        } catch (e) {
          reason = (e as Error).message || String(e);
          this.log(`schedule ${s.id} (${s.title}): the order was not given: ${reason}`);
        }
        const next = s.schedule.kind === "at" ? undefined : nextRunAt(s.schedule, now);
        const kept = this.store.schedules.patch(s.id, { ...(reason === null ? {} : { lastError: reason, errorAt: now }), nextAt: next ?? null, ...(next === undefined ? { enabled: false } : {}) });
        // Deleted meanwhile: nobody waits for it.
        if (reason !== null && s.lastError === null && !s.failing && kept) await this.opts.notify?.(kept, reason);
      }
    })()
      .catch((e) => this.log(`schedules: ${(e as Error).message}`))
      .finally(() => {
        this.ticking = null;
      });
    return this.ticking;
  }

  /**
   * A topic's turn ended, or did not start, or the person closed the topic: what it says about the
   * schedule whose last order it worked on. A failure leaves its reason in `lastError`, and the person
   * is told of the first one, not of each one after it until a turn went well. One that went well is
   * told of when the schedule says so (`tellsDone`). An order still waiting
   * for a turn is in none that ended. After the order's work is over (it went well, or the person
   * stopped or closed it) the topic's further turns are the person's own.
   */
  turnEnded(topicId: number, end: ScheduledEnd): void {
    for (const s of this.store.schedules.ofTopic(topicId)) {
      const order = this.store.get(s.lastOrderId!)!;
      if (s.overOrderId === order.id) continue;
      if (end.as === "failed") {
        if (end.started ? order.runId === null || order.given !== null : order.runId !== null) continue;
        const kept = this.store.schedules.patch(s.id, { lastError: end.reason, errorAt: this.now(), failing: true })!;
        if (!s.failing) void this.opts.notify?.(kept, end.reason, topicId);
      } else if (end.as === "closed") this.store.schedules.patch(s.id, { overOrderId: order.id });
      else if (order.runId !== null && order.given === null) {
        const kept = this.store.schedules.patch(s.id, { overOrderId: order.id, lastError: null, errorAt: null, failing: false })!;
        if (tellsDone(kept)) void this.opts.notifyDone?.(kept, end.answer, topicId);
      }
    }
  }

  /** The topic a schedule adds to: of `same`, while it is there, open and led by the same lead. */
  private keptTopic(s: OrderSchedule): Topic | undefined {
    const kept = s.into === "same" && s.topicId !== null ? this.store.topic(s.topicId) : undefined;
    if (!kept || kept.archived) return undefined;
    // Null for the Director, whether the schedule names it or no one.
    const role = s.to && (this.opts.team.get(s.to)?.agent ?? DIRECTOR_AGENT) !== DIRECTOR_AGENT ? s.to : null;
    const { member, director } = this.opts.host.lead(kept);
    return (role === null ? director : member?.role === role) ? kept : undefined;
  }

  /**
   * Why a schedule's kept topic cannot take its next order now, or null. While it waits for the person
   * another order would start a turn that buries the question, or pile up behind an approval; and an
   * order its running turn has not read yet already says the same.
   */
  private heldBy(s: OrderSchedule): string | null {
    const topic = this.keptTopic(s);
    if (topic?.state === "needs-you") return `its topic "${topic.title}" waits for your answer; answer there, or press Done`;
    const last = topic?.state === "working" && s.lastOrderId !== null ? this.store.get(s.lastOrderId) : undefined;
    if (last && last.topicId === topic!.id && (last.runId === null || last.given === "sent")) return `its topic "${topic!.title}" is still working and has not read the last order yet`;
    return null;
  }

  /** Give a schedule's order: into its topic (`keptTopic`), else a new topic of its own. */
  private async runScheduled(s: OrderSchedule, clientId: string, at: number): Promise<Order> {
    const topic = this.keptTopic(s);
    // A model of another runtime than the kept topic's conversation is left out: the session cannot switch.
    const runtime = this.opts.host.sessionRuntime(topic);
    const model = s.model && !(runtime && runtimeOf(s.model) !== runtime) ? s.model : undefined;
    const { order } = await this.opts.host.submit({
      clientId,
      text: s.text,
      via: "schedule",
      ...(s.to ? { to: s.to } : {}),
      ...(model ? { model } : {}),
      ...(topic ? { topicId: topic.id } : { newTopic: { title: scheduleTopicTitle(s, at), by: "schedule" } }),
    });
    const filed = this.store.get(order.id) ?? order;
    // In one step with the order's id: a turn that is refused at once writes its reason after this, not before.
    this.store.schedules.patch(s.id, { lastOrderId: filed.id, lastAt: at, lastError: null, errorAt: null, ...(s.into === "same" && filed.topicId !== null ? { topicId: filed.topicId } : {}) });
    return filed;
  }

  /**
   * Read a schedule out of the person's words (`POST /api/orders/schedules/propose`): one model call
   * (`orders.schedule`) given the words, the current instant and the person's zone; its answer is
   * checked like a schedule the person typed. 422 when no time was understood or the call failed.
   */
  async propose(text: unknown, timezone: unknown): Promise<Proposal> {
    if (typeof text !== "string" || !text.trim()) throw new OrdersError(400, "text must be the words of the order");
    if (text.length > 4000) throw new OrdersError(400, "text is longer than 4000 characters");
    if (!isTimezone(timezone)) throw new OrdersError(400, "timezone must be an IANA zone, such as Asia/Seoul (the browser's)");
    if (!this.opts.propose) throw new OrdersError(503, "no model for proposals on this Space");
    const now = this.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.proposeTimeoutMs ?? PROPOSE_TIMEOUT_MS);
    let answer: string | undefined;
    try {
      answer = await Promise.race([
        this.opts.propose(proposePrompt(text, timezone, now), PROPOSE_SYSTEM, ctrl.signal),
        new Promise<undefined>((resolve) => ctrl.signal.addEventListener("abort", () => resolve(undefined))),
      ]);
    } catch (e) {
      this.log(`schedule proposal failed: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    if (answer === undefined) throw new OrdersError(422, "the model did not answer; try again, or set the time by hand");
    const p = parseProposal(answer, now);
    if ("error" in p) throw new OrdersError(422, p.error);
    return p;
  }

  /** An `every` without an anchor counts from now, so its runs do not drift with the ticker. */
  private anchored(s: ReturnType<typeof parseOrderSchedule>): ReturnType<typeof parseOrderSchedule> {
    return s.kind === "every" && s.anchorMs === undefined ? { ...s, anchorMs: this.now() } : s;
  }

  private async scheduleTo(raw: unknown): Promise<string | null> {
    if (raw === undefined || raw === null) return null;
    const lead = await this.opts.host.leadFor(raw, undefined);
    return lead === null ? null : (raw as string).trim();
  }

  private scheduleModel(raw: unknown): string | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "string") throw new OrdersError(400, "model must be one of this Space's chat models");
    this.opts.host.checkModel(raw, undefined);
    return raw;
  }
}

const SCHEDULE_FIELDS = ["title", "text", "to", "model", "schedule", "into", "enabled", "tellDone"];

function scheduleBody(raw: unknown, required: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OrdersError(400, "the body must be JSON { title, text, to?, model?, schedule, into?, enabled?, tellDone? }");
  const b = raw as Record<string, unknown>;
  const extra = Object.keys(b).filter((k) => !SCHEDULE_FIELDS.includes(k));
  if (extra.length) throw new OrdersError(400, `unknown field ${extra.join(", ")}`);
  const missing = required.filter((k) => b[k] === undefined);
  if (missing.length) throw new OrdersError(400, `${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} required`);
  return b;
}

function scheduleInto(raw: unknown): ScheduleInto {
  if (raw === undefined) return "new";
  if (!(SCHEDULE_INTO as readonly unknown[]).includes(raw)) throw new OrdersError(400, "into must be new or same");
  return raw as ScheduleInto;
}

function scheduleTellDone(raw: unknown): boolean | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "boolean") throw new OrdersError(400, "tellDone must be true, false or null");
  return raw;
}

function checked<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw new OrdersError(400, (e as Error).message);
  }
}
