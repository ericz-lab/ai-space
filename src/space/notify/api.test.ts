import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNotifyRoutes } from "./api.ts";
import { loadChannels } from "./channels.ts";
import { NotifyService } from "./engine.ts";
import type { PendingRequest, ReplyPort, ReplyTarget } from "./reply.ts";
import { NotifyStore } from "./store.ts";
import { instantSleep, scriptedFetch } from "./testing.ts";
import { removeTemp } from "../testing.ts";

let dir: string;
let store: NotifyStore;
let svc: NotifyService;
let f: ReturnType<typeof scriptedFetch>;
let server: ReturnType<typeof Bun.serve>;
let base: string;

const TOKENS: Record<string, string> = { "sat_my-app": "my-app", sat_other: "other" };

/** A stand-in for a kind of reply target: what it was sent, one request it waits on, a refusal on "fail". */
const port = {
  sent: [] as { target: ReplyTarget; text: string }[],
  answered: [] as { run: string; request: string; decision: string; answers?: Record<string, string[]>; scope?: string }[],
  waiting: [{ run: "r1", id: "a1", tool: "Bash", title: "Run ls", detail: "" }] as PendingRequest[],
  published: [] as { name: string; data: Record<string, unknown> }[],
};
const fakePort: ReplyPort = {
  view: async (target) => (target.kind === "topic" && target.topic === 404 ? undefined : { title: "Clean up", state: "needs-you", url: "/#orders=1", waiting: port.waiting }),
  reply: async (target, text) => {
    if (text === "fail") throw Object.assign(new Error("the topic is a group"), { status: 400 });
    port.sent.push({ target, text });
    return { text: "order #7", how: "order", order: 7, url: "/#order=7" };
  },
  answer: async (_target, run, request, decision, answers) => {
    const at = port.waiting.findIndex((w) => w.run === run && w.id === request);
    if (at < 0) return false;
    port.waiting.splice(at, 1);
    port.answered.push({ run, request, decision, ...(answers ? { answers } : {}) });
    return true;
  },
};
/** A target that passes an approval's scope on (a chat session's, a Develop session's). */
const scopedPort: ReplyPort = {
  ...fakePort,
  scoped: true,
  answer: async (_target, run, request, decision, answers, scope) => {
    const at = port.waiting.findIndex((w) => w.run === run && w.id === request);
    if (at < 0) return false;
    port.waiting.splice(at, 1);
    port.answered.push({ run, request, decision, ...(answers ? { answers } : {}), ...(scope ? { scope } : {}) });
    return true;
  },
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "space-notify-api-"));
  store = new NotifyStore(join(dir, "space.db"));
  f = scriptedFetch();
  const { channels, errors } = loadChannels({ SPACE_NOTIFY_DEFAULT: "telegram://1:tok@1", SPACE_NOTIFY_OPS: "stdout://" });
  svc = new NotifyService({ store, channels, channelErrors: errors, fetch: f.fetch, sleep: instantSleep().sleep, log: () => {}, imageDir: (app) => join(dir, app) });
  svc.syncApp("my-app", { default: "default", channels: ["default", "ops"], title: "My App", windowMs: 60_000 });
  svc.syncApp("other", { default: "ops", channels: ["ops"], windowMs: 60_000 });
  server = Bun.serve({ hostname: "127.0.0.1",
    port: 0,
    routes: createNotifyRoutes({ notify: svc, store, token: "op-token", appForToken: async (t) => TOKENS[t], replies: { topic: fakePort, session: fakePort, develop: scopedPort }, publish: (name, data) => port.published.push({ name, data }) }),
    fetch: () => new Response("nf", { status: 404 }),
  });
  base = `http://127.0.0.1:${server.port}`;
  port.sent = [];
  port.answered = [];
  port.published = [];
  port.waiting = [{ run: "r1", id: "a1", tool: "Bash", title: "Run ls", detail: "" }];
});

afterEach(async () => {
  server.stop(true);
  store.close();
  await removeTemp(dir);
});

const post = (path: string, body: unknown, token?: string) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

