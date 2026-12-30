import type { ManagerGuard } from "../auth/manager.ts";
import { bodyFields } from "../decode.ts";
import { error, json, type RouteRequest } from "../http.ts";
import { MAX_EVENT_DATA_BYTES } from "../scheduler/events.ts";
import { isRemote } from "../remote/through.ts";
import { HookError, type HooksService, parseHookInput } from "./service.ts";

/**
 * Webhooks (docs/hooks.md). The first route is the outside's and checks the signature itself; the others are the
 * Space's manager's, and through the remote entry they can only be read (remote/entry.ts).
 *
 *   POST   /hooks/:id                    a signed request: 202, or why not
 *   GET    /api/hooks                    the hooks, without their secrets; `here`: not through remote access
 *   POST   /api/hooks {name, event?, form?}   creates one: { hook, secret }, the secret this once
 *   GET    /api/hooks/:name              one
 *   DELETE /api/hooks/:name
 *   POST   /api/hooks/:name/rotate       a new secret: { hook, secret }
 *   GET    /api/hooks/:name/deliveries?limit
 */

/** How long a sender may take to send its body. */
const BODY_MS = 10_000;

export function createHookReceiverRoutes(o: { hooks: HooksService; bodyMs?: number }) {
  return {
    "/hooks/:id": {
      POST: async (req: RouteRequest) => {
        const id = req.params.id ?? "";
        const read = await readBody(req, o.bodyMs ?? BODY_MS);
        if (!read) return error(408, "the body did not arrive in time");
        const r = "over" in read ? o.hooks.tooLarge(id, read.over) : o.hooks.receive(id, req.headers, read.body);
        return json(r.body, { status: r.status, ...(r.retryAfter ? { headers: { "retry-after": String(r.retryAfter) } } : {}) });
      },
    },
  };
}

/** The body up to the limit; `over`: how much there was when it was given up. Undefined when it took too long or broke off. */
async function readBody(req: Request, ms: number): Promise<{ body: Uint8Array } | { over: number } | undefined> {
  const said = Number(req.headers.get("content-length") ?? 0);
  if (said > MAX_EVENT_DATA_BYTES) return { over: said };
  const reader = req.body?.getReader();
  if (!reader) return { body: new Uint8Array() };
  let late = false;
  const timer = setTimeout(() => { late = true; void reader.cancel().catch(() => {}); }, ms);
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_EVENT_DATA_BYTES) {
        void reader.cancel().catch(() => {});
        return { over: size };
      }
      parts.push(value);
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
  return late ? undefined : { body: Buffer.concat(parts) };
}

export function createHookRoutes(o: { hooks: HooksService; manager: ManagerGuard }) {
  const { hooks } = o;
  const managed = (h: (req: RouteRequest) => Response | Promise<Response>) => async (req: RouteRequest) => {
    const no = await o.manager(req);
    if (no) return no;
    try {
      return await h(req);
    } catch (e) {
      if (e instanceof HookError) return error(e.status, e.message);
      throw e;
    }
  };
  const name = (req: RouteRequest) => req.params.name ?? "";
  return {
    "/api/hooks": {
      GET: managed((req) => json({ ok: true, hooks: hooks.list(), here: !isRemote(req) })),
      POST: managed(async (req) => json({ ok: true, ...hooks.create(parseHookInput(await bodyFields(req))) }, 201)),
    },
    "/api/hooks/:name": {
      GET: managed((req) => json({ ok: true, hook: hooks.get(name(req)) })),
      DELETE: managed((req) => { hooks.remove(name(req)); return json({ ok: true }); }),
    },
    "/api/hooks/:name/rotate": { POST: managed((req) => json({ ok: true, ...hooks.rotate(name(req)) })) },
    "/api/hooks/:name/deliveries": {
      GET: managed((req) => {
        const limit = Number(new URL(req.url).searchParams.get("limit") ?? 50);
        return json({ ok: true, deliveries: hooks.deliveries(name(req), Number.isFinite(limit) ? limit : 50) });
      }),
    },
  };
}
