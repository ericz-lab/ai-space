import { type BoardAccess, boardRoute } from "../dashboards/caller.ts";
import { bodyFields } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import type { MadeWidgetService } from "./service.ts";

/**
 * The made widgets' routes (docs/dashboards.md#routes). They are read and ticked as any widget, over
 * `/api/widgets` (panel/api.ts).
 *
 *   GET    /api/made-widgets       owner/turn → { ok, widgets }, without their content
 *   POST   /api/made-widgets       owner/turn { title, icon?, size?, payload } → 201 { ok, widget }
 *   GET    /api/made-widgets/:id   owner/turn → { ok, widget }, with its content and ticks
 *   PATCH  /api/made-widgets/:id   owner, a turn of the agent that made it, or one of a scheduled order that
 *                                  names it { title?, icon?, size?, payload? } → { ok, widget }
 *   DELETE /api/made-widgets/:id   owner, or a turn of the agent that made it → { ok }
 *
 * A change is told on `/api/dashboards/watch`.
 */
export function createMadeWidgetRoutes(opts: BoardAccess & { service: MadeWidgetService }): Record<string, Partial<Record<"GET" | "POST" | "PATCH" | "DELETE", Handler>>> {
  const { service } = opts;
  return {
    "/api/made-widgets": {
      GET: boardRoute(opts, () => json({ ok: true, widgets: service.list() })),
      POST: boardRoute(opts, async (req, by) => {
        const b = await bodyFields(req);
        return b ? json({ ok: true, widget: service.create(b, by) }, 201) : error(400, "send { title, payload, icon?, size? } as JSON");
      }),
    },
    "/api/made-widgets/:id": {
      GET: boardRoute(opts, (req) => json({ ok: true, widget: service.get(req.params.id!) })),
      PATCH: boardRoute(opts, async (req, by) => {
        const b = await bodyFields(req);
        return b ? json({ ok: true, widget: service.update(req.params.id!, b, by) }) : error(400, "send { title?, icon?, size?, payload? } as JSON");
      }),
      DELETE: boardRoute(opts, (req, by) => {
        service.remove(req.params.id!, by);
        return json({ ok: true });
      }),
    },
  };
}
