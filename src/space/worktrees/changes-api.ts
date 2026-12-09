import { bearer } from "../auth.ts";
import { bodyFields } from "../decode.ts";
import type { WorktreeCaller } from "./api.ts";
import { type CommentService, commentView } from "./comments.ts";
import { readDiff } from "./diff.ts";
import { WorktreeError, type WorktreeService } from "./service.ts";
import type { Worktree } from "./store.ts";

/**
 * The Changes routes (docs/worktrees.md#changes): a worktree's diff, and the person's comments on
 * it with the send that carries them to the topic's agent.
 *
 *   GET    /api/worktrees/:id/diff?path=…            owner/token → { ok, diff } (`path` repeatable: only those files)
 *   GET    /api/worktrees/:id/comments               owner → { ok, comments }
 *   POST   /api/worktrees/:id/comments               owner { path, oldPath?, side, start, end, body } → 201 { ok, comment }
 *   PATCH  /api/worktrees/:id/comments/:cid          owner { body } → { ok, comment } (a sent one becomes a draft)
 *   DELETE /api/worktrees/:id/comments/:cid          owner → { ok: true }
 *   POST   /api/worktrees/:id/comments/send          owner → { ok, order, topic, sent, topicState, message, comments }
 *
 * The diff is read like the worktree itself: the owner any, a turn's run token its topic's or its
 * delegation's. Comments are the person's: a run token is refused.
 */

type Handler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;

export type ChangesApiOptions = {
  service: WorktreeService;
  comments: CommentService;
  runCaller: (token: string) => WorktreeCaller | "stale" | undefined;
  owner: (req: Request) => Promise<Response | undefined>;
};

export function createChangesRoutes(opts: ChangesApiOptions): Record<string, Partial<Record<"GET" | "POST" | "PATCH" | "DELETE", Handler>>> {
  const route =
    (h: (req: Request & { params: Record<string, string> }, w: Worktree) => Response | Promise<Response>, ownerOnly = false): Handler =>
    async (req) => {
      const t = bearer(req);
      const run = t ? opts.runCaller(t) : undefined;
      if (run === "stale") return error(401, "this run token is not valid any more: it works only while its turn runs");
      if (run && ownerOnly) return error(403, "comments on a diff are the person's");
      if (!run) {
        const refused = await opts.owner(req);
        if (refused) return refused;
      }
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) throw new WorktreeError(400, "the id must be a worktree's number");
        const w = opts.service.get(id);
        if (!w) throw new WorktreeError(404, `unknown worktree ${id}`);
        if (run && !((run.topicId !== null && w.topicId === run.topicId) || (run.delegationId !== null && w.delegationId === run.delegationId))) throw new WorktreeError(403, `worktree #${id} belongs to another topic`);
        return await h(req, w);
      } catch (e) {
        if (e instanceof WorktreeError) return json({ ok: false, error: e.message, ...(e.reason ? { reason: e.reason } : {}) }, e.status);
        return error(500, (e as Error).message ?? String(e));
      }
    };
  const commentId = (req: { params: Record<string, string> }) => {
    const id = Number(req.params.cid);
    if (!Number.isInteger(id) || id <= 0) throw new WorktreeError(400, "the comment id must be a number");
    return id;
  };
  return {
    "/api/worktrees/:id/diff": {
      GET: route(async (req, w) => {
        const only = new URL(req.url).searchParams.getAll("path").filter(Boolean);
        return json({ ok: true, diff: await readDiff(w, only.length ? { only } : {}) });
      }),
    },
    "/api/worktrees/:id/comments": {
      GET: route((_req, w) => json({ ok: true, comments: opts.comments.list(w).map(commentView) }), true),
      POST: route(async (req, w) => {
        const b = await bodyFields(req);
        if (!b) return error(400, "the body must be JSON { path, oldPath?, side, start, end, body }");
        const str = (k: string) => {
          const v = b[k];
          return typeof v === "string" ? v : "";
        };
        const side = b.side === "old" ? "old" : b.side === "new" || b.side === undefined ? "new" : null;
        if (side === null) return error(400, "side must be old or new");
        const start = Number(b.start);
        const end = b.end === undefined ? start : Number(b.end);
        const c = await opts.comments.add(w, { path: str("path"), ...(str("oldPath") ? { oldPath: str("oldPath") } : {}), side, startLine: start, endLine: end, body: str("body") });
        return json({ ok: true, comment: commentView(c) }, 201);
      }, true),
    },
    "/api/worktrees/:id/comments/send": {
      POST: route(async (_req, w) => {
        const r = await opts.comments.send(w);
        return json({ ok: true, ...r, comments: opts.comments.list(w).map(commentView) });
      }, true),
    },
    "/api/worktrees/:id/comments/:cid": {
      PATCH: route(async (req, w) => {
        const b = await bodyFields(req);
        if (!b || typeof b.body !== "string") return error(400, "the body must be JSON { body }");
        return json({ ok: true, comment: commentView(opts.comments.edit(w, commentId(req), b.body)) });
      }, true),
      DELETE: route((req, w) => {
        opts.comments.remove(w, commentId(req));
        return json({ ok: true });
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
