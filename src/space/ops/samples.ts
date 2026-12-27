import { type Run, type Task, effectiveEnabled } from "../scheduler/types.ts";
import { SPACE_APP } from "../space-app.ts";
import type { HostResources, OpsSettings, Problem, ProblemKind } from "./types.ts";

/**
 * What one scan says about each thing the Space watches (docs/ops.md#what-is-watched). Pure functions
 * from what the Server already holds to a verdict; watch.ts counts the verdicts and opens and closes
 * problems.
 */

/** `unknown` changes nothing: a run under way or a service nobody has started neither opens nor closes a problem. */
export type Verdict = "pass" | "fail" | "unknown";

export type Sample = Pick<Problem, "check" | "app" | "name" | "code" | "detail" | "error" | "value" | "threshold" | "at"> & {
  kind: ProblemKind;
  verdict: Verdict;
  /** Failing scans in a row before a problem opens, and passing ones before it closes. */
  openAfter: number;
  closeAfter: number;
};

/** A probe can miss once, and a peer drops off for minutes: three scans, 10 to 15 minutes. */
const PROBE = { openAfter: 3, closeAfter: 2 } as const;
/** A task's run history is a fact, not a probe. */
const FACT = { openAfter: 1, closeAfter: 1 } as const;

/** Runs in a row that must fail before a task is a problem; a backup, which runs once a day, needs fewer. */
export const TASK_ERRORS = 3;
export const BACKUP_ERRORS = 2;
/** How late a run may start: the scheduler's own limits hold a run back for a while on a busy machine. */
const OVERDUE_MS = 3 * 60_000;
/** Beyond the task's own timeout, for the run to be cut and recorded. */
const STALLED_MS = 60_000;
const DAY_MS = 86_400_000;
/** How long a peer that may sleep stays out of touch before it is a problem. */
export const SLEEP_MS = DAY_MS;
/** A host figure over its limit has to fall this many points below it to count as over, so one that hovers there is one problem. */
const HYSTERESIS = 2;

const iso = (ms: number) => new Date(ms).toISOString();
const minute = (at: string) => `${at.slice(0, 16).replace("T", " ")} UTC`;
const cut = (s: string) => (s.length > 500 ? `${s.slice(0, 499)}…` : s);

export type ServiceState = { app: string; title: string; status: string; health: string };

export function serviceSample(s: ServiceState): Sample | undefined {
  if (s.status !== "active") return undefined;
  const base = { check: `service:${s.app}`, kind: "service" as const, app: s.app, name: s.title || s.app, code: "service_down", ...PROBE };
  // An app started on demand is `unknown` while it is off.
  return { ...base, verdict: s.health === "ok" ? "pass" : s.health === "down" ? "fail" : "unknown", detail: `${s.title || s.app} is not answering` };
}

/** The Space's own backup tasks (docs/backup.md): one `backup` per app, and `backup-verify`. */
export const isBackupTask = (t: Pick<Task, "app" | "name">): boolean => t.name === "backup" || (t.app === SPACE_APP && t.name === "backup-verify");

/** A skip that gives a `reason` and no error is planned: a holiday, nothing new. */
export function plannedSkip(r: Pick<Run, "status" | "error" | "output">): boolean {
  if (r.status !== "skipped" || r.error) return false;
  try {
    const v: unknown = JSON.parse(r.output ?? "");
    return typeof v === "object" && v !== null && "reason" in v && typeof v.reason === "string" && v.reason !== "";
  } catch {
    return false;
  }
}

