import { basename, join } from "node:path";
import { eventPayload, parseEventInput } from "./events.ts";
import { type Manifest, type ManifestTask, loadManifest, parsePermissionMode, parseTriggers } from "./manifest.ts";
import { Scheduler, type SyncSummary } from "./scheduler.ts";
import type { Store } from "./store.ts";
import type { RuntimeRegistry } from "../runtimes/registry.ts";
import { OPERATOR, Unauthorized, identify, isOperator, sameOrigin } from "../auth.ts";
import { type Schedule, type SpaceEvent, type Target, type Task, type TaskCreate, type TaskPatch, assertTaskModel, baseTaskModel, effectiveTaskModel, taskSupportsModel, effectiveEnabled, effectiveSchedule } from "./types.ts";
import { bodyFields, type Decoder, type Fields, fail, fields, object, optional, record, string, tagged, unknown } from "../decode.ts";
import type { PermissionMode } from "../runtimes/types.ts";

/**
 * HTTP surface for the scheduler, shaped as a Bun.serve `routes` table.
 *
 *   GET    /healthz                   { ok: true, version, commit?, deploy? } (public; the deploy hook's check)
 *   GET    /api/tasks                 list (effective view + state)
 *   POST   /api/tasks                 create an API task
 *   GET    /api/tasks/:id
 *   PATCH  /api/tasks/:id             { enabled?, schedule? } (null clears a manifest override)
 *   DELETE /api/tasks/:id
 *   POST   /api/tasks/:id/run         force a run now
 *   GET    /api/tasks/:id/runs?limit  run history, newest first
 *   POST   /api/apps/sync             discover every app directory and re-read each space.yaml; forget the ones that left
 *   POST   /api/apps/:app/sync        re-read the app's space.yaml
 *   POST   /api/events                publish { name, data? } as the app behind the bearer token (operator: plus app)
 *   GET    /api/events?limit&name&app recent events, newest first
 *
 * Mutating routes require `Authorization: Bearer <token>` when a token is configured;
 * `POST /api/events` also accepts an app's own `SPACE_APP_TOKEN`.
 */

export type ApiOptions = {
  scheduler: Scheduler;
  store: Store;
  runtimes?: RuntimeRegistry;
  /** Bearer token for mutating routes; empty disables the check (rely on 127.0.0.1). */
  token?: string;
  /** This machine's view of a freshly loaded manifest (the `SPACE_APP_URL_<NAME>` override, a path `url` resolved against the domain); identity by default. Applied before `onManifest`, so the sync routes register what boot registers. */
  resolve?: (manifest: Manifest) => Manifest;
  /** Host loader verifies installed package receipts before accepting spec 2. */
  load?: (dir: string) => Promise<Manifest>;
  /** Called with a freshly loaded manifest before the scheduler syncs it (storage provisioning); may return tasks to sync alongside the manifest's (the backup task). */
  onManifest?: (manifest: Manifest) => Promise<ManifestTask[] | void>;
  /** Every app directory the workspace holds right now; `POST /api/apps/sync` re-reads them all. */
  discover?: () => Promise<string[]>;
  /** Called when a workspace sync finds a registered app's directory gone (panel deregistration). */
  onGone?: (app: string) => Promise<void>;
  /** Resolve an app's own `SPACE_APP_TOKEN` to its name, for `POST /api/events`. */
  appForToken?: (token: string) => Promise<string | undefined>;
  /** Added to `GET /healthz`'s `{ ok: true }`: the version, commit and deploy id this process runs (`readRevision`), which the git-push deploy hook checks. */
  health?: { version?: string; commit?: string; deploy?: string };
};

type Handler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;
type Routes = Record<string, Handler | Partial<Record<"GET" | "POST" | "PATCH" | "DELETE", Handler>>>;

