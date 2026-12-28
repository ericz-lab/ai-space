import { expect, test } from "bun:test";
import type { Run, Task, TaskState } from "../scheduler/types.ts";
import { hostSamples, isBackupTask, peerSample, plannedSkip, serviceSample, taskSample } from "./samples.ts";
import { DEFAULT_OPS_SETTINGS } from "./types.ts";

const NOW = Date.parse("2026-12-26T08:00:00.000Z");
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

const task = (state: Partial<TaskState> = {}, over: Partial<Task> = {}) =>
  ({ id: "notes/sync", app: "notes", name: "sync", enabled: true, orphaned: false, overrides: {}, timeoutMs: 10 * MIN, createdAt: NOW - 90 * DAY, state: { consecutiveErrors: 0, nextRunAt: NOW + HOUR, lastRunAt: NOW - HOUR, lastStatus: "ok", ...state }, ...over }) as Task;
const run = (status: Run["status"], endedAt: number, over: Partial<Run> = {}) => ({ status, startedAt: endedAt - MIN, endedAt, ...over }) as Run;
const verdict = (t: Task, runs: Run[] = []) => {
  const s = taskSample(t, () => runs, NOW);
  return s && `${s.verdict}:${s.code}`;
};

test("a task is a problem when it keeps failing, runs past its limit or does not start", () => {
  expect(verdict(task())).toBe("pass:ok");
  expect(verdict(task({ lastStatus: "error", consecutiveErrors: 2 }))).toBe("unknown:error");
  const failing = taskSample(task({ lastStatus: "error", consecutiveErrors: 9, lastError: " exit 1 \n" }), () => [], NOW);
  expect(failing).toMatchObject({ verdict: "fail", code: "task_errors", value: 9, error: "exit 1", check: "task:notes/sync", openAfter: 1 });
  expect(verdict(task({ runningAt: NOW - 5 * MIN }))).toBe("unknown:running");
  expect(verdict(task({ runningAt: NOW - 12 * MIN }))).toBe("fail:task_stalled");
  expect(taskSample(task({ nextRunAt: NOW - 10 * MIN }), () => [], NOW)).toMatchObject({ code: "task_overdue", at: "2026-12-26T07:50:00.000Z", openAfter: 2 });
  expect(verdict(task({ lastRunAt: undefined, lastStatus: undefined }))).toBe("unknown:never_run");
});

test("nothing is expected of a task that is off or no longer declared", () => {
  const errors = { lastStatus: "error" as const, consecutiveErrors: 9 };
  expect(verdict(task(errors, { enabled: false }))).toBeUndefined();
  expect(verdict(task(errors, { overrides: { enabled: false } }))).toBeUndefined();
  expect(verdict(task(errors, { orphaned: true }))).toBeUndefined();
});

test("a backup is a problem after two failures, or when none was good for two periods", () => {
  const backup = (state: Partial<TaskState>) => task({ nextRunAt: NOW + 12 * HOUR, lastRunAt: NOW - 12 * HOUR, ...state }, { id: "notes/backup", name: "backup" });
  expect(verdict(backup({}))).toBe("pass:ok");
  expect(verdict(backup({ lastStatus: "error", consecutiveErrors: 1 }), [run("error", NOW - 12 * HOUR), run("ok", NOW - 36 * HOUR)])).toBe("unknown:error");
  expect(verdict(backup({ lastStatus: "error", consecutiveErrors: 2 }), [run("ok", NOW - 36 * HOUR)])).toBe("fail:backup_failed");
  expect(taskSample(backup({ lastStatus: "error", consecutiveErrors: 4 }), () => [run("ok", NOW - 4 * DAY)], NOW)).toMatchObject({ kind: "backup", code: "backup_stale", at: "2026-12-22T08:00:00.000Z" });
  expect(isBackupTask({ app: "space", name: "backup-verify" })).toBe(true);
  expect(isBackupTask({ app: "notes", name: "backup-verify" })).toBe(false);
});

test("a skip with a reason is planned; others in a row are a problem once nothing succeeded for a day", () => {
  const planned = run("skipped", NOW - HOUR, { output: '{"reason":"holiday"}' }), refused = run("skipped", NOW - HOUR, { error: "busy" });
  expect(plannedSkip(planned)).toBe(true);
  expect(plannedSkip(refused)).toBe(false);
  expect(plannedSkip(run("skipped", NOW, { output: "not json" }))).toBe(false);
  const skipped = task({ lastStatus: "skipped" });
  expect(verdict(skipped, [planned])).toBe("pass:ok");
  expect(verdict(skipped, [refused, refused, refused, run("ok", NOW - 2 * DAY)])).toBe("fail:task_skips");
  expect(verdict(skipped, [refused, refused, refused, run("ok", NOW - 2 * HOUR)])).toBe("unknown:skipped");
});

test("a service counts while its app is active; one started on demand says nothing while it is off", () => {
  const s = { app: "notes", title: "Notes", status: "active", health: "down" };
  expect(serviceSample(s)).toMatchObject({ verdict: "fail", name: "Notes", openAfter: 3, closeAfter: 2 });
  expect(serviceSample({ ...s, health: "ok" })?.verdict).toBe("pass");
  expect(serviceSample({ ...s, health: "unknown" })?.verdict).toBe("unknown");
  expect(serviceSample({ ...s, status: "paused" })).toBeUndefined();
});

test("a host figure over its limit is over until it falls clear of it; an estimate of memory never counts", () => {
  const at = { sampledAt: "", disk: { usedBytes: 9, totalBytes: 10, percent: 89 }, memory: { usedBytes: 1, totalBytes: 1, percent: 99, estimate: true }, cpu: { percent: 95, cores: 4 }, load: { one: 9, five: 9, fifteen: 7.5 } };
  const of = (open: string[]) => Object.fromEntries(hostSamples(at, DEFAULT_OPS_SETTINGS, new Set(open)).map((s) => [s.check, s.verdict]));
  expect(of([])).toEqual({ "host:cpu": "fail", "host:disk": "pass", "host:load": "pass" });
  expect(of(["host:disk", "host:load"])).toEqual({ "host:cpu": "fail", "host:disk": "fail", "host:load": "fail" });
});

test("a peer out of reach is a problem, one that may sleep only after a day", () => {
  const p = (hours: number) => ({ name: "mac", health: "down" as const, asOf: new Date(NOW - hours * HOUR).toISOString(), error: "tunnel not connected" });
  expect(peerSample(p(1), false, NOW)).toMatchObject({ verdict: "fail", check: "peer:mac", error: "tunnel not connected", at: "2026-12-26T07:00:00.000Z" });
  expect(peerSample(p(1), true, NOW).verdict).toBe("unknown");
  expect(peerSample(p(25), true, NOW).verdict).toBe("fail");
  expect(peerSample({ name: "mac", health: "ok" }, false, NOW).verdict).toBe("pass");
});