/** `runs` is the task's history, newest first, read only when the state alone does not say. */
export function taskSample(t: Task, runs: () => Run[], now: number): Sample | undefined {
  // Turned off on purpose, or no longer declared: nothing is expected of it.
  if (!effectiveEnabled(t)) return undefined;
  const s = t.state, backup = isBackupTask(t);
  const label = `${t.app} / ${t.name}`;
  const base = { check: `task:${t.id}`, kind: backup ? ("backup" as const) : ("task" as const), app: t.app, name: t.name, ...FACT };
  const pass = (): Sample => ({ ...base, verdict: "pass", code: "ok", detail: `${label} is fine` });
  const fail = (code: string, detail: string, more: Partial<Sample> = {}): Sample => ({ ...base, verdict: "fail", code, detail, ...more });
  const error = s.lastError?.trim() ? { error: cut(s.lastError.trim()) } : {};

  if (s.runningAt !== undefined) {
    const over = now - s.runningAt > t.timeoutMs + STALLED_MS;
    return over ? fail("task_stalled", `${label} has run past its time limit`, { at: iso(s.runningAt), openAfter: 2 }) : { ...base, verdict: "unknown", code: "running", detail: `${label} is running` };
  }
  const due = Math.min(s.nextRunAt ?? Infinity, s.pending?.dueAt ?? Infinity);
  // Two scans: right after the machine wakes every task is late for a moment.
  if (now - due > OVERDUE_MS) return fail("task_overdue", `${label} should have run at ${minute(iso(due))}`, { at: iso(due), openAfter: 2 });
  if (s.lastRunAt === undefined) return { ...base, verdict: "unknown", code: "never_run", detail: `${label} has not run yet` };

  const errors = s.lastStatus === "error" ? Math.max(1, s.consecutiveErrors) : 0;
  if (backup) {
    const period = s.nextRunAt !== undefined ? s.nextRunAt - s.lastRunAt : 0;
    if (s.lastStatus !== "ok" && period > 0) {
      const ok = runs().find((r) => r.status === "ok");
      const window = period * 2 + t.timeoutMs;
      if (now - (ok?.endedAt ?? t.createdAt) > window) {
        const last = ok ? `last good run ${minute(iso(ok.endedAt))}` : "no good run on record";
        return fail("backup_stale", `${label}: no good backup within ${Math.round(window / 3_600_000)} h, ${last}`, { ...error, ...(ok ? { at: iso(ok.endedAt) } : {}) });
      }
    }
    if (errors >= BACKUP_ERRORS) return fail("backup_failed", `${label} failed ${errors} times in a row`, { ...error, value: errors });
  }
  if (errors >= TASK_ERRORS) return fail("task_errors", `${label} failed ${errors} times in a row`, { ...error, value: errors });
  // Below the limit: neither a problem nor the end of one.
  if (errors) return { ...base, verdict: "unknown", code: "error", detail: `${label} failed ${errors === 1 ? "once" : `${errors} times`}` };
  if (s.lastStatus === "skipped") {
    const list = runs();
    if (list[0] && plannedSkip(list[0])) return pass();
    const ok = list.find((r) => r.status === "ok");
    if (list.length >= 3 && list.slice(0, 3).every((r) => r.status === "skipped" && !plannedSkip(r)) && (!ok || now - ok.endedAt > DAY_MS)) {
      return fail("task_skips", `${label} was skipped three times in a row and has not succeeded for a day`, error);
    }
    return { ...base, verdict: "unknown", code: "skipped", detail: `${label} was skipped` };
  }
  return pass();
}

/** `open`: the host checks with a problem open now, whose figure must fall clear of the limit. */
export function hostSamples(r: HostResources, limits: OpsSettings, open: ReadonlySet<string>): Sample[] {
  const out: Sample[] = [];
  const add = (what: "cpu" | "memory" | "disk" | "load", value: number, threshold: number, slack: number, detail: string, after: number = PROBE.openAfter) => {
    const check = `host:${what}`;
    const over = value >= (open.has(check) ? threshold - slack : threshold);
    out.push({ check, kind: "host", app: "host", name: what, code: `host_${what}`, verdict: over ? "fail" : "pass", detail, value, threshold, openAfter: after, closeAfter: PROBE.closeAfter });
  };
  if (r.cpu) add("cpu", r.cpu.percent, limits.cpuPercent, HYSTERESIS, `CPU is ${r.cpu.percent}% busy`);
  if (r.memory && !r.memory.estimate) add("memory", r.memory.percent, limits.memoryPercent, HYSTERESIS, `Memory is ${r.memory.percent}% used`);
  // A disk does not fill for one reading only.
  if (r.disk) add("disk", r.disk.percent, limits.diskPercent, HYSTERESIS, `The data disk is ${r.disk.percent}% full`, 1);
  if (r.load && r.cpu) add("load", r.load.fifteen, r.cpu.cores * 2, r.cpu.cores / 2, `The load average is ${r.load.fifteen} on ${r.cpu.cores} cores`);
  return out;
}

export type PeerState = { name: string; health: "ok" | "down"; via?: "http" | "connection"; asOf?: string; error?: string };

/** `sleeps`: the person said this machine may sleep, as a laptop does. */
export function peerSample(p: PeerState, sleeps: boolean, now: number): Sample {
  const base = { check: `peer:${p.name}`, kind: "peer" as const, app: "peers", name: p.name, code: "peer_down", ...PROBE };
  if (p.health === "ok") return { ...base, verdict: "pass", detail: `${p.name} answers` };
  const last = p.asOf ? Date.parse(p.asOf) : NaN;
  const detail = `${p.name} cannot be reached${Number.isFinite(last) ? `, last seen ${minute(iso(last))}` : ""}`;
  const asleep = sleeps && !(now - last > SLEEP_MS);
  return { ...base, verdict: asleep ? "unknown" : "fail", detail, ...(p.error ? { error: cut(p.error) } : {}), ...(Number.isFinite(last) ? { at: iso(last) } : {}) };
}
