import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";

const task = (over: Record<string, unknown> = {}) => ({
  id: "11111111-2222-3333-4444-555555555555",
  app: "demo",
  name: "tick",
  source: "manifest",
  orphaned: false,
  enabled: true,
  schedule: { kind: "every", everyMs: 3_600_000 },
  target: { kind: "command", command: "echo hi" },
  timeoutMs: 600_000,
  triggers: [],
  state: { consecutiveErrors: 0, lastRunAt: new Date(Date.now() - 60_000).toISOString(), lastStatus: "ok", nextRunAt: new Date(Date.now() + 3_540_000).toISOString() },
  ...over,
});

test("status composes the routes and names what is wrong", async () => {
  const r = await runCli(["status"], (t) =>
    t.scripted.reply(
      { status: 200, body: { ok: true } },
      { status: 200, body: { ok: true, services: [{ app: "a", port: 1, health: "ok" }, { app: "b", port: 2, health: "down" }], peers: [] } },
      { status: 200, body: { ok: true, tasks: [task(), task({ name: "fail", state: { consecutiveErrors: 2, lastStatus: "error", lastError: "exit code 1" } })] } },
      { status: 200, body: { ok: true, target: "s3://b/", backups: [{ app: "a", stale: true }] } },
      { status: 200, body: { ok: true, runtimes: [{ name: "claude", default: true }], maxConcurrency: 4, running: 1, waiting: 0 } },
      { status: 200, body: { ok: true, peers: [] } },
      { status: 200, body: { ok: true, uptime: { startedAt: "2026-11-20T00:00:00.000Z", currentMs: 3 * 3_600_000, totalMs: 412 * 3_600_000, firstStartedAt: "2026-10-01T08:00:00.000Z", restarts: 1 } } },
    ),
  );
  expect(r.code).toBe(0);
  expect(r.out[0]).toBe("ai-space at http://127.0.0.1:8700: ok");
  expect(r.out[6]).toBe("uptime    3h this run · 17d 4h in all since 2026-10-01 · 1 restart");
  expect(r.out[2]).toBe("services  2 · 1 up · 1 DOWN: b");
  expect(r.out[3]).toBe("tasks     2 · 2 enabled · 1 FAILING: demo/fail");
  expect(r.out[4]).toBe("backups   1 apps → s3://b/ · 1 STALE: a");
  expect(r.out[5]).toBe("model     claude* · 1 running, 0 waiting (cap 4)");
  expect(r.out.at(-1)).toMatch(/^demo\/fail .*exit code 1$/);
});
