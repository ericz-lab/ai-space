import { expect, test } from "bun:test";
import { createJobs } from "./jobs.ts";
import type { JobView } from "./types.ts";

function watched() {
  const changes: string[] = [], reports: [JobView, string][] = [];
  const jobs = createJobs({ onChange: (j) => void changes.push(j.status), onReport: (j, r) => void reports.push([j, r]) });
  return { jobs, changes, reports };
}

test("a job reports once when it ends", async () => {
  const { jobs, changes, reports } = watched();
  const job = jobs.start({ kind: "bash", description: "d", toolUseId: "t", run: async () => ({ ok: true, report: "Done.\nmore" }), output: () => "so far" });
  expect(job).toMatchObject({ kind: "bash", status: "running", toolUseId: "t", endedAt: null });
  expect(jobs.output(job.id)).toBe("so far");
  expect(await jobs.wait(job.id, 1000)).toBe(true);
  expect(changes).toEqual(["running", "completed"]);
  expect(reports).toEqual([[expect.objectContaining({ id: job.id, status: "completed", summary: "Done." }), "Done.\nmore"]]);
  expect(jobs.stop(job.id)).toBe(false);
});

test("a thrown error is a failed job", async () => {
  const { jobs, reports } = watched();
  const job = jobs.start({ kind: "agent", description: "d", run: () => Promise.reject(new Error("no")) });
  await jobs.wait(job.id, 1000);
  expect(reports[0]).toEqual([expect.objectContaining({ status: "failed" }), "no"]);
  expect(jobs.output(job.id)).toBe("no");
});

test("a stopped job reports nothing, and stopAll waits for what it stops", async () => {
  const { jobs, changes, reports } = watched();
  let ended = false;
  const job = jobs.start({
    kind: "agent",
    description: "d",
    run: (signal) =>
      new Promise((done) =>
        signal.addEventListener("abort", () =>
          setTimeout(() => {
            ended = true;
            done({ ok: false, report: "late" });
          }, 20),
        ),
      ),
  });
  expect(await jobs.wait(job.id, 10)).toBe(false);
  await jobs.stopAll();
  expect(ended).toBe(true);
  expect(changes).toEqual(["running", "stopped"]);
  expect(reports).toEqual([]);
  expect(jobs.list()[0]).toMatchObject({ status: "stopped" });
  expect(jobs.output("nope")).toBeUndefined();
});

test("what a stopped job leaves is kept for who asks, and one that hangs holds nobody", async () => {
  const { jobs, reports } = watched();
  const untilStopped = (ms: number) => (signal: AbortSignal) => new Promise<{ ok: boolean; report: string }>((done) => signal.addEventListener("abort", () => setTimeout(() => done({ ok: false, report: "half of it" }), ms)));
  const job = jobs.start({ kind: "agent", description: "d", run: untilStopped(20), output: () => "so far" });
  await Bun.sleep(1);
  jobs.stop(job.id);
  expect(await jobs.leftBy(job.id, 0)).toBeNull();
  expect(jobs.output(job.id)).toBe("so far");
  expect(await jobs.leftBy(job.id, 1000)).toBe("half of it");
  expect(jobs.output(job.id)).toBe("half of it");
  expect(reports).toEqual([]);
  const hangs = jobs.start({ kind: "agent", description: "d", run: () => new Promise(() => {}) });
  jobs.stop(hangs.id);
  expect(await jobs.leftBy(hangs.id, 10)).toBeNull();
  expect(await jobs.leftBy("nope", 10)).toBeNull();
});

test("ended jobs are forgotten past the newest fifty", async () => {
  const { jobs } = watched();
  for (let i = 0; i < 60; i++) await jobs.wait(jobs.start({ kind: "bash", description: `${i}`, run: async () => ({ ok: true, report: "" }) }).id, 1000);
  expect(jobs.list().length).toBe(50);
  expect(jobs.list().at(-1)!.description).toBe("59");
});
