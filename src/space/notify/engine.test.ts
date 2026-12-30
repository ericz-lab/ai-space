import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadChannels } from "./channels.ts";
import { CAP, CAP_WINDOW_MS, NotifyService, STALE_MS } from "./engine.ts";
import { Inbox } from "./inbox.ts";
import { NotifyStore } from "./store.ts";
import { instantSleep, scriptedFetch } from "./testing.ts";
import { removeTemp } from "../testing.ts";

let dir: string;
let store: NotifyStore;
let clock: number;
let f: ReturnType<typeof scriptedFetch>;
let sleeper: ReturnType<typeof instantSleep>;
let logs: string[];

const ENV = {
  SPACE_NOTIFY_DEFAULT: "telegram://1:tok@100",
  SPACE_NOTIFY_OPS: "discord://1/abc",
  SPACE_NOTIFY_OFF: "stdout://",
  SPACE_NOTIFY_OFF_ENABLED: "false",
  SPACE_NOTIFY_BROKEN: "telegram://x",
};

function service(env: Record<string, string> = ENV): NotifyService {
  const { channels, errors, grants } = loadChannels(env);
  return new NotifyService({ store, channels, channelErrors: errors, grants, fetch: f.fetch, now: () => clock, sleep: sleeper.sleep, log: (m) => logs.push(m), imageDir: (app) => join(dir, app) });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "space-notify-"));
  store = new NotifyStore(join(dir, "space.db"));
  clock = 1_700_000_000_000;
  f = scriptedFetch();
  sleeper = instantSleep();
  logs = [];
});

afterEach(async () => {
  store.close();
  await removeTemp(dir);
});

const tgOk = (id = 1) => ({ status: 200, body: { ok: true, result: { message_id: id } } });

