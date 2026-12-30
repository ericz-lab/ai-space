import { matches } from "../scheduler/events.ts";
import type { SpaceEvent } from "../scheduler/types.ts";
import type { BusStore } from "./store.ts";
import {
  ACK_TIMEOUT_MS,
  type CallRecord,
  type Capability,
  type ConsumerSubscription,
  DELIVERY_TIMEOUT_MS,
  type Delivery,
  type DeliveryPayload,
  type EventConsumption,
  type EventPublication,
  type EventsSpec,
  MAX_ATTEMPTS,
  MAX_STREAM_BACKLOG,
  RETRY_DELAYS_MS,
  consumerKey,
  deliveryPayload,
  isConsumerKey,
} from "./types.ts";

/**
 * The bus: deliveries and calls between apps, through ai-space.
 *
 * Every event the scheduler stores comes through `onEvent`. For each app whose
 * `events.consumes` matches it (http or stream kinds; task kinds are the
 * scheduler's triggers) one delivery row is written. Then:
 *
 * - http: a worker POSTs the event to the app's service on loopback. 2xx ends
 *   it; a 5xx, 408, 429 or a connection error retries after RETRY_DELAYS_MS,
 *   any other 4xx is final; after MAX_ATTEMPTS the delivery is dead and
 *   `onDead` fires once (the notify hook).
 * - stream: the delivery waits for the app to hold `GET /api/events/stream`
 *   open; it is pushed as `sent`, and the app acks it. Not acked within
 *   ACK_TIMEOUT_MS, it goes back to pending and is pushed again on the next
 *   connection, MAX_ATTEMPTS times.
 *
 * External consumers (`setConsumer`, docs/events.md#external-consumers) get
 * stream deliveries under the key `consumer:<name>`, the same rows, push, ack
 * and redelivery as an app's stream; their backlog is capped.
 *
 * At-least-once, in order per app and kind; consumers dedupe on the event id.
 * A call (`call`) is synchronous: forwarded to the capability's path on the
 * app's service with the caller's name in a header, answered with whatever the
 * app answered, and recorded.
 *
 * Like the scheduler, the worker is one timer aimed at the earliest due row,
 * clamped so it recovers after a suspend. Each app has a queue of its own: a
 * tick starts one for every app with something due and none running, which
 * delivers to it one at a time, in order, until nothing is due. A slow app
 * holds back only itself.
 */

const MAX_TIMER_DELAY_MS = 60_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type BusOptions = {
  store: BusStore;
  /** The scheduler's event store: a delivery carries an event id, the payload comes from here. */
  events: { getEvent(id: number): SpaceEvent | undefined };
  /** Loopback port of an app's service; undefined = it has none (deliveries are skipped, calls answer 503). */
  servicePort: (app: string) => number | undefined;
  /** Optional dynamically activated local service, retaining its lease through the response. */
  appFetch?: (app: string) => Fetch | undefined;
  fetch?: Fetch;
  now?: () => number;
  log?: (message: string) => void;
  /** Called once per delivery the bus gives up on. */
  onDead?: (delivery: Delivery, event: SpaceEvent | undefined) => void;
  /** Pending stream deliveries kept per app or consumer that is not connected; default MAX_STREAM_BACKLOG. */
  maxStreamBacklog?: number;
};

export type AppBusSpec = { events?: EventsSpec; provides?: Capability[] };

export type StreamListener = (payload: DeliveryPayload) => void;

export type CallRequest = {
  body?: ArrayBuffer | string | null;
  contentType?: string;
  accept?: string;
  signal?: AbortSignal;
};

export type CallResult = { status: number; contentType?: string; body: ArrayBuffer; record: CallRecord };

/** A call that never reached the app: `status` is what the API answers with. */
export class CallError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type AppCapabilities = { app: string; provides: Capability[]; publishes: EventPublication[]; consumes: EventConsumption[] };

/** A capability ai-space answers itself (`syncBuiltin`): the request as the app's service would get it. */
export type InProcessHandler = (req: Request) => Promise<Response>;

