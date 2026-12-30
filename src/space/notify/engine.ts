import { mkdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPACE_APP } from "../space-app.ts";
import { Inbox } from "./inbox.ts";
import type { NotifyStore } from "./store.ts";
import { type Fetch, newProgress, TRANSPORTS, TransportError } from "./transports.ts";
import {
  type Channel,
  type ChannelGrant,
  type ChannelView,
  DEFAULT_NOTIFY_SPEC,
  type Delivery,
  type DeliveryStatus,
  FINAL_STATUSES,
  MAX_IMAGE_BYTES,
  type Notification,
  type NotificationInput,
  type NotifySpec,
} from "./types.ts";

/**
 * Notify engine: an outbox with one worker per channel.
 *
 * `send` validates, resolves channels, applies dedup and the per-app cap,
 * writes the notification with one delivery per channel and returns. Workers
 * drain each channel's queue in order, keep the channel's minimum gap between
 * sends, retry transient errors, wait out 429s and lost connections, and record every attempt.
 *
 * Rules:
 * - the app is never blocked: the default call returns before any network
 *   activity; `wait` exists for the last message before a process exits;
 * - a keyed notification inside its window is recorded as deduped, not sent;
 * - past CAP notifications per app and channel in CAP_WINDOW_MS, the rest are
 *   skipped and one notice goes out;
 * - queued deliveries older than STALE_MS are skipped instead of arriving late;
 * - while the provider cannot be reached (this machine is offline) the channel's
 *   first delivery is tried again until it is that old, the others behind it in
 *   order; it stays queued, so a restart goes on with it, and `wait` returns;
 * - an app may name a channel its manifest declares or the operator opened
 *   to it (`SPACE_NOTIFY_<NAME>_APPS`);
 * - a disabled or unconfigured channel records `skipped`; enabling it later
 *   does not replay history;
 * - a retry sends only the requests of a message that did not go through yet
 *   (kept in memory: after a restart a half-sent message is sent whole);
 * - an uploaded image is deleted once no delivery of it is queued, including
 *   when none ever was.
 */

export const STALE_MS = 60 * 60_000;
export const CAP = 30;
export const CAP_WINDOW_MS = 10 * 60_000;
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
/** Between tries once those are used up and still no connection was made. */
const UNREACHED_DELAYS_MS = [30_000, 60_000];
const MAX_RATE_WAITS = 5;
const MAX_RATE_WAIT_MS = 60_000;

export type NotifyOptions = {
  store: NotifyStore;
  channels: Map<string, Channel>;
  /** Channels whose URL failed to parse, by name, with the reason. */
  channelErrors?: Map<string, string>;
  /** Apps a channel is open to besides those that declare it (`SPACE_NOTIFY_<NAME>_APPS`). */
  grants?: Map<string, ChannelGrant>;
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  /** Directory for uploaded image bytes of an app while they wait for delivery. */
  imageDir?: (app: string) => string;
};

export type SendOptions = {
  /** ai-space's own messages: skip the app's channel allow-list and the per-app cap. */
  internal?: boolean;
};

export type SendResult = { notification: Notification; deliveries: Delivery[] };

export class NotifyService {
  private readonly store: NotifyStore;
  private readonly inbox: Inbox;
  private readonly channels: Map<string, Channel>;
  private readonly channelErrors: Map<string, string>;
  private readonly grants: Map<string, ChannelGrant>;
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly imageDir: (app: string) => string;
  private readonly specs = new Map<string, NotifySpec>();
  private readonly workers = new Map<string, Promise<void>>();
  private readonly waiters = new Map<number, (() => void)[]>();
  /** Channels whose provider cannot be reached now, with the last error. */
  private readonly unreached = new Map<string, string>();
  private stopped = false;
  /** Ends the wait for a connection when the service stops. */
  private stopping = Promise.withResolvers<void>();

