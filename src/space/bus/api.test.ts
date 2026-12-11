import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRoutes } from "../scheduler/api.ts";
import { Scheduler } from "../scheduler/scheduler.ts";
import { Store } from "../scheduler/store.ts";
import { guardBrowserWrites } from "../auth/caller.ts";
import { MAX_CAPTURE_TEXT_CHARS, createBusRoutes } from "./api.ts";
import { Bus } from "./bus.ts";
import { BusStore } from "./store.ts";

/**
 * The bus routes next to the scheduler's, against a fake app service on loopback:
 * publish → http delivery → the app's endpoint; a stream consumer over SSE with acks;
 * a call forwarded to the app and answered through.
 */

let space: ReturnType<typeof Bun.serve>;
let app: ReturnType<typeof Bun.serve>;
let base = "";
let bus: Bus;
let busStore: BusStore;
let events: Store;
let scheduler: Scheduler;
const received: { path: string; headers: Record<string, string>; body: unknown }[] = [];
let answerWith = 200;

const tokens: Record<string, string> = { "cal-token": "cal", "insight-token": "insight", "portfolio-token": "portfolio" };
const OPERATOR = { authorization: "Bearer op", "content-type": "application/json" };

beforeAll(() => {
  app = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const url = new URL(req.url);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        if (k.startsWith("x-space-") || k === "content-type") headers[k] = v;
      });
      const body = await req.json().catch(() => null);
      received.push({ path: url.pathname, headers, body });
      if (url.pathname === "/api/research") return Response.json({ verdict: "hold", caller: headers["x-space-caller"], got: body }, { status: answerWith });
      return new Response(answerWith >= 400 ? "nope" : "ok", { status: answerWith });
    },
  });
  events = new Store(":memory:");
  scheduler = new Scheduler({ store: events, log: () => {}, onPublish: (e) => bus.onEvent(e) });
  busStore = new BusStore(":memory:");
  bus = new Bus({ store: busStore, events, servicePort: (name) => (["cal", "insight"].includes(name) ? app.port : undefined), log: () => {} });
  bus.syncApp("cal", { events: { publishes: [], consumes: [{ event: "video-digest/digest.added", kind: "http", method: "POST", path: "/api/import" }] } });
  bus.syncApp("insight", {
    events: { publishes: [{ name: "report.ready", description: "A report is done." }], consumes: [{ event: "pulse/*", kind: "stream" }] },
    provides: [{ name: "research", method: "POST", path: "/api/research", timeoutMs: 5000, callers: ["portfolio"] }],
  });
  bus.start();
  const appForToken = async (t: string) => tokens[t];
  space = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 30,
    routes: {
      ...createRoutes({ scheduler, store: events, token: "op", appForToken }),
      ...createBusRoutes({ bus, store: busStore, events, token: "op", appForToken, keepaliveMs: 100, remote }),
    },
  });
  base = `http://127.0.0.1:${space.port}`;
});

afterAll(() => {
  bus.stop();
  scheduler.stop();
  space.stop(true);
  app.stop(true);
});

/** A stand-in for the peer hub: one peer holding `thesis/summarize`, an app two peers both claim, and a peer known to be down. */
const forwarded: { path: string; caller: string | null; body: string }[] = [];
const SNAPSHOT_AT = "2026-11-02T08:00:00.000Z";
const fakePeer = (name: string, down = false) => ({
  name,
  knownDown: () => down,
  snapshot: { asOf: SNAPSHOT_AT },
  forward: async (req: Request, path: string, o?: { headers?: Record<string, string> }) => {
    forwarded.push({ path, caller: o?.headers?.["x-space-caller"] ?? null, body: await req.text() });
    return Response.json({ from: name }, { headers: { "content-type": "application/json" } });
  },
});
const peersByName = { dailie: fakePeer("dailie"), david: fakePeer("david"), asleep: fakePeer("asleep", true) };
const remote = {
  name: "seoul",
  capabilities: () => [{ app: "dailie/thesis", peer: "dailie", health: "ok" as const, asOf: SNAPSHOT_AT, provides: [{ name: "summarize", method: "POST" as const, path: "/s", timeoutMs: 1000 }], publishes: [], consumes: [] }],
  providerOf: (app: string) => (app === "thesis" ? { peer: peersByName.dailie } : app === "twin" ? { ambiguous: ["dailie", "david"] } : undefined),
  get: (n: string) => peersByName[n as keyof typeof peersByName],
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;
const call = (path: string, init?: RequestInit) => fetch(base + path, init).then(async (r) => ({ status: r.status, body: (await r.json()) as Body, headers: r.headers }));
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(10);
  expect(cond()).toBe(true);
};

