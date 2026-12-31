import type { JobKind, JobView, Jobs } from "./types.ts";

/**
 * Work that goes on after the call that started it: a command, an agent, another session. The one who started it is
 * told when it ends (`onReport`); nobody has to ask. A job that was stopped reports nothing, for who stopped it knows;
 * what its run still hands over (a report, where its changes are) is kept for who asks (`leftBy`).
 */
export type JobEvents = {
  /** A job started, ended or was stopped; `jobs` are all of them, oldest first. */
  onChange?(job: JobView, jobs: JobView[]): void;
  /** A job ended by itself; `report` is what its agent is to be told. */
  onReport?(job: JobView, report: string): void;
};

/** Ended jobs that are kept, so that their output can still be asked for. */
const KEPT = 50;

type Job = { view: JobView; abort: AbortController; output?: () => string; report?: string; /** What its run settled with after it was stopped. */ left?: string; done: Promise<void> };

export function createJobs(events: JobEvents = {}): Jobs & {
  /** Waits until the job has ended or `ms` have passed; false when it still runs. */
  wait(id: string, ms: number): Promise<boolean>;
  /** Stops everything: the conversation ends. */
  stopAll(): Promise<void>;
} {
  const jobs = new Map<string, Job>();
  const list = () => [...jobs.values()].map((j) => ({ ...j.view }));
  const changed = (job: Job) => events.onChange?.({ ...job.view }, list());

  function newId(kind: JobKind): string {
    // Random, not counted: a resumed conversation still names the jobs of its last process.
    for (;;) {
      const id = `${kind}_${Math.random().toString(36).slice(2, 7).padEnd(5, "0")}`;
      if (!jobs.has(id)) return id;
    }
  }

  function end(job: Job, status: JobView["status"], report: string): void {
    if (job.view.status !== "running") {
      if (job.view.status === "stopped") job.left = report;
      return;
    }
    job.report = report;
    job.view = { ...job.view, status, endedAt: Date.now(), summary: report.split("\n", 1)[0]!.slice(0, 200) };
    for (const [id, j] of jobs) {
      if (jobs.size <= KEPT) break;
      if (j.view.status !== "running" && j !== job) jobs.delete(id);
    }
    changed(job);
    if (status !== "stopped") events.onReport?.({ ...job.view }, report);
  }

  const stop = (id: string) => {
    const job = jobs.get(id);
    if (job?.view.status !== "running") return false;
    end(job, "stopped", "Stopped.");
    job.abort.abort();
    return true;
  };

  /** False when `ms` passed before the job's run had settled. */
  async function settled(job: Job, ms: number): Promise<boolean> {
    const late = Promise.withResolvers<false>();
    const timer = setTimeout(() => late.resolve(false), ms);
    try {
      return await Promise.race([job.done.then(() => true as const), late.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    start({ kind, description, toolUseId, run, output }) {
      const abort = new AbortController();
      const job: Job = {
        view: { id: newId(kind), kind, description, status: "running", startedAt: Date.now(), endedAt: null, ...(toolUseId ? { toolUseId } : {}) },
        abort,
        ...(output ? { output } : {}),
        done: Promise.resolve(),
      };
      jobs.set(job.view.id, job);
      changed(job);
      // Started a tick later: a job that fails at once still reports after its caller has the id.
      job.done = Promise.resolve()
        .then(() => run(abort.signal))
        .then(
          ({ ok, report }) => end(job, ok ? "completed" : "failed", report),
          (e) => end(job, "failed", e instanceof Error ? e.message : String(e)),
        );
      return { ...job.view };
    },
    list,
    output(id) {
      const job = jobs.get(id);
      return job && (job.left ?? job.output?.() ?? job.report ?? "");
    },
    stop,
    async leftBy(id, ms) {
      const job = jobs.get(id);
      if (job?.view.status !== "stopped") return null;
      await settled(job, ms);
      return job.left ?? null;
    },
    async wait(id, ms) {
      const job = jobs.get(id);
      if (!job || job.view.status !== "running") return true;
      return settled(job, ms);
    },
    async stopAll() {
      const running = [...jobs.values()].filter((j) => j.view.status === "running");
      for (const j of running) stop(j.view.id);
      await Promise.race([Promise.all(running.map((j) => j.done)), Bun.sleep(3000)]);
    },
  };
}
