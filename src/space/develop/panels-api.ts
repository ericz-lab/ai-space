import { array, bodyFields, decodeValue, object, optional, string } from "../decode.ts";
import type { CheckPick } from "../worktrees/pr.ts";
import { WorktreeError } from "../worktrees/service.ts";
import { ChangesError, SCOPES, type Scope } from "./changes.ts";
import { commentView } from "./comments.ts";
import type { PanelService } from "./panels.ts";
import { PathError } from "./paths.ts";
import { DevelopError } from "./service.ts";
import { json as routeJson, type Handler } from "../http.ts";

/**
 * The routes of the Develop page's panels (docs/develop.md#panels), the owner's only like the page's
 * other routes (api.ts): an app's token, a turn's run token or any other credential is refused (403).
 *
 *   GET    /api/develop/sessions/:id/git                  { git: false } | { git: true, top, prefix, branch, head, upstream, ahead, behind, base, baseNote, changed, changedPaths, turns, pr }
 *   GET    /api/develop/sessions/:id/diff?scope=&turn=    { diff }: scope uncommitted (default), base or turn
 *   GET    /api/develop/sessions/:id/tree?path=           { tree }: one directory level
 *   GET    /api/develop/sessions/:id/file?path=[&raw=1|&download=1]   { file } (raw: a picture's bytes; download: any file, to save)
 *   GET    /api/develop/sessions/:id/comments             { comments }
 *   POST   /api/develop/sessions/:id/comments             { scope, turn?, path, oldPath?, side, start, end, body, seen? } → 201 { comment }; `seen`: the lines as shown (seen-lines.ts), 409 `stale` when they changed
 *   PATCH  /api/develop/sessions/:id/comments/:cid        { body } → { comment }
 *   DELETE /api/develop/sessions/:id/comments/:cid
 *   GET    /api/develop/sessions/:id/comments/message     { message, ids }: the drafts as one message, for the page to send
 *   POST   /api/develop/sessions/:id/comments/sent        { ids } → { sent, comments }: the page sent it
 *   GET    /api/develop/sessions/:id/pr                   { kind, branch, pr }: as last looked up
 *   POST   /api/develop/sessions/:id/pr/refresh           { kind, branch, pr }: looked up now
 *   POST   /api/develop/sessions/:id/pr/message           { what: checks | comments, checks?: [{ name, workflow? }] } → { message, count }
 *
 * A message is answered, not sent: the page sends it to the session as the person's own message is
 * sent, which is what makes it a steer while a turn runs and the next turn otherwise.
 */

/** The failing checks the person ticked to send. */
const picksDecoder = array(object({ name: string, workflow: optional(string) }));
type Routes = Record<string, Partial<Record<"GET" | "POST" | "PATCH" | "DELETE", Handler>>>;

export type DevelopPanelApiOptions = {
  panels: PanelService;
  /** `null` for the owner; anything else is refused. Absent: everyone is the owner. */
  callerApp?: (req: Request) => Promise<string | null>;
};

// Every develop answer carries `ok`, false from status 400 on (docs/develop.md).
function json(body: unknown, status = 200): Response {
  return routeJson({ ok: status < 400, ...(body as object) }, status);
}
const error = (status: number, message: string, reason?: string) => json({ error: message, ...(reason ? { reason } : {}) }, status);

const idOf = (raw: string | undefined, what = "an id"): number => {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new DevelopError(400, `not ${what}: ${raw}`);
  return id;
};

const scopeOf = (raw: unknown): Scope => {
  if (raw === undefined || raw === null || raw === "") return "uncommitted";
  const scope = SCOPES.find((s) => s === raw);
  if (scope) return scope;
  throw new DevelopError(400, `scope must be one of ${SCOPES.join(", ")}`);
};

const turnOf = (raw: unknown): number | undefined => {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new DevelopError(400, "turn must be a turn's number");
  return n;
};

