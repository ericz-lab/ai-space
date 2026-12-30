import type { PermissionMode } from "../runtimes/types.ts";

/**
 * Scheduler data model.
 *
 * A task is "when" (schedule) + "what" (target) + bookkeeping (state).
 * Everything here is plain JSON so it can round-trip through SQLite and
 * the HTTP API unchanged.
 */

export type Schedule =
  /** No clock at all: the task runs on events (`triggers`) or by hand. */
  | { kind: "manual" }
  /** One-shot at an absolute ISO timestamp. */
  | { kind: "at"; at: string }
  /** Fixed interval; runs at anchorMs + k * everyMs. */
  | { kind: "every"; everyMs: number; anchorMs?: number }
  /** 5- or 6-field cron expression with optional IANA timezone. */
  | { kind: "cron"; expr: string; tz?: string };

export type Target =
  /** HTTP request, typically to an app listening on 127.0.0.1. */
  | {
      kind: "http";
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      url: string;
      headers?: Record<string, string>;
      body?: unknown;
      /** Opt in to x-space-model; the app must use it for this run's model calls. */
      model?: string;
    }
  /** Shell command run inside the app directory with the app's .env loaded. */
  | { kind: "command"; command: string; cwd?: string; env?: Record<string, string>; model?: string }
  /** A configured runtime (`claude`, `dsh`) fed a prompt file, run inside the app directory. */
  | {
      kind: "agent";
      /** Name of a runtime in the space's registry; checked when the task runs. */
      runtime: string;
      /** Path to the prompt file, relative to cwd. */
      prompt: string;
      cwd?: string;
      model?: string;
      /** Write tier (`acceptEdits`, `bypassPermissions`, `plan`); absent = the runtime's read-only headless default. */
      permissionMode?: PermissionMode;
      /** Tools the run may use without asking (`--allowedTools`). */
      tools?: string[];
      /** App command that verifies business completion; receives the final answer on stdin. */
      verify?: string;
    };

export type RunStatus = "ok" | "error" | "skipped";

/** What started a run: the clock, `POST /api/tasks/:id/run`, or matching events. */
export type RunTrigger = "schedule" | "manual" | "event";

/**
 * An event trigger: the task runs when an app publishes a matching event.
 * `event` is the qualified name `<app>/<event>`; `<app>/*` matches every event of
 * that app. `filter` compares top-level `data` fields by string equality (a list
 * means any of). `debounceMs` is the quiet period after the last matching event
 * before the task runs; events arriving meanwhile join the same run. `maxWaitMs`
 * bounds that: the run starts no later than this long after the first pending
 * event, however steadily events keep coming. Default: twice `debounceMs`.
 */
export type EventTrigger = {
  event: string;
  filter?: Record<string, string | string[]>;
  debounceMs?: number;
  maxWaitMs?: number;
};


/** An event as apps publish it (`POST /api/events`), stored for delivery and history. */
export type SpaceEvent = {
  id: number;
  /** Qualified name `<app>/<event>`. */
  name: string;
  /** The publishing app. */
  app: string;
  data: Record<string, unknown>;
  at: number;
  /** The peer it was mirrored from (docs/peers.md); absent = published on this machine. */
  peer?: string;
  /** The webhook it came in by (docs/hooks.md): its data was written outside this Space. */
  hook?: string;
};

export type EventInput = {
  app: string;
  name: string;
  data?: Record<string, unknown>;
  /** Mirrored from a peer: its name, and the moment it was published there. */
  peer?: string;
  at?: number;
  /** The webhook it came in by. Set by the hooks service and the peer mirror only, never from what an app publishes. */
  hook?: string;
};

