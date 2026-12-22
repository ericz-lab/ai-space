import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeOnly, RuntimeRegistry } from "../runtimes/registry.ts";
import { fakeCodexBin } from "../runtimes/testing-codex.ts";
import { fakeModelBin } from "../runtimes/testing.ts";
import { createModelRoutes } from "./api.ts";
import { ModelService } from "./service.ts";
import { ModelStore } from "./store.ts";
import { DEFAULT_SYSTEM } from "./types.ts";
import { removeTemp } from "../testing.ts";

let dir: string;
let store: ModelStore;
let service: ModelService;
let server: ReturnType<typeof Bun.serve>;
let base: string;

const TOKENS: Record<string, string> = { "sat_my-app": "my-app", sat_other: "other" };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "space-model-api-"));
  store = new ModelStore(join(dir, "space.db"));
  service = new ModelService({ store, runtimes: claudeOnly(fakeModelBin()), maxConcurrency: 2, log: () => {} });
  server = Bun.serve({ hostname: "127.0.0.1",
    port: 0,
    routes: createModelRoutes({ service, token: "op-token", appForToken: async (t) => TOKENS[t], resolveModel: () => ({ model: "haiku", source: "default" }) }),
    fetch: () => new Response("nf", { status: 404 }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  server.stop(true);
  store.close();
  delete process.env.FAKE_MODEL_MODE;
  await removeTemp(dir);
});

const post = (path: string, body: unknown, token?: string) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

/** Events of a text/event-stream body: name and parsed data; comment lines are skipped. */
function parseSse(text: string): { event: string; data: unknown }[] {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith(":"))
    .map((block) => {
      const event = block.match(/^event: (.*)$/m)?.[1] ?? "message";
      const data = block.match(/^data: (.*)$/m)?.[1] ?? "null";
      return { event, data: JSON.parse(data) };
    });
}

type RunBody = { ok: boolean; text?: string; error?: string; call: { id: number; app: string; tag: string; model: string; status: string; usage?: { inputTokens: number }; costUsd?: number } };