export class Bus {
  private readonly store: BusStore;
  private readonly events: BusOptions["events"];
  private readonly servicePort: BusOptions["servicePort"];
  private readonly appFetch?: BusOptions["appFetch"];
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly onDead?: BusOptions["onDead"];
  private readonly maxStreamBacklog: number;
  private readonly specs = new Map<string, { events: EventsSpec; provides: Capability[] }>();
  /** Capabilities answered in process, by `<app>/<name>`: ai-space's own (docs/events.md#events-of-ai-space-itself). */
  private readonly inProcess = new Map<string, InProcessHandler>();
  private readonly listeners = new Map<string, Set<StreamListener>>();
  /** Per app or consumer key: how to end each open stream (revoke, rotate). */
  private readonly closers = new Map<string, Set<() => void>>();
  /** External consumers' subscriptions, by key (`consumer:<name>`). */
  private readonly consumers = new Map<string, ConsumerSubscription[]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  /** Set by `stop`: an app's queue ends after the attempt it is on. */
  private stopped = false;
  /** The apps' queues that are running. */
  private readonly sending = new Map<string, Promise<void>>();

  constructor(opts: BusOptions) {
    this.store = opts.store;
    this.events = opts.events;
    this.servicePort = opts.servicePort;
    this.appFetch = opts.appFetch;
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.log(`[bus] ${m}`));
    this.onDead = opts.onDead;
    this.maxStreamBacklog = opts.maxStreamBacklog ?? MAX_STREAM_BACKLOG;
  }

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    void this.tick();
  }

  stop(): void {
    this.started = false;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Resolves once no delivery to any app is in flight. */
  async idle(): Promise<void> {
    while (this.sending.size) await Promise.all(this.sending.values());
  }

  // ---------------------------------------------------------------- manifests

  /** Register (or replace) what an app publishes, consumes and provides. */
  syncApp(app: string, spec: AppBusSpec): void {
    const events = spec.events ?? { publishes: [], consumes: [] };
    const provides = spec.provides ?? [];
    this.specs.set(app, { events, provides });
    const http = events.consumes.filter((c) => c.kind === "http").length;
    const stream = events.consumes.filter((c) => c.kind === "stream").length;
    if (http || stream || provides.length || events.publishes.length) {
      this.log(`synced ${app}: publishes ${events.publishes.length}, subscribes http ${http} stream ${stream}, provides ${provides.length}`);
    }
  }

  /**
   * ai-space's own entry in the catalogue, under the reserved name `space`: the events it publishes
   * and the capabilities it answers in process (no service port). It is listed, delivered, called
   * and mirrored to a hub like an app's.
   */
  syncBuiltin(app: string, spec: AppBusSpec, handlers: Record<string, InProcessHandler>): void {
    this.syncApp(app, spec);
    for (const [name, handler] of Object.entries(handlers)) this.inProcess.set(`${app}/${name}`, handler);
  }

  /** The app left the space: what still waits for it is skipped (a stream row is otherwise only looked at on a connect). */
  forget(app: string): void {
    this.specs.delete(app);
    const n = this.store.skipOpen(app, "app left the space", this.now());
    if (n) this.log(`${app}: ${n} open deliveries skipped`);
    for (const key of [...this.inProcess.keys()]) if (key.startsWith(`${app}/`)) this.inProcess.delete(key);
  }

  apps(): string[] {
    return [...this.specs.keys()].sort();
  }

  capabilities(): AppCapabilities[] {
    return this.apps().map((app) => {
      const s = this.specs.get(app)!;
      return { app, provides: s.provides, publishes: s.events.publishes, consumes: s.events.consumes };
    });
  }

  capability(app: string, name: string): Capability | undefined {
    return this.specs.get(app)?.provides.find((c) => c.name === name);
  }

  // ---------------------------------------------------------------- external consumers

  /** Register (or replace) an external consumer's subscriptions. */
  setConsumer(name: string, subscriptions: ConsumerSubscription[]): void {
    this.consumers.set(consumerKey(name), subscriptions);
  }

  /** Forget a consumer: its open streams close and what still waits for it is skipped. */
  removeConsumer(name: string): void {
    const key = consumerKey(name);
    this.consumers.delete(key);
    this.disconnect(key);
    const n = this.store.skipOpen(key, "consumer removed", this.now());
    if (n) this.log(`${key}: ${n} open deliveries skipped`);
    this.armTimer();
  }

  // ---------------------------------------------------------------- events in

  /** One delivery per matching http / stream subscription of every app; pushes stream ones right away. */
  onEvent(event: SpaceEvent): Delivery[] {
    const now = this.now();
    const created: Delivery[] = [];
    let kick = false;
    for (const [app, spec] of this.specs) {
      const targets = new Set<string>();
      for (const c of spec.events.consumes) {
        if (c.kind === "task") continue;
        if (!matches({ event: c.event, ...(c.filter ? { filter: c.filter } : {}) }, event)) continue;
        // Two subscriptions of one app landing on the same target (`feed/*` and `feed/x`) deliver once.
        const key = c.kind === "http" ? `http ${c.method} ${c.path}` : "stream";
        if (targets.has(key)) continue;
        targets.add(key);
        const d = this.store.addDelivery({ eventId: event.id, event: event.name, app, kind: c.kind, ...(c.kind === "http" ? { method: c.method, path: c.path } : {}), createdAt: now });
        created.push(d);
        if (c.kind === "stream") {
          if (!this.push(d, event)) this.trimStream(app, now);
        } else kick = true;
      }
    }
    for (const [key, subs] of this.consumers) {
      if (!subs.some((c) => matches({ event: c.event, ...(c.filter ? { filter: c.filter } : {}) }, event))) continue;
      const d = this.store.addDelivery({ eventId: event.id, event: event.name, app: key, kind: "stream", createdAt: now });
      created.push(d);
      if (!this.push(d, event)) this.trimStream(key, now);
    }
    if (created.length) this.log(`event ${event.name} #${event.id}: ${created.map((d) => `${d.app} (${d.kind})`).join(", ")}`);
    if (kick && this.started) void this.tick();
    return created;
  }

  // ---------------------------------------------------------------- streams

  /**
   * Attach a consumer for the app (or `consumer:<name>`); what is pending for it is pushed at once.
   * `close` is how `disconnect` ends this stream. Returns the detach function.
   */
  subscribe(app: string, listener: StreamListener, close?: () => void): () => void {
    let set = this.listeners.get(app);
    if (!set) {
      set = new Set();
      this.listeners.set(app, set);
    }
    set.add(listener);
    if (close) {
      let c = this.closers.get(app);
      if (!c) {
        c = new Set();
        this.closers.set(app, c);
      }
      c.add(close);
    }
    this.pushBacklog(app);
    return () => {
      const s = this.listeners.get(app);
      s?.delete(listener);
      if (s && !s.size) this.listeners.delete(app);
      const c = this.closers.get(app);
      if (close) c?.delete(close);
      if (c && !c.size) this.closers.delete(app);
    };
  }

  /** How many streams are open for the app or consumer key. */
  streams(app: string): number {
    return this.listeners.get(app)?.size ?? 0;
  }

  /** End every open stream of the app or consumer key at once (a revoked or rotated credential). */
  disconnect(app: string): void {
    const closers = [...(this.closers.get(app) ?? [])];
    this.closers.delete(app);
    this.listeners.delete(app);
    for (const close of closers) {
      try {
        close();
      } catch {
        // already closed
      }
    }
  }

  /** The app confirms a pushed delivery. Returns the delivery, or undefined when it is not the app's, not sent, or unknown. */
  ack(app: string, id: number): Delivery | undefined {
    const d = this.store.getDelivery(id);
    if (!d || d.app !== app || d.kind !== "stream") return undefined;
    if (d.status === "ok") return d;
    if (d.status !== "sent") return undefined;
    const now = this.now();
    this.store.patchDelivery(id, { status: "ok", endedAt: now, nextAt: undefined });
    this.armTimer();
    return this.store.getDelivery(id);
  }

  /**
   * Push everything pending for the app, oldest first, page by page until nothing is left: a delivery
   * left pending here would arrive after the newer ones pushed live, or only on the next connection.
   */
  private pushBacklog(app: string): void {
    for (;;) {
      if (!this.listeners.get(app)?.size) return;
      const page = this.store.pendingStream(app);
      if (!page.length) return;
      // Every push moves its row out of `pending` (sent, or skipped for a pruned event), so the next page is new.
      for (const d of page) this.push(d);
    }
  }

  private trimStream(app: string, now: number): void {
    const dropped = this.store.trimBacklog(app, this.maxStreamBacklog, now);
    if (dropped) this.log(`${app}: stream backlog over ${this.maxStreamBacklog}, ${dropped} oldest skipped`);
  }

  private push(d: Delivery, event?: SpaceEvent): boolean {
    const set = this.listeners.get(d.app);
    if (!set?.size) return false;
    const e = event ?? this.events.getEvent(d.eventId);
    const now = this.now();
    if (!e) {
      this.store.patchDelivery(d.id, { status: "skipped", lastError: "event pruned before delivery", endedAt: now, nextAt: undefined });
      return false;
    }
    const attempts = d.attempts + 1;
    this.store.patchDelivery(d.id, { status: "sent", attempts, sentAt: now, nextAt: now + ACK_TIMEOUT_MS, lastError: undefined });
    const payload = deliveryPayload({ ...d, attempts }, e);
    for (const l of set) {
      try {
        l(payload);
      } catch (err) {
        this.log(`stream listener for ${d.app} failed: ${(err as Error).message ?? String(err)}`);
      }
    }
    this.armTimer();
    return true;
  }

  // ---------------------------------------------------------------- worker

  /** Start what is due; resolves once the apps' queues running by then are through. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const now = this.now();
    // Stream deliveries nobody acked go back to the queue, and out again if a consumer is there.
    for (const d of this.store.unacked(now)) {
      if (d.attempts >= MAX_ATTEMPTS) this.giveUp(d, "not acked", now);
      else {
        this.store.patchDelivery(d.id, { status: "pending", nextAt: now, lastError: "not acked in time", sentAt: undefined });
        const again = this.store.getDelivery(d.id);
        if (again) this.push(again);
      }
    }
    for (const app of this.store.dueHttpApps(now)) {
      if (this.sending.has(app)) continue;
      // Noted before it begins: an event published from within its first delivery finds it running.
      const queue = Promise.resolve()
        .then(() => this.sendDue(app))
        .catch((e) => this.log(`deliveries to ${app} failed: ${String(e)}`))
        .finally(() => {
          this.sending.delete(app);
          this.armTimer();
        });
      this.sending.set(app, queue);
    }
    this.armTimer();
    await Promise.all(this.sending.values());
  }

  /** One app's queue: its oldest delivery, then the next, until none is due or one waits for its retry. */
  private async sendDue(app: string): Promise<void> {
    while (!this.stopped) {
      const d = this.store.oldestHttp(app);
      // A delivery waiting for its retry holds back the app's later ones: order per app is guaranteed.
      if (!d || (d.nextAt ?? 0) > this.now()) return;
      await this.deliver(d);
    }
  }

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.started) return;
    const next = this.store.nextDueAt([...this.sending.keys()]);
    if (next === undefined) return;
    const delay = Math.min(Math.max(next - this.now(), 0), MAX_TIMER_DELAY_MS);
    this.timer = setTimeout(() => void this.tick().catch((e) => this.log(`tick failed: ${String(e)}`)), delay);
    if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
  }

  /** One attempt: the delivery ends, or its retry is scheduled. */
  private async deliver(d: Delivery): Promise<void> {
    const now = this.now();
    const e = this.events.getEvent(d.eventId);
    if (!e) return this.skip(d, "event pruned before delivery", now);
    if (!this.specs.has(d.app)) return this.skip(d, "app left the space", now);
    const port = this.servicePort(d.app);
    const appFetch = this.appFetch?.(d.app);
    if (!port && !appFetch) return this.skip(d, "app has no service port", now);
    const attempts = d.attempts + 1;
    const url = `http://127.0.0.1:${port}${d.path}`;
    try {
      const res = await (appFetch ?? this.fetch)(appFetch ? d.path! : url, {
        method: d.method ?? "POST",
        headers: {
          "content-type": "application/json",
          "x-space-event": e.name,
          "x-space-event-id": String(e.id),
          "x-space-delivery-id": String(d.id),
          "x-space-delivery-attempt": String(attempts),
        },
        body: JSON.stringify(deliveryPayload({ ...d, attempts }, e)),
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      const ended = this.now();
      if (res.ok) {
        await res.body?.cancel();
        this.store.patchDelivery(d.id, { status: "ok", attempts, lastStatus: res.status, lastError: undefined, endedAt: ended, nextAt: undefined });
        return;
      }
      const text = (await res.text().catch(() => "")).slice(0, 300);
      const error = `${res.status}${text ? ` ${text}` : ""}`;
      if (retryable(res.status)) return this.fail(d, attempts, error, res.status, ended);
      this.store.patchDelivery(d.id, { status: "dead", attempts, lastStatus: res.status, lastError: error, endedAt: ended, nextAt: undefined });
      this.dead(d, attempts, error, e);
    } catch (err) {
      return this.fail(d, attempts, (err as Error).message ?? String(err), undefined, this.now());
    }
  }

  /** Schedule the retry, or end the delivery as dead. */
  private fail(d: Delivery, attempts: number, error: string, status: number | undefined, now: number): void {
    if (attempts >= MAX_ATTEMPTS) {
      this.store.patchDelivery(d.id, { status: "dead", attempts, lastStatus: status, lastError: error, endedAt: now, nextAt: undefined });
      this.dead(d, attempts, error, this.events.getEvent(d.eventId));
      return;
    }
    const delay = RETRY_DELAYS_MS[attempts - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1] ?? 0;
    this.store.patchDelivery(d.id, { status: "pending", attempts, lastStatus: status, lastError: error, nextAt: now + delay });
    this.log(`delivery #${d.id} ${d.event} → ${d.app}: attempt ${attempts} failed (${error}); next in ${Math.round(delay / 1000)}s`);
  }

  private giveUp(d: Delivery, error: string, now: number): void {
    this.store.patchDelivery(d.id, { status: "dead", lastError: error, endedAt: now, nextAt: undefined });
    this.dead(d, d.attempts, error, this.events.getEvent(d.eventId));
  }

  private dead(d: Delivery, attempts: number, error: string, event: SpaceEvent | undefined): void {
    this.log(`delivery #${d.id} ${d.event} → ${d.app}: dead after ${attempts} attempt(s): ${error}`);
    if (!this.onDead) return;
    const fresh = this.store.getDelivery(d.id) ?? d;
    try {
      this.onDead(fresh, event);
    } catch (e) {
      this.log(`onDead hook failed: ${(e as Error).message ?? String(e)}`);
    }
  }

  private skip(d: Delivery, reason: string, now: number): void {
    this.store.patchDelivery(d.id, { status: "skipped", lastError: reason, endedAt: now, nextAt: undefined });
    this.log(`delivery #${d.id} ${d.event} → ${d.app}: skipped (${reason})`);
  }

  /** Operator: queue a dead or skipped delivery again, from attempt zero. Any other status is returned unchanged. */
  retry(id: number): Delivery | undefined {
    const d = this.store.getDelivery(id);
    if (!d) return undefined;
    if (d.status !== "dead" && d.status !== "skipped") return d;
    // A removed consumer has nobody to deliver to.
    if (isConsumerKey(d.app) && !this.consumers.has(d.app)) return d;
    const now = this.now();
    this.store.patchDelivery(id, { status: "pending", attempts: 0, nextAt: now, lastError: undefined, lastStatus: undefined, sentAt: undefined, endedAt: undefined });
    const fresh = this.store.getDelivery(id);
    if (fresh?.kind === "stream") this.push(fresh);
    else if (this.started) void this.tick();
    return this.store.getDelivery(id);
  }

  // ---------------------------------------------------------------- calls

  /**
   * Forward one request to `app`'s capability `name` as `caller`. Throws CallError when the
   * call cannot be made (unknown, not allowed, no service, timeout, unreachable); otherwise
   * answers with whatever the app answered, including its error statuses.
   */
  async call(caller: string, app: string, name: string, req: CallRequest = {}): Promise<CallResult> {
    const cap = this.capability(app, name);
    if (!cap) throw new CallError(404, this.specs.has(app) ? `${app} does not provide "${name}"` : `unknown app: ${app}`);
    if (cap.callers && !cap.callers.includes(caller)) throw new CallError(403, `${app}/${name} does not accept calls from ${caller}`);
    const own = this.inProcess.get(`${app}/${name}`);
    if (own) return this.callInProcess(own, caller, app, cap, req);
    const port = this.servicePort(app);
    const appFetch = this.appFetch?.(app);
    if (!port && !appFetch) throw new CallError(503, `${app} has no running service to call`);
    const startedAt = this.now();
    const record = (status: number, ok: boolean, error?: string): CallRecord =>
      this.store.addCall({ caller, app, capability: name, status, ok, durationMs: Math.max(0, this.now() - startedAt), ...(error ? { error } : {}), at: startedAt });
    const { signal, failure } = callSignal(cap.timeoutMs, req.signal);
    let res: Response | undefined;
    let body: ArrayBuffer;
    try {
      res = await (appFetch ?? this.fetch)(appFetch ? cap.path : `http://127.0.0.1:${port}${cap.path}`, {
        method: cap.method,
        headers: {
          ...(req.contentType ? { "content-type": req.contentType } : {}),
          ...(req.accept ? { accept: req.accept } : {}),
          "x-space-caller": caller,
          "x-space-capability": name,
        },
        ...(req.body !== undefined && req.body !== null && cap.method !== "GET" ? { body: req.body } : {}),
        signal,
      });
      // Inside the try: the timeout covers the body too, and a body cut short is a failed call.
      body = await res.arrayBuffer();
    } catch (err) {
      const ended = failure(err);
      const reason = (err as Error).message ?? String(err);
      const error = ended?.error ?? (res ? `answer cut off: ${reason}` : `unreachable: ${reason}`);
      const rec = record(res?.status ?? 0, false, error);
      this.log(`call ${caller} → ${app}/${name}: ${error}`);
      throw Object.assign(new CallError(ended?.status ?? 502, error), { record: rec });
    }
    const rec = record(res.status, res.ok, res.ok ? undefined : `${res.status}`);
    this.log(`call ${caller} → ${app}/${name}: ${res.status} in ${rec.durationMs}ms`);
    const contentType = res.headers.get("content-type") ?? undefined;
    return { status: res.status, ...(contentType ? { contentType } : {}), body, record: rec };
  }

  /** A call ai-space answers itself: the same headers, timeout and record as one to an app's service. */
  private async callInProcess(handler: InProcessHandler, caller: string, app: string, cap: Capability, req: CallRequest): Promise<CallResult> {
    const startedAt = this.now();
    const record = (status: number, ok: boolean, error?: string): CallRecord =>
      this.store.addCall({ caller, app, capability: cap.name, status, ok, durationMs: Math.max(0, this.now() - startedAt), ...(error ? { error } : {}), at: startedAt });
    const { signal, failure } = callSignal(cap.timeoutMs, req.signal);
    let status: number;
    let contentType: string | undefined;
    let body: ArrayBuffer;
    try {
      const request = new Request(`http://space.local${cap.path}`, {
        method: cap.method,
        headers: { ...(req.contentType ? { "content-type": req.contentType } : {}), ...(req.accept ? { accept: req.accept } : {}), "x-space-caller": caller, "x-space-capability": cap.name },
        ...(req.body !== undefined && req.body !== null && cap.method !== "GET" ? { body: req.body } : {}),
        signal,
      });
      const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      const res = await Promise.race([handler(request), aborted]);
      status = res.status;
      contentType = res.headers.get("content-type") ?? undefined;
      body = await res.arrayBuffer();
    } catch (err) {
      const ended = failure(err);
      const error = ended?.error ?? `failed: ${(err as Error).message ?? String(err)}`;
      const rec = record(ended ? 0 : 500, false, error);
      this.log(`call ${caller} → ${app}/${cap.name}: ${error}`);
      throw Object.assign(new CallError(ended?.status ?? 500, error), { record: rec });
    }
    const ok = status >= 200 && status <= 299;
    const rec = record(status, ok, ok ? undefined : String(status));
    this.log(`call ${caller} → ${app}/${cap.name}: ${status} in ${rec.durationMs}ms (in process)`);
    return { status, ...(contentType ? { contentType } : {}), body, record: rec };
  }
}

/**
 * What ends a call early: the capability's timeout, or the caller leaving. `failure` says which of
 * the two an error came from, so a caller that hung up is not recorded as a provider too slow to
 * answer; undefined when it was neither.
 */
function callSignal(timeoutMs: number, caller?: AbortSignal): { signal: AbortSignal; failure: (err: unknown) => { status: number; error: string } | undefined } {
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    signal: caller ? AbortSignal.any([timeout, caller]) : timeout,
    failure: (err) => {
      if (caller?.aborted && !timeout.aborted) return { status: 499, error: "the caller went away" };
      return timeout.aborted || (err as Error).name === "TimeoutError" ? { status: 504, error: `no answer within ${Math.round(timeoutMs / 1000)}s` } : undefined;
    },
  };
}

function retryable(status: number): boolean {
  return status >= 500 || status === 408 || status === 425 || status === 429;
}
