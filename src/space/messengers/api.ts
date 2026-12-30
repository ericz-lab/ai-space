import type { ManagerGuard } from "../auth/manager.ts";
import { type Fields, bodyFields } from "../decode.ts";
import { error, json, type RouteRequest } from "../http.ts";
import { isRemote } from "../remote/through.ts";
import { MessengerError, type MessengerService } from "./service.ts";
import type { FeishuSettings } from "./settings.ts";
import type { MessengersView } from "./types.ts";

/**
 * Chat apps (docs/messengers.md#managing-it): the Space's manager only, and read-only through the remote entry
 * (remote/entry.ts).
 *
 *   GET    /api/messengers                      connection, people, ignored messages; the agents a person may have
 *   POST   /api/messengers/feishu {appId, appSecret}
 *   DELETE /api/messengers/feishu
 *   POST   /api/messengers/feishu/people {name, agent?, approve?, id?}   a code for them to send, or with `id` bound at once
 *   PATCH  /api/messengers/feishu/people/:name {agent?, approve?}
 *   DELETE /api/messengers/feishu/people/:name
 */

export function createMessengerRoutes(o: { feishu: MessengerService; settings: FeishuSettings; agents: () => { id: string; title: string }[]; manager: ManagerGuard }) {
  const managed = (h: (req: RouteRequest) => Response | Promise<Response>) => async (req: RouteRequest) => {
    const no = await o.manager(req);
    if (no) return no;
    try {
      return await h(req);
    } catch (e) {
      if (e instanceof MessengerError) return error(e.status, e.message);
      throw e;
    }
  };
  const view = async (req: Request): Promise<MessengersView> => ({ messengers: [{ ...o.feishu.view(), fixed: await o.settings.fixed() }], agents: o.agents(), here: !isRemote(req) });
  const name = (req: RouteRequest) => req.params.name ?? "";
  return {
    "/api/messengers": { GET: managed(async (req) => json({ ok: true, ...(await view(req)) })) },
    "/api/messengers/feishu": {
      POST: managed(async (req) => {
        const b = await fields(req);
        await o.settings.connect(b.appId, b.appSecret);
        return json({ ok: true, ...(await view(req)) });
      }),
      DELETE: managed(async (req) => {
        await o.settings.disconnect();
        return json({ ok: true, ...(await view(req)) });
      }),
    },
    "/api/messengers/feishu/people": {
      POST: managed(async (req) => {
        const b = await fields(req);
        if (typeof b.name !== "string") return error(400, "name must be a string");
        if (b.id !== undefined && typeof b.id !== "string") return error(400, "id must be a string");
        return json({ ok: true, ...o.feishu.bind({ name: b.name, ...patchOf(b), ...(b.id !== undefined ? { id: b.id } : {}) }) }, 201);
      }),
    },
    "/api/messengers/feishu/people/:name": {
      PATCH: managed(async (req) => {
        o.feishu.set(name(req), patchOf(await fields(req)));
        return json({ ok: true });
      }),
      DELETE: managed((req) => {
        o.feishu.unbind(name(req));
        return json({ ok: true });
      }),
    },
  };
}

async function fields(req: Request): Promise<Fields> {
  const b = await bodyFields(req);
  if (!b) throw new MessengerError(400, "the body must be a JSON object");
  return b;
}

function patchOf(b: Fields): { agent?: string; approve?: boolean } {
  if (b.agent !== undefined && typeof b.agent !== "string") throw new MessengerError(400, "agent must be a string");
  if (b.approve !== undefined && typeof b.approve !== "boolean") throw new MessengerError(400, "approve must be true or false");
  return { ...(b.agent !== undefined ? { agent: b.agent } : {}), ...(b.approve !== undefined ? { approve: b.approve } : {}) };
}
