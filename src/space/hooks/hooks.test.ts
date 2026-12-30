import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { guardBrowserWrites } from "../auth/caller.ts";
import { managerGuard } from "../auth/manager.ts";
import { Scheduler } from "../scheduler/scheduler.ts";
import { Store } from "../scheduler/store.ts";
import type { Task } from "../scheduler/types.ts";
import { createHookReceiverRoutes, createHookRoutes } from "./api.ts";
import { HookError, HooksService, parseHookInput, RATE } from "./service.ts";
import { HookStore, KEPT_DELIVERIES } from "./store.ts";
import { verify } from "./signature.ts";
import type { HookDelivery, HookForm, HookView } from "./types.ts";

/** Webhooks over HTTP (docs/hooks.md): each refusal, and that a signed body becomes an event and nothing more. */

const OPERATOR = "op-token";
const START = Date.parse("2026-12-29T10:00:00Z");
let now = START;
let store: Store, server: Bun.Server<unknown>, base: string, hooks: HooksService;

function boot(db?: Store) {
  store = db ?? new Store(":memory:");
  const scheduler = new Scheduler({ store, now: () => now, log: () => {}, runner: async () => ({ status: "ok" }) });
  hooks = new HooksService({ store: new HookStore(store.db), publish: (e) => scheduler.publish(e), tasks: () => store.listTasks(), now: () => now });
  const manager = managerGuard({ token: OPERATOR, isOther: (t) => t === "app-token" });
  const routes = guardBrowserWrites({ ...createHookReceiverRoutes({ hooks, bodyMs: 100 }), ...createHookRoutes({ hooks, manager }) });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: routes as never, fetch: () => Response.json({ ok: false, error: "not found" }, { status: 404 }) });
  base = `http://127.0.0.1:${server.port}`;
}
beforeEach(() => {
  now = START;
  boot();
});
afterEach(() => server.stop(true));

const api = async (method: string, path: string, body?: unknown, token = OPERATOR) => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as { hook: HookView; hooks: HookView[]; secret: string; deliveries: HookDelivery[]; error?: string } };
};
const create = async (name: string, form: HookForm = "standard", event?: string) => (await api("POST", "/api/hooks", { name, form, ...(event ? { event } : {}) })).body;
const history = async (name: string) => (await api("GET", `/api/hooks/${name}/deliveries?limit=400`)).body.deliveries;

type Made = { hook: HookView; secret: string };
let n = 0;
/** A Standard Webhooks request as a sender's library makes it. */
const send = async (h: Made, body: string, o: { id?: string; at?: number; secret?: string; headers?: Record<string, string>; path?: string } = {}) => {
  const id = o.id ?? `msg_${++n}`, at = String(Math.floor((o.at ?? now) / 1000));
  const sig = createHmac("sha256", Buffer.from((o.secret ?? h.secret).replace("whsec_", ""), "base64")).update(`${id}.${at}.${body}`).digest("base64");
  const r = await fetch(base + (o.path ?? h.hook.path), { method: "POST", body, headers: { "webhook-id": id, "webhook-timestamp": at, "webhook-signature": `v1,${sig}`, ...o.headers } });
  return { status: r.status, text: await r.text(), headers: r.headers };
};
const github = async (h: Made, body: string, o: { delivery?: string; event?: string; secret?: string } = {}) => {
  const sig = createHmac("sha256", o.secret ?? h.secret).update(body).digest("hex");
  const r = await fetch(base + h.hook.path, { method: "POST", body, headers: { "x-hub-signature-256": `sha256=${sig}`, "x-github-event": o.event ?? "push", "x-github-delivery": o.delivery ?? `d-${++n}` } });
  return { status: r.status, text: await r.text() };
};

const task = (name: string, over: Partial<Task> = {}): Task => ({
  id: name, app: "repo-bot", name, schedule: { kind: "manual" }, target: { kind: "agent", runtime: "claude", prompt: "p.md" }, timeoutMs: 1000, enabled: true, overrides: {}, source: "manifest", orphaned: false, state: { consecutiveErrors: 0 }, createdAt: 0, updatedAt: 0, ...over,
} as Task);

