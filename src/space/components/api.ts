import { type BoardAccess, boardRoute } from "../dashboards/caller.ts";
import { bodyFields } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import { readLook } from "./bridge.ts";
import { FRAME_CSP, frameDocument } from "./frame.ts";
import type { ComponentService } from "./service.ts";

/**
 * The component routes (docs/dashboards.md#routes).
 *
 *   GET    /api/components              owner/turn → { ok, components }
 *   POST   /api/components              owner/turn { title, html } → 201 { ok, component }
 *   GET    /api/components/:id          owner/turn → { ok, component }; `?html=1[&version=N]` adds { html, htmlVersion, versions }
 *   PATCH  /api/components/:id          owner, or a turn of the agent that made it { title?, html? } → { ok, component }
 *   DELETE /api/components/:id          the same → { ok }
 *   GET    /api/components/:id/frame    owner → the component in its sandbox (frame.ts); `?lang&scheme` and the theme's colours
 *   GET    /api/components/:id/state    owner → { ok, state, rev }
 *   PUT    /api/components/:id/state    owner { state, by? } → { ok, rev }
 *
 * A change is told on `/api/dashboards/watch`.
 */
export function createComponentRoutes(opts: BoardAccess & { service: ComponentService }): Record<string, Partial<Record<"GET" | "POST" | "PATCH" | "PUT" | "DELETE", Handler>>> {
  const { service } = opts;
  return {
    "/api/components": {
      GET: boardRoute(opts, () => json({ ok: true, components: service.list() })),
      POST: boardRoute(opts, async (req, by) => {
        const b = await bodyFields(req);
        if (!b) return error(400, "send { title, html } as JSON");
        return json({ ok: true, component: service.create(b.title, b.html, by) }, 201);
      }),
    },
    "/api/components/:id": {
      GET: boardRoute(opts, (req) => {
        const id = req.params.id!;
        const q = new URL(req.url).searchParams;
        const component = service.get(id);
        if (!q.has("html")) return json({ ok: true, component });
        const wanted = q.get("version");
        if (wanted !== null && !/^\d{1,9}$/.test(wanted)) return error(400, "version must be a number");
        const { html, version, versions } = service.source(id, wanted === null ? undefined : Number(wanted));
        return json({ ok: true, component, html, htmlVersion: version, versions });
      }),
      PATCH: boardRoute(opts, async (req, by) => {
        const b = await bodyFields(req);
        if (!b) return error(400, "send { title?, html? } as JSON");
        return json({ ok: true, component: service.update(req.params.id!, b, by) });
      }),
      DELETE: boardRoute(opts, (req, by) => {
        service.remove(req.params.id!, by);
        return json({ ok: true });
      }),
    },
    "/api/components/:id/frame": {
      GET: boardRoute(
        opts,
        (req) => {
          const id = req.params.id!;
          const s = service.state(id);
          return new Response(frameDocument({ html: service.source(id).html, state: s.json, rev: s.rev }, readLook(new URL(req.url).searchParams)), {
            headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": FRAME_CSP, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-dns-prefetch-control": "off" },
          });
        },
        true,
      ),
    },
    "/api/components/:id/state": {
      GET: boardRoute(
        opts,
        (req) => {
          const s = service.state(req.params.id!);
          return json({ ok: true, state: JSON.parse(s.json), rev: s.rev });
        },
        true,
      ),
      PUT: boardRoute(
        opts,
        async (req) => {
          const b = await bodyFields(req);
          if (!b || !("state" in b)) return error(400, "send { state } as JSON");
          return json({ ok: true, rev: service.setState(req.params.id!, b.state, typeof b.by === "string" ? b.by.slice(0, 60) : null) });
        },
        true,
      ),
    },
  };
}
