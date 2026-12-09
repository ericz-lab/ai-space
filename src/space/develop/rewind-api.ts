import { bodyFields } from "../decode.ts";
import { RewindError } from "./rewind.ts";
import { REWIND_WHATS, type RewindService, type RewindWhat } from "./rewind-service.ts";
import { DevelopError } from "./service.ts";

/**
 * The routes of checkpoints and rewind (docs/develop.md#checkpoints-and-rewind), the owner's only like
 * the page's other routes: an app's token, a turn's run token or any other credential is refused (403).
 *
 *   GET  /api/develop/sessions/:id/rewind            { git, points, rewinds, open }: restore points newest first, the recent rewinds, the one Undo can take back
 *   POST /api/develop/sessions/:id/rewind/preview    { turn? | point? } → { preview }: what each choice would do, and why one cannot
 *   POST /api/develop/sessions/:id/rewind            { turn, what: files|conversation|both, expect? } → { record, exact, differ }
 *   POST /api/develop/sessions/:id/rewind/undo       → { record, exact, differ }: the last rewind, while no turn started since
 *   POST /api/develop/sessions/:id/restore           { point: "turn:<n>"|"undo:<k>", expect? } → { record, exact, differ }: files only
 *   POST /api/develop/sessions/:id/snapshots/prune   { all? } → { removed }
 *
 * `turn` is the id of the person's message in the transcript (Claude Code's `uuid`), `expect` the
 * preview's tree of the files then (`plan.now`): the files changed since are refused (409 `changed`).
 * Refusals answer 409 with `reason` (`running`, `in-progress`, `conflicts`, `branch-changed`,
 * `history-moved`, `submodule`, `sparse`, `ignored-in-the-way`, `not-git`, `no-snapshot`, `runtime`, …).
 */

type Handler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;
type Routes = Record<string, Partial<Record<"GET" | "POST", Handler>>>;

export type DevelopRewindApiOptions = {
  rewind: RewindService;
  /** `null` for the owner; anything else is refused. Absent: everyone is the owner. */
  callerApp?: (req: Request) => Promise<string | null>;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: status < 400, ...(body as object) }), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
const error = (status: number, message: string, reason?: string) => json({ error: message, ...(reason ? { reason } : {}) }, status);

const UUID_RE = /^[A-Za-z0-9-]{1,80}$/;
const POINT_RE = /^(turn|undo):[1-9]\d{0,9}$/;
const TREE_RE = /^[0-9a-f]{40,64}$/;

export function createDevelopRewindRoutes(opts: DevelopRewindApiOptions): Routes {
  const { rewind } = opts;
  const owner =
    (h: (req: Request & { params: Record<string, string> }, id: number) => Response | Promise<Response>): Handler =>
    async (req) => {
      if (opts.callerApp && (await opts.callerApp(req)) !== null) return error(403, "the Develop page is the owner's");
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) return error(400, `not an id: ${req.params.id}`);
      try {
        return await h(req, id);
      } catch (e) {
        if (e instanceof RewindError) return error(e.status, e.message, e.reason);
        if (e instanceof DevelopError) return error(e.status, e.message);
        return error(500, (e as Error).message || String(e));
      }
    };
  const body = async (req: Request) => {
    const b = await bodyFields(req);
    if (!b) throw new RewindError(400, "body must be a JSON object", "body");
    return b;
  };
  const turnOf = (v: unknown): string | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string" || !UUID_RE.test(v)) throw new RewindError(400, "turn must be the id of a message of yours", "body");
    return v;
  };
  const pointOf = (v: unknown): string | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string" || !POINT_RE.test(v)) throw new RewindError(400, "point must be turn:<n> or undo:<k>", "body");
    return v;
  };
  const expectOf = (v: unknown): string | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string" || !TREE_RE.test(v)) throw new RewindError(400, "expect must be the preview's tree id", "body");
    return v;
  };

  return {
    "/api/develop/sessions/:id/rewind": {
      GET: owner(async (_req, id) => json(await rewind.points(id))),
      POST: owner(async (req, id) => {
        const b = await body(req);
        const turn = turnOf(b.turn);
        if (!turn) return error(400, "turn is required: the id of the message of yours to go back to before");
        if (!(REWIND_WHATS as readonly unknown[]).includes(b.what)) return error(400, `what must be one of ${REWIND_WHATS.join(", ")}`);
        const expect = expectOf(b.expect);
        return json(await rewind.rewind(id, { turn, what: b.what as RewindWhat, ...(expect ? { expect } : {}) }));
      }),
    },
    "/api/develop/sessions/:id/rewind/preview": {
      POST: owner(async (req, id) => {
        const b = await body(req);
        const turn = turnOf(b.turn);
        const point = pointOf(b.point);
        if (!turn === !point) return error(400, "name either turn (a message of yours) or point (a restore point)");
        const { top: _top, target, resumeAt: _at, ...preview } = await rewind.preview(id, turn ? { turn } : { point: point! });
        return json({ preview: { ...preview, target: target ? { id: target.id, kind: target.kind, n: target.n, at: target.at, trigger: target.trigger } : null } });
      }),
    },
    "/api/develop/sessions/:id/rewind/undo": {
      POST: owner(async (_req, id) => json(await rewind.undo(id))),
    },
    "/api/develop/sessions/:id/restore": {
      POST: owner(async (req, id) => {
        const b = await body(req);
        const point = pointOf(b.point);
        if (!point) return error(400, "point is required: turn:<n> or undo:<k>");
        return json(await rewind.restorePoint(id, point, expectOf(b.expect)));
      }),
    },
    "/api/develop/sessions/:id/snapshots/prune": {
      POST: owner(async (req, id) => {
        const b = (await bodyFields(req)) ?? {};
        if (b.all !== undefined && typeof b.all !== "boolean") return error(400, "all must be true or false");
        return json(await rewind.prune(id, b.all === true));
      }),
    },
  };
}