describe("a signed request", () => {
  test("becomes the hook's event, marked as from outside, and starts the tasks that name it", async () => {
    store.saveTask(task("triage", { triggers: [{ event: "hooks/form", filter: { kind: "order" }, debounceMs: 60_000 }] }));
    const h = await create("form");
    expect(await send(h, `{"kind":"order","n":1}`)).toMatchObject({ status: 202, text: `{"ok":true}` });
    expect(store.listEvents()).toEqual([{ id: 1, name: "hooks/form", app: "hooks", data: { kind: "order", n: 1 }, at: now, hook: "form" }]);
    expect(store.getTask("triage")!.state.pending?.eventIds).toEqual([1]);
    expect(await history("form")).toMatchObject([{ outcome: "accepted", event: 1, tasks: 1, bytes: 22 }]);
  });

  test("GitHub's form carries the kind of event, over whatever the body claims", async () => {
    const h = await create("repo", "github", "repo-bot/github");
    expect((await github(h, `{"action":"opened","x-github-event":"fake","hook":"other","permissionMode":"bypassPermissions"}`, { event: "issues" })).status).toBe(202);
    const [e] = store.listEvents();
    // What looks like a mark or a permission in a body stays plain data.
    expect(e).toMatchObject({ name: "repo-bot/github", hook: "repo", data: { action: "opened", "x-github-event": "issues", hook: "other", permissionMode: "bypassPermissions" } });
  });

  test("the published vectors check out", () => {
    const body = new TextEncoder().encode("Hello, World!");
    const headers = new Headers({ "x-hub-signature-256": "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17" });
    expect(verify("github", "It's a Secret to Everybody", headers, body)).toBeDefined();
    expect(verify("github", "It's a secret to Everybody", headers, body)).toBeUndefined();
  });

  test("one good signature among several is enough, as a sender sends while it changes its secret", async () => {
    const h = await create("form");
    const at = String(now / 1000), body = "{}";
    const good = createHmac("sha256", Buffer.from(h.secret.slice(6), "base64")).update(`m1.${at}.${body}`).digest("base64");
    const r = await fetch(base + h.hook.path, { method: "POST", body, headers: { "webhook-id": "m1", "webhook-timestamp": at, "webhook-signature": `v1,AAAA v2a,xx v1,${good}` } });
    expect(r.status).toBe(202);
  });
});