describe("bus api", () => {
  test("a published event is delivered over http to the subscribed app, and shows with its deliveries", async () => {
    const published = await call("/api/events", { method: "POST", headers: OPERATOR, body: JSON.stringify({ app: "video-digest", name: "digest.added", data: { id: "v1", channel: "Weekly" } }) });
    expect(published.status).toBe(202);
    const eventId = published.body.event.id as number;
    await until(() => received.some((r) => r.path === "/api/import"));
    const hit = received.find((r) => r.path === "/api/import")!;
    expect(hit.headers["x-space-event"]).toBe("video-digest/digest.added");
    expect(hit.headers["x-space-event-id"]).toBe(String(eventId));
    expect(hit.body).toMatchObject({ event: { id: eventId, data: { id: "v1", channel: "Weekly" } }, delivery: { attempt: 1 } });
    await until(() => busStore.listDeliveries({ eventId })[0]?.status === "ok");

    const shown = await call(`/api/events/${eventId}`);
    expect(shown.status).toBe(200);
    expect(shown.body.event).toMatchObject({ id: eventId, name: "video-digest/digest.added" });
    expect(shown.body.deliveries).toEqual([expect.objectContaining({ app: "cal", kind: "http", status: "ok", attempts: 1, lastStatus: 200 })]);
    expect((await call("/api/events/999999")).status).toBe(404);
    expect((await call("/api/deliveries?app=cal&status=ok")).body.deliveries).toHaveLength(1);
    expect((await call("/api/deliveries?status=bogus")).status).toBe(400);
  });

  test("a delivery the app rejects is dead; the operator can retry it", async () => {
    answerWith = 400;
    const published = await call("/api/events", { method: "POST", headers: OPERATOR, body: JSON.stringify({ app: "video-digest", name: "digest.added", data: { id: "v2" } }) });
    const eventId = published.body.event.id as number;
    await until(() => busStore.listDeliveries({ eventId })[0]?.status === "dead");
    const id = busStore.listDeliveries({ eventId })[0]!.id;
    expect((await call(`/api/deliveries/${id}/retry`, { method: "POST" })).status).toBe(401);
    answerWith = 200;
    const retried = await call(`/api/deliveries/${id}/retry`, { method: "POST", headers: OPERATOR });
    expect(retried.status).toBe(202);
    expect(retried.body.retried).toBe(true);
    await until(() => busStore.getDelivery(id)?.status === "ok");
    expect((await call(`/api/deliveries/${id}/retry`, { method: "POST", headers: OPERATOR })).status).toBe(409);
    expect((await call("/api/deliveries/424242/retry", { method: "POST", headers: OPERATOR })).status).toBe(404);
  });

  test("the stream pushes deliveries as SSE and takes acks", async () => {
    expect((await call("/api/events/stream")).status).toBe(401);
    expect((await call("/api/events/stream", { headers: OPERATOR })).status).toBe(400);
    // One event before the app connects: pushed on connect.
    await call("/api/events", { method: "POST", headers: OPERATOR, body: JSON.stringify({ app: "pulse", name: "clue.found", data: { id: "c1" } }) });
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/stream`, { headers: { authorization: "Bearer insight-token" }, signal: controller.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const next = async (): Promise<{ id: number; data: Body }> => {
      for (;;) {
        const m = buffer.match(/event: delivery\nid: (\d+)\ndata: (.*)\n\n/);
        if (m) {
          buffer = buffer.slice(m.index! + m[0].length);
          return { id: Number(m[1]), data: JSON.parse(m[2]!) };
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buffer += decoder.decode(value);
      }
    };
    const first = await next();
    expect(first.data).toMatchObject({ delivery: { id: first.id, attempt: 1 }, event: { name: "pulse/clue.found", data: { id: "c1" } } });
    // One while connected: pushed live.
    await call("/api/events", { method: "POST", headers: OPERATOR, body: JSON.stringify({ app: "pulse", name: "clue.found", data: { id: "c2" } }) });
    const second = await next();
    expect(second.data.event.data).toEqual({ id: "c2" });

    const acked = await call("/api/events/ack", { method: "POST", headers: { authorization: "Bearer insight-token", "content-type": "application/json" }, body: JSON.stringify({ delivery: first.id }) });
    expect(acked.status).toBe(200);
    expect(acked.body.delivery.status).toBe("ok");
    expect((await call("/api/events/ack", { method: "POST", headers: { authorization: "Bearer cal-token", "content-type": "application/json" }, body: JSON.stringify({ delivery: second.id }) })).status).toBe(404);
    expect((await call("/api/events/ack", { method: "POST", headers: { authorization: "Bearer insight-token", "content-type": "application/json" }, body: "{}" })).status).toBe(400);
    controller.abort();
    await Bun.sleep(20);
    expect(busStore.getDelivery(second.id)?.status).toBe("sent");
  });

  test("a call to an app a peer provides is forwarded there; ambiguity and unknown peers are refused", async () => {
    const r = await fetch(`${base}/api/call/thesis/summarize`, { method: "POST", headers: { authorization: "Bearer portfolio-token", "content-type": "application/json" }, body: JSON.stringify({ text: "…" }) });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-space-call-peer")).toBe("dailie");
    expect(await r.json()).toEqual({ from: "dailie" });
    expect(forwarded.pop()).toEqual({ path: "/api/peer/call/thesis/summarize", caller: "seoul/portfolio", body: JSON.stringify({ text: "…" }) });
    expect((await call("/api/call/twin/x", { method: "POST", headers: { authorization: "Bearer portfolio-token" } })).status).toBe(409);
    expect((await call("/api/call/nowhere/thesis/summarize", { method: "POST", headers: { authorization: "Bearer portfolio-token" } })).status).toBe(404);
    const named = await fetch(`${base}/api/call/david/thesis/summarize`, { method: "POST", headers: { authorization: "Bearer portfolio-token" } });
    expect(await named.json()).toEqual({ from: "david" });
    expect((await call("/api/calls?app=dailie/thesis")).body.calls[0]).toMatchObject({ caller: "portfolio", app: "dailie/thesis", capability: "summarize", status: 200, ok: true });
    const cat = await call("/api/capabilities");
    expect(cat.body.apps.find((a: Body) => a.app === "dailie/thesis")).toMatchObject({ peer: "dailie", health: "ok", asOf: SNAPSHOT_AT });
  });

  test("a call to a peer known to be down answers 503 at once, without forwarding, and is recorded as failed", async () => {
    const before = forwarded.length;
    const started = Date.now();
    const r = await call("/api/call/asleep/thesis/summarize", { method: "POST", headers: { authorization: "Bearer portfolio-token", "content-type": "application/json" }, body: "{}" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ ok: false, error: expect.stringMatching(/^peer asleep is down \(snapshot \d+ min old\)$/) });
    expect(forwarded).toHaveLength(before);
    expect((await call("/api/calls?app=asleep/thesis")).body.calls[0]).toMatchObject({ caller: "portfolio", app: "asleep/thesis", capability: "summarize", status: 0, ok: false, error: r.body.error });
  });

  test("calls are forwarded as the calling app and recorded; the catalogue lists it all", async () => {
    const r = await fetch(`${base}/api/call/insight/research`, { method: "POST", headers: { authorization: "Bearer portfolio-token", "content-type": "application/json" }, body: JSON.stringify({ symbol: "BTC" }) });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-space-call-id")).toMatch(/^\d+$/);
    expect(await r.json()).toEqual({ verdict: "hold", caller: "portfolio", got: { symbol: "BTC" } });
    expect((await call("/api/call/insight/research", { method: "POST" })).status).toBe(401);
    expect((await call("/api/call/insight/research", { method: "POST", headers: { authorization: "Bearer cal-token" } })).status).toBe(403);
    expect((await call("/api/call/insight/nope", { method: "POST", headers: { authorization: "Bearer portfolio-token" } })).status).toBe(404);
    const calls = await call("/api/calls?app=insight");
    expect(calls.body.calls).toEqual([expect.objectContaining({ caller: "portfolio", capability: "research", status: 200, ok: true })]);
    const cat = await call("/api/capabilities");
    expect(cat.body.apps.map((a: Body) => a.app)).toEqual(["cal", "insight", "dailie/thesis"]);
    expect(cat.body.apps[1]).toMatchObject({
      provides: [{ name: "research", method: "POST", path: "/api/research", timeoutMs: 5000, callers: ["portfolio"] }],
      publishes: [{ name: "report.ready", description: "A report is done." }],
      consumes: [{ event: "pulse/*", kind: "stream" }],
      stats: [{ capability: "research", calls: 1, failures: 0 }],
    });
  });
});

describe("the panel's capture", () => {
  const sparkCapture = { kinds: ["image" as const], title: "Spark", i18n: { zh: { title: "灵光一闪" } } };
  const serveCapture = (peerTarget = false) => {
    const answering = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        if (req.headers.get("content-type")?.startsWith("application/json")) {
          return Response.json({ ok: true, at: new URL(req.url).pathname, got: await req.json(), caller: req.headers.get("x-space-caller"), label: "口谕 #3" });
        }
        const form = await req.formData();
        const file = form.get("file") as File;
        return Response.json({ ok: true, at: new URL(req.url).pathname, bytes: file.size, via: form.get("via"), id: form.get("id"), caller: req.headers.get("x-space-caller") }, { status: 201 });
      },
    });
    const store = new BusStore(":memory:");
    const b = new Bus({ store, events: new Store(":memory:"), servicePort: (name) => (["ai-spark", "ai-notes", "decree"].includes(name) ? answering.port : undefined), log: () => {} });
    b.syncApp("ai-spark", { events: { publishes: [], consumes: [] }, provides: [{ name: "capture-image", method: "POST", path: "/spark", timeoutMs: 5000, capture: sparkCapture }] });
    b.syncApp("ai-notes", { events: { publishes: [], consumes: [] }, provides: [{ name: "capture-image", method: "POST", path: "/notes", timeoutMs: 5000, capture: { kinds: ["image"], title: "Notes" } }, { name: "find", method: "POST", path: "/find", timeoutMs: 5000 }] });
    b.syncApp("decree", { events: { publishes: [], consumes: [] }, provides: [{ name: "issue", method: "POST", path: "/decree", timeoutMs: 5000, capture: { kinds: ["text"], title: "Decree", i18n: { zh: { title: "口谕" } } } }] });
    const withPeer = peerTarget
      ? { ...remote, capabilities: () => [...remote.capabilities(), { app: "david/keep", peer: "david", health: "ok" as const, provides: [{ name: "shot", method: "POST" as const, path: "/k", timeoutMs: 1000, capture: { kinds: ["image" as const, "text" as const], title: "Keep" } }], publishes: [], consumes: [] }] }
      : remote;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createBusRoutes({ bus: b, store, events: new Store(":memory:"), token: "op", remote: withPeer }) });
    return { url: `http://127.0.0.1:${server.port}`, store, stop: () => (server.stop(true), answering.stop(true)) };
  };
  const shot = () => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5])], "shot.png", { type: "image/png" }));
    form.append("via", "screenshot");
    form.append("id", "2f1c7a9e-4b3d-4c2a-9e8f-1a2b3c4d5e6f");
    return form;
  };

  test("every app that declares capture is listed, here and on the peers", async () => {
    const s = serveCapture(true);
    try {
      expect(await fetch(`${s.url}/api/capture`).then((r) => r.json())).toEqual({
        ok: true,
        image: true,
        // The image targets alone, as the iPhone client has always read them.
        targets: [
          { id: "ai-notes/capture-image", app: "ai-notes", capability: "capture-image", title: "Notes", kinds: ["image"] },
          { id: "ai-spark/capture-image", app: "ai-spark", capability: "capture-image", title: "Spark", i18n: { zh: { title: "灵光一闪" } }, kinds: ["image"] },
          { id: "david/keep/shot", app: "keep", capability: "shot", peer: "david", title: "Keep", kinds: ["image", "text"] },
        ],
        text: true,
        textTargets: [
          { id: "decree/issue", app: "decree", capability: "issue", title: "Decree", i18n: { zh: { title: "口谕" } }, kinds: ["text"] },
          { id: "david/keep/shot", app: "keep", capability: "shot", peer: "david", title: "Keep", kinds: ["image", "text"] },
        ],
      });
    } finally {
      s.stop();
    }
  });

  test("the picture goes to the target the client chose, as the operator", async () => {
    const s = serveCapture(true);
    try {
      const notes = await fetch(`${s.url}/api/capture/image?to=ai-notes/capture-image`, { method: "POST", body: shot() });
      expect(notes.status).toBe(201);
      expect(await notes.json()).toMatchObject({ at: "/notes", bytes: 9, via: "screenshot", caller: "space" });
      expect(await fetch(`${s.url}/api/capture/image?to=david/keep/shot`, { method: "POST", body: shot() }).then((r) => r.json())).toEqual({ from: "david" });
      expect(forwarded.pop()).toMatchObject({ path: "/api/peer/call/keep/shot", caller: "seoul/space" });
      // Only declared targets: a plain capability is not one.
      expect((await fetch(`${s.url}/api/capture/image?to=ai-notes/find`, { method: "POST", body: shot() })).status).toBe(404);
      // A target of words takes no picture.
      const wrongKind = await fetch(`${s.url}/api/capture/image?to=decree/issue`, { method: "POST", body: shot() });
      expect(wrongKind.status).toBe(404);
      expect((await wrongKind.json()).error).toMatch(/does not take image/);
      // A client that names no target reaches Spark, as before.
      expect(await fetch(`${s.url}/api/capture/image`, { method: "POST", body: shot() }).then((r) => r.json())).toMatchObject({ at: "/spark" });
      expect(s.store.listCalls({}).map((c) => [c.caller, c.app, c.capability])).toEqual([["space", "ai-spark", "capture-image"], ["space", "david/keep", "shot"], ["space", "ai-notes", "capture-image"]]);
    } finally {
      s.stop();
    }
  });
});