describe("POST /api/model/run", () => {
  test("modes reach the CLI and persist in the ledger, including full without a custom system", async () => {
    for (const mode of ["slim", "full"]) {
      const res = await post("/api/model/run", { prompt: "hello", mode, system: "Custom persona" }, "sat_my-app");
      expect(res.status).toBe(200);
      const body = await res.json() as RunBody;
      expect(body.text).toContain("--system-prompt Custom persona");
      expect(body.text?.includes("--safe-mode")).toBe(mode === "slim");
      expect(body.call).toMatchObject({ mode });
      expect(store.get(body.call.id)).toMatchObject({ mode });
    }
    const native = await (await post("/api/model/run", { prompt: "hello", mode: "full" }, "sat_my-app")).json() as RunBody;
    expect(native.text).not.toContain("--system-prompt");
    const count = store.totals(0).calls;
    for (const bad of [{ mode: "unknown" }, { mode: "slim", tools: ["Read"] }]) {
      expect((await post("/api/model/run", { prompt: "hello", ...bad }, "sat_my-app")).status).toBe(400);
    }
    expect(store.totals(0).calls).toBe(count);
  });
  test("images travel as files for the call and are removed after it, streamed or not; bad ones are 400", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const images = [{ data: Buffer.from(png).toString("base64") }, { data: `data:image/png;base64,${Buffer.from(png).toString("base64")}` }];
    const res = await post("/api/model/run", { prompt: "look", images }, "sat_my-app");
    expect(res.status).toBe(200);
    const body = (await res.json()) as RunBody;
    expect(body.text).toContain("--tools Read --allowedTools Read");
    expect(body.text).toContain("[files: img1.png=12 img2.png=12]");
    const path = body.text!.match(/- img1\.png: (\S+)/)![1]!;
    expect(await Bun.file(path).exists()).toBe(false);

    const streamed = parseSse(await (await post("/api/model/run", { prompt: "look", images, stream: true }, "sat_my-app")).text());
    const done = streamed.find((e) => e.event === "done")!.data as { text: string };
    expect(done.text).toContain("[files: img1.png=12 img2.png=12]");
    await Bun.sleep(50);
    expect(await Bun.file(done.text.match(/- img1\.png: (\S+)/)![1]!).exists()).toBe(false);

    const count = store.totals(0).calls;
    for (const bad of [{ images: "x" }, { images: [{ data: Buffer.from("not an image").toString("base64") }] }, { images: [{ data: "%%%" }] }, { images: Array(9).fill(images[0]) }]) {
      expect((await post("/api/model/run", { prompt: "look", ...bad }, "sat_my-app")).status).toBe(400);
    }
    expect(store.totals(0).calls).toBe(count);
  });

  test("images: a runtime that makes them returns the bytes and a ledger row; one that cannot is 400", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
    expect(await (await post("/api/model/image", { prompt: "a postcard" }, "sat_my-app")).json()).toMatchObject({ ok: false, error: expect.stringContaining("does not make images") });

    const home = await mkdtemp(join(tmpdir(), "codex-home-"));
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    const codex = new ModelService({ store, runtimes: new RuntimeRegistry({ default: "codex", runtimes: [{ name: "codex", kind: "codex-cli", bin: fakeCodexBin("image"), models: { intermediate: "gpt-6-sol" } }] }), log: () => {} });
    const codexServer = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createModelRoutes({ service: codex, token: "op-token", appForToken: async (t) => TOKENS[t] }), fetch: () => new Response("nf", { status: 404 }) });
    try {
      const res = await fetch(`http://127.0.0.1:${codexServer.port}/api/model/image`, { method: "POST", headers: { authorization: "Bearer sat_my-app" }, body: JSON.stringify({ prompt: "edit img1", model: "codex/intermediate", images: [{ data: Buffer.from(png).toString("base64") }] }) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { images: { type: string; data: string }[]; call: RunBody["call"] };
      expect(body.images).toEqual([{ type: "image/png", data: Buffer.from(png).toString("base64") }]);
      expect(body.call).toMatchObject({ app: "my-app", tag: "image", model: "gpt-6-sol", runtime: "codex", status: "ok", usage: { inputTokens: 5000 } });
      const bad = await fetch(`http://127.0.0.1:${codexServer.port}/api/model/image`, { method: "POST", headers: { authorization: "Bearer sat_my-app" }, body: JSON.stringify({ prompt: "" }) });
      expect(bad.status).toBe(400);
    } finally {
      codexServer.stop(true);
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
      await removeTemp(home);
    }
  });

  test("an app token identifies the app; the answer and the ledger row come back", async () => {
    const res = await post("/api/model/run", { app: "someone-else", prompt: "hello", tag: "translate" }, "sat_my-app");
    expect(res.status).toBe(200);
    const body = (await res.json()) as RunBody;
    expect(body.text).toBe(`answer to: hello [args: -p --output-format json --model haiku --safe-mode --strict-mcp-config --tools  --system-prompt ${DEFAULT_SYSTEM}]`);
    expect(body.call).toMatchObject({ app: "my-app", tag: "translate", model: "haiku", runtime: "claude", backend: "local", status: "ok", usage: { inputTokens: 10 }, costUsd: 0.0123 });
    expect(store.get(body.call.id)).toMatchObject({ app: "my-app", promptChars: 5, runtime: "claude" });
  });

  test("a runtime prefix picks the runtime and is stripped from the model; an unknown one is 400 and leaves no row", async () => {
    const res = await post("/api/model/run", { prompt: "hello", model: "claude/sonnet" }, "sat_my-app");
    expect(res.status).toBe(200);
    const body = (await res.json()) as RunBody;
    expect(body.text).toContain("--model sonnet ");
    expect(body.call).toMatchObject({ model: "sonnet", runtime: "claude" });
    const before = store.totals(0).calls;
    const bad = await post("/api/model/run", { prompt: "hello", model: "dsh/deepseek-v4-flash" }, "sat_my-app");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("unknown runtime: dsh");
    expect(store.totals(0).calls).toBe(before);
  });

  test("stream: true answers with server-sent events: deltas, then done with the whole text and the ledger row", async () => {
    const res = await post("/api/model/run", { prompt: "hello", tag: "chat", stream: true }, "sat_my-app");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    const events = parseSse(await res.text());
    expect(events.map((e) => e.event)).toEqual(["delta", "delta", "done"]);
    const done = events[2]!.data as RunBody;
    expect(done.ok).toBe(true);
    expect(events.slice(0, 2).map((e) => (e.data as { text: string }).text).join("")).toBe(done.text!);
    expect(done.text).toContain("--output-format stream-json");
    expect(done.call).toMatchObject({ app: "my-app", tag: "chat", status: "ok", usage: { inputTokens: 10 }, costUsd: 0.0123 });
    expect(store.get(done.call.id)).toMatchObject({ app: "my-app", status: "ok" });
  });

  test("a model failure on a stream is the error event with its row; a bad stream flag is 400", async () => {
    process.env.FAKE_MODEL_MODE = "error";
    const res = await post("/api/model/run", { prompt: "hello", stream: true }, "sat_my-app");
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(events.map((e) => e.event)).toEqual(["error"]);
    expect(events[0]!.data).toMatchObject({ ok: false, error: "simulated runtime failure", call: { status: "error" } });
    expect((await post("/api/model/run", { prompt: "x", stream: "yes" }, "sat_my-app")).status).toBe(400);
  });

  test("the operator token needs an explicit app; wrong or missing tokens are 401", async () => {
    expect((await post("/api/model/run", { prompt: "x" }, "op-token")).status).toBe(400);
    const ok = await post("/api/model/run", { app: "my-app", prompt: "x", model: "sonnet" }, "op-token");
    expect(((await ok.json()) as RunBody).call).toMatchObject({ app: "my-app", model: "sonnet" });
    expect((await post("/api/model/run", { prompt: "x" }, "nope")).status).toBe(401);
    expect((await post("/api/model/run", { app: "my-app", prompt: "x" })).status).toBe(401);
  });

  test("validation errors are 400 with the reason and leave no row", async () => {
    const bad = await post("/api/model/run", { model: "so nnet", prompt: "x" }, "sat_my-app");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/model/);
    const notJson = await fetch(`${base}/api/model/run`, { method: "POST", headers: { authorization: "Bearer sat_my-app" }, body: "nope" });
    expect(notJson.status).toBe(400);
    expect(store.list()).toEqual([]);
  });

  test("a model failure is 502 and still recorded", async () => {
    process.env.FAKE_MODEL_MODE = "error";
    const res = await post("/api/model/run", { prompt: "x" }, "sat_my-app");
    expect(res.status).toBe(502);
    const body = (await res.json()) as RunBody;
    expect(body).toMatchObject({ ok: false, error: "simulated runtime failure", call: { status: "error" } });
    expect(store.get(body.call.id)).toMatchObject({ status: "error", error: "simulated runtime failure" });
  });

  test("calls beyond the concurrency cap wait their turn", async () => {
    const started = Date.now();
    const runs = await Promise.all([1, 2, 3, 4].map((i) => post("/api/model/run", { prompt: `p${i}` }, "sat_my-app")));
    expect(runs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(store.list()).toHaveLength(4);
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});

describe("reads", () => {
  test("status, usage and calls", async () => {
    await post("/api/model/run", { prompt: "a", tag: "translate" }, "sat_my-app");
    await post("/api/model/run", { prompt: "b", tag: "digest", model: "sonnet" }, "sat_other");
    const status = (await (await fetch(`${base}/api/model/status`)).json()) as { backend: string; maxConcurrency: number; running: number };
    expect(status).toMatchObject({ ok: true, backend: "local", maxConcurrency: 2, running: 0, runtimes: [{ name: "claude", kind: "claude-code", backend: "local", default: true }] });

    const usage = (await (await fetch(`${base}/api/model/usage?window=5h`)).json()) as {
      window: string;
      totals: { calls: number; tokens: number; costUsd: number };
      byApp: { app: string; calls: number }[];
      byTag: { app: string; tag: string; model: string }[];
      byModel: { model: string }[];
      history: { firstAt?: string; totals: { calls: number }; days: { day: string; calls: number }[] };
    };
    expect(usage.window).toBe("5h");
    expect(usage.totals).toMatchObject({ calls: 2, tokens: 200, costUsd: 0.0246 });
    expect(usage.byApp.map((a) => a.app).sort()).toEqual(["my-app", "other"]);
    expect(usage.byTag).toHaveLength(2);
    expect(usage.byModel.map((m) => m.model).sort()).toEqual(["haiku", "sonnet"]);
    expect(usage.history.days).toHaveLength(1);
    expect(usage.history.totals.calls).toBe(2);
    expect(usage.history.firstAt).toMatch(/^\d{4}-/);
    const mine = (await (await fetch(`${base}/api/model/usage?app=my-app`)).json()) as { totals: { calls: number } };
    expect(mine.totals.calls).toBe(1);
    expect((await fetch(`${base}/api/model/usage?window=1y`)).status).toBe(400);

    const calls = (await (await fetch(`${base}/api/model/calls?app=other`)).json()) as { calls: { app: string; tag: string; startedAt: string }[] };
    expect(calls.calls).toEqual([expect.objectContaining({ app: "other", tag: "digest" })]);
    expect(calls.calls[0]!.startedAt).toMatch(/^\d{4}-/);
    expect((await fetch(`${base}/api/model/calls?tag=Bad Tag`)).status).toBe(400);
  });
});

test("pricing endpoint exposes the same versioned catalogue used by the ledger", async () => {
  const { gptPricing } = await import("../prices/index.ts");
  const res = await fetch(`${base}/api/model/pricing`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, ...gptPricing() });
  const pricing = gptPricing();
  const p = pricing.models["gpt-6-luna"]!;
  const c = store.add({ app: "news", tag: "translate", model: "gpt-6-luna", backend: "local", origin: "run", status: "ok", startedAt: Date.now(), durationMs: 1, promptChars: 1,
    usage: { inputTokens: 1000, cacheWriteTokens: 2000, cacheReadTokens: 3000, outputTokens: 4000 } });
  expect(c.costUsd).toBeCloseTo((1000 * p.input + 2000 * p.cacheWrite! + 3000 * p.cacheRead + 4000 * p.output) / pricing.unitTokens, 10);
});

