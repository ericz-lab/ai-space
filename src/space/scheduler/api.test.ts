import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoutes } from "./api.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { Scheduler } from "./scheduler.ts";
import { Store } from "./store.ts";

let server: ReturnType<typeof Bun.serve>;
let base = "";
let appDir = "";
let scheduler: Scheduler;
let store: Store;
// What `POST /api/apps/sync` discovers; tests add directories to it.
const discovered: string[] = [];

const auth = { authorization: "Bearer t0k", "content-type": "application/json" };

beforeAll(async () => {
  appDir = await mkdtemp(join(tmpdir(), "space-api-"));
  await writeFile(join(appDir, "space.yaml"), "name: demo\ntasks:\n  - name: echo\n    every: 1h\n    run: { command: 'echo hi' }\n");
  store = new Store(":memory:");
  scheduler = new Scheduler({ store, log: () => {} });
  scheduler.syncManifest(await loadManifest(appDir));
  discovered.push(appDir);
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    routes: createRoutes({ scheduler, store, token: "t0k", discover: async () => [...discovered], appForToken: async (t) => (t === "feed-token" ? "feed" : undefined) }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  scheduler.stop();
  server.stop(true);
});

// Test helper: response shapes are asserted inline, so the body is deliberately untyped.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;
const call = (path: string, init?: RequestInit) => fetch(base + path, init).then(async (r) => ({ status: r.status, body: (await r.json()) as Body }));

describe("scheduler api", () => {
  test("healthz and list", async () => {
    expect((await call("/healthz")).body).toEqual({ ok: true });
    const r = await call("/api/tasks");
    expect(r.status).toBe(200);
    expect(r.body.tasks).toHaveLength(1);
    expect(r.body.tasks[0]).toMatchObject({ app: "demo", name: "echo", source: "manifest", enabled: true });
  });

  test("mutations need the bearer token", async () => {
    const r = await call("/api/tasks", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(r.status).toBe(401);
  });

  test("create, get, patch, run, runs, delete an API task", async () => {
    const created = await call("/api/tasks", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ app: "demo", name: "api-task", schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Seoul" }, target: { kind: "command", command: "true" } }),
    });
    expect(created.status).toBe(201);
    const id = created.body.task.id as string;
    expect(created.body.task.source).toBe("api");
    expect(created.body.task.state.nextRunAt).toMatch(/T00:00:00\.000Z$/);

    expect((await call(`/api/tasks/${id}`)).body.task.name).toBe("api-task");
    expect((await call("/api/tasks/nope")).status).toBe(404);

    const patched = await call(`/api/tasks/${id}`, { method: "PATCH", headers: auth, body: JSON.stringify({ enabled: false }) });
    expect(patched.body.task.enabled).toBe(false);
    expect(patched.body.task.state.nextRunAt).toBeUndefined();

    const run = await call(`/api/tasks/${id}/run`, { method: "POST", headers: auth });
    expect(run.status).toBe(202);
    expect(run.body.started).toBe(true);
    await scheduler.idle();
    const runs = await call(`/api/tasks/${id}/runs?limit=5`);
    expect(runs.body.runs).toHaveLength(1);
    expect(runs.body.runs[0].status).toBe("ok");

    expect((await call(`/api/tasks/${id}`, { method: "DELETE", headers: auth })).status).toBe(200);
    expect((await call(`/api/tasks/${id}`)).status).toBe(404);
  });

  test("events: publish as an app or as the operator, deliver to a trigger-only task, list", async () => {
    const created = await call("/api/tasks", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ app: "demo", name: "on-item", triggers: [{ event: "feed/item.added", filter: { kind: "video" } }], target: { kind: "command", command: "true" } }),
    });
    expect(created.status).toBe(201);
    expect(created.body.task.schedule).toEqual({ kind: "manual" });
    expect(created.body.task.triggers).toEqual([{ event: "feed/item.added", filter: { kind: "video" } }]);
    expect(created.body.task.state.nextRunAt).toBeUndefined();

    // App token: the app comes from the token; a body `app` is ignored.
    const appHeaders = { authorization: "Bearer feed-token", "content-type": "application/json" };
    const pub = await call("/api/events", { method: "POST", headers: appHeaders, body: JSON.stringify({ name: "item.added", data: { kind: "video", id: 9 } }) });
    expect(pub.status).toBe(202);
    expect(pub.body.event).toMatchObject({ name: "feed/item.added", app: "feed", data: { kind: "video", id: 9 } });
    expect(pub.body.matched).toEqual(["demo/on-item"]);
    await scheduler.idle();
    const runs = await call(`/api/tasks/${created.body.task.id}/runs`);
    expect(runs.body.runs[0]).toMatchObject({ status: "ok", trigger: "event", eventIds: [pub.body.event.id] });

    // Operator token: `app` is required in the body.
    expect((await call("/api/events", { method: "POST", headers: auth, body: JSON.stringify({ name: "x" }) })).body.error).toMatch(/app is required/);
    const op = await call("/api/events", { method: "POST", headers: auth, body: JSON.stringify({ app: "feed", name: "item.added", data: { kind: "text" } }) });
    expect(op.status).toBe(202);
    expect(op.body.matched).toEqual([]);
    // Unknown token, missing token, bad names.
    expect((await call("/api/events", { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: JSON.stringify({ name: "x" }) })).status).toBe(401);
    expect((await call("/api/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x" }) })).status).toBe(401);
    expect((await call("/api/events", { method: "POST", headers: appHeaders, body: JSON.stringify({ name: "a/b" }) })).status).toBe(400);
    expect((await call("/api/events", { method: "POST", headers: appHeaders, body: "nope" })).status).toBe(400);

    const list = await call("/api/events?limit=10");
    expect(list.status).toBe(200);
    expect(list.body.events.map((e: { data: { kind: string } }) => e.data.kind)).toEqual(["text", "video"]);
    expect((await call("/api/events?name=feed/item.added&limit=1")).body.events).toHaveLength(1);
    expect((await call("/api/events?app=nobody")).body.events).toEqual([]);
    await call(`/api/tasks/${created.body.task.id}`, { method: "DELETE", headers: auth });
  });

  test("bad create bodies are 400 with a message", async () => {
    const past = await call("/api/tasks", { method: "POST", headers: auth, body: JSON.stringify({ app: "demo", name: "late", schedule: { kind: "at", at: "2020-01-01T09:00:00+09:00" }, target: { kind: "command", command: "true" } }) });
    expect(past.status).toBe(400);
    expect(past.body.error).toContain("the time is past: 2020-01-01T09:00:00+09:00 is 2020-01-01T00:00:00.000Z");
    const r = await call("/api/tasks", { method: "POST", headers: auth, body: JSON.stringify({ app: "demo", name: "x", schedule: { kind: "cron", expr: "bad" }, target: { kind: "command", command: "true" } }) });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/invalid cron/);
  });

  test("a create body's target is decoded by its kind, with the path of a bad field", async () => {
    const create = (body: unknown) => call("/api/tasks", { method: "POST", headers: auth, body: JSON.stringify(body) });
    const task = { app: "demo", name: "decoded", schedule: { kind: "every", everyMs: 3_600_000 } };
    for (const [target, error] of [
      [{ kind: "http" }, "target.url must be a string"],
      [{ kind: "http", url: "http://127.0.0.1:1/", method: "FETCH" }, "target.method must be one of GET, POST, PUT, PATCH, DELETE"],
      [{ kind: "command", command: 1 }, "target.command must be a string"],
      [{ kind: "agent", runtime: "claude" }, "target.prompt must be a string"],
      [{ kind: "ftp" }, "target.kind must be one of http, command, agent"],
    ] as const) {
      const r = await create({ ...task, target });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe(error);
    }
    expect((await create(null)).body.error).toBe("the body must be an object");
    const ok = await create({ ...task, target: { kind: "http", url: "http://127.0.0.1:1/", method: "post", extra: 1 } });
    expect(ok.body.error).toBeUndefined();
    expect(ok.status).toBe(201);
    expect(ok.body.task.target).toEqual({ kind: "http", method: "POST", url: "http://127.0.0.1:1/" });
    await call(`/api/tasks/${ok.body.task.id}`, { method: "DELETE", headers: auth });
  });

  test("the sync routes register the resolved manifest, as boot does", async () => {
    const root = await mkdtemp(join(tmpdir(), "space-ws-"));
    const dir = join(root, "pathed");
    await mkdir(dir);
    await writeFile(join(dir, "space.yaml"), "name: pathed\nurl: /\nservice: { command: 'true', port: 8123 }\n");
    const seen: string[] = [];
    const routes = createRoutes({
      scheduler, store, token: "t0k", discover: async () => [dir],
      resolve: (m) => (m.url?.startsWith("/") ? { ...m, url: `https://${m.app}.example.test${m.url}` } : m),
      onManifest: async (m) => { seen.push(m.url ?? ""); },
    });
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
    const at = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${srv.port}${path}`, init).then(async (r) => ({ status: r.status, body: (await r.json()) as Body }));
    try {
      expect((await at("/api/apps/sync", { method: "POST", headers: auth })).body.synced.map((s: { app: string }) => s.app)).toContain("pathed");
      expect((await at("/api/apps/pathed/sync", { method: "POST", headers: auth })).status).toBe(200);
      expect(seen).toEqual(["https://pathed.example.test/", "https://pathed.example.test/"]);
    } finally {
      srv.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("workspace sync registers new directories and reports broken ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "space-ws-"));
    const fresh = join(root, "fresh");
    const broken = join(root, "broken");
    await mkdir(fresh);
    await mkdir(broken);
    await writeFile(join(fresh, "space.yaml"), "name: fresh\nstatus: paused\ntasks:\n  - name: tick\n    every: 1h\n    run: { command: 'echo tick' }\n");
    await writeFile(join(broken, "space.yaml"), "name: broken\nbogus: 1\n");
    discovered.push(fresh, broken);

    // Unknown to the scheduler until a workspace sync has seen its directory.
    expect((await call("/api/apps/fresh/sync", { method: "POST", headers: auth })).status).toBe(404);

    const res = await call("/api/apps/sync", { method: "POST", headers: auth });
    expect(res.status).toBe(200);
    expect(res.body.synced.map((s: { app: string }) => s.app)).toEqual(["demo", "fresh"]);
    expect(res.body.skipped).toEqual([{ dir: broken, error: expect.stringContaining("bogus") }]);
    // A paused app is registered but its tasks are not scheduled.
    expect(res.body.synced[1]).toMatchObject({ app: "fresh", created: [], orphaned: [] });
    expect(scheduler.appDir("fresh")).toBe(fresh);
    expect((await call("/api/apps/fresh/sync", { method: "POST", headers: auth })).status).toBe(200);

    // Re-running is idempotent: nothing created twice, nothing gone.
    const again = await call("/api/apps/sync", { method: "POST", headers: auth });
    expect(again.body.synced.every((s: { created: string[] }) => s.created.length === 0)).toBe(true);
    expect(again.body.gone).toEqual([]);
  });

  test("workspace sync forgets an app whose directory left the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "space-ws-"));
    const leaving = join(root, "leaving");
    await mkdir(leaving);
    await writeFile(join(leaving, "space.yaml"), "name: leaving\ntasks:\n  - name: tick\n    every: 1h\n    run: { command: 'echo tick' }\n");
    discovered.push(leaving);
    const goneApps: string[] = [];
    const routes = createRoutes({ scheduler, store, token: "t0k", discover: async () => [...discovered], onGone: async (app) => void goneApps.push(app) });
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
    const at = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${srv.port}${path}`, init).then(async (r) => ({ status: r.status, body: (await r.json()) as Body }));
    try {
      expect((await at("/api/apps/sync", { method: "POST", headers: auth })).body.synced.map((s: { app: string }) => s.app)).toContain("leaving");
      const tick = (await at("/api/tasks")).body.tasks.find((t: { app: string }) => t.app === "leaving");
      expect(tick.orphaned).toBe(false);

      // The directory disappears (symlink removed, checkout deleted): the next workspace sync drops it.
      discovered.splice(discovered.indexOf(leaving), 1);
      await rm(leaving, { recursive: true });
      const res = await at("/api/apps/sync", { method: "POST", headers: auth });
      expect(res.body.gone).toEqual([{ app: "leaving", created: [], updated: [], orphaned: ["tick"] }]);
      expect(goneApps).toEqual(["leaving"]);
      expect(scheduler.appDir("leaving")).toBeUndefined();
      expect((await at("/api/apps/leaving/sync", { method: "POST", headers: auth })).status).toBe(404);
      // The task stays in the store, orphaned, with its history.
      expect((await at(`/api/tasks/${tick.id}`)).body.task.orphaned).toBe(true);
      // A broken manifest is not "gone": the directory is still there.
      expect((await at("/api/apps/sync", { method: "POST", headers: auth })).body.gone).toEqual([]);
    } finally {
      srv.stop(true);
    }
  });

  test("workspace sync forgets a leftover whose directory vanished before the restart, not a broken one", async () => {
    const root = await mkdtemp(join(tmpdir(), "space-ws-"));
    const broken = join(root, "broken");
    await mkdir(broken);
    await writeFile(join(broken, "space.yaml"), "name: [\n");
    // Before the restart, both apps synced from directories that no longer exist.
    const fresh = new Store(":memory:");
    const before = new Scheduler({ store: fresh, log: () => {} });
    for (const app of ["ghost", "broken"]) before.syncManifest({ app, dir: join(root, "gone", app), spec: 1, status: "active", agents: [], widgets: [], tasks: [{ name: "tick", schedule: { kind: "every", everyMs: 3_600_000 }, target: { kind: "command", command: "true" }, timeoutMs: 1000, enabled: true }] });
    before.stop();
    // After it: boot registered nothing for them; a directory named `broken` exists but does not parse.
    const after = new Scheduler({ store: fresh, log: () => {} });
    const goneApps: string[] = [];
    const routes = createRoutes({ scheduler: after, store: fresh, token: "t0k", discover: async () => [broken], onGone: async (app) => void goneApps.push(app) });
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
    const at = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${srv.port}${path}`, init).then(async (r) => ({ status: r.status, body: (await r.json()) as Body }));
    try {
      const res = await at("/api/apps/sync", { method: "POST", headers: auth });
      expect(res.body.skipped.map((s: { dir: string }) => s.dir)).toEqual([broken]);
      expect(res.body.gone).toEqual([{ app: "ghost", created: [], updated: [], orphaned: ["tick"] }]);
      expect(goneApps).toEqual(["ghost"]);
      expect(fresh.findTask("ghost", "tick")?.orphaned).toBe(true);
      expect(fresh.findTask("broken", "tick")?.orphaned).toBe(false);
      expect((await at("/api/apps/sync", { method: "POST", headers: auth })).body.gone).toEqual([]);
    } finally {
      after.stop();
      srv.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("manifest override via PATCH and re-sync through the API", async () => {
    const list = await call("/api/tasks");
    const echo = list.body.tasks.find((t: { name: string }) => t.name === "echo");
    const patched = await call(`/api/tasks/${echo.id}`, { method: "PATCH", headers: auth, body: JSON.stringify({ enabled: false }) });
    expect(patched.body.task.overrides).toEqual({ enabled: false });
    expect((await call(`/api/tasks/${echo.id}`, { method: "DELETE", headers: auth })).status).toBe(400);

    await writeFile(join(appDir, "space.yaml"), "name: demo\ntasks: []\n");
    const sync = await call("/api/apps/demo/sync", { method: "POST", headers: auth });
    expect(sync.status).toBe(200);
    expect(sync.body.sync.orphaned).toEqual(["echo"]);
    expect((await call("/api/apps/unknown/sync", { method: "POST", headers: auth })).status).toBe(404);
  });
});
