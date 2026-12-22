import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeOnly } from "../runtimes/registry.ts";
import { fakeModelBin } from "../runtimes/testing.ts";
import { dateIn } from "../shortcuts/time.ts";
import { removeTemp } from "../testing.ts";
import type { Task } from "../scheduler/types.ts";
import { createModelRoutes, createPeerModelRoutes } from "./api.ts";
import { createBudgetRoutes } from "./budgets-api.ts";
import { localDay, ModelBudgets } from "./budgets.ts";
import { classifyFailure } from "./failure.ts";
import { RuntimeHealth } from "./health.ts";
import { BUDGET_BACKEND, ModelService } from "./service.ts";
import { ModelStore } from "./store.ts";
import { refuseAgentTask } from "./tasks.ts";
import type { ModelCallInput } from "./types.ts";

// 2026-12-09 10:00 in Seoul (01:00 UTC): the Seoul day began at 2026-12-08T15:00Z.
const NOW = Date.parse("2026-12-09T01:00:00Z");
const SEOUL_DAY_START = Date.parse("2026-12-08T15:00:00Z");

let dir: string;
let store: ModelStore;
let budgets: ModelBudgets;
let now = NOW;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "space-model-budgets-"));
  store = new ModelStore(join(dir, "space.db"));
  now = NOW;
  budgets = new ModelBudgets(store, { now: () => now });
});

afterEach(async () => {
  store.close();
  await removeTemp(dir);
});

const row = (over: Partial<ModelCallInput> = {}): ModelCallInput => ({
  app: "notes", tag: "summary", model: "haiku", runtime: "claude", backend: "local", origin: "run", status: "ok",
  startedAt: NOW - 60_000, durationMs: 1000, promptChars: 10, usage: { inputTokens: 1000, cacheWriteTokens: 0, cacheReadTokens: 500, outputTokens: 100 }, costUsd: 0.5, ...over,
});