  constructor(opts: NotifyOptions) {
    this.store = opts.store;
    this.inbox = new Inbox(opts.store.db);
    this.channels = opts.channels;
    this.channelErrors = opts.channelErrors ?? new Map();
    this.grants = opts.grants ?? new Map();
    this.fetch = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.log ?? ((m) => console.log(`[notify] ${m}`));
    this.imageDir = opts.imageDir ?? ((app) => join(tmpdir(), "ai-space-notify", app));
  }

  // ---------------------------------------------------------------- lifecycle

  /** Skip what is too old to still be useful, then resume every channel with queued work. */
  start(): void {
    if (this.stopped) this.stopping = Promise.withResolvers<void>();
    this.stopped = false;
    const now = this.now();
    const stale = this.store.skipStale(now - STALE_MS, now);
    if (stale.length) this.log(`skipped ${stale.length} queued deliver${stale.length === 1 ? "y" : "ies"} older than an hour`);
    // No worker sees these again, so none would remove their parked images.
    for (const id of new Set(stale)) void this.cleanupImage(id);
    for (const name of this.store.queuedChannels()) this.kick(name);
    const configured = [...this.channels.values()];
    this.log(`${configured.length} channel(s): ${configured.map((c) => `${c.name}=${c.kind}${c.enabled ? "" : " (disabled)"}`).join(", ") || "none"}`);
    for (const [name, err] of this.channelErrors) this.log(name.startsWith("SPACE_NOTIFY_") ? `${name}: ${err}` : `channel ${name} ignored: ${err}`);
    for (const [name, grant] of this.grants) {
      this.log(`channel ${name} is also open to ${grant === "*" ? "every app" : [...grant].sort().join(", ")}`);
      if (!this.channels.has(name)) this.log(`channel ${name} is opened to apps but not configured; sends to it will be skipped`);
    }
  }

  /** Stop taking new queue items; the item in flight finishes, one that waits for a connection stays queued. */
  stop(): void {
    this.stopped = true;
    this.stopping.resolve();
  }

  /** Resolves once every worker has drained or stopped. */
  async idle(): Promise<void> {
    while (this.workers.size > 0) await Promise.allSettled([...this.workers.values()]);
  }

  // ---------------------------------------------------------------- apps

  syncApp(app: string, spec: NotifySpec): void {
    this.specs.set(app, spec);
    for (const name of spec.channels) {
      if (!this.channels.has(name) && name !== DEFAULT_NOTIFY_SPEC.default) this.log(`${app}: channel "${name}" is declared but not configured; sends to it will be skipped`);
    }
  }

  specFor(app: string): NotifySpec {
    return this.specs.get(app) ?? DEFAULT_NOTIFY_SPEC;
  }

  appTitle(app: string): string {
    return this.specFor(app).title ?? app;
  }

  // ---------------------------------------------------------------- send

