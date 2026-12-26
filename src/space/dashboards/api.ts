import { bodyFields } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import { type BoardAccess, boardRoute, publicView } from "./caller.ts";
import type { DashboardService } from "./service.ts";

/**
 * The dashboard routes (docs/dashboards.md#routes).
 *
 *   GET    /api/dashboards         owner/turn → { ok, dashboards, rail }; the first read makes the first dashboards
 *   POST   /api/dashboards         owner/turn { title, items? } → 201 { ok, dashboard }
 *   PATCH  /api/dashboards/:id     owner/turn { title?, items?, layout?, base? } → { ok, dashboard }; 409 with the present one when `base` is old
 *   DELETE /api/dashboards/:id     owner, or a turn of the agent that made it → { ok }
 *   GET    /api/dashboards/cards   owner/turn → { ok, apps, widgets }: the ids of what the apps offer
 *   PUT    /api/dashboards/rail    owner { refs } → { ok, rail }
 *   GET    /api/dashboards/watch   owner → server-sent events (`BoardNews`), components' news included
 */

const HEARTBEAT_MS = 25_000;

export function createDashboardRoutes(opts: BoardAccess & { service: DashboardService; heartbeatMs?: number }): Record<string, Partial<Record<"GET" | "POST" | "PATCH" | "PUT" | "DELETE", Handler>>> {
  const { service } = opts;
  return {
    "/api/dashboards": {
      GET: boardRoute(opts, (req) => {
        const { dashboards, rail } = service.list(/^\s*zh\b/i.test(req.headers.get("accept-language") ?? ""));
        return json({ ok: true, dashboards: dashboards.map(publicView), rail });
      }),
      POST: boardRoute(opts, async (req, by) => {
        const b = await bodyFields(req);
        if (!b) return error(400, "send { title, items? } as JSON");
        return json({ ok: true, dashboard: publicView(service.create(b.title, b.items, by)) }, 201);
      }),
    },
    "/api/dashboards/rail": {
      PUT: boardRoute(opts, async (req) => json({ ok: true, rail: service.setRail((await bodyFields(req))?.refs) }), true),
    },
    "/api/dashboards/cards": { GET: boardRoute(opts, () => json({ ok: true, ...service.offered() })) },
    "/api/dashboards/watch": { GET: boardRoute(opts, () => watchBoards(service, opts.heartbeatMs ?? HEARTBEAT_MS), true) },
    "/api/dashboards/:id": {
      PATCH: boardRoute(opts, async (req) => {
        const b = await bodyFields(req);
        if (!b) return error(400, "send { title?, items?, layout?, base? } as JSON");
        return json({ ok: true, dashboard: publicView(service.change(req.params.id!, b)) });
      }),
      DELETE: boardRoute(opts, (req, by) => {
        service.remove(req.params.id!, by);
        return json({ ok: true });
      }),
    },
  };
}

function watchBoards(service: DashboardService, heartbeatMs: number): Response {
  const enc = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          stop();
        }
      };
      const beat = setInterval(() => write(": keepalive\n\n"), heartbeatMs);
      const unwatch = service.watch((news) => write(`data: ${JSON.stringify(news)}\n\n`));
      stop = () => {
        clearInterval(beat);
        unwatch();
      };
      write(": watching\n\n"); // the headers go out with the first bytes
    },
    cancel: () => stop(),
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" } });
}