export function createRoutes(opts: ApiOptions): Routes {
  const { scheduler, store } = opts;
  const token = opts.token?.trim() ?? "";

  const guard =
    (h: Handler): Handler =>
    async (req) => {
      if (!isOperator(req, token)) return error(401, "unauthorized");
      try {
        return await h(req);
      } catch (e) {
        return error(e instanceof NotFound ? 404 : 400, (e as Error).message ?? String(e));
      }
    };


  /** Who publishes: the app behind an app token, or the operator (then `app` comes from the body). */
  const publisher = async (req: Request, body: Record<string, unknown>): Promise<string> => {
    const fromBody = (): string => {
      if (typeof body.app !== "string" || !APP_RE.test(body.app)) throw new Error("app is required when publishing with the operator token");
      return body.app;
    };
    const caller = await identify(req, { token, appForToken: opts.appForToken });
    if (!caller) throw new Unauthorized();
    return caller === OPERATOR ? fromBody() : caller.app;
  };

  const withTask = (req: { params: Record<string, string> }): Task => taskOf(store, req);
  const validateModel = (task: Task, model: unknown) => checkTaskModel(opts, task, model);

  // Load, provision and register one app directory. Shared by both sync routes.
  const syncDir = async (dir: string): Promise<SyncSummary> => {
    const loaded = await (opts.load ?? loadManifest)(dir);
    const manifest = opts.resolve ? opts.resolve(loaded) : loaded;
    const extra = opts.onManifest ? await opts.onManifest(manifest) : undefined;
    return scheduler.syncManifest(Scheduler.schedulable(manifest), extra ?? []);
  };

  return {
    "/healthz": () => json({ ok: true, ...opts.health }),

    "/api/tasks/models": { GET: () => json({ ok: true, models: opts.runtimes?.tierOptions() ?? [] }) },

    // Narrow panel mutation, behind the same access perimeter as chat and terminal.
    // Never send the operator bearer token to the browser.
    "/api/panel/tasks/:id/model": {
      PATCH: async (req) => {
        if (!req.headers.get("origin") || !sameOrigin(req)) return error(403, "same-origin browser request required");
        return patchTaskModel(opts, req);
      },
    },

    "/api/tasks": {
      GET: () => json({ ok: true, tasks: store.listTasks().map(view) }),
      POST: guard(async (req) => {
        const input = parseCreate(fields(await req.json(), "the body"));
        return json({ ok: true, task: view(scheduler.addTask(input)) }, 201);
      }),
    },

    "/api/tasks/:id": {
      GET: (req) => safe(() => json({ ok: true, task: view(withTask(req)) })),
      PATCH: guard(async (req) => {
        const task = withTask(req);
        const body = fields(await req.json(), "the body");
        validateModel(task, body.model);
        return json({ ok: true, task: view(scheduler.patchTask(task.id, parsePatch(body))) });
      }),
      DELETE: guard((req) => {
        const task = withTask(req);
        scheduler.removeTask(task.id);
        return json({ ok: true });
      }),
    },

    "/api/tasks/:id/run": {
      POST: guard((req) => {
        const task = withTask(req);
        const started = scheduler.runNow(task.id);
        return json({ ok: true, started, task: view(store.getTask(task.id) ?? task) }, started ? 202 : 409);
      }),
    },

    "/api/tasks/:id/runs": {
      GET: (req) =>
        safe(() => {
          const task = withTask(req);
          const limit = Number(new URL(req.url).searchParams.get("limit") ?? 50);
          return json({ ok: true, runs: store.listRuns(task.id, Number.isFinite(limit) ? limit : 50) });
        }),
    },

    // The workspace-wide sync: what boot does, on demand. A directory that appeared after
    // boot is registered here; one whose manifest fails is reported and skipped, the rest
    // still sync; one that disappeared is forgotten and reported under `gone`. Only apps the scheduler already knows can use the per-app route below.
    "/api/apps/sync": {
      POST: guard(async () => {
        const dirs = opts.discover ? await opts.discover() : [];
        const synced: SyncSummary[] = [];
        const skipped: { dir: string; error: string }[] = [];
        for (const dir of dirs) {
          try {
            synced.push(await syncDir(dir));
          } catch (e) {
            skipped.push({ dir, error: (e as Error).message ?? String(e) });
          }
        }
        // An app the scheduler knows but discovery no longer lists has left the workspace
        // (directory or symlink removed). Its manifest must really be missing: a directory
        // whose manifest merely failed to parse is reported in `skipped` and stays registered.
        // A leftover (tasks in the store, no directory seen since boot) is gone the same way,
        // unless a skipped directory carries its name.
        const gone: SyncSummary[] = [];
        if (opts.discover) {
          const seen = new Set(synced.map((s) => s.app));
          const skippedDirs = new Set(skipped.map((s) => s.dir));
          const skippedNames = new Set(skipped.map((s) => basename(s.dir)));
          for (const app of [...scheduler.apps(), ...scheduler.leftovers()]) {
            const dir = scheduler.appDir(app);
            if (seen.has(app) || (dir ? skippedDirs.has(dir) || (await Bun.file(join(dir, "space.yaml")).exists()) : skippedNames.has(app))) continue;
            const summary = scheduler.forget(app);
            if (!summary) continue;
            if (opts.onGone) await opts.onGone(app);
            gone.push(summary);
          }
        }
        return json({ ok: true, synced, skipped, gone });
      }),
    },

    "/api/events": {
      GET: (req) => {
        const q = new URL(req.url).searchParams;
        const limit = Number(q.get("limit") ?? 50);
        return json({ ok: true, events: store.listEvents({ limit: Number.isFinite(limit) ? limit : 50, name: q.get("name") ?? undefined, app: q.get("app") ?? undefined }).map(eventView) });
      },
      POST: async (req) => {
        try {
          const body = await bodyFields(req);
          if (!body || typeof body !== "object") return error(400, "body must be a JSON object");
          const app = await publisher(req, body);
          const { event, matched } = scheduler.publish(parseEventInput(app, body));
          return json({ ok: true, event: eventView(event), matched: matched.map((t) => `${t.app}/${t.name}`) }, 202);
        } catch (e) {
          if (e instanceof Unauthorized) return error(401, "unauthorized");
          return error(400, (e as Error).message ?? String(e));
        }
      },
    },

    "/api/apps/:app/sync": {
      POST: guard(async (req) => {
        const app = req.params.app ?? "";
        const dir = scheduler.appDir(app);
        if (!dir) return error(404, `unknown app: ${app}; POST /api/apps/sync registers new directories`);
        const loaded = await (opts.load ?? loadManifest)(dir);
        if (loaded.app !== app) return error(400, `manifest in ${dir} names app "${loaded.app}", expected "${app}"`);
        return json({ ok: true, sync: await syncDir(dir) });
      }),
    },
  };
}