  async send(app: string, input: NotificationInput, opts: SendOptions = {}): Promise<SendResult> {
    const spec = this.specFor(app);
    const now = this.now();
    const requested = input.channels?.length ? input.channels : [spec.default];
    if (!opts.internal) {
      for (const name of requested) {
        if (!spec.channels.includes(name) && !this.granted(name, app)) throw new Error(`channel "${name}" is not in the app's notify.channels (${spec.channels.join(", ")})`);
      }
    }

    const notification: Notification = {
      id: `n_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
      app,
      level: input.level ?? "info",
      ...(input.title ? { title: input.title } : {}),
      text: input.text,
      ...(input.url ? { url: input.url } : {}),
      ...(input.key ? { key: input.key } : {}),
      ...(input.reply ? { reply: input.reply } : {}),
      ...(input.actions?.length ? { actions: input.actions } : {}),
      createdAt: now,
    };

    let duplicateOf: string | undefined;
    if (input.key) {
      const windowMs = input.windowMs ?? spec.windowMs;
      duplicateOf = this.store.lastWithKey(app, input.key, now - windowMs)?.id;
    }

    if (input.image && !duplicateOf) {
      if ("url" in input.image) {
        notification.imageUrl = input.image.url;
      } else {
        const bytes = Buffer.from(input.image.data, "base64");
        if (bytes.byteLength === 0) throw new Error("image.data is not valid base64");
        if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("image exceeds 5 MB");
        const dir = this.imageDir(app);
        await mkdir(dir, { recursive: true });
        const path = join(dir, `${notification.id}.${input.image.type.split("/")[1]}`);
        await Bun.write(path, bytes);
        notification.imagePath = path;
        notification.imageType = input.image.type;
      }
    }

    const plan: { name: string; status: DeliveryStatus; reason?: string }[] = [];
    const capped: string[] = [];
    for (const name of new Set(requested)) {
      if (duplicateOf) {
        plan.push({ name, status: "deduped", reason: `duplicate of ${duplicateOf}` });
        continue;
      }
      const channel = this.channels.get(name);
      if (!channel) {
        const err = this.channelErrors.get(name);
        plan.push({ name, status: "skipped", reason: err ? `channel misconfigured: ${err}` : "channel not configured" });
        continue;
      }
      if (!channel.enabled) {
        plan.push({ name, status: "skipped", reason: "channel disabled" });
        continue;
      }
      if (!opts.internal && this.store.countAccepted(app, name, now - CAP_WINDOW_MS) >= CAP) {
        plan.push({ name, status: "skipped", reason: `rate limit: ${CAP} notifications in ${CAP_WINDOW_MS / 60_000} minutes` });
        capped.push(name);
        continue;
      }
      plan.push({ name, status: "queued" });
    }

    let deliveries: Delivery[];
    try {
      deliveries = this.store.addNotification(notification, plan);
    } catch (e) {
      if (notification.imagePath) await unlink(notification.imagePath).catch(() => {});
      throw e;
    }
    for (const d of deliveries) if (d.status === "queued") this.kick(d.channel);
    // No worker will pick this one up, so none will remove its parked image.
    if (!deliveries.some((d) => d.status === "queued")) await this.cleanupImage(notification.id);

    for (const name of capped) {
      const key = `_rate-limit:${name}`;
      // One notice a window: storing every repeat as deduped would push the app's real messages out of its history.
      if (this.store.lastWithKey(app, key, now - CAP_WINDOW_MS)) continue;
      const until = new Date(now + CAP_WINDOW_MS).toISOString().slice(11, 16);
      void this.send(
        app,
        {
          level: "warn",
          title: "Notifications suppressed",
          text: `${this.appTitle(app)} sent ${CAP} notifications to "${name}" in ${CAP_WINDOW_MS / 60_000} minutes. Further ones are skipped until ${until} UTC.`,
          channels: [name],
          key,
          windowMs: CAP_WINDOW_MS,
        },
        { internal: true },
      ).catch((e) => this.log(`rate-limit notice failed: ${(e as Error).message}`));
    }

    // Once stopped no worker sends: the delivery stays queued for the next start, and waiting would never end.
    if (input.wait && !this.stopped) {
      await this.waitFor(deliveries.filter((d) => d.status === "queued").map((d) => d.id));
      return { notification, deliveries: this.store.listDeliveries(notification.id).map((d) => (d.status === "queued" && !d.lastError && this.unreached.has(d.channel) ? { ...d, lastError: this.unreached.get(d.channel)! } : d)) };
    }
    return { notification, deliveries };
  }

  /** True when the operator opened the channel to the app (`SPACE_NOTIFY_<NAME>_APPS`). */
  private granted(channel: string, app: string): boolean {
    const grant = this.grants.get(channel);
    return grant === "*" || (grant?.has(app) ?? false);
  }

  /**
   * ai-space's own notice (an order that needs the person, a Develop session, a pull request): sent as
   * the Space past the app rules, its key threading it in the inbox without holding back a repeat
   * (a one-millisecond window), whatever the Space's notify spec says. `plain` stands for the text where the
   * person wants no request's words in a notification (`NotifyStore.askedText`).
   */
  sendSpace({ plain, ...input }: Omit<NotificationInput, "windowMs"> & { plain?: string | undefined }): Promise<SendResult> {
    const text = plain !== undefined && !this.store.askedText() ? plain : input.text;
    return this.send(SPACE_APP, { ...input, text, windowMs: 1 }, { internal: true });
  }

  /** What one of ai-space's own keyed notices asked for was answered somewhere else than in the inbox: its thread there is done. */
  settleSpace(key: string): void {
    if (this.inbox.settle(SPACE_APP, key, this.now())) this.store.changed();
  }

  /** Send a test message to one channel, bypassing app rules. Resolves with the delivery result. */
  async testChannel(name: string): Promise<SendResult> {
    if (!this.channels.has(name)) throw new Error(this.channelErrors.get(name) ?? `unknown channel: ${name}`);
    const result = await this.send(SPACE_APP, { level: "info", title: "Test", text: `Channel "${name}" is reachable from ai-space.`, channels: [name], wait: true }, { internal: true });
    // Not reached: that is the test's answer. It does not go on trying, to say an hour later that all is well.
    for (const d of result.deliveries) if (d.status === "queued" && this.unreached.has(name)) this.store.updateDelivery(d.id, { status: "error", lastError: d.lastError }, this.now());
    return { ...result, deliveries: this.store.listDeliveries(result.notification.id) };
  }

  channelViews(): ChannelView[] {
    const stats = this.store.channelStats();
    const views: ChannelView[] = [];
    for (const c of [...this.channels.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const s = stats.get(c.name);
      const grant = this.grants.get(c.name);
      views.push({
        name: c.name,
        kind: c.kind,
        enabled: c.enabled,
        ...(s?.lastSentAt ? { lastSentAt: new Date(s.lastSentAt).toISOString() } : {}),
        ...(s?.lastError ? { lastError: s.lastError } : {}),
        ...(grant ? { apps: grant === "*" ? ["*"] : [...grant].sort() } : {}),
      });
    }
    for (const [name, error] of this.channelErrors) views.push({ name, enabled: false, error });
    return views;
  }

  // ---------------------------------------------------------------- workers

  private kick(channel: string): void {
    if (this.stopped || this.workers.has(channel)) return;
    const p = this.drain(channel)
      .catch((e) => this.log(`worker ${channel} failed: ${(e as Error).message ?? String(e)}`))
      .finally(() => {
        this.workers.delete(channel);
        if (!this.stopped && this.store.nextQueued(channel)) this.kick(channel);
      });
    this.workers.set(channel, p);
  }

  private async drain(name: string): Promise<void> {
    while (!this.stopped) {
      const d = this.store.nextQueued(name);
      if (!d) return void this.unreached.delete(name);
      const now = this.now();
      const n = this.store.getNotification(d.notificationId);
      const channel = this.channels.get(name);
      if (!n) {
        this.store.updateDelivery(d.id, { status: "skipped", lastError: "notification gone" }, now);
      } else if (!channel || !channel.enabled) {
        this.store.updateDelivery(d.id, { status: "skipped", lastError: channel ? "channel disabled" : "channel not configured" }, now);
      } else if (now - n.createdAt > STALE_MS) {
        this.store.updateDelivery(d.id, { status: "skipped", lastError: "stale" }, now);
      } else {
        await this.attempt(channel, n, d);
        if (channel.limits.gapMs > 0) await this.sleep(channel.limits.gapMs);
      }
      await this.cleanupImage(d.notificationId);
      this.settle(d.id);
    }
  }

  private async attempt(channel: Channel, n: Notification, d: Delivery): Promise<void> {
    let attempts = d.attempts;
    // Of this process: what a restart goes on with is not given up at once for the tries before it.
    let tries = 0;
    let failures = 0;
    let rateWaits = 0;
    const image = n.imagePath ? await this.readImage(n) : undefined;
    // What went through survives the retries below: a retry sends only the rest of the message.
    const progress = newProgress();
    for (;;) {
      try {
        const result = await TRANSPORTS[channel.kind]({ channel, notification: n, appTitle: this.appTitle(n.app), progress, ...(image ? { image } : {}) }, this.fetch, this.log);
        this.store.updateDelivery(d.id, { status: "sent", attempts: attempts + 1, providerId: result.providerId, sentAt: this.now(), lastError: result.degraded }, this.now());
        this.unreached.delete(channel.name);
        if (result.degraded) this.log(`${n.app} → ${channel.name}: sent, ${result.degraded}`);
        return;
      } catch (e) {
        const err = e instanceof TransportError ? e : new TransportError((e as Error).message ?? String(e));
        if (!err.unreached) this.unreached.delete(channel.name);
        if (err.retryAfterMs !== undefined && rateWaits < MAX_RATE_WAITS) {
          rateWaits++;
          const wait = Math.min(err.retryAfterMs, MAX_RATE_WAIT_MS);
          this.store.updateDelivery(d.id, { lastError: `${err.message} (waiting ${Math.ceil(wait / 1000)}s)` }, this.now());
          this.log(`${n.app} → ${channel.name}: rate limited, waiting ${Math.ceil(wait / 1000)}s`);
          await this.sleep(wait);
          continue;
        }
        attempts++;
        tries++;
        if (!err.unreached) failures++;
        const delay = RETRY_DELAYS_MS[tries - 1] ?? UNREACHED_DELAYS_MS[Math.min(tries - 1 - RETRY_DELAYS_MS.length, UNREACHED_DELAYS_MS.length - 1)]!;
        // A failure after a connection was made may have delivered the message: tried again a few times only.
        const giveUp = err.final || failures > RETRY_DELAYS_MS.length || (err.unreached && this.now() + delay - n.createdAt > STALE_MS);
        this.store.updateDelivery(d.id, { ...(giveUp ? { status: "error" } : {}), attempts, lastError: err.message }, this.now());
        if (giveUp) {
          this.log(`${n.app} → ${channel.name}: failed after ${attempts} attempt(s): ${err.message}`);
          return;
        }
        if (err.unreached && tries > RETRY_DELAYS_MS.length) {
          if (!this.unreached.has(channel.name)) this.log(`${n.app} → ${channel.name}: not reachable (${err.message}); trying again until it is an hour old`);
          this.unreached.set(channel.name, err.message);
          this.releaseWaiters(channel.name);
          await Promise.race([this.sleep(delay), this.stopping.promise]);
          // Stopped: it stays queued for the next start. A test that gave up on it is over.
          if (this.stopped || this.store.getDelivery(d.id)?.status !== "queued") return;
        } else await this.sleep(delay);
      }
    }
  }

  private async readImage(n: Notification): Promise<{ bytes: Uint8Array; type: string } | undefined> {
    try {
      return { bytes: new Uint8Array(await Bun.file(n.imagePath!).arrayBuffer()), type: n.imageType ?? "image/png" };
    } catch (e) {
      this.log(`${n.app}: image ${n.imagePath} unreadable, sending text only: ${(e as Error).message}`);
      return undefined;
    }
  }

  /** Delete parked image bytes once no delivery of the notification is still queued. */
  private async cleanupImage(notificationId: string): Promise<void> {
    const n = this.store.getNotification(notificationId);
    if (!n?.imagePath) return;
    if (!this.store.listDeliveries(notificationId).every((d) => FINAL_STATUSES.includes(d.status))) return;
    await unlink(n.imagePath).catch(() => {});
  }

  private waitFor(ids: number[]): Promise<void> {
    return Promise.all(
      ids.map(
        (id) =>
          new Promise<void>((resolve) => {
            const d = this.store.getDelivery(id);
            if (!d || FINAL_STATUSES.includes(d.status) || this.unreached.has(d.channel)) return resolve();
            this.waiters.set(id, [...(this.waiters.get(id) ?? []), resolve]);
          }),
      ),
    ).then(() => undefined);
  }

  /** Nobody who waits for a delivery waits for the network to come back: they are answered with `queued` and why. */
  private releaseWaiters(channel: string): void {
    for (const id of [...this.waiters.keys()]) if (this.store.getDelivery(id)?.channel === channel) this.settle(id);
  }

  private settle(id: number): void {
    const list = this.waiters.get(id);
    if (!list) return;
    this.waiters.delete(id);
    for (const resolve of list) resolve();
  }
}