describe("POST /api/notify", () => {
  test("an app token identifies the app; the body's app is ignored", async () => {
    f.reply({ status: 200, body: { ok: true, result: { message_id: 3 } } });
    const res = await post("/api/notify", { app: "someone-else", text: "hi", wait: true }, "sat_my-app");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; notification: { app: string; deliveries: { channel: string; status: string }[] } };
    expect(body.notification.app).toBe("my-app");
    expect(body.notification.deliveries).toEqual([expect.objectContaining({ channel: "default", status: "sent" })]);
    expect(f.calls[0]!.body).toMatchObject({ text: "<b>[My App] hi</b>" });
  });

  test("the operator token needs an explicit app and gets 202 when not waiting", async () => {
    const res = await post("/api/notify", { app: "my-app", text: "hi", channel: "ops" }, "op-token");
    expect(res.status).toBe(202);
    const body = (await res.json()) as { notification: { id: string; deliveries: { status: string }[] } };
    expect(body.notification.deliveries[0]!.status).toBe("queued");
    await svc.idle();
    expect(store.listDeliveries(body.notification.id)[0]!.status).toBe("sent");
    expect((await post("/api/notify", { text: "hi" }, "op-token")).status).toBe(400);
  });

  test("a wrong or missing token is 401; validation errors are 400 with the reason", async () => {
    expect((await post("/api/notify", { text: "hi" }, "nope")).status).toBe(401);
    expect((await post("/api/notify", { app: "my-app", text: "hi" })).status).toBe(401);
    const bad = await post("/api/notify", { level: "loud", text: "x" }, "sat_my-app");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/level/);
    const denied = await post("/api/notify", { text: "x", channels: ["secret"] }, "sat_other");
    expect(denied.status).toBe(400);
    expect(((await denied.json()) as { error: string }).error).toMatch(/not in the app's notify.channels/);
    const notJson = await fetch(`${base}/api/notify`, { method: "POST", headers: { authorization: "Bearer sat_my-app" }, body: "nope" });
    expect(notJson.status).toBe(400);
  });
});

describe("reads and channel test", () => {
  test("channels list has no credentials; history is per app with deliveries", async () => {
    const list = (await (await fetch(`${base}/api/notify/channels`)).json()) as { channels: { name: string; kind: string; enabled: boolean }[] };
    expect(list.channels).toEqual([
      { name: "default", kind: "telegram", enabled: true },
      { name: "ops", kind: "stdout", enabled: true },
    ]);
    await post("/api/notify", { text: "a", channel: "ops", wait: true }, "sat_my-app");
    await post("/api/notify", { text: "b", channel: "ops", wait: true }, "sat_other");
    const mine = (await (await fetch(`${base}/api/notifications?app=my-app`)).json()) as { notifications: { app: string; text: string; deliveries: unknown[] }[] };
    expect(mine.notifications).toEqual([expect.objectContaining({ app: "my-app", text: "a", deliveries: [expect.objectContaining({ channel: "ops", status: "sent" })] })]);
    const all = (await (await fetch(`${base}/api/notifications`)).json()) as { notifications: { text: string }[] };
    expect(all.notifications.map((n) => n.text)).toEqual(["b", "a"]);
    expect((await fetch(`${base}/api/notifications/n_missing`)).status).toBe(404);
    expect((await fetch(`${base}/api/notifications?app=Bad!`)).status).toBe(400);
  });

  test("channel test is operator-only and reports failure as 502", async () => {
    expect((await post("/api/notify/channels/ops/test", {}, "sat_my-app")).status).toBe(401);
    const ok = await post("/api/notify/channels/ops/test", {}, "op-token");
    expect(ok.status).toBe(200);
    f.reply({ status: 401, body: { ok: false, description: "Unauthorized" } });
    const bad = await post("/api/notify/channels/default/test", {}, "op-token");
    expect(bad.status).toBe(502);
    expect(((await bad.json()) as { notification: { deliveries: { error: string }[] } }).notification.deliveries[0]!.error).toBe("telegram: 401 Unauthorized");
    expect((await post("/api/notify/channels/nope/test", {}, "op-token")).status).toBe(400);
  });
});

