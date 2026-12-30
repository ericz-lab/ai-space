import { type Decoder, array, bodyFields, boolean, decodeValue, nullable, object, refine, string, withDefault } from "../decode.ts";
import { type Handler, json as routeJson } from "../http.ts";
import { WorktreeError } from "../worktrees/service.ts";
import { ChangesError } from "./changes.ts";
import type { HandInService } from "./handin.ts";
import { DevelopError } from "./service.ts";

/**
 * The routes that hand in a session's work (docs/develop.md#hand-in-commit-push-pull-request).
 *
 *   GET  /api/develop/sessions/:id/handin         { …HandInView }: the files a commit may take, where a push goes, the last operation
 *   POST /api/develop/sessions/:id/commit         { branch, head, files: [{ path, stamp }], message } → { op }
 *   POST /api/develop/sessions/:id/commit/draft   { paths } → { message }
 *   POST /api/develop/sessions/:id/push           { branch, head, toDefault? } → { op }
 *   POST /api/develop/sessions/:id/pr/create      { branch, head, base, title, body, draft } → { op }
 *
 * Reading is the owner's, like the page's other routes. The writes are the person's own: a browser
 * session or a paired device. An app's token and a turn's run token are refused as everywhere on this
 * page, and the operator's and a hub's too, which the page's other routes take: scripts, scheduled jobs
 * and other machines carry those, and none of them hands in work.
 */

type Routes = Record<string, Partial<Record<"GET" | "POST", Handler>>>;

export type DevelopHandInApiOptions = {
  handin: HandInService;
  /** `null` for the owner; anything else is refused. */
  callerApp: (req: Request) => Promise<string | null>;
  /** Whether a person's client sent this (auth/caller.ts `personsClient`). */
  person: (req: Request) => boolean;
};

// Every develop answer carries `ok`, false from status 400 on (docs/develop.md).
const json = (body: object, status = 200) => routeJson({ ok: status < 400, ...body }, status);
const error = (status: number, message: string, reason?: string) => json({ error: message, ...(reason ? { reason } : {}) }, status);

const filled = refine(string, (s) => s.length > 0 && s.length <= 4096, "must not be empty");
/** What the person was looking at: an action on a branch that moved since is refused. */
const seen = { branch: filled, head: nullable(string) };
const commitBody = object({ ...seen, files: array(object({ path: filled, stamp: filled })), message: string });
const draftBody = object({ paths: array(filled) });
const pushBody = object({ ...seen, toDefault: withDefault(boolean, false) });
const prBody = object({ ...seen, base: string, title: string, body: string, draft: boolean });

export function createDevelopHandInRoutes({ handin, callerApp, person }: DevelopHandInApiOptions): Routes {
  const owner =
    (h: (req: Request, id: number) => Promise<Response>): Handler =>
    async (req) => {
      if ((await callerApp(req)) !== null) return error(403, "the Develop page is the owner's");
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) return error(400, `not an id: ${req.params.id}`);
      try {
        return await h(req, id);
      } catch (e) {
        if (e instanceof ChangesError || e instanceof WorktreeError) return error(e.status, e.message, e.reason);
        if (e instanceof DevelopError) return error(e.status, e.message);
        return error(500, (e as Error).message || String(e));
      }
    };
  const persons = <T>(decoder: Decoder<T>, h: (id: number, body: T) => Promise<object>): Handler => {
    const run = owner(async (req, id) => {
      let body: T;
      try {
        body = decodeValue(await bodyFields(req), decoder, "body");
      } catch (e) {
        return error(400, (e as Error).message);
      }
      return json(await h(id, body));
    });
    return (req) => (person(req) ? run(req) : error(403, "only the person hands in work, on the Develop page", "person"));
  };
  return {
    "/api/develop/sessions/:id/handin": { GET: owner(async (_req, id) => json(await handin.view(id))) },
    "/api/develop/sessions/:id/commit": { POST: persons(commitBody, async (id, b) => ({ op: await handin.commit(id, b) })) },
    "/api/develop/sessions/:id/commit/draft": { POST: persons(draftBody, (id, b) => handin.draft(id, b.paths)) },
    "/api/develop/sessions/:id/push": { POST: persons(pushBody, async (id, b) => ({ op: await handin.push(id, b) })) },
    "/api/develop/sessions/:id/pr/create": { POST: persons(prBody, async (id, b) => ({ op: await handin.createPr(id, b) })) },
  };
}
