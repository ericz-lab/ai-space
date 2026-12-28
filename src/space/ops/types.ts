import { type Decoded, array, boolean, lenient, number, object, oneOf, string } from "../decode.ts";

/**
 * What the Space watches about its own running (docs/ops.md), as `GET /api/ops` answers it and a peer's
 * snapshot carries it. Pure, so the panel shares it. Instants are UTC ISO strings.
 */

/** What a problem is about: an app's service, a scheduled task, a backup task, this machine, a peer. */
export const PROBLEM_KINDS = ["service", "task", "backup", "host", "peer"] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

const problem = object({
  id: number,
  /** The check that found it: `service:<app>`, `task:<task id>`, `host:disk`, `peer:<name>`. At most one problem is open per check. */
  check: string,
  kind: oneOf(PROBLEM_KINDS),
  app: string,
  name: string,
  /** What is wrong (samples.ts); the panel words it from this, a client that does not know the code shows `detail`. */
  code: string,
  /** The same in one English sentence. */
  detail: string,
  /** The task's own error. */
  error: lenient(string),
  value: lenient(number),
  threshold: lenient(number),
  /** The instant the problem counts from: the last good backup, the peer's last snapshot. */
  at: lenient(string),
  openedAt: string,
  resolvedAt: lenient(string),
  /** The person asked not to hear about this check again. */
  ignored: lenient(boolean),
});
export type Problem = Decoded<typeof problem>;

const resources = object({
  sampledAt: string,
  cpu: lenient(object({ percent: number, cores: number })),
  load: lenient(object({ one: number, five: number, fifteen: number })),
  /** `estimate`: the OS figure counts reclaimable caches as used, so it is shown and never a problem. */
  memory: lenient(object({ usedBytes: number, totalBytes: number, percent: number, estimate: lenient(boolean) })),
  disk: lenient(object({ usedBytes: number, totalBytes: number, percent: number })),
});
export type HostResources = Decoded<typeof resources>;

/** Today's work an app declares under `checks:`: there, not due yet, late, not expected today, or unreadable. Never a problem. */
export const INSPECTION_STATES = ["done", "pending", "late", "off", "unknown"] as const;
export type InspectionState = (typeof INSPECTION_STATES)[number];

const localText = object({ appTitle: lenient(string), title: lenient(string), description: lenient(string) });
const inspection = object({
  id: string,
  app: string,
  appTitle: string,
  title: string,
  description: lenient(string),
  /** Local `HH:MM` in `timezone`. */
  due: lenient(string),
  timezone: lenient(string),
  zh: lenient(localText),
  state: oneOf(INSPECTION_STATES),
  detail: string,
});
export type Inspection = Decoded<typeof inspection>;

/** One machine's view of itself. */
export const opsView = object({
  /** Null until the first scan after a start has ended. */
  scannedAt: lenient(string),
  /** How many checks the last scan made. */
  watching: number,
  /** Open now, the ignored ones last. */
  problems: array(problem),
  /** Resolved in the last week, newest first. */
  recent: array(problem),
  resources: lenient(resources),
  inspections: array(inspection),
  /** Whether a backup destination is set: without one no backup runs, so none can fail. */
  backups: boolean,
  /** Whether its problems reach a notification channel; a peer that has one passes on those of a machine that has none. */
  outbound: boolean,
});
export type OpsView = Decoded<typeof opsView>;

/** A peer as `GET /api/ops` lists it; `via` `http` is the older channel (docs/peers.md#moving-a-legacy-peer). `ops` is absent while the peer runs a version without it. */
export type OpsMachine = { name: string; health: "ok" | "down"; via?: "http" | "connection"; asOf?: string; error?: string; sleeps: boolean; ops?: OpsView };

export type OpsSettings = {
  /** Send a notification when a problem opens and when it is over. */
  notify: boolean;
  diskPercent: number;
  memoryPercent: number;
  cpuPercent: number;
};
export const DEFAULT_OPS_SETTINGS: OpsSettings = { notify: true, diskPercent: 90, memoryPercent: 95, cpuPercent: 90 };

export type OpsAnswer = OpsView & { ok: true; name: string; settings: OpsSettings; machines: OpsMachine[]; asOf: string };
