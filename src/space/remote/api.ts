import type { ManagerGuard } from "../auth/manager.ts";
import { bodyFields } from "../decode.ts";
import { error, json, type RouteRequest } from "../http.ts";
import type { RemoteAccess } from "./service.ts";
import { isRemote } from "./through.ts";

/**
 * Remote access for the settings page (docs/remote.md#routes). Every route is the Space's manager's; through the remote
 * entry only the first can be read (entry.ts), so a paired phone lets no other device in.
 *
 *   GET    /api/remote                       what is chosen, the state, the paired devices
 *   PUT    /api/remote  {enabled?, terminal?}
 *   POST   /api/remote/pairings              a code for one phone: { id, url, svg, expiresAt }
 *   GET    /api/remote/pairings/:id          what became of it
 *   POST   /api/remote/pairings/:id {allow}  lets the phone that took it in, or not
 *   DELETE /api/remote/devices/:id
 */
export function createRemoteRoutes(o: { remote: RemoteAccess; manager: ManagerGuard }) {
  const { remote } = o;
  const managed = (h: (req: RouteRequest) => Response | Promise<Response>) => async (req: RouteRequest) => (await o.manager(req)) ?? h(req);
  return {
    "/api/remote": {
      GET: managed((req) => json({ ok: true, ...remote.view(), here: !isRemote(req) })),
      PUT: managed(async (req) => {
        const b = await bodyFields(req);
        const wrong = !b || (["enabled", "terminal"] as const).some((k) => b[k] !== undefined && typeof b[k] !== "boolean");
        if (wrong) return error(400, "enabled and terminal are true or false");
        try { await remote.set({ ...(b.enabled === undefined ? {} : { enabled: b.enabled === true }), ...(b.terminal === undefined ? {} : { terminal: b.terminal === true }) }); }
        catch (e) { return error(409, (e as Error).message); }
        return json({ ok: true, ...remote.view(), here: true });
      }),
    },
    "/api/remote/pairings": { POST: managed(() => { try { return json({ ok: true, ...remote.pair() }); } catch (e) { return error(409, (e as Error).message); } }) },
    "/api/remote/pairings/:id": {
      GET: managed((req) => { const p = remote.pairing(req.params.id!); return p ? json({ ok: true, ...p }) : error(404, "no such pairing"); }),
      POST: managed(async (req) => {
        const b = await bodyFields(req);
        if (typeof b?.allow !== "boolean") return error(400, "allow is true or false");
        return remote.pairings.decide(req.params.id!, b.allow) ? json({ ok: true }) : error(409, "no device is waiting on this code");
      }),
    },
    "/api/remote/devices/:id": { DELETE: managed((req) => (remote.revoke(Number(req.params.id)) ? json({ ok: true }) : error(404, "no such paired device"))) },
  };
}