/**
 * The task routes a hub reads for its Tasks page (peers/serve.ts puts the hub token in front):
 * this space's tasks, a task's runs, the models a task can run on here, and one task's model
 * override. Nothing else of a task changes from afar.
 */
export function createPeerTaskRoutes(opts: ApiOptions): Routes {
  const local = createRoutes(opts) as Record<string, Partial<Record<"GET" | "PATCH", Handler>>>;
  return {
    "/api/peer/tasks": { GET: local["/api/tasks"]!.GET! },
    "/api/peer/tasks/models": { GET: local["/api/tasks/models"]!.GET! },
    "/api/peer/tasks/:id": { GET: local["/api/tasks/:id"]!.GET! },
    "/api/peer/tasks/:id/runs": { GET: local["/api/tasks/:id/runs"]!.GET! },
    "/api/peer/tasks/:id/model": { PATCH: (req) => patchTaskModel(opts, req) },
  };
}

// ---------------------------------------------------------------- helpers

class NotFound extends Error {}

function taskOf(store: Store, req: { params: Record<string, string> }): Task {
  const task = store.getTask(req.params.id ?? "");
  if (!task) throw new NotFound(`unknown task: ${req.params.id}`);
  return task;
}

function checkTaskModel(opts: ApiOptions, task: Task, model: unknown): void {
  if (model === undefined || model === null) return;
  assertTaskModel(model);
  if (!taskSupportsModel(task)) throw new Error("this task has not opted in to model selection");
  if (!opts.runtimes) throw new Error("model runtimes are unavailable");
  const { runtime } = opts.runtimes.resolve(model);
  const operation = task.target.kind === "agent" ? "agent" : "complete";
  if (!runtime.capabilities[operation]) throw new Error(`runtime ${runtime.name} does not support ${operation}`);
}

/** Sets or clears one task's model override from a `{ model }` body; the caller has checked who asks. */
async function patchTaskModel(opts: ApiOptions, req: Request & { params: Record<string, string> }): Promise<Response> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return error(415, "application/json required");
  try {
    const task = taskOf(opts.store, req);
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !("model" in body)) throw new Error("only model may be changed here");
    checkTaskModel(opts, task, body.model);
    return json({ ok: true, task: view(opts.scheduler.patchTask(task.id, parsePatch(body))) });
  } catch (e) {
    return error(e instanceof NotFound ? 404 : 400, (e as Error).message);
  }
}

const APP_RE = /^[a-z0-9][a-z0-9._-]*$/i;