export function createDevelopPanelRoutes(opts: DevelopPanelApiOptions): Routes {
  const { panels } = opts;
  const owner =
    (h: (req: Request & { params: Record<string, string> }, id: number) => Response | Promise<Response>): Handler =>
    async (req) => {
      if (opts.callerApp && (await opts.callerApp(req)) !== null) return error(403, "the Develop page is the owner's");
      try {
        return await h(req, idOf(req.params.id));
      } catch (e) {
        if (e instanceof ChangesError || e instanceof WorktreeError) return error(e.status, e.message, e.reason);
        if (e instanceof DevelopError || e instanceof PathError) return error(e.status, e.message);
        return error(500, (e as Error).message || String(e));
      }
    };
  const body = async (req: Request) => {
    const b = await bodyFields(req);
    if (!b) throw new DevelopError(400, "body must be a JSON object");
    return b;
  };
  const query = (req: Request) => new URL(req.url).searchParams;

  return {
    "/api/develop/sessions/:id/git": {
      GET: owner(async (_req, id) => json(await panels.facts(id))),
    },
    "/api/develop/sessions/:id/diff": {
      GET: owner(async (req, id) => {
        const q = query(req);
        return json({ diff: await panels.diff(id, scopeOf(q.get("scope")), turnOf(q.get("turn"))) });
      }),
    },
    "/api/develop/sessions/:id/tree": {
      GET: owner(async (req, id) => json({ tree: await panels.tree(id, query(req).get("path") ?? "") })),
    },
    "/api/develop/sessions/:id/file": {
      GET: owner(async (req, id) => {
        const q = query(req);
        const path = q.get("path") ?? "";
        if (!path) return error(400, "path is required");
        if (q.get("download") === "1") return panels.download(req, id, path);
        return q.get("raw") === "1" ? await panels.raw(id, path) : json({ file: await panels.file(id, path) });
      }),
    },
    "/api/develop/sessions/:id/comments": {
      GET: owner((_req, id) => json({ comments: panels.comments.list(panels.target(id).id).map(commentView) })),
      POST: owner(async (req, id) => {
        const b = await body(req);
        const side = b.side === "old" ? "old" : b.side === "new" || b.side === undefined ? "new" : null;
        if (side === null) return error(400, "side must be old or new");
        const start = Number(b.start);
        const end = b.end === undefined ? start : Number(b.end);
        const turn = turnOf(b.turn);
        const c = await panels.addComment(id, {
          scope: scopeOf(b.scope),
          ...(turn !== undefined ? { turn } : {}),
          path: typeof b.path === "string" ? b.path : "",
          ...(typeof b.oldPath === "string" && b.oldPath ? { oldPath: b.oldPath } : {}),
          side,
          startLine: start,
          endLine: end,
          body: typeof b.body === "string" ? b.body : "",
          ...(typeof b.seen === "string" ? { seen: b.seen } : {}),
        });
        return json({ comment: commentView(c) }, 201);
      }),
    },
    "/api/develop/sessions/:id/comments/message": {
      GET: owner(async (_req, id) => json(await panels.commentsMessage(id))),
    },
    "/api/develop/sessions/:id/comments/sent": {
      POST: owner(async (req, id) => {
        const b = await body(req);
        if (!Array.isArray(b.ids) || !b.ids.every((x) => Number.isSafeInteger(x) && Number(x) > 0)) return error(400, "ids must be the comments' numbers");
        const sent = panels.markSent(id, b.ids.map(Number));
        return json({ sent, comments: panels.comments.list(id).map(commentView) });
      }),
    },
    "/api/develop/sessions/:id/comments/:cid": {
      PATCH: owner(async (req, id) => {
        const b = await body(req);
        if (typeof b.body !== "string") return error(400, "the body must be JSON { body }");
        return json({ comment: commentView(panels.editComment(id, idOf(req.params.cid, "a comment's number"), b.body)) });
      }),
      DELETE: owner((req, id) => {
        panels.removeComment(id, idOf(req.params.cid, "a comment's number"));
        return json({});
      }),
    },
    "/api/develop/sessions/:id/pr": {
      GET: owner(async (_req, id) => json(await panels.pr(id))),
    },
    "/api/develop/sessions/:id/pr/refresh": {
      POST: owner(async (_req, id) => json(await panels.refreshPr(id))),
    },
    "/api/develop/sessions/:id/pr/message": {
      POST: owner(async (req, id) => {
        const b = await body(req);
        if (b.what !== "checks" && b.what !== "comments") return error(400, 'the body must be JSON { what: "checks" | "comments" }');
        // `checks: [{ name, workflow? }]` sends only those failing checks (the ones ticked).
        let picks: CheckPick[] | undefined;
        if (b.checks !== undefined) {
          if (b.what !== "checks") return error(400, 'checks goes with what: "checks"');
          try {
            picks = decodeValue(b.checks, picksDecoder, "checks");
          } catch (e) {
            return error(400, (e as Error).message);
          }
          if (!picks.length || picks.length > 200) return error(400, "checks must name 1 to 200 checks");
        }
        return json(await panels.prMessage(id, b.what, picks));
      }),
    },
  };
}
