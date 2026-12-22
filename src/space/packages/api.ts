import { isOperator } from "../auth/caller.ts";
import { DEFAULT_ARCHIVE_LIMIT } from "./archive.ts";
import type { PackageInstaller } from "./install.ts";
import { RUNTIME_ACTIONS, RUNTIME_MODES, type PackageRuntime } from "./runtime.ts";
import type { PackageLifecycle } from "./lifecycle.ts";
import { bodyFields, fields } from "../decode.ts";
import type { Handler } from "../http.ts";

/** Operator-only installation. Trust roots are host configuration, never supplied by an upload. */
export function createPackageRoutes(opts: { installer: PackageInstaller; token: string; trustedKeys?: string[]; runtime?: PackageRuntime; lifecycle?: PackageLifecycle; activate?: (app: string) => Promise<void> }): Record<string, Record<string, Handler>> {
  // Response.json without no-store, not http.ts: moving would change these answers' headers.
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  const denied = (req: Request) => !isOperator(req, opts.token);
  let uploads = 0;
  return {
    "/api/packages": {
      GET: (req) => denied(req) ? json({ ok: false, error: "unauthorized" }, 401) : json({ ok: true, spaceId: opts.installer.store.spaceId, operations: opts.installer.store.list() }),
      POST: async (req) => {
        if (denied(req)) return json({ ok: false, error: "unauthorized" }, 401);
        const length = Number(req.headers.get("content-length"));
        if (length > DEFAULT_ARCHIVE_LIMIT) return json({ ok: false, error: "package upload exceeds byte limit" }, 413);
        const type = req.headers.get("content-type")?.split(";", 1)[0];
        if (type !== "application/octet-stream") return json({ ok: false, error: "send the package as application/octet-stream" }, 415);
        if (uploads >= 2) return json({ ok: false, error: "package uploads are busy" }, 429);
        uploads++;
        try {
          if (!req.body) throw new Error("package body is required");
          const reader = req.body.getReader();
          const chunks: Uint8Array[] = [];
          let total = 0;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.length;
              if (total > DEFAULT_ARCHIVE_LIMIT) { await reader.cancel(); return json({ ok: false, error: "package upload exceeds byte limit" }, 413); }
              chunks.push(value);
            }
          } finally { reader.releaseLock(); }
          const options = {
            id: req.headers.get("idempotency-key") ?? undefined, trustedKeys: opts.trustedKeys,
            allowUnsigned: req.headers.get("x-space-allow-unsigned") === "true",
          };
          if (req.headers.get("x-space-upgrade") === "true") {
            if (!opts.lifecycle) throw new Error("package lifecycle is unavailable");
            const change = await opts.lifecycle.upgrade(Buffer.concat(chunks, total), options);
            return json({ ok: change.state === "done", change }, change.state === "done" ? 200 : 409);
          }
          const operation = await opts.installer.install(Buffer.concat(chunks, total), options);
          if (operation.state === "installed" && opts.activate) {
            try { await opts.activate(operation.app); }
            catch (e) { return json({ ok: false, operation, activation: "failed", error: (e as Error).message }, 409); }
          }
          return json({ ok: operation.state !== "failed", operation }, operation.state === "failed" ? 409 : operation.state === "installing" ? 202 : 200);
        } catch (e) { return json({ ok: false, error: (e as Error).message }, 400); }
        finally { uploads--; }
      },
    },
    "/api/packages/changes": {
      GET: (req) => denied(req) ? json({ ok: false, error: "unauthorized" }, 401) : json({ ok: true, changes: opts.lifecycle?.list() ?? [] }),
    },
    "/api/packages/apps/:app/rollback": {
      POST: async (req) => {
        if (denied(req)) return json({ ok: false, error: "unauthorized" }, 401);
        try {
          if (!opts.lifecycle) throw new Error("package lifecycle is unavailable");
          const body = fields(await req.json(), "the body");
          if (typeof body.operationId !== "string") throw new Error("operationId of the retained version is required");
          const change = await opts.lifecycle.rollback(req.params.app!, body.operationId, req.headers.get("idempotency-key") ?? undefined);
          return json({ ok: change.state === "done", change }, change.state === "done" ? 200 : 409);
        } catch (e) { return json({ ok: false, error: (e as Error).message }, 409); }
      },
    },
    "/api/packages/apps/:app": {
      DELETE: async (req) => {
        if (denied(req)) return json({ ok: false, error: "unauthorized" }, 401);
        try {
          if (!opts.lifecycle) throw new Error("package lifecycle is unavailable");
          const change = await opts.lifecycle.uninstall(req.params.app!, req.headers.get("idempotency-key") ?? undefined);
          return json({ ok: change.state === "done", change, data: "retained" }, change.state === "done" ? 200 : 409);
        } catch (e) { return json({ ok: false, error: (e as Error).message }, 409); }
      },
    },
    "/api/packages/operations/:id": {
      GET: (req) => {
        if (denied(req)) return json({ ok: false, error: "unauthorized" }, 401);
        const operation = opts.installer.store.get(req.params.id!);
        return operation ? json({ ok: true, operation }) : json({ ok: false, error: "operation not found" }, 404);
      },
    },
    "/api/packages/apps/:app/runtime": {
      GET: (req) => {
        if (denied(req)) return json({ ok: false, error: "unauthorized" }, 401);
        const runtime = opts.runtime?.status(req.params.app!);
        return runtime ? json({ ok: true, runtime }) : json({ ok: false, error: "package runtime not found" }, 404);
      },
      // { action: start | stop | restart } and/or { mode: on-demand | background | standalone | default }; the mode is set first.
      POST: async (req) => {
        if (denied(req)) return json({ ok: false, error: "unauthorized" }, 401);
        const app = req.params.app!;
        const current = opts.runtime?.status(app);
        if (!opts.runtime || !current) return json({ ok: false, error: "package runtime not found" }, 404);
        if (current.kind !== "process") return json({ ok: false, error: `${app} has no process to control` }, 400);
        const body = (await bodyFields(req)) ?? {};
        const action = RUNTIME_ACTIONS.find((a) => a === body.action);
        const mode = RUNTIME_MODES.find((m) => m === body.mode);
        if (body.action !== undefined && !action) return json({ ok: false, error: `action must be one of ${RUNTIME_ACTIONS.join(", ")}` }, 400);
        if (body.mode !== undefined && !mode && body.mode !== "default") return json({ ok: false, error: `mode must be one of ${RUNTIME_MODES.join(", ")}, default` }, 400);
        if (!action && body.mode === undefined) return json({ ok: false, error: "action or mode is required" }, 400);
        try {
          if (body.mode !== undefined) await opts.runtime.configure(app, mode);
          if (action) await opts.runtime.control(app, action);
          return json({ ok: true, runtime: opts.runtime.status(app) });
        } catch (e) { return json({ ok: false, error: (e as Error).message, runtime: opts.runtime.status(app) }, 409); }
      },
    },
  };
}