export type TaskState = {
  nextRunAt?: number;
  runningAt?: number;
  /** What started the run in flight; kept so a run this process never finished can still be recorded. */
  runningTrigger?: RunTrigger;
  /**
   * The events the run in flight carries, and their `attempt`. `launch` takes them out of `pending`, so
   * without this a process killed mid-run would lose them; the next start queues them again.
   */
  runningEvents?: { eventIds: number[]; attempt?: number };
  lastRunAt?: number;
  lastStatus?: RunStatus;
  lastError?: string;
  lastDurationMs?: number;
  /** Consecutive failures, drives backoff; reset to 0 on success. */
  consecutiveErrors: number;
  /** How often in a row the run of this slot (`nextRunAt`) was cut off with the process; absent once a run ended by itself, or the slot was given up. */
  interrupted?: { slot: number; times: number };
  /**
   * Events waiting for a run: delivered together once `dueAt` has passed and the task is free.
   * `attempt` counts the failed runs these events already went through (redelivery); absent = first delivery.
   * `deadlineAt` is the latest `dueAt` may move to (first pending event + the trigger's max wait), so a
   * steady stream of events cannot postpone the run forever; absent on state written before it existed.
   */
  pending?: { eventIds: number[]; dueAt: number; deadlineAt?: number; attempt?: number };
};

export type TaskSource = "manifest" | "api";

export const TASK_NOTIFY_EVENTS = ["error", "ok", "recover", "skipped"] as const;
export type TaskNotifyEvent = (typeof TASK_NOTIFY_EVENTS)[number];

/** `tasks[].notify`: which run outcomes the notify service reports (`when`), and where. */
export type TaskNotify = {
  when: TaskNotifyEvent[];
  /** Channel name; default: the app's default channel. */
  channel?: string;
};

export type Task = {
  id: string;
  /** Owning app; manifest tasks are keyed by app + name. */
  app: string;
  name: string;
  description?: string;
  schedule: Schedule;
  target: Target;
  timeoutMs: number;
  /** Base enabled flag (from the manifest or API create). */
  enabled: boolean;
  /** Operator overrides; survive manifest re-sync. */
  overrides: { enabled?: boolean; schedule?: Schedule; model?: string };
  source: TaskSource;
  /** Manifest task that disappeared from its manifest; kept for history, never runs. */
  orphaned: boolean;
  notify?: TaskNotify;
  /** Event triggers; a task may have these, a schedule, or both. */
  triggers?: EventTrigger[];
  state: TaskState;
  createdAt: number;
  updatedAt: number;
};

export type Run = {
  id: number;
  taskId: string;
  startedAt: number;
  endedAt: number;
  status: RunStatus;
  error?: string;
  /** Truncated stdout / response body for debugging. */
  output?: string;
  trigger: RunTrigger;
  /** Ids of the events delivered with this run (any trigger). */
  eventIds?: number[];
};

export type TaskCreate = {
  app: string;
  name: string;
  description?: string;
  schedule: Schedule;
  target: Target;
  timeoutMs?: number;
  enabled?: boolean;
  source?: TaskSource;
  notify?: TaskNotify;
  triggers?: EventTrigger[];
};

export type TaskPatch = {
  enabled?: boolean | null;
  schedule?: Schedule | null;
  /** runtime/model or runtime/tier; null restores the task's declared model. */
  model?: string | null;
};

export function assertTaskModel(model: unknown): asserts model is string {
  if (typeof model !== "string" || !/^[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model)) throw new Error("model must be runtime/model or runtime/tier");
}

export function taskSupportsModel(task: Task): boolean {
  return task.target.kind === "agent" || task.target.model !== undefined;
}

export function baseTaskModel(task: Task): string | undefined {
  const t = task.target;
  return t.kind === "agent" && t.model && !t.model.includes("/") ? `${t.runtime}/${t.model}` : t.model;
}

export function effectiveTaskModel(task: Task): string | undefined {
  return taskSupportsModel(task) ? task.overrides.model ?? baseTaskModel(task) : undefined;
}

/** A run gets a copy: editing a task never changes a run already in flight. */
export function effectiveTarget(task: Task): Target {
  const model = effectiveTaskModel(task);
  if (!model) return { ...task.target };
  if (task.target.kind === "agent") {
    const slash = model.indexOf("/");
    return { ...task.target, runtime: model.slice(0, slash), model: model.slice(slash + 1) };
  }
  return { ...task.target, model };
}

export function effectiveEnabled(task: Task): boolean {
  if (task.orphaned) return false;
  return task.overrides.enabled ?? task.enabled;
}

export function effectiveSchedule(task: Task): Schedule {
  return task.overrides.schedule ?? task.schedule;
}

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
