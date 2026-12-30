import type { ManagerGuard } from "../auth/manager.ts";
import { bodyFields } from "../decode.ts";
import { error, json, type RouteRequest } from "../http.ts";
import type { RemoteOffer } from "./offer.ts";
import type { RemoteAccess } from "./service.ts";
import { isRemote } from "./through.ts";

/**
 * Remote access for the settings page (docs/remote.md#routes). Every route is the Space's manager's; through the remote
 * entry only the first can be read (entry.ts), so a paired phone lets no other device in.
 *
 *   GET    /api/remote                       what is chosen, the state, the paired devices; `offer` while a new Space may point it out
 *   PUT    /api/remote  {enabled?, terminal?, offer?: false}
 *   POST   /api/remote/pairings              a code for one phone: { id, url, svg, expiresAt }
 *   GET    /api/remote/pairings/:id          what became of it
 *   POST   /api/remote/pairings/:id {allow}  lets the phone that took it in, or not
 *   DELETE /api/remote/devices/:id
 */
export function createRemoteRoutes(o: { remote: RemoteAccess; offer: RemoteOffer; manager: ManagerGuard }) {
  const { remote, offer } = o;
  const managed = (h: (req: RouteRequest) => Response | Promise<Response>) => async (req: RouteRequest) => (await o.manager(req)) ?? h(req);
  return {
    "/api/remote": {
      GET: managed((req) => {
        const view = remote.view(), here = !isRemote(req);
        return json({ ok: true, ...view, here, ...(here && view.state === "off" && !view.devices.length && offer.open() ? { offer: true } : {}) });
      }),
      PUT: managed(async (req) => {
        const b = await bodyFields(req);
        const wrong = !b || (["enabled", "terminal"] as const).some((k) => b[k] !== undefined && typeof b[k] !== "boolean");
        if (wrong) return error(400, "enabled and terminal are true or false");
        if (b.offer !== undefined && b.offer !== false) return error(400, "offer can only be put away: false");
        if (b.enabled !== undefined || b.terminal !== undefined) try { await remote.set({ ...(b.enabled === undefined ? {} : { enabled: b.enabled === true }), ...(b.terminal === undefined ? {} : { terminal: b.terminal === true }) }); }
        catch (e) { return error(409, (e as Error).message); }
        if (b.offer === false || b.enabled === true) offer.end();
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