describe("localDay", () => {
  test("the local date's bounds as instants, [start, next start)", () => {
    expect(localDay(NOW, "Asia/Seoul")).toEqual({ day: "2026-12-09", since: SEOUL_DAY_START, until: SEOUL_DAY_START + 86400_000 });
    expect(localDay(NOW, "UTC")).toEqual({ day: "2026-12-09", since: Date.parse("2026-12-09T00:00:00Z"), until: Date.parse("2026-12-10T00:00:00Z") });
    // Still the 8th in Los Angeles.
    expect(localDay(NOW, "America/Los_Angeles").day).toBe("2026-12-08");
  });

  test("the same instant gives the same day whatever the process zone is", () => {
    const before = process.env.TZ;
    try {
      process.env.TZ = "Asia/Seoul";
      const a = localDay(NOW, "Europe/Berlin");
      process.env.TZ = "UTC";
      expect(localDay(NOW, "Europe/Berlin")).toEqual(a);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  test("a day around a daylight-saving change is 23 or 25 hours", () => {
    const spring = localDay(Date.parse("2026-03-08T20:00:00Z"), "America/Los_Angeles");
    expect(spring.day).toBe("2026-03-08");
    expect(spring.until - spring.since).toBe(23 * 3600_000);
    const fall = localDay(Date.parse("2026-11-01T20:00:00Z"), "America/Los_Angeles");
    expect(fall.until - fall.since).toBe(25 * 3600_000);
  });

  test("where local midnight does not exist, the day starts at its first instant", () => {
    // Chile moves its clocks forward at 24:00 on the first Saturday of September: 2026-09-06 begins at 01:00.
    const d = localDay(Date.parse("2026-09-06T15:00:00Z"), "America/Santiago");
    expect(d.day).toBe("2026-09-06");
    expect(dateIn(d.since, "America/Santiago")).toBe("2026-09-06");
    expect(dateIn(d.since - 60_000, "America/Santiago")).toBe("2026-09-05");
    expect(dateIn(d.until - 60_000, "America/Santiago")).toBe("2026-09-06");
  });

  test("month and year ends", () => {
    expect(localDay(Date.parse("2026-12-31T16:00:00Z"), "Asia/Seoul").day).toBe("2027-01-01");
    expect(localDay(Date.parse("2028-02-29T12:00:00Z"), "UTC")).toMatchObject({ day: "2028-02-29", until: Date.parse("2028-03-01T00:00:00Z") });
  });
});

describe("ModelBudgets", () => {
  test("set, list and clear; the Space's budget has no app", () => {
    budgets.set("notes", { tokens: 2_000_000 }, "Asia/Seoul");
    budgets.set(undefined, { costUsd: 5 }, "UTC");
    expect(budgets.list()).toEqual([
      { costUsd: 5, timezone: "UTC", updatedAt: NOW },
      { app: "notes", tokens: 2_000_000, timezone: "Asia/Seoul", updatedAt: NOW },
    ]);
    // Setting again replaces both limits.
    budgets.set("notes", { costUsd: 1 }, "Asia/Seoul");
    expect(budgets.get("notes")).toEqual({ app: "notes", costUsd: 1, timezone: "Asia/Seoul", updatedAt: NOW });
    expect(budgets.clear("notes")).toBe(true);
    expect(budgets.clear("notes")).toBe(false);
    expect(budgets.list()).toHaveLength(1);
  });

  test("refuses limits and zones that are not valid", () => {
    expect(() => budgets.set("notes", {}, "UTC")).toThrow("tokens, costUsd or both");
    expect(() => budgets.set("notes", { tokens: 0 }, "UTC")).toThrow("whole number");
    expect(() => budgets.set("notes", { tokens: 1.5 }, "UTC")).toThrow("whole number");
    expect(() => budgets.set("notes", { costUsd: -1 }, "UTC")).toThrow("above 0");
    expect(() => budgets.set("notes", { costUsd: Number.POSITIVE_INFINITY }, "UTC")).toThrow("above 0");
    expect(() => budgets.set("notes", { tokens: 10 }, "CST")).toThrow("IANA zone");
    expect(() => budgets.set("notes", { tokens: 10 }, "Mars/Olympus")).toThrow("IANA zone");
    expect(budgets.list()).toEqual([]);
  });

  test("today's use: the app's rows of the local day, all four token kinds, imports left out", () => {
    store.add(row());
    store.add(row({ status: "error", usage: undefined, costUsd: undefined }));
    store.add(row({ app: "board" }));
    // Yesterday in Seoul, though today in UTC.
    store.add(row({ startedAt: SEOUL_DAY_START - 1 }));
    store.add(row({ origin: "import" }));
    budgets.set("notes", { tokens: 10_000 }, "Asia/Seoul");
    budgets.set(undefined, { costUsd: 10 }, "Asia/Seoul");
    const [space, notes] = budgets.states();
    expect(notes).toMatchObject({ app: "notes", day: "2026-12-09", since: SEOUL_DAY_START, resetsAt: SEOUL_DAY_START + 86400_000, used: { tokens: 1600, costUsd: 0.5, calls: 2 } });
    expect(notes!.exceeded).toBeUndefined();
    expect(space).toMatchObject({ used: { tokens: 3200, costUsd: 1, calls: 3 } });
  });

  test("a call may start until a limit is reached, then the app's own budget refuses it first", () => {
    budgets.set("notes", { tokens: 3200 }, "Asia/Seoul");
    budgets.set(undefined, { costUsd: 0.75 }, "Asia/Seoul");
    store.add(row());
    expect(budgets.check("notes")).toBeUndefined();
    store.add(row());
    const r = budgets.check("notes")!;
    expect(r.budget).toMatchObject({ app: "notes", exceeded: "tokens" });
    expect(r.message).toBe("budget exceeded: the daily budget of notes is used up for 2026-12-09 (Asia/Seoul): 3200 of 3200 tokens; it resets at 2026-12-09T15:00:00.000Z");
    // Another app meets the Space's budget: $1 of $0.75 spent today.
    const other = budgets.check("board")!;
    expect(other.budget).toMatchObject({ exceeded: "cost" });
    expect(other.budget.app).toBeUndefined();
    expect(other.message).toContain("the daily budget of this Space (all apps, board included)");
    expect(other.message).toContain("$1 of $0.75");
    // A new day starts with room again.
    now = SEOUL_DAY_START + 86400_000;
    expect(budgets.check("notes")).toBeUndefined();
  });

  test("the refusal reads as a quota with its reset time, so a calling Space rests the peer until then", () => {
    budgets.set(undefined, { tokens: 1 }, "Asia/Seoul");
    store.add(row());
    const f = classifyFailure(budgets.check("hub/notes")!.message, NOW);
    expect(f).toEqual({ kind: "quota", resetsAt: SEOUL_DAY_START + 86400_000 });
  });
});

describe("over HTTP", () => {
  let service: ModelService;
  let server: ReturnType<typeof Bun.serve>;
  let base: string;
  const TOKENS: Record<string, string> = { "sat_notes": "notes", sat_board: "board" };

  beforeEach(() => {
    service = new ModelService({ store, runtimes: claudeOnly(fakeModelBin()), log: () => {}, budgets });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createModelRoutes({ service, token: "op-token", appForToken: async (t) => TOKENS[t], resolveModel: () => ({ model: "haiku", source: "default" }) }),
        ...createPeerModelRoutes({ service, allow: ["claude"] }),
        ...createBudgetRoutes({ budgets, knownApp: (a) => a === "notes" || a === "board", callerApp: async (req) => TOKENS[(req.headers.get("authorization") ?? "").replace(/^Bearer /, "")] ?? null }),
      },
      fetch: () => new Response("nf", { status: 404 }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(() => {
    server.stop(true);
  });

  const call = (method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

  test("a call past the budget is 429 with the budget and its ledger row, and reaches no runtime", async () => {
    budgets.set("notes", { tokens: 100 }, "Asia/Seoul");
    store.add(row());
    const before = store.totals(0).calls;
    for (const stream of [false, true]) {
      const res = await call("POST", "/api/model/run", { prompt: "hello", tag: "digest", stream }, "sat_notes");
      expect(res.status).toBe(429);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
      const body = (await res.json()) as { ok: boolean; error: string; budget: Record<string, unknown>; call: Record<string, unknown> };
      expect(body.ok).toBe(false);
      expect(body.error).toStartWith("budget exceeded: the daily budget of notes");
      expect(body.budget).toMatchObject({ app: "notes", tokens: 100, timezone: "Asia/Seoul", day: "2026-12-09", resetsAt: "2026-12-09T15:00:00.000Z", exceeded: "tokens", used: { tokens: 1600 } });
      expect(body.call).toMatchObject({ app: "notes", tag: "digest", model: "haiku", backend: BUDGET_BACKEND, status: "error", durationMs: 0, trace: { tries: [], stop: "budget" } });
      expect(body.call.runtime).toBeUndefined();
      expect(body.call.tries).toBeUndefined();
    }
    expect(store.totals(0).calls).toBe(before + 2);
    // Another app with no budget still runs.
    expect((await call("POST", "/api/model/run", { prompt: "hello" }, "sat_board")).status).toBe(200);
  });

  test("pictures and calls other Spaces forward meet the budgets too", async () => {
    budgets.set(undefined, { tokens: 1 }, "UTC");
    store.add(row());
    expect((await call("POST", "/api/model/image", { prompt: "a red circle" }, "sat_notes")).status).toBe(400); // claude makes no pictures: the request's mistake comes first
    const peer = await call("POST", "/api/peer/model/run", { prompt: "hi", model: "claude/haiku" }, undefined, { "x-space-caller": "hub/notes" });
    expect(peer.status).toBe(429);
    const body = (await peer.json()) as { error: string; call: { app: string; origin: string } };
    expect(body.error).toContain("the daily budget of this Space");
    expect(body.call).toMatchObject({ app: "hub/notes", origin: "peer" });
  });

  test("the routes: read by anyone, set and cleared by the owner only", async () => {
    let res = await call("PUT", "/api/model/budgets/apps/notes", { tokens: 2_000_000, timezone: "Asia/Seoul" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { budget: unknown }).budget).toMatchObject({ app: "notes", tokens: 2_000_000, timezone: "Asia/Seoul", day: "2026-12-09", since: "2026-12-08T15:00:00.000Z", used: { tokens: 0, costUsd: 0, calls: 0 } });
    res = await call("PUT", "/api/model/budgets/space", { costUsd: 5, tokens: null, timezone: "UTC" });
    expect(res.status).toBe(200);
    const list = (await (await call("GET", "/api/model/budgets", undefined, "sat_notes")).json()) as { budgets: { app?: string; costUsd?: number }[] };
    expect(list.budgets.map((b) => b.app ?? "(space)")).toEqual(["(space)", "notes"]);
    // An app may not raise its own cap, or anyone's.
    expect((await call("PUT", "/api/model/budgets/apps/notes", { tokens: 9e9, timezone: "UTC" }, "sat_notes")).status).toBe(403);
    expect((await call("DELETE", "/api/model/budgets/space", undefined, "sat_board")).status).toBe(403);
    // Unknown app, unknown key, zone-less or missing values.
    expect((await call("PUT", "/api/model/budgets/apps/nope", { tokens: 1, timezone: "UTC" })).status).toBe(404);
    for (const bad of [{ tokens: 1, timezone: "UTC", extra: 1 }, { tokens: 1 }, { tokens: 1, timezone: "KST" }, { timezone: "UTC" }, { tokens: "1", timezone: "UTC" }]) {
      const r = await call("PUT", "/api/model/budgets/apps/notes", bad);
      expect(r.status).toBe(400);
    }
    expect((await (await call("DELETE", "/api/model/budgets/apps/notes")).json()) as unknown).toEqual({ ok: true, removed: true });
    expect(budgets.list()).toEqual([expect.objectContaining({ costUsd: 5 })]);
  });
});

describe("agent tasks and the person's own turns", () => {
  const task = (over: Partial<Task> = {}): Task => ({ app: "notes", name: "nightly", target: { kind: "agent", runtime: "claude", prompt: "p.md" }, ...over }) as Task;

  test("an agent task over budget is refused with its own row, and the runtime is not rested", () => {
    const health = new RuntimeHealth({ now: () => now, prober: async () => ({}) });
    const service = new ModelService({ store, runtimes: claudeOnly(fakeModelBin()), log: () => {}, budgets, health });
    expect(refuseAgentTask(service, task())).toBeUndefined();
    budgets.set("notes", { costUsd: 0.1 }, "UTC");
    store.add(row());
    const r = refuseAgentTask(service, task())!;
    expect(r.status).toBe("error");
    expect(r.error).toStartWith("budget exceeded");
    expect(store.list({ limit: 1 })[0]).toMatchObject({ app: "notes", tag: "nightly", origin: "task", backend: BUDGET_BACKEND, trace: { stop: "budget" } });
    expect(health.list()).toEqual([]);
    // Other targets are not model calls.
    expect(refuseAgentTask(service, task({ target: { kind: "command", command: "true" } }))).toBeUndefined();
  });

  test("a call made through the service directly (a chat turn, the Space's own) is counted, never refused", async () => {
    const service = new ModelService({ store, runtimes: claudeOnly(fakeModelBin()), log: () => {}, budgets });
    budgets.set("notes", { tokens: 1 }, "UTC");
    store.add(row());
    const { outcome } = await service.run("notes", { prompt: "hi", system: "be brief", model: "haiku", tag: "chat", tools: [], timeoutMs: 10_000, maxTokens: 100 });
    expect(outcome.ok).toBe(true);
  });
});