describe("refused", () => {
  test("an unknown address, a wrong secret, another body and no signature are one answer", async () => {
    const h = await create("form");
    const at = String(now / 1000);
    const bare = await fetch(base + h.hook.path, { method: "POST", body: "{}" });
    const changed = createHmac("sha256", Buffer.from(h.secret.slice(6), "base64")).update(`m9.${at}.{}`).digest("base64");
    const answers = [
      await send(h, "{}", { path: "/hooks/not-a-hook" }),
      await send(h, "{}", { secret: `whsec_${Buffer.alloc(32).toString("base64")}` }),
      { status: bare.status, text: await bare.text(), headers: bare.headers },
      await send(h, `{"a":1}`, { id: "m9", headers: { "webhook-signature": `v1,${changed}` } }),
      await send(h, "{}", { id: "a.b" }),
      await send(h, "{}", { headers: { "webhook-signature": "nonsense" } }),
    ];
    for (const a of answers) expect({ status: a.status, text: a.text, headers: [...a.headers.keys()].sort() }).toEqual({ status: 401, text: `{"ok":false,"error":"not accepted"}`, headers: [...answers[0]!.headers.keys()].sort() });
    expect(store.listEvents()).toEqual([]);
    expect((await history("form")).map((d) => d.outcome)).toEqual(Array(5).fill("signature"));
  });

  test("one form's signature does not open the other's hook", async () => {
    const h = await create("repo", "github");
    expect((await send(h, "{}")).status).toBe(401);
  });

  test("an old or a future timestamp, though signed", async () => {
    const h = await create("form");
    for (const at of [now - 301_000, now + 301_000]) expect((await send(h, "{}", { at })).status).toBe(400);
    expect((await send(h, "{}", { at: now - 299_000 })).status).toBe(202);
    expect((await history("form")).map((d) => d.outcome)).toEqual(["accepted", "time", "time"]);
  });

  test("a delivery sent again is answered well and starts nothing, also after a restart and at the same moment", async () => {
    const h = await create("form");
    const both = await Promise.all([send(h, "{}", { id: "m1" }), send(h, "{}", { id: "m1" })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 202]);
    server.stop(true);
    boot(store);
    now += 3_600_000;
    expect(await send(h, "{}", { id: "m1" })).toMatchObject({ status: 200, text: `{"ok":true,"repeated":true}` });
    expect(store.listEvents()).toHaveLength(1);
    expect((await history("form")).map((d) => d.outcome)).toEqual(["repeated", "repeated", "accepted"]);
  });

  test("GitHub's: neither its id again nor its signature under a new id", async () => {
    const h = await create("repo", "github");
    expect((await github(h, `{"n":1}`, { delivery: "d1" })).status).toBe(202);
    expect((await github(h, `{"n":1}`, { delivery: "d1" })).status).toBe(200);
    expect((await github(h, `{"n":1}`, { delivery: "d2", event: "issues" })).status).toBe(200);
    expect(store.listEvents()).toHaveLength(1);
  });

  test("too large: the same for a known and an unknown address, and before the whole body is read", async () => {
    const h = await create("form");
    const big = JSON.stringify({ a: "x".repeat(64 * 1024) });
    const known = await send(h, big), unknown = await send(h, big, { path: "/hooks/nobody" });
    expect(known.status).toBe(413);
    expect(unknown).toMatchObject({ status: 413, text: known.text });
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ async pull(c) { await Bun.sleep(0); if (sent > 50 * 1024 * 1024) return c.close(); sent += 16_384; c.enqueue(new Uint8Array(16_384)); } });
    const r = await fetch(base + h.hook.path, { method: "POST", body: endless }).then((x) => x.status, () => 413);
    expect(r).toBe(413);
    expect(sent).toBeLessThan(50 * 1024 * 1024);
    expect((await history("form")).map((d) => d.outcome)).toEqual(["size", "size"]);
  });

  test("a body that grows past an event's size when it is read", async () => {
    const h = await create("form");
    const body = `{"a":[${Array(12_000).fill("1e20").join(",")}]}`;
    expect(body.length).toBeLessThan(64 * 1024);
    expect((await send(h, body)).status).toBe(400);
    expect(store.listEvents()).toEqual([]);
  });

  test("a body that does not arrive", async () => {
    const h = await create("form");
    const stalled = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([123])); } });
    expect((await fetch(base + h.hook.path, { method: "POST", body: stalled })).status).toBe(408);
  });

  test("too fast: 429 with a time to wait, after which the same delivery is taken", async () => {
    const h = await create("form"), other = await create("other");
    for (let i = 0; i < RATE; i++) expect((await send(h, "{}")).status).toBe(202);
    now += 20_000;
    const r = await send(h, "{}", { id: "late" });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("40");
    expect((await send(other, "{}")).status).toBe(202);
    now += 40_000;
    expect((await send(h, "{}", { id: "late" })).status).toBe(202);
    expect((await history("form"))[1]).toMatchObject({ outcome: "rate", delivery: "late" });
  });

  test("bad requests do not use up the good ones' rate or push them out of the history", async () => {
    const h = await create("form");
    expect((await send(h, "{}")).status).toBe(202);
    for (let i = 0; i < 40; i++) await send(h, "{}", { secret: `whsec_${Buffer.alloc(32, i).toString("base64")}` });
    expect((await history("form")).filter((d) => d.outcome === "signature")).toHaveLength(30);
    for (let i = 0; i < KEPT_DELIVERIES + 20; i++) {
      now += 2_000;
      await send(h, "{}", { secret: "whsec_AAAA" });
    }
    const kept = await history("form");
    expect(kept.filter((d) => d.outcome === "signature")).toHaveLength(KEPT_DELIVERIES);
    expect(kept.filter((d) => d.outcome === "accepted")).toHaveLength(1);
    expect((await send(h, "{}")).status).toBe(202);
  });

  test("a body that is not a JSON object", async () => {
    const h = await create("form");
    for (const body of ["", "nope", "[1]", "null", `"text"`]) expect((await send(h, body)).status).toBe(400);
    expect((await history("form")).map((d) => d.outcome)).toEqual(Array(5).fill("body"));
  });

  test("another method", async () => {
    const h = await create("form");
    expect((await fetch(base + h.hook.path)).status).toBe(404);
  });
});