describe("inbox", () => {
  test("lists every app's threads with a summary; mark and read-all change state", async () => {
    await post("/api/notify", { level: "alert", title: "feed stalled", text: "x", channel: "ops", key: "stall", wait: true }, "sat_my-app");
    await post("/api/notify", { level: "alert", title: "feed stalled", text: "y", channel: "ops", key: "stall", window: "1ms", wait: true }, "sat_my-app");
    await post("/api/notify", { text: "done", wait: true }, "sat_other");
    type List = { items: { thread: string; app: string; count: number; unread: boolean; done: boolean; lastAt: string }[]; summary: { unread: number; open: number } };
    const list = (await (await fetch(`${base}/api/inbox`)).json()) as List;
    expect(list.items.map((i) => [i.thread, i.count]).sort()).toEqual([
      ["k:my-app:stall", 2],
      [expect.stringMatching(/^n_/), 1],
    ]);
    expect(list.summary).toEqual({ unread: 2, open: 1 });

    const marked = await post("/api/inbox/mark", { threads: ["k:my-app:stall"], done: true });
    expect(await marked.json()).toMatchObject({ ok: true, changed: 1, summary: { unread: 1, open: 0 } });
    const open = (await (await fetch(`${base}/api/inbox?filter=open&action=1`)).json()) as List;
    expect(open.items).toEqual([]);

    expect(await (await post("/api/inbox/read-all", {})).json()).toMatchObject({ changed: 1, summary: { unread: 0, open: 0 } });
  });

  test("quiet sets an app to alerts only: the list keeps its alerts, its own list shows all, the summary leaves the rest out", async () => {
    await post("/api/notify", { text: "signal", channel: "ops", wait: true }, "sat_my-app");
    await post("/api/notify", { level: "alert", text: "stalled", channel: "ops", key: "stall", wait: true }, "sat_my-app");
    await post("/api/notify", { text: "news", wait: true }, "sat_other");
    type List = { items: { app: string; level: string }[]; summary: { unread: number; open: number }; quiet: string[] };
    const before = (await (await fetch(`${base}/api/inbox?filter=focus`)).json()) as List;
    expect(before).toMatchObject({ quiet: [], summary: { unread: 3, open: 1 } });
    expect(before.items.length).toBe(3);

    const set = await post("/api/inbox/quiet", { app: "my-app", quiet: true });
    expect(await set.json()).toEqual({ ok: true, quiet: ["my-app"], summary: { unread: 2, open: 1 } });
    const all = (await (await fetch(`${base}/api/inbox`)).json()) as List;
    expect(all.quiet).toEqual(["my-app"]);
    expect(all.items.map((i) => [i.app, i.level]).sort()).toEqual([
      ["my-app", "alert"],
      ["other", "info"],
    ]);
    const mine = (await (await fetch(`${base}/api/inbox?app=my-app`)).json()) as List;
    expect(mine.items.length).toBe(2);
    expect(mine.summary).toEqual({ unread: 2, open: 1 });

    expect(await (await post("/api/inbox/quiet", { app: "my-app", quiet: false })).json()).toEqual({ ok: true, quiet: [], summary: { unread: 3, open: 1 } });
  });

  test("mode sets an app off, alerts only or back; apps lists them with their counts", async () => {
    await post("/api/notify", { text: "signal", channel: "ops", wait: true }, "sat_my-app");
    await post("/api/notify", { level: "alert", text: "stalled", channel: "ops", key: "stall", wait: true }, "sat_my-app");
    await post("/api/notify", { text: "news", wait: true }, "sat_other");
    type List = { items: { app: string }[]; summary: { unread: number; open: number }; quiet: string[]; muted: string[] };

    const off = await post("/api/inbox/mode", { app: "my-app", mode: "off" });
    expect(await off.json()).toEqual({ ok: true, app: "my-app", mode: "off", quiet: [], muted: ["my-app"], summary: { unread: 1, open: 0 } });
    const all = (await (await fetch(`${base}/api/inbox`)).json()) as List;
    expect(all).toMatchObject({ quiet: [], muted: ["my-app"] });
    expect(all.items.map((i) => i.app)).toEqual(["other"]);
    expect(((await (await fetch(`${base}/api/inbox?app=my-app`)).json()) as List).items.length).toBe(2);

    const apps = (await (await fetch(`${base}/api/inbox/apps`)).json()) as { apps: { app: string; mode: string; count: number }[] };
    expect(apps.apps.map((a) => [a.app, a.mode, a.count])).toEqual([
      ["my-app", "off", 2],
      ["other", "all", 1],
    ]);

    expect(await (await post("/api/inbox/mode", { app: "my-app", mode: "alerts" })).json()).toMatchObject({ quiet: ["my-app"], muted: [], summary: { unread: 2, open: 1 } });
    expect(await (await post("/api/inbox/mode", { app: "my-app", mode: "all" })).json()).toMatchObject({ quiet: [], muted: [], summary: { unread: 3, open: 1 } });
    expect((await post("/api/inbox/mode", { app: "my-app", mode: "mute" })).status).toBe(400);
    expect((await post("/api/inbox/mode", { app: "Bad!", mode: "off" })).status).toBe(400);
  });

  test("whether a notice says what is asked: on until it is set off, and kept", async () => {
    const read = async () => (await fetch(`${base}/api/inbox/asked-text`)).json();
    expect(await read()).toEqual({ ok: true, on: true });
    expect(await (await post("/api/inbox/asked-text", { on: false })).json()).toEqual({ ok: true, on: false });
    expect(await read()).toEqual({ ok: true, on: false });
    for (const bad of [{}, { on: "no" }]) expect((await post("/api/inbox/asked-text", bad)).status).toBe(400);
    expect(store.askedText()).toBe(false);
  });

  test("bad input is 400", async () => {
    expect((await post("/api/inbox/quiet", { app: "Bad!", quiet: true })).status).toBe(400);
    expect((await post("/api/inbox/quiet", { app: "my-app" })).status).toBe(400);
    expect((await post("/api/inbox/quiet", { app: "my-app", quiet: "yes" })).status).toBe(400);
    expect((await post("/api/inbox/quiet", [])).status).toBe(400);
    expect((await fetch(`${base}/api/inbox?filter=weird`)).status).toBe(400);
    expect((await fetch(`${base}/api/inbox?app=Bad!`)).status).toBe(400);
    expect((await post("/api/inbox/mark", { threads: [], read: true })).status).toBe(400);
    expect((await post("/api/inbox/mark", { threads: ["x"] })).status).toBe(400);
    expect((await post("/api/inbox/mark", { threads: ["x"], read: "yes" })).status).toBe(400);
    expect((await post("/api/inbox/read-all", { app: "Bad!" })).status).toBe(400);
  });
});