test("a GPT model only models.dev knows is priced on the ledger and served, earlier rows included", async () => {
  const { activePrices } = await import("../prices/index.ts");
  const usage = { inputTokens: 1000, cacheWriteTokens: 0, cacheReadTokens: 3000, outputTokens: 4000 };
  const c = store.add({ app: "news", tag: "translate", model: "gpt-9-nova", backend: "local", origin: "run", status: "ok", startedAt: Date.now(), durationMs: 1, promptChars: 1, usage });
  expect(c.costUsd).toBeUndefined();
  try {
    activePrices().useCatalog({ fetchedAt: "2026-11-24T00:00:00.000Z", providers: { openai: { models: { "gpt-9-nova": { input: 3, output: 12, cacheRead: 0.3 } } } } });
    expect(store.get(c.id)!.costUsd).toBeCloseTo((1000 * 3 + 3000 * 0.3 + 4000 * 12) / 1e6, 10);
    const body = (await (await fetch(`${base}/api/model/pricing`)).json()) as { models: Record<string, unknown>; filled: Record<string, string> };
    expect(body.models["gpt-9-nova"]).toEqual({ input: 3, cacheWrite: null, cacheRead: 0.3, output: 12, longContext: null, fastMultiplier: null });
    expect(body.filled).toEqual({ "gpt-9-nova": "models.dev 2026-11-24" });
  } finally {
    activePrices().useCatalog(undefined);
  }
  expect(store.get(c.id)!.costUsd).toBeUndefined();
});
