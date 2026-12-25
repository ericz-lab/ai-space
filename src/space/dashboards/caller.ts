import { bearer } from "../auth/caller.ts";
import { DecodeError } from "../decode.ts";
import { type Handler, type RouteRequest, error, json } from "../http.ts";
import { type BoardCaller, BoardError } from "./service.ts";

/**
 * Who asks a dashboard or component route: the person, or an agent's turn with its `SPACE_RUN_TOKEN`.
 * These routes sit under the gate's `self` policy, because the gate does not know a run token.
 */
export type BoardAccess = {
  /** The turn a run token belongs to; `stale` once the turn ended, undefined for any other token. */
  runCaller: (token: string) => { agent: string; runId: string } | "stale" | undefined;
  /** Undefined when the request is the owner's; else the refusal. */
  owner: (req: Request) => Promise<Response | undefined>;
};

/** `h` behind that check, with the service's refusals as answers. `ownerOnly`: a turn is refused. */
export function boardRoute(access: BoardAccess, h: (req: RouteRequest, by: BoardCaller) => Response | Promise<Response>, ownerOnly = false): Handler {
  return async (req) => {
    const token = bearer(req);
    const run = token ? access.runCaller(token) : undefined;
    if (run === "stale") return error(401, "this run token is not valid any more: it works only while its turn runs");
    if (run && ownerOnly) return error(403, "only the person may do this");
    if (!run) {
      const refused = await access.owner(req);
      if (refused) return refused;
    }
    try {
      return await h(req, run ?? null);
    } catch (e) {
      if (e instanceof BoardError) return json({ ok: false, error: e.message, ...(e.dashboard ? { dashboard: publicView(e.dashboard) } : {}) }, e.status);
      if (e instanceof DecodeError) return error(400, e.message);
      throw e;
    }
  };
}

/** A record without the agent that owns it; the routes answer the contract's shape. */
export function publicView<T extends { agent: string | null }>(d: T): Omit<T, "agent"> {
  const { agent: _, ...view } = d;
  return view;
}