describe("replying from the inbox", () => {
  type Thread = { item: { thread: string; reply?: ReplyTarget; actions?: { id: string }[]; done: boolean }; target: { title: string; waiting: PendingRequest[] } | null; targetError?: string; canReply: boolean; replies: { kind: string; text: string; ok: boolean; result: string; order?: number }[] };
  const thread = async (id: string) => (await (await fetch(`${base}/api/inbox/thread?thread=${encodeURIComponent(id)}`)).json()) as Thread;

  test("a reply target and actions are kept on the notification and shown on its thread; a sender without them is unchanged", async () => {
    const sent = await post("/api/notify", { level: "warn", title: "Waiting", text: "approve?", key: "t1", reply: { agent: "my-app/helper", session: "sess-0001" }, actions: [{ id: "retry", label: "Retry", zh: "重试" }, { id: "ok", label: "Looks good", reply: "Looks good, go on" }], wait: true }, "sat_my-app");
    expect(sent.status).toBe(200);
    const body = (await sent.json()) as { notification: { reply: ReplyTarget; actions: unknown[] } };
    expect(body.notification.reply).toEqual({ kind: "session", agent: "my-app/helper", session: "sess-0001" });
    expect(body.notification.actions).toEqual([{ id: "retry", label: "Retry", zh: "重试" }, { id: "ok", label: "Looks good", reply: "Looks good, go on" }]);
    await post("/api/notify", { text: "plain", wait: true }, "sat_my-app");
    const list = (await (await fetch(`${base}/api/inbox`)).json()) as { items: { thread: string; reply?: unknown; actions?: unknown }[] };
    const plain = list.items.find((i) => i.thread.startsWith("n_"))!;
    expect(plain.reply).toBeUndefined();
    expect(plain.actions).toBeUndefined();
    const t = await thread("k:my-app:t1");
    expect(t.item.reply).toEqual({ kind: "session", agent: "my-app/helper", session: "sess-0001" });
    expect(t.target).toMatchObject({ title: "Clean up", waiting: [{ run: "r1", id: "a1" }] });
    expect(t.canReply).toBe(true);
    const p = await thread(plain.thread);
    expect(p).toMatchObject({ target: null, canReply: false, replies: [] });
    expect((await post("/api/inbox/reply", { thread: plain.thread, text: "hi" })).status).toBe(409);
  });

  test("a sender names only its own agents; actions are checked", async () => {
    const bad = async (body: Record<string, unknown>) => {
      const res = await post("/api/notify", { text: "x", ...body }, "sat_my-app");
      expect(res.status).toBe(400);
      return ((await res.json()) as { error: string }).error;
    };
    expect(await bad({ reply: { agent: "other/helper", session: "sess-0001" } })).toMatch(/my-app's own agents/);
    expect(await bad({ reply: { topic: 1, agent: "my-app/x" } })).toMatch(/not both/);
    expect(await bad({ reply: { topic: 0 } })).toMatch(/topic id/);
    expect(await bad({ reply: { agent: "my-app/helper", session: "x" } })).toMatch(/session id/);
    expect(await bad({ actions: [{ id: "ok", label: "OK", reply: "go" }] })).toMatch(/needs a reply target/);
    expect(await bad({ actions: [{ id: "Bad id", label: "OK" }] })).toMatch(/actions\[0\]\.id/);
    expect(await bad({ actions: [{ id: "a", label: "A" }, { id: "a", label: "B" }] })).toMatch(/duplicate/);
    expect(await bad({ actions: [1, 2, 3, 4] })).toMatch(/1 to 3/);
    // The operator may name a topic for any app, as ai-space's Orders do.
    expect((await post("/api/notify", { app: "my-app", text: "x", reply: { topic: 3 } }, "op-token")).status).toBe(202);
  });

  test("a reply goes to the target, is kept with its result and closes the thread; a refusal is kept too", async () => {
    await post("/api/notify", { level: "warn", text: "waiting", key: "orders:1", reply: { topic: 1 }, wait: true }, "sat_my-app");
    const ok = await post("/api/inbox/reply", { thread: "k:my-app:orders:1", text: "  do it  " });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, reply: { kind: "text", text: "do it", ok: true, result: "order #7", how: "order", order: 7, url: "/#order=7" }, summary: { open: 0 } });
    expect(port.sent).toEqual([{ target: { kind: "topic", topic: 1 }, text: "do it" }]);
    const failed = await post("/api/inbox/reply", { thread: "k:my-app:orders:1", text: "fail" });
    expect(failed.status).toBe(400);
    expect(await failed.json()).toMatchObject({ ok: false, error: "the topic is a group" });
    const t = await thread("k:my-app:orders:1");
    expect(t.item.done).toBe(true);
    expect(t.replies.map((r) => [r.kind, r.text, r.ok, r.result])).toEqual([["text", "do it", true, "order #7"], ["text", "fail", false, "the topic is a group"]]);
    expect((await post("/api/inbox/reply", { thread: "k:my-app:orders:1", text: "" })).status).toBe(400);
    expect((await post("/api/inbox/reply", { thread: "k:my-app:orders:1", text: "x".repeat(4001) })).status).toBe(413);
    expect((await post("/api/inbox/reply", { thread: "nope", text: "x" })).status).toBe(404);
  });

  test("an approval is answered from the thread; one no longer waiting is refused", async () => {
    await post("/api/notify", { level: "warn", text: "waiting", key: "orders:2", reply: { topic: 2 }, wait: true }, "sat_my-app");
    const th = "k:my-app:orders:2";
    expect((await post("/api/inbox/answer", { thread: th, run: "r1", request: "a1", decision: "maybe" })).status).toBe(400);
    const ok = await post("/api/inbox/answer", { thread: th, run: "r1", request: "a1", decision: "allow" });
    expect(await ok.json()).toMatchObject({ ok: true, reply: { kind: "answer", text: "allow", ok: true } });
    expect(port.answered).toEqual([{ run: "r1", request: "a1", decision: "allow" }]);
    const again = await post("/api/inbox/answer", { thread: th, run: "r1", request: "a1", decision: "allow" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ ok: false, error: "this request is no longer waiting for an answer" });
    port.waiting.push({ run: "r1", id: "q1", tool: "AskUserQuestion", title: "Ask", detail: "", questions: [{ id: "which", header: "", question: "Which?", options: [], multiSelect: false }] });
    const q = await post("/api/inbox/answer", { thread: th, run: "r1", request: "q1", decision: "allow", answers: { which: ["B"] } });
    expect(await q.json()).toMatchObject({ reply: { kind: "answer", text: "B" } });
    expect(port.answered[1]).toEqual({ run: "r1", request: "q1", decision: "allow", answers: { which: ["B"] } });
  });

  test("develop/fix-ui: Allow for this session where the target takes it and the request offers it; elsewhere Allow and Deny as before", async () => {
    port.waiting = [{ run: "r1", id: "a1", tool: "Bash", title: "Run ls", detail: "", scopes: ["session"] }];
    // A topic does not pass a scope on: its thread shows none, and a scope sent to it is refused.
    await post("/api/notify", { level: "warn", text: "waiting", key: "orders:3", reply: { topic: 3 }, wait: true }, "sat_my-app");
    expect((await thread("k:my-app:orders:3")).target!.waiting).toEqual([{ run: "r1", id: "a1", tool: "Bash", title: "Run ls", detail: "" }]);
    expect((await post("/api/inbox/answer", { thread: "k:my-app:orders:3", run: "r1", request: "a1", decision: "allow", scope: "session" })).status).toBe(400);
    expect(port.answered).toEqual([]);
    // A Develop session (ai-space's own) does: the scope shows, and goes through with allow only.
    await post("/api/notify", { app: "space", level: "warn", text: "needs you", key: "develop:4:needs", reply: { develop: 4 }, wait: true }, "op-token");
    const th = "k:space:develop:4:needs";
    expect((await thread(th)).target!.waiting).toEqual([{ run: "r1", id: "a1", tool: "Bash", title: "Run ls", detail: "", scopes: ["session"] }]);
    expect((await post("/api/inbox/answer", { thread: th, run: "r1", request: "a1", decision: "deny", scope: "session" })).status).toBe(400);
    expect((await post("/api/inbox/answer", { thread: th, run: "r1", request: "a1", decision: "allow", scope: "forever" })).status).toBe(400);
    const ok = await post("/api/inbox/answer", { thread: th, run: "r1", request: "a1", decision: "allow", scope: "session" });
    expect(await ok.json()).toMatchObject({ ok: true, reply: { kind: "answer", text: "allow:session", ok: true } });
    expect(port.answered).toEqual([{ run: "r1", request: "a1", decision: "allow", scope: "session" }]);
    // An older client sends no scope: allowed once, as before.
    port.waiting = [{ run: "r1", id: "a2", tool: "Bash", title: "Run ls", detail: "", scopes: ["session"] }];
    await post("/api/inbox/answer", { thread: th, run: "r1", request: "a2", decision: "allow" });
    expect(port.answered[1]).toEqual({ run: "r1", request: "a2", decision: "allow" });
  });

  test("an action with reply text is a reply; one without goes to the bus for its sender", async () => {
    await post("/api/notify", { text: "deploy?", key: "d1", reply: { topic: 5 }, actions: [{ id: "go", label: "Deploy", reply: "Deploy it" }, { id: "later", label: "Later" }], wait: true }, "sat_my-app");
    const go = await post("/api/inbox/action", { thread: "k:my-app:d1", action: "go" });
    expect(await go.json()).toMatchObject({ ok: true, reply: { kind: "action", text: "go", result: "order #7" } });
    expect(port.sent).toEqual([{ target: { kind: "topic", topic: 5 }, text: "Deploy it" }]);
    const later = await post("/api/inbox/action", { thread: "k:my-app:d1", action: "later" });
    expect(await later.json()).toMatchObject({ ok: true, reply: { kind: "action", text: "later", result: "sent to my-app", how: "event" } });
    expect(port.published).toEqual([{ name: "inbox.action", data: { app: "my-app", action: "later", thread: "k:my-app:d1", notification: expect.stringMatching(/^n_/), key: "d1" } }]);
    expect((await post("/api/inbox/action", { thread: "k:my-app:d1", action: "nope" })).status).toBe(400);
  });

  test("a target that is gone is shown so, and takes no reply", async () => {
    await post("/api/notify", { text: "old", key: "g", reply: { topic: 404 }, wait: true }, "sat_my-app");
    expect(await thread("k:my-app:g")).toMatchObject({ target: null, targetError: "gone", canReply: false });
  });
});

test("the inbox's watch stream says so after a notification is stored and after a thread is marked", async () => {
  const res = await fetch(`${base}/api/inbox/watch`);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let seen = "";
  const until = async (n: number) => {
    while (seen.split('data: {"type":"inbox"}').length - 1 < n) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the stream ended");
      seen += dec.decode(value);
    }
  };
  await svc.send("blog", { text: "first", key: "k" }, { internal: true });
  await until(1);
  // A repeat inside its window is not sent to a channel, but it is in the thread: the inbox is told.
  await svc.send("blog", { text: "again", key: "k" }, { internal: true });
  await until(2);
  const list = (await (await fetch(`${base}/api/inbox`)).json()) as { items: { thread: string; count: number }[] };
  const thread = list.items.find((i) => i.count === 2)!.thread;
  const marked = await fetch(`${base}/api/inbox/mark`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ threads: [thread], done: true }) });
  expect(marked.status).toBe(200);
  await until(3);
  await reader.cancel();
});