describe("the panel's text capture", () => {
  const ID = "6b0f3c1e-2d4a-4e5b-8c7d-9e0f1a2b3c4d";
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  test("the words go to the text target the client chose, as the operator, with the same body", async () => {
    const s = serveCaptureForText();
    try {
      const r = await post(`${s.url}/api/capture/text?to=decree/issue`, { text: "  明天上午十点开会  ", via: "voice", id: ID });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true, at: "/decree", got: { text: "明天上午十点开会", via: "voice", id: ID }, caller: "space", label: "口谕 #3" });
      // `via` may be left out.
      expect(await post(`${s.url}/api/capture/text?to=decree/issue`, { text: "buy milk", id: ID }).then((x) => x.json())).toMatchObject({ got: { text: "buy milk", id: ID } });
      // A peer's target is reached through the peer, as the operator of this space.
      expect(await post(`${s.url}/api/capture/text?to=david/keep/shot`, { text: "note", via: "type", id: ID }).then((x) => x.json())).toEqual({ from: "david" });
      expect(forwarded.pop()).toEqual({ path: "/api/peer/call/keep/shot", caller: "seoul/space", body: JSON.stringify({ text: "note", via: "type", id: ID }) });
      expect(s.store.listCalls({}).map((c) => [c.caller, c.app, c.capability])).toEqual([["space", "david/keep", "shot"], ["space", "decree", "issue"], ["space", "decree", "issue"]]);
    } finally {
      s.stop();
    }
  });

  test("only a declared target that takes text, and only a usable note", async () => {
    const s = serveCaptureForText();
    try {
      const refused = async (path: string, body: unknown, status: number, error: RegExp) => {
        const r = await post(`${s.url}${path}`, body);
        expect(r.status).toBe(status);
        expect((await r.json()).error).toMatch(error);
      };
      const note = { text: "hello", id: ID };
      await refused("/api/capture/text", note, 400, /to is required/);
      await refused("/api/capture/text?to=decree/nope", note, 404, /not a capture target/);
      // An image target is a capture target, but not one for words.
      await refused("/api/capture/text?to=ai-spark/capture-image", note, 404, /does not take text/);
      await refused("/api/capture/text?to=decree/issue", { text: "   ", id: ID }, 400, /text is empty/);
      await refused("/api/capture/text?to=decree/issue", { id: ID }, 400, /text is empty/);
      await refused("/api/capture/text?to=decree/issue", { text: "x".repeat(MAX_CAPTURE_TEXT_CHARS + 1), id: ID }, 413, /limit/);
      await refused("/api/capture/text?to=decree/issue", { text: "hi", via: "fax", id: ID }, 400, /via must be/);
      await refused("/api/capture/text?to=decree/issue", { text: "hi" }, 400, /id must be a UUID/);
      await refused("/api/capture/text?to=decree/issue", { text: "hi", id: "1" }, 400, /id must be a UUID/);
      await refused("/api/capture/text?to=decree/issue", "not json", 400, /must be JSON/);
      await refused("/api/capture/text?to=decree/issue", [1], 400, /must be JSON/);
      expect(s.store.listCalls({})).toEqual([]);
    } finally {
      s.stop();
    }
  });

  test("a browser write from another origin is refused, as on the other panel routes", async () => {
    const s = serveCaptureForText(true);
    try {
      const r = await post(`${s.url}/api/capture/text?to=decree/issue`, { text: "hi", id: ID }, { origin: "https://evil.example" });
      expect(r.status).toBe(403);
      const own = await post(`${s.url}/api/capture/text?to=decree/issue`, { text: "hi", id: ID }, { origin: s.url });
      expect(own.status).toBe(200);
    } finally {
      s.stop();
    }
  });
});

