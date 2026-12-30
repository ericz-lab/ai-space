import { bearer } from "../auth/caller.ts";
import { bodyFields } from "../decode.ts";
import type { Worktree } from "./store.ts";
import { type WorktreeBinding, WorktreeError, type WorktreeService } from "./service.ts";
import { error, json, type Handler } from "../http.ts";

/**
 * The worktree routes (docs/worktrees.md#routes). The owner (the panel, the operator's token) reads
 * and removes every worktree; an agent's turn comes with its `SPACE_RUN_TOKEN` (`space worktree`
 * sends it) and reaches the worktrees of its own topic, or of its delegation when it has no topic,
 * and what it adds is bound to them. A turn of neither reaches every worktree.
 *
 *   GET    /api/worktrees?topic=&delegation=&all=1   owner/token → { ok, worktrees } (newest first, with status; `all`: removed too)
 *   POST   /api/worktrees                            owner/token { repo, name?, base?, topic? (owner only) } → 201 { ok, worktree, fetched, warning? }
 *   GET    /api/worktrees/sweep                      owner → { ok, worktrees } (each with `sweep`: why it can go)
 *   GET    /api/worktrees/:id                        owner/token → { ok, worktree }
 *   DELETE /api/worktrees/:id?force=1                owner/token → { ok, worktree }; 409 `working`, `dirty`, `unheld-commits`, `in-progress` without force
 *
 * Under the gate's `self` policy, like the delegation routes: a run token is not a credential the
 * gate knows, and an app's token is refused here.
 */

/** A run token's turn, as the routes need it: what it may reach and what it binds. */
export type WorktreeCaller = WorktreeBinding;

export type WorktreeApiOptions = {
  service: WorktreeService;
  /** The turn a run token belongs to, bound to its topic and delegation; undefined for anything else. `stale` for an `srt_` token whose turn ended. */
  runCaller: (token: string) => WorktreeCaller | "stale" | undefined;
  /** Undefined when the request is the owner's; else the refusal. */
  owner: (req: Request) => Promise<Response | undefined>;
};

/** Making or removing a worktree may take minutes (git.ts `CHECKOUT_TIMEOUT_MS`), longer than the server lets a silent connection stay open. */
function mayTakeLong(req: Request, server: unknown): void {
  if (server && typeof server === "object" && "timeout" in server && typeof server.timeout === "function") server.timeout(req, 0);
}

export function createWorktreeRoutes(opts: WorktreeApiOptions): Record<string, Partial<Record<"GET" | "POST" | "DELETE", Handler>>> {
  /** The caller: a run's binding, the owner (null), or a refusal. */
  const who = async (req: Request, ownerOnly = false): Promise<WorktreeCaller | null | Response> => {
    const t = bearer(req);
    const run = t ? opts.runCaller(t) : undefined;
    if (run === "stale") return error(401, "this run token is not valid any more: it works only while its turn runs");
    if (run) return ownerOnly ? error(403, "only the person sees the sweep") : run;
    return (await opts.owner(req)) ?? null;
  };
  const route =
    (h: (req: Request & { params: Record<string, string> }, caller: WorktreeCaller | null, server?: unknown) => Response | Promise<Response>, ownerOnly = false): Handler =>
    async (req, server) => {
      const caller = await who(req, ownerOnly);
      if (caller instanceof Response) return caller;
      try {
        return await h(req, caller, server);
      } catch (e) {
        if (e instanceof WorktreeError) return json({ ok: false, error: e.message, ...(e.reason ? { reason: e.reason } : {}) }, e.status);
        return error(500, (e as Error).message ?? String(e));
      }
    };
  /** A worktree the caller may reach: any for the owner, its topic's or its delegation's for a run. */
  const reach = (caller: WorktreeCaller | null, id: number): Worktree => {
    const w = opts.service.get(id);
    if (!w) throw new WorktreeError(404, `unknown worktree ${id}`);
    if (caller && !mine(caller, w)) throw new WorktreeError(403, `worktree #${id} belongs to another topic`);
    return w;
  };
  const idOf = (req: { params: Record<string, string> }) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new WorktreeError(400, "the id must be a worktree's number");
    return id;
  };
  return {
    "/api/worktrees": {
      GET: route(async (req, caller) => {
        const q = new URL(req.url).searchParams;
        const removed = q.get("all") === "1";
        const num = (k: string) => {
          const raw = q.get(k);
          if (raw === null || raw === "") return undefined;
          const n = Number(raw);
          if (!Number.isInteger(n) || n <= 0) throw new WorktreeError(400, `${k} must be a number`);
          return n;
        };
        let rows: Worktree[];
        // A run: its topic's, else its delegation's, whatever is asked.
        if (caller && caller.topicId !== null) rows = opts.service.list({ topicId: caller.topicId, removed });
        else if (caller && caller.delegationId !== null) rows = opts.service.list({ delegationId: caller.delegationId, removed });
        else {
          const topic = num("topic");
          const delegation = num("delegation");
          rows = opts.service.list({ ...(topic !== undefined ? { topicId: topic } : {}), ...(delegation !== undefined ? { delegationId: delegation } : {}), removed });
        }
        return json({ ok: true, worktrees: await Promise.all(rows.map((w) => opts.service.view(w))) });
      }),
      POST: route(async (req, caller, server) => {
        mayTakeLong(req, server);
        const body = await bodyFields(req);
        if (!body) return error(400, "the body must be JSON { repo, name?, base? }");
        const str = (k: string) => {
          const v = body[k];
          if (v === undefined || v === null) return undefined;
          if (typeof v !== "string") throw new WorktreeError(400, `${k} must be a string`);
          return v;
        };
        let binding: WorktreeBinding;
        if (caller) {
          if (body.topic !== undefined) return error(403, "a turn's worktree belongs to its own topic; topic is the person's to give");
          binding = caller;
        } else {
          const topic = body.topic === undefined || body.topic === null ? null : Number(body.topic);
          if (topic !== null && (!Number.isInteger(topic) || topic <= 0)) return error(400, "topic must be a topic's number");
          binding = { topicId: topic, delegationId: null, agent: null };
        }
        const name = str("name");
        const base = str("base");
        const r = await opts.service.add({ repo: str("repo") ?? "", ...(name !== undefined ? { name } : {}), ...(base !== undefined ? { base } : {}) }, binding);
        return json({ ok: true, worktree: await opts.service.view(r.worktree), fetched: r.fetched, ...(r.warning ? { warning: r.warning } : {}) }, 201);
      }),
    },
    "/api/worktrees/sweep": {
      GET: route(async () => json({ ok: true, worktrees: await opts.service.sweep() }), true),
    },
    "/api/worktrees/:id": {
      GET: route(async (req, caller) => json({ ok: true, worktree: await opts.service.view(reach(caller, idOf(req))) })),
      DELETE: route(async (req, caller, server) => {
        mayTakeLong(req, server);
        const w = reach(caller, idOf(req));
        const force = new URL(req.url).searchParams.get("force") === "1";
        return json({ ok: true, worktree: await opts.service.view(await opts.service.remove(w.id, { force, by: caller })) });
      }),
    },
  };
}

/** Whether a worktree is the run's: same topic, or same delegation; any for a run of neither. */
export function mine(caller: WorktreeCaller, w: Worktree): boolean {
  return (caller.topicId === null && caller.delegationId === null) || (caller.topicId !== null && w.topicId === caller.topicId) || (caller.delegationId !== null && w.delegationId === caller.delegationId);
}
