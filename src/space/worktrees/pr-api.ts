import { bearer } from "../auth.ts";
import { bodyFields } from "../decode.ts";
import { type WorktreeApiOptions, mine } from "./api.ts";
import type { WorktreePrs } from "./pr-service.ts";
import { WorktreeError } from "./service.ts";
import type { Worktree } from "./store.ts";

/**
 * The routes of a worktree's pull request (docs/worktrees.md#pull-requests), under the gate's `self`
 * policy like the other worktree routes:
 *
 *   POST /api/worktrees/:id/pr/refresh   owner/token → { ok, pr }  (looked up now)
 *   POST /api/worktrees/:id/pr/send      owner { what: "checks" | "comments" } → { ok, order, checks? | comments? }
 *
 * A run token reaches the worktrees of its own topic or delegation and may refresh; sending into a
 * topic is the person's (a turn would be writing to itself).
 */

type Handler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;

export type WorktreePrApiOptions = Omit<WorktreeApiOptions, "service"> & {
  prs: WorktreePrs;
  /** The worktree, for the reach check. */
  worktree: (id: number) => Worktree | undefined;
};

export function createWorktreePrRoutes(opts: WorktreePrApiOptions): Record<string, Partial<Record<"POST", Handler>>> {
  const route =
    (h: (id: number, req: Request) => Promise<Response>, ownerOnly: boolean): Handler =>
    async (req) => {
      const t = bearer(req);
      const run = t ? opts.runCaller(t) : undefined;
      if (run === "stale") return error(401, "this run token is not valid any more: it works only while its turn runs");
      if (!run) {
        const refused = await opts.owner(req);
        if (refused) return refused;
      } else if (ownerOnly) return error(403, "only the person sends a pull request's checks or comments to the agent");
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) throw new WorktreeError(400, "the id must be a worktree's number");
        const w = opts.worktree(id);
        if (!w) throw new WorktreeError(404, `unknown worktree ${id}`);
        if (run && !mine(run, w)) throw new WorktreeError(403, `worktree #${id} belongs to another topic`);
        return await h(id, req);
      } catch (e) {
        if (e instanceof WorktreeError) return json({ ok: false, error: e.message, ...(e.reason ? { reason: e.reason } : {}) }, e.status);
        return error(500, (e as Error).message ?? String(e));
      }
    };
  return {
    "/api/worktrees/:id/pr/refresh": {
      POST: route(async (id) => json({ ok: true, pr: await opts.prs.refresh(id) }), false),
    },
    "/api/worktrees/:id/pr/send": {
      POST: route(async (id, req) => {
        const body = await bodyFields(req);
        const what = body?.what;
        if (what === "checks") return json({ ok: true, ...(await opts.prs.sendFailingChecks(id)) });
        if (what === "comments") return json({ ok: true, ...(await opts.prs.sendReviewComments(id)) });
        return error(400, 'the body must be JSON { what: "checks" | "comments" }');
      }, true),
    },
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

function error(status: number, message: string): Response {
  return json({ ok: false, error: message }, status);
}