/** A space with the text target `decree/issue`, the image target `ai-spark/capture-image` and the peer target `david/keep/shot`. */
function serveCaptureForText(guarded = false) {
  const answering = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => Response.json({ ok: true, at: new URL(req.url).pathname, got: await req.json(), caller: req.headers.get("x-space-caller"), label: "口谕 #3" }),
  });
  const store = new BusStore(":memory:");
  const b = new Bus({ store, events: new Store(":memory:"), servicePort: (name) => (["ai-spark", "decree"].includes(name) ? answering.port : undefined), log: () => {} });
  b.syncApp("ai-spark", { events: { publishes: [], consumes: [] }, provides: [{ name: "capture-image", method: "POST", path: "/spark", timeoutMs: 5000, capture: { kinds: ["image"], title: "Spark" } }] });
  b.syncApp("decree", { events: { publishes: [], consumes: [] }, provides: [{ name: "issue", method: "POST", path: "/decree", timeoutMs: 5000, capture: { kinds: ["text"], title: "Decree" } }] });
  const withPeer = { ...remote, capabilities: () => [...remote.capabilities(), { app: "david/keep", peer: "david", health: "ok" as const, provides: [{ name: "shot", method: "POST" as const, path: "/k", timeoutMs: 1000, capture: { kinds: ["text" as const], title: "Keep" } }], publishes: [], consumes: [] }] };
  const routes = createBusRoutes({ bus: b, store, events: new Store(":memory:"), token: "op", remote: withPeer });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: guarded ? guardBrowserWrites(routes) : routes });
  return { url: `http://127.0.0.1:${server.port}`, store, stop: () => (server.stop(true), answering.stop(true)) };
}
