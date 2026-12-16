import type { BackupStore, BackupSummary } from "./store.ts";
import type { BackupTarget } from "./target.ts";
import { isOperator } from "../../auth/caller.ts";
import { error as routeError, json as routeJson, type Handler } from "../../http.ts";

/**
 * HTTP surface for backups, merged into the Space API routes.
 *
 *   GET  /api/backups                `enabled` (false: no target, backups are off), then every app: last snapshot, last ok, last verified, next run; `stale` when the
 *                                    last good snapshot is older than the limit, `retired` when no task will
 *                                    refresh it (the app left the workspace, opted out, or its task is disabled) and its snapshots are history
 *   GET  /api/apps/:app/backups      one app's snapshots, newest first
 *   POST /api/apps/:app/backups      run the app's backup task now
 *
 * The POST requires `Authorization: Bearer <token>` when a token is configured.
 */

export type BackupApiOptions = {
  store: BackupStore;
  target?: BackupTarget;
  /** False when no target is configured: backups are off and no task is registered. */
  enabled?: boolean;
  token?: string;
  /** A last successful snapshot older than this is reported `stale`. */
  maxAgeMs: number;
  /** The app's backup task, when the scheduler has one; `orphaned` once the app left the workspace. */
  taskFor: (app: string) => { id: string; nextRunAt?: number; enabled: boolean; orphaned?: boolean } | undefined;
  runNow: (taskId: string) => boolean;
  /** Every app that has a backup task, so apps without a snapshot yet still appear. */
  apps: () => string[];
  now?: () => number;
};

type Routes = Record<string, Handler | Partial<Record<"GET" | "POST", Handler>>>;

export type BackupView = BackupSummary & {
  /** The last good snapshot is older than the limit, and a task should have refreshed it. Never true for a retired app. */
  stale: boolean;
  /** No backup task will run: the app left the workspace (task orphaned), opted out, or the person disabled its task. The snapshots stay as history. */
  retired: boolean;
  taskId?: string;
  nextRunAt?: number;
  enabled?: boolean;
};

export function createBackupRoutes(opts: BackupApiOptions): Routes {
  const token = opts.token?.trim() ?? "";
  const guard =
    (h: Handler): Handler =>
    async (req) => {
      if (!isOperator(req, token)) return error(401, "unauthorized");
      try {
        return await h(req);
      } catch (e) {
        return error(400, (e as Error).message ?? String(e));
      }
    };

  const overview = async (): Promise<BackupView[]> => {
    const now = (opts.now ?? Date.now)();
    const byApp = new Map((await opts.store.summary()).map((s) => [s.app, s]));
    const apps = new Set([...byApp.keys(), ...opts.apps()]);
    return [...apps].sort().map((app) => {
      const s = byApp.get(app) ?? { app, count: 0 };
      const task = opts.taskFor(app);
      // A disabled task is the person's choice, as `backup-verify` treats it: nothing should have refreshed the snapshot.
      const retired = !task || task.orphaned === true || !task.enabled;
      return {
        ...s,
        stale: !retired && (s.lastOkAt === undefined || now - s.lastOkAt > opts.maxAgeMs),
        retired,
        ...(task ? { taskId: task.id, nextRunAt: task.nextRunAt, enabled: task.enabled } : {}),
      };
    });
  };

  return {
    "/api/backups": {
      GET: async () => json({ ok: true, enabled: opts.enabled ?? true, target: opts.target?.url ?? null, maxAgeHours: Math.round(opts.maxAgeMs / 3600_000), backups: await overview(), asOf: new Date().toISOString() }),
    },
    "/api/apps/:app/backups": {
      GET: async (req) => {
        const app = req.params.app ?? "";
        const task = opts.taskFor(app);
        return json({ ok: true, app, ...(task ? { taskId: task.id, nextRunAt: task.nextRunAt, enabled: task.enabled } : {}), snapshots: await opts.store.list(app) });
      },
      POST: guard(async (req) => {
        const app = req.params.app ?? "";
        const task = opts.taskFor(app);
        if (!task) return error(404, `${app} has no backup task`);
        if (!opts.runNow(task.id)) return error(409, "backup already running");
        return json({ ok: true, taskId: task.id, started: true }, 202);
      }),
    },
  };
}

// These routes answer pretty-printed JSON, as they always have: people read them with curl.
const json = (body: unknown, status = 200) => routeJson(body, { status, pretty: true });
const error = (status: number, message: string) => routeError(status, message, { pretty: true });