describe("managing hooks", () => {
  test("the secret is told once; rotating ends the old one, removing ends the address", async () => {
    const h = await create("form");
    expect(h.secret).toStartWith("whsec_");
    expect(h.hook.path).toMatch(/^\/hooks\/[\w-]{32}$/);
    for (const path of ["/api/hooks", "/api/hooks/form", "/api/hooks/form/deliveries"]) expect(JSON.stringify((await api("GET", path)).body)).not.toContain(h.secret.slice(6));
    const next = (await api("POST", "/api/hooks/form/rotate")).body;
    expect(next.hook.path).toBe(h.hook.path);
    expect(next.hook.rotatedAt).toBeDefined();
    expect((await send(h, "{}")).status).toBe(401);
    expect((await send(next, "{}")).status).toBe(202);
    expect((await api("DELETE", "/api/hooks/form")).status).toBe(200);
    expect((await send(next, "{}")).status).toBe(401);
    expect((await api("GET", "/api/hooks/form")).status).toBe(404);
    // A new hook of that name starts afresh.
    await create("form");
    expect(await history("form")).toEqual([]);
  });

  test("only the manager: no app, no stranger, no other site's page", async () => {
    await create("form");
    expect((await api("GET", "/api/hooks", undefined, "app-token")).status).toBe(403);
    expect((await api("POST", "/api/hooks", { name: "x" }, "app-token")).status).toBe(403);
    expect((await api("POST", "/api/hooks/form/rotate", undefined, "who")).status).toBe(401);
    expect((await fetch(`${base}/api/hooks`, { method: "POST", body: `{"name":"x"}`, headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  test("shows the tasks an event starts, and which agents may act on their own", async () => {
    const agent = (over: object) => ({ kind: "agent", runtime: "claude", prompt: "p.md", ...over }) as Task["target"];
    store.saveTask(task("reads", { triggers: [{ event: "hooks/form", filter: { a: "1" } }] }));
    store.saveTask(task("edits", { triggers: [{ event: "hooks/*" }], target: agent({ permissionMode: "acceptEdits" }) }));
    store.saveTask(task("tools", { triggers: [{ event: "hooks/form" }], enabled: false, target: agent({ tools: ["Bash"] }) }));
    store.saveTask(task("elsewhere", { triggers: [{ event: "feed/form" }] }));
    const { hook } = await create("form");
    expect(hook.tasks.map(({ name, enabled, filtered, acts }) => ({ name, enabled, filtered, acts }))).toEqual([
      { name: "edits", enabled: true, filtered: false, acts: true },
      { name: "reads", enabled: true, filtered: true, acts: false },
      { name: "tools", enabled: false, filtered: false, acts: true },
    ]);
  });

  test("names and events are checked", async () => {
    expect(parseHookInput({ name: "a" })).toEqual({ name: "a", event: "hooks/a", form: "standard" });
    for (const bad of [null, {}, { name: "A b" }, { name: "a", form: "x" }, { name: "a", event: "one" }, { name: "a", event: "a/b/c" }, { name: "a", event: "a/*" }, { name: "a", event: "space/order" }, { name: "a", event: "Space/order" }, { name: "a", permissionMode: "full" }]) expect(() => parseHookInput(bad)).toThrow(HookError);
    await create("form");
    expect((await api("POST", "/api/hooks", { name: "form" })).status).toBe(409);
  });
});
