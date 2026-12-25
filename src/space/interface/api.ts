import { type BoardAccess, boardRoute } from "../dashboards/caller.ts";
import { bodyFields, int, optional } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import { InterfaceMoved, type InterfaceService } from "./service.ts";
import type { InterfaceView } from "./types.ts";

/**
 * The interface routes (docs/interface.md#routes), called as the dashboards' are. Each answers the
 * `InterfaceView` after it; 409 with the present one as `view` when `base` is old.
 *
 *   GET    /api/interface        owner/turn
 *   PATCH  /api/interface        owner/turn `InterfacePatch`
 *   DELETE /api/interface        owner/turn: the defaults again
 *   POST   /api/interface/undo   owner/turn { base? }: takes the newest change back
 */
export function createInterfaceRoutes(opts: BoardAccess & { service: InterfaceService }): Record<string, Partial<Record<"GET" | "POST" | "PATCH" | "DELETE", Handler>>> {
  const { service } = opts;
  const answer = (fn: () => InterfaceView) => {
    try {
      return json(fn());
    } catch (e) {
      if (e instanceof InterfaceMoved) return json({ ok: false, error: e.message, view: e.view }, e.status);
      throw e;
    }
  };
  return {
    "/api/interface": {
      GET: boardRoute(opts, () => json(service.view())),
      PATCH: boardRoute(opts, async (req, by) => {
        const b = await bodyFields(req);
        return b ? answer(() => service.change(b, by)) : error(400, "send { look?, layout?, parts?, rail?, base? } as JSON");
      }),
      DELETE: boardRoute(opts, (_, by) => json(service.reset(by))),
    },
    "/api/interface/undo": {
      POST: boardRoute(opts, async (req) => {
        const base = optional(int(0))((await bodyFields(req))?.base, "base");
        return answer(() => service.undo(base));
      }),
    },
  };
}