function safe(fn: () => Response): Response {
  try {
    return fn();
  } catch (e) {
    return e instanceof NotFound ? error(404, e.message) : error(400, (e as Error).message ?? String(e));
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function error(status: number, message: string): Response {
  return json({ ok: false, error: message }, status);
}

/** What the API shows: base fields, effective values, and state. */
export function view(task: Task) {
  return {
    id: task.id,
    app: task.app,
    name: task.name,
    description: task.description,
    source: task.source,
    orphaned: task.orphaned,
    enabled: effectiveEnabled(task),
    schedule: effectiveSchedule(task),
    target: task.target,
    model: effectiveTaskModel(task),
    modelSelectable: taskSupportsModel(task),
    timeoutMs: task.timeoutMs,
    notify: task.notify,
    triggers: task.triggers ?? [],
    overrides: task.overrides,
    base: { enabled: task.enabled, schedule: task.schedule, model: baseTaskModel(task) },
    state: {
      ...task.state,
      nextRunAt: iso(task.state.nextRunAt),
      runningAt: iso(task.state.runningAt),
      lastRunAt: iso(task.state.lastRunAt),
      pending: task.state.pending ? { events: task.state.pending.eventIds.length, dueAt: iso(task.state.pending.dueAt) } : undefined,
    },
    createdAt: iso(task.createdAt),
    updatedAt: iso(task.updatedAt),
  };
}

function iso(ms?: number): string | undefined {
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

function eventView(e: SpaceEvent) {
  return { id: e.id, ...eventPayload(e) };
}

function parseSchedule(raw: unknown): Schedule {
  if (typeof raw !== "object" || raw === null) throw new Error("schedule must be an object");
  const s = raw as Record<string, unknown>;
  switch (s.kind) {
    case "manual":
      return { kind: "manual" };
    case "at":
      if (typeof s.at !== "string") throw new Error("schedule.at must be a string");
      return { kind: "at", at: s.at };
    case "every":
      if (typeof s.everyMs !== "number") throw new Error("schedule.everyMs must be a number");
      return { kind: "every", everyMs: s.everyMs };
    case "cron":
      if (typeof s.expr !== "string") throw new Error("schedule.expr must be a string");
      if (s.tz !== undefined && typeof s.tz !== "string") throw new Error("schedule.tz must be a string");
      return { kind: "cron", expr: s.expr, ...(s.tz ? { tz: s.tz } : {}) };
    default:
      throw new Error("schedule.kind must be at, every, cron or manual");
  }
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const nonEmpty: Decoder<string> = (raw, path) => (typeof raw === "string" && raw.trim() ? raw : fail(path, "must be a nonempty command"));
const toolList: Decoder<string[]> = (raw, path) => (Array.isArray(raw) && raw.every((t) => typeof t === "string" && t.trim()) ? (raw as string[]) : fail(path, "must be a list of strings"));
const permissionMode: Decoder<PermissionMode | undefined> = (raw, path) => parsePermissionMode(raw, path);
/** The method of an http target: upper-cased as a manifest's is; absent is GET, what fetch does without one. */
const method: Decoder<(typeof METHODS)[number]> = (raw, path) => {
  if (raw === undefined) return "GET";
  const m = typeof raw === "string" ? raw.toUpperCase() : "";
  return (METHODS as readonly string[]).includes(m) ? (m as (typeof METHODS)[number]) : fail(path, `must be one of ${METHODS.join(", ")}`);
};

/** An API task's target, by its kind: the fields each kind's runner reads, checked here rather than at its first run. */
const apiTarget: Decoder<Target> = tagged("kind", {
  http: object({ kind: (): "http" => "http", method, url: string, headers: optional(record(string)), body: unknown, model: optional(string) }),
  command: object({ kind: (): "command" => "command", command: string, cwd: optional(string), env: optional(record(string)), model: optional(string) }),
  agent: object({
    kind: (): "agent" => "agent",
    runtime: string,
    prompt: string,
    cwd: optional(string),
    model: optional(string),
    permissionMode,
    tools: optional(toolList),
    verify: optional(nonEmpty),
  }),
});

function parseCreate(body: Fields): TaskCreate {
  if (typeof body.app !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(body.app)) throw new Error("app is required");
  if (typeof body.name !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(body.name)) throw new Error("name is required");
  if (typeof body.target !== "object" || body.target === null || !("kind" in body.target)) throw new Error("target is required");
  const target = apiTarget(body.target, "target");
  // Triggers use the manifest shape ({ event, filter, debounce, maxWait }); a task with triggers may omit the schedule.
  const triggers = body.triggers === undefined ? undefined : parseTriggers(body.triggers, `task ${body.name}`);
  return {
    app: body.app,
    name: body.name,
    description: typeof body.description === "string" ? body.description : undefined,
    schedule: body.schedule === undefined && triggers?.length ? { kind: "manual" } : parseSchedule(body.schedule),
    target,
    ...(triggers?.length ? { triggers } : {}),
    timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
    enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
    source: "api",
  };
}

function parsePatch(body: Record<string, unknown>): TaskPatch {
  const patch: TaskPatch = {};
  if ("enabled" in body) {
    if (body.enabled !== null && typeof body.enabled !== "boolean") throw new Error("enabled must be boolean or null");
    patch.enabled = body.enabled as boolean | null;
  }
  if ("schedule" in body) patch.schedule = body.schedule === null ? null : parseSchedule(body.schedule);
  if ("model" in body) {
    if (body.model !== null) assertTaskModel(body.model);
    patch.model = body.model as string | null;
  }
  return patch;
}