describe("send", () => {
  test("queues, delivers through the transport and records the provider id", async () => {
    const svc = service();
    f.reply(tgOk(42));
    const r = await svc.send("my-app", { level: "warn", title: "Hi", text: "there" });
    expect(r.notification.id).toMatch(/^n_/);
    expect(r.deliveries).toEqual([expect.objectContaining({ channel: "default", status: "queued" })]);
    await svc.idle();
    const d = store.listDeliveries(r.notification.id);
    expect(d[0]).toMatchObject({ status: "sent", attempts: 1, providerId: "42", sentAt: clock });
    expect(f.calls[0]!.body).toMatchObject({ chat_id: "100", text: "<b>⚠️ [my-app] Hi</b>\nthere" });
    expect(sleeper.delays).toEqual([1000]); // the channel gap
  });

  test("a notice of ai-space's own keeps what is asked to itself where the person wants that, in the inbox too", async () => {
    const svc = service();
    const waits = { title: "Waiting for you: Build", text: "Bash: rm -rf build", plain: "The agent asks you something.", key: "conversation:1:needs", wait: true };
    f.reply(tgOk(1));
    expect((await svc.sendSpace(waits)).notification.text).toBe("Bash: rm -rf build");
    store.setAskedText(false);
    clock += 1000;
    f.reply(tgOk(2));
    const { notification } = await svc.sendSpace(waits);
    expect(notification.text).toBe("The agent asks you something.");
    expect(JSON.stringify([notification, f.calls[1]!.body])).not.toContain("rm -rf");
    // One that hides nothing goes as it is.
    f.reply(tgOk(3));
    expect((await svc.sendSpace({ text: "Done.", wait: true })).notification.text).toBe("Done.");
    store.setAskedText(true);
    expect(store.askedText()).toBe(true);
  });

  test("wait: true returns after delivery with the final status", async () => {
    const svc = service();
    f.reply(tgOk(7));
    const r = await svc.send("my-app", { text: "x", wait: true });
    expect(r.deliveries[0]).toMatchObject({ status: "sent", providerId: "7" });
  });

  test("uses the app's spec: title tag, default channel and the channel allow-list", async () => {
    const svc = service();
    svc.syncApp("my-app", { default: "ops", channels: ["ops"], title: "Trader", windowMs: 60_000 });
    f.reply({ status: 200, body: { id: "d1" } });
    const r = await svc.send("my-app", { text: "filled", wait: true });
    expect(r.deliveries).toEqual([expect.objectContaining({ channel: "ops", status: "sent", providerId: "d1" })]);
    expect(f.calls[0]!.body).toEqual({ content: "**[Trader] filled**" });
    await expect(svc.send("my-app", { text: "x", channels: ["default"] })).rejects.toThrow(/channel "default" is not in the app's notify.channels \(ops\)/);
  });

  test("an operator grant opens a channel to an app that did not declare it, and to no other", async () => {
    const svc = service({ ...ENV, SPACE_NOTIFY_OPS_APPS: "task-shelf, other-app" });
    svc.syncApp("task-shelf", { default: "default", channels: ["default"], windowMs: 60_000 });
    f.reply({ status: 200, body: { id: "d1" } }, tgOk(2));
    const r = await svc.send("task-shelf", { text: "job done", channels: ["ops"], wait: true });
    expect(r.deliveries).toEqual([expect.objectContaining({ channel: "ops", status: "sent" })]);
    // The app's default channel is still its own default.
    const d = await svc.send("task-shelf", { text: "x", wait: true });
    expect(d.deliveries).toEqual([expect.objectContaining({ channel: "default", status: "sent" })]);
    await expect(svc.send("my-app", { text: "x", channels: ["ops"] })).rejects.toThrow(/channel "ops" is not in the app's notify.channels \(default\)/);
    expect(svc.channelViews().find((v) => v.name === "ops")?.apps).toEqual(["other-app", "task-shelf"]);
    expect(svc.channelViews().find((v) => v.name === "default")).not.toHaveProperty("apps");
  });

  test("a * grant opens a channel to every app; a grant does not bypass a disabled or unconfigured channel", async () => {
    const svc = service({ ...ENV, SPACE_NOTIFY_OFF_APPS: "*", SPACE_NOTIFY_OPS_APPS: "*", SPACE_NOTIFY_GHOST_APPS: "my-app" });
    f.reply({ status: 200, body: { id: "d1" } });
    const r = await svc.send("anyone", { text: "x", channels: ["ops"], wait: true });
    expect(r.deliveries).toEqual([expect.objectContaining({ channel: "ops", status: "sent" })]);
    const off = await svc.send("anyone", { text: "x", channels: ["off"] });
    expect(off.deliveries).toEqual([expect.objectContaining({ channel: "off", status: "skipped", lastError: "channel disabled" })]);
    const ghost = await svc.send("my-app", { text: "x", channels: ["ghost"] });
    expect(ghost.deliveries).toEqual([expect.objectContaining({ channel: "ghost", status: "skipped", lastError: "channel not configured" })]);
    expect(svc.channelViews().find((v) => v.name === "ops")?.apps).toEqual(["*"]);
  });

  test("start logs each grant, a grant of an unconfigured channel and an invalid grant item", () => {
    const svc = service({ ...ENV, SPACE_NOTIFY_OPS_APPS: "task-shelf,Bad!", SPACE_NOTIFY_GHOST_APPS: "*" });
    svc.start();
    expect(logs).toContain("channel ops is also open to task-shelf");
    expect(logs).toContain("channel ghost is also open to every app");
    expect(logs).toContain("channel ghost is opened to apps but not configured; sends to it will be skipped");
    expect(logs).toContain('SPACE_NOTIFY_OPS_APPS: not an app id: "Bad!" (the other items apply)');
  });

  test("unconfigured, misconfigured and disabled channels are recorded as skipped and the call succeeds", async () => {
    const svc = service();
    svc.syncApp("my-app", { default: "default", channels: ["default", "nope", "broken", "off"], windowMs: 1 });
    const r = await svc.send("my-app", { text: "x", channels: ["nope", "broken", "off"] });
    expect(r.deliveries.map((d) => [d.channel, d.status, d.lastError])).toEqual([
      ["nope", "skipped", "channel not configured"],
      ["broken", "skipped", expect.stringMatching(/^channel misconfigured: /)],
      ["off", "skipped", "channel disabled"],
    ]);
    expect(f.calls).toHaveLength(0);
    const none = service({});
    const r2 = await none.send("my-app", { text: "x" });
    expect(r2.deliveries[0]).toMatchObject({ channel: "default", status: "skipped", lastError: "channel not configured" });
  });

  test("a keyed notification inside its window is deduped, outside it is sent again", async () => {
    const svc = service();
    f.reply(tgOk(1), tgOk(2));
    const a = await svc.send("my-app", { text: "stalled", key: "feed", windowMs: 60_000, wait: true });
    const b = await svc.send("my-app", { text: "stalled", key: "feed", windowMs: 60_000, wait: true });
    expect(b.deliveries[0]).toMatchObject({ status: "deduped", lastError: `duplicate of ${a.notification.id}` });
    clock += 61_000;
    const c = await svc.send("my-app", { text: "stalled", key: "feed", windowMs: 60_000, wait: true });
    expect(c.deliveries[0]!.status).toBe("sent");
    // Another app with the same key is unaffected.
    f.reply(tgOk(3));
    expect((await svc.send("other", { text: "stalled", key: "feed", wait: true })).deliveries[0]!.status).toBe("sent");
    expect(f.calls).toHaveLength(3);
  });

  test("a keyed notification that was only skipped does not hold back its repeat", async () => {
    const svc = service();
    svc.syncApp("my-app", { default: "default", channels: ["default", "off"], windowMs: 60_000 });
    const a = await svc.send("my-app", { text: "stalled", key: "feed", channels: ["off"] });
    expect(a.deliveries[0]!.status).toBe("skipped");
    f.reply(tgOk(1));
    const b = await svc.send("my-app", { text: "stalled", key: "feed", wait: true });
    expect(b.deliveries[0]).toMatchObject({ channel: "default", status: "sent" });
  });

  test("sendSpace sends as the Space past the app rules, and a repeated key is sent again", async () => {
    const svc = service();
    // A spec that would refuse the channel and hold a repeat back for an hour: a notice of the Space's ignores both.
    svc.syncApp("space", { default: "default", channels: ["default"], windowMs: 3_600_000 });
    f.reply({ status: 200, body: { id: "d1" } }, { status: 200, body: { id: "d2" } });
    const a = await svc.sendSpace({ level: "warn", title: "Order", text: "needs you", key: "topic:1", channels: ["ops"], reply: { kind: "topic", topic: 1 }, wait: true });
    expect(a.notification).toMatchObject({ app: "space", level: "warn", key: "topic:1", reply: { kind: "topic", topic: 1 } });
    expect(a.deliveries[0]).toMatchObject({ channel: "ops", status: "sent" });
    clock += 2;
    const b = await svc.sendSpace({ text: "needs you again", key: "topic:1", channels: ["ops"], wait: true });
    expect(b.deliveries[0]).toMatchObject({ channel: "ops", status: "sent" });
  });

  test("what a notice asked for is dealt with: its thread is done, once, until the next one", async () => {
    const svc = service();
    const inbox = new Inbox(store.db);
    let news = 0;
    await svc.sendSpace({ level: "warn", text: "needs you", key: "topic:1" });
    await svc.send("my-app", { level: "warn", text: "the app's own", key: "topic:1" });
    store.watch(() => news++);
    svc.settleSpace("topic:1");
    svc.settleSpace("topic:1");
    svc.settleSpace("topic:2");
    expect(news).toBe(1);
    expect(inbox.item("k:space:topic:1")).toMatchObject({ done: true, unread: false });
    expect(inbox.summary()).toEqual({ unread: 1, open: 1 });
    clock += 2;
    await svc.sendSpace({ level: "warn", text: "needs you again", key: "topic:1" });
    expect(inbox.item("k:space:topic:1")).toMatchObject({ done: false, unread: true });
  });

  test("past the per-app cap the rest is skipped and one notice goes out per window", async () => {
    const svc = service();
    for (let i = 0; i < CAP + 3; i++) f.reply(tgOk(i));
    for (let i = 0; i < CAP; i++) await svc.send("my-app", { text: `msg ${i}` });
    await svc.idle();
    const over = await svc.send("my-app", { text: "one too many" });
    expect(over.deliveries[0]).toMatchObject({ status: "skipped", lastError: expect.stringMatching(/^rate limit/) });
    const over2 = await svc.send("my-app", { text: "and another" });
    expect(over2.deliveries[0]!.status).toBe("skipped");
    await svc.idle();
    const notices = store.listNotifications({ app: "my-app" }).filter((n) => n.key === "_rate-limit:default");
    expect(notices).toHaveLength(2);
    expect(store.listDeliveries(notices[0]!.id)[0]!.status).toBe("deduped");
    expect(store.listDeliveries(notices[1]!.id)[0]!.status).toBe("sent");
    expect(f.calls).toHaveLength(CAP + 1);
    expect(f.calls.at(-1)!.body).toMatchObject({ text: expect.stringContaining("Notifications suppressed") });
    // The window passes: sending works again.
    clock += CAP_WINDOW_MS + 1;
    f.reply(tgOk(99));
    expect((await svc.send("my-app", { text: "later", wait: true })).deliveries[0]!.status).toBe("sent");
    // Other apps were never affected.
    f.reply(tgOk(5));
    expect((await svc.send("other", { text: "hi", wait: true })).deliveries[0]!.status).toBe("sent");
  });
});

describe("delivery", () => {
  test("waits out a 429 without counting an attempt, capped at 60s", async () => {
    const svc = service();
    f.reply({ status: 429, body: { ok: false, description: "slow down", parameters: { retry_after: 90 } } }, tgOk(1));
    const r = await svc.send("my-app", { text: "x", wait: true });
    expect(r.deliveries[0]).toMatchObject({ status: "sent", attempts: 1 });
    expect(sleeper.delays).toEqual([60_000, 1000]);
    expect(logs.some((l) => /rate limited, waiting 60s/.test(l))).toBe(true);
  });

  test("retries transient errors with 1s, 3s, 10s and then records an error", async () => {
    const svc = service();
    f.reply(new Error("ECONNRESET"), { status: 502, body: {} }, new Error("ETIMEDOUT"));
    f.reply(tgOk(1));
    const ok = await svc.send("my-app", { text: "x", wait: true });
    expect(ok.deliveries[0]).toMatchObject({ status: "sent", attempts: 4 });
    expect(sleeper.delays.slice(0, 3)).toEqual([1000, 3000, 10_000]);

    f.reply(new Error("a"), new Error("b"), new Error("c"), new Error("d"));
    const bad = await svc.send("my-app", { text: "y", wait: true });
    // The connection was made each time: the message may have arrived, so it is not tried for an hour.
    expect(bad.deliveries[0]).toMatchObject({ status: "error", attempts: 4, lastError: "network: d" });
  });

  /** Offline: `fetch` makes no connection; the clock runs with the waits. `at` runs something at a time after the start. */
  function offline(at: Record<number, () => void> = {}) {
    let online = false;
    const sent: string[] = [];
    const from = clock;
    const fetchOffline = (async (_url: string, init: RequestInit) => {
      if (!online) throw Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" });
      sent.push(typeof init.body === "string" ? (JSON.parse(init.body) as { text: string }).text : "photo");
      return Response.json({ ok: true, result: { message_id: sent.length } });
    }) as unknown as typeof fetch;
    const { channels } = loadChannels(ENV);
    const make = () =>
      new NotifyService({
        store, channels, fetch: fetchOffline, now: () => clock, log: (m) => logs.push(m), imageDir: (app) => join(dir, app),
        sleep: async (ms) => {
          sleeper.delays.push(ms);
          clock += ms;
          for (const [after, run] of Object.entries(at)) if (clock - from >= Number(after)) { delete at[Number(after)]; run(); }
          await Bun.sleep(0);
        },
      });
    return { make, sent, connect: () => void (online = true) };
  }

  test("offline: tried again until the connection is back, then sent once each and in order", async () => {
    const net = offline({ [10 * 60_000]: () => net.connect() });
    const svc = net.make();
    const first = await svc.send("my-app", { text: "one", image: { data: Buffer.from("PNG").toString("base64"), type: "image/png" } });
    const second = await svc.send("my-app", { text: "two" });
    await svc.idle();
    expect(net.sent).toEqual(["photo", expect.stringContaining("two")]);
    expect([first, second].map((r) => store.listDeliveries(r.notification.id)[0]!.status)).toEqual(["sent", "sent"]);
    expect(sleeper.delays.slice(0, 6)).toEqual([1000, 3000, 10_000, 30_000, 60_000, 60_000]);
    expect(logs.filter((l) => l.includes("not reachable"))).toHaveLength(1);
  });

  test("offline for longer than an hour: given up with the reason, the next one too old is skipped, a young one goes on", async () => {
    let young = "";
    const net = offline({ [50 * 60_000]: () => void svc.send("my-app", { text: "young" }).then((r) => { young = r.notification.id; }), [70 * 60_000]: () => net.connect() });
    const svc: NotifyService = net.make();
    const old = await svc.send("my-app", { text: "old" });
    const behind = await svc.send("my-app", { text: "behind" });
    await svc.idle();
    expect(store.listDeliveries(old.notification.id)[0]).toMatchObject({ status: "error", lastError: "network: Unable to connect" });
    expect(store.listDeliveries(behind.notification.id)[0]!.status).not.toBe("sent");
    expect(store.listDeliveries(young)[0]!.status).toBe("sent");
    expect(net.sent).toEqual([expect.stringContaining("young")]);
  });

  test("offline: a restart goes on with what is queued; who waits, or tests the channel, is answered", async () => {
    const net = offline({ [5 * 60_000]: () => svc.stop() });
    const svc: NotifyService = net.make();
    const waited = await svc.send("my-app", { text: "one", wait: true });
    expect(waited.deliveries[0]).toMatchObject({ status: "queued", lastError: "network: Unable to connect" });
    expect(clock - waited.notification.createdAt).toBeLessThan(60_000);
    // Behind it: nothing to wait for either.
    expect((await svc.send("my-app", { text: "two", wait: true })).deliveries[0]).toMatchObject({ status: "queued", lastError: "network: Unable to connect" });
    expect((await svc.testChannel("default")).deliveries[0]).toMatchObject({ status: "error", lastError: "network: Unable to connect" });
    await svc.idle();
    expect(store.listDeliveries(waited.notification.id)[0]!.status).toBe("queued");
    expect(net.sent).toEqual([]);

    net.connect();
    const restarted = net.make();
    restarted.start();
    await restarted.idle();
    expect(net.sent).toEqual([expect.stringContaining("one"), expect.stringContaining("two")]);
  });

  test("a final provider error is not retried", async () => {
    const svc = service();
    f.reply({ status: 401, body: { ok: false, description: "Unauthorized" } });
    const r = await svc.send("my-app", { text: "x", wait: true });
    expect(r.deliveries[0]).toMatchObject({ status: "error", attempts: 1, lastError: "telegram: 401 Unauthorized" });
    expect(f.calls).toHaveLength(1);
    expect(svc.channelViews().find((c) => c.name === "default")).toMatchObject({ kind: "telegram", enabled: true, lastError: "telegram: 401 Unauthorized" });
  });

  test("uploaded image bytes are parked on disk, sent as a photo, and removed afterwards", async () => {
    const svc = service();
    f.reply(tgOk(1));
    const data = Buffer.from("png-bytes").toString("base64");
    const r = await svc.send("my-app", { text: "chart", image: { data, type: "image/png" }, wait: true });
    expect(r.deliveries[0]!.status).toBe("sent");
    expect(f.calls[0]!.url).toContain("/sendPhoto");
    expect(f.calls[0]!.body).toMatchObject({ photo: "<file photo.png 9b>" });
    expect(await readdir(join(dir, "my-app"))).toEqual([]);
    await expect(svc.send("my-app", { text: "x", image: { data: "!!!", type: "image/png" } })).rejects.toThrow(/base64/);
  });

  test("an uploaded image is removed when no delivery of it is queued", async () => {
    const svc = service();
    svc.syncApp("my-app", { default: "off", channels: ["off", "missing"], windowMs: 60_000 });
    const data = Buffer.from("png-bytes").toString("base64");
    const r = await svc.send("my-app", { text: "chart", image: { data, type: "image/png" }, channels: ["off", "missing"] });
    expect(r.deliveries.map((d) => d.status)).toEqual(["skipped", "skipped"]);
    expect(await readdir(join(dir, "my-app"))).toEqual([]);
    expect(f.calls).toHaveLength(0);
  });

  test("a retry after part of a message went through sends only the rest", async () => {
    const svc = service();
    const text = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`;
    // Part 1 arrives, part 2 fails once, then is rate limited once, then arrives.
    f.reply(tgOk(1), { status: 502, body: {} }, { status: 429, body: { ok: false, parameters: { retry_after: 2 } } }, tgOk(2));
    const r = await svc.send("my-app", { text, wait: true });
    expect(r.deliveries[0]).toMatchObject({ status: "sent", attempts: 2, providerId: "1" });
    const sent = f.calls.map((c) => String((c.body as { text: string }).text));
    expect(sent).toHaveLength(4);
    expect(sent[0]).toContain("aaa");
    for (const later of sent.slice(1)) expect(later).not.toContain("aaa");
    expect(sent.slice(1).every((t) => t.includes("bbb"))).toBe(true);
  });

  test("queued deliveries older than an hour are skipped on start; younger ones resume", async () => {
    const svc = service();
    svc.stop(); // no workers: everything stays queued
    const old = await svc.send("my-app", { text: "old" });
    clock += STALE_MS + 1;
    const fresh = await svc.send("my-app", { text: "fresh" });
    expect(store.listDeliveries(old.notification.id)[0]!.status).toBe("queued");

    const restarted = service();
    f.reply(tgOk(1));
    restarted.start();
    await restarted.idle();
    expect(store.listDeliveries(old.notification.id)[0]).toMatchObject({ status: "skipped", lastError: "stale" });
    expect(store.listDeliveries(fresh.notification.id)[0]).toMatchObject({ status: "sent" });
    expect(logs.some((l) => /skipped 1 queued delivery older than an hour/.test(l))).toBe(true);
    expect(logs.some((l) => /channel broken ignored/.test(l))).toBe(true);
  });

  test("the parked image of a delivery skipped on start, or of a notification not stored, is removed", async () => {
    const svc = service();
    svc.stop();
    const image = { data: Buffer.from("PNGDATA").toString("base64"), type: "image/png" as const };
    await svc.send("my-app", { text: "chart", image });
    expect(await readdir(join(dir, "my-app"))).toHaveLength(1);
    clock += STALE_MS + 1;
    service().start();
    await Bun.sleep(20);
    expect(await readdir(join(dir, "my-app"))).toEqual([]);

    store.addNotification = () => {
      throw new Error("database is locked");
    };
    await expect(svc.send("my-app", { text: "chart", image })).rejects.toThrow("database is locked");
    expect(await readdir(join(dir, "my-app"))).toEqual([]);
  });

  test("channels drain in order with one worker each, so a slow channel does not hold another", async () => {
    const svc = service();
    svc.syncApp("my-app", { default: "default", channels: ["default", "ops"], windowMs: 1 });
    f.reply(tgOk(1), { status: 200, body: { id: "d" } }, tgOk(2));
    await svc.send("my-app", { text: "one", channels: ["default", "ops"] });
    await svc.send("my-app", { text: "two" });
    await svc.idle();
    const sent = store.listNotifications({ app: "my-app" }).flatMap((n) => store.listDeliveries(n.id)).filter((d) => d.status === "sent");
    expect(sent).toHaveLength(3);
    expect(f.calls.filter((c) => c.url.includes("telegram")).map((c) => (c.body as { text: string }).text)).toEqual(["<b>[my-app] one</b>", "<b>[my-app] two</b>"]);
  });

  test("testChannel bypasses app rules and reports the delivery", async () => {
    const svc = service();
    f.reply({ status: 200, body: { id: "d" } });
    const r = await svc.testChannel("ops");
    expect(r.notification.app).toBe("space");
    expect(r.deliveries[0]).toMatchObject({ channel: "ops", status: "sent" });
    await expect(svc.testChannel("nope")).rejects.toThrow(/unknown channel/);
    await expect(svc.testChannel("broken")).rejects.toThrow(/bot token|expected telegram/);
  });

  test("channelViews never include urls or tokens", () => {
    const svc = service();
    const views = svc.channelViews();
    expect(views.map((v) => v.name)).toEqual(["default", "off", "ops", "broken"]);
    expect(views.find((v) => v.name === "broken")).toMatchObject({ enabled: false, error: expect.any(String) });
    expect(JSON.stringify(views)).not.toContain("tok");
    expect(JSON.stringify(views)).not.toContain("abc");
  });
});
