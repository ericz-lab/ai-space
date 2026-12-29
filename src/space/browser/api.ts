import type { Server } from "bun";
import { sameOrigin } from "../auth/caller.ts";
import { bodyFields } from "../decode.ts";
import { error, json } from "../http.ts";
import type { WsData } from "../terminal/service.ts";
import { BrowserError, type BrowserService } from "./service.ts";

/**
 * Agents' browser over HTTP (docs/browser.md#routes).
 *
 *   GET    /api/browser                     { enabled, tasks }
 *   GET    /api/browser/accounts            { accounts }: ego's profiles
 *   POST   /api/browser/tasks               { name, account?, url } → the task
 *   POST   /api/browser/tasks/:id/act       { do, … } → what the page shows after it
 *   POST   /api/browser/tasks/:id/ask       { reason } → the person has the page
 *   GET    /api/browser/tasks/:id/wait      answers when the agent has the page again, or after 25 s
 *   DELETE /api/browser/tasks/:id           the task is done
 *   POST   /api/browser/tasks/:id/view      a person's client only → { ticket }
 *   GET    /api/browser/ws?ticket=          the person's socket
 */

type Req = Request & { params: Record<string, string> };
type Handler = (req: Req, server: Server<WsData>) => Response | undefined | Promise<Response | undefined>;
type Routes = Record<string, Partial<Record<"GET" | "POST" | "DELETE", Handler>>>;

const WAIT_MS = 25_000;

export function createBrowserRoutes(opts: { service: BrowserService; person: (req: Request) => boolean }): Routes {
  const { service } = opts;
  const guarded = (h: Handler): Handler => async (req, server) => {
    if (!sameOrigin(req)) return error(403, "cross-origin request refused");
    if (!service.enabled) return error(404, "the browser is not enabled (SPACE_BROWSER_ENABLED)");
    try {
      return await h(req, server);
    } catch (e) {
      return error(e instanceof BrowserError ? e.status : 500, (e as Error).message ?? String(e));
    }
  };
  const id = (req: Req) => req.params.id ?? "";
  const text = (v: unknown) => (typeof v === "string" ? v : "");

  return {
    "/api/browser": { GET: async () => json({ ok: true, enabled: service.enabled, tasks: await service.list() }) },
    "/api/browser/accounts": { GET: guarded(async () => json({ ok: true, accounts: await service.accounts() })) },
    "/api/browser/tasks": {
      POST: guarded(async (req) => {
        const b = (await bodyFields(req)) ?? {};
        return json({ ok: true, task: await service.open({ name: text(b.name), account: text(b.account), url: text(b.url) }) }, 201);
      }),
    },
    "/api/browser/tasks/:id": { DELETE: guarded(async (req) => (await service.finish(id(req)), json({ ok: true }))) },
    "/api/browser/tasks/:id/act": { POST: guarded(async (req) => json({ ok: true, ...(await service.act(id(req), (await bodyFields(req)) ?? {})) })) },
    "/api/browser/tasks/:id/ask": { POST: guarded(async (req) => json({ ok: true, task: await service.ask(id(req), text((await bodyFields(req))?.reason)) })) },
    "/api/browser/tasks/:id/wait": { GET: guarded(async (req) => json({ ok: true, task: await service.wait(id(req), WAIT_MS) })) },
    "/api/browser/tasks/:id/view": {
      // An agent holds the operator's token; the page a person signs in on is not for it to open or give back.
      POST: guarded((req) => (opts.person(req) ? json({ ok: true, ticket: service.ticket(id(req)) }) : error(403, "only a person's client opens this page"))),
    },
    "/api/browser/ws": {
      GET: guarded((req, server) => {
        const attachment = service.redeem(new URL(req.url).searchParams.get("ticket") ?? "");
        if (!attachment) return error(401, "ticket is unknown, used or expired");
        return server.upgrade(req, { data: { attachment } }) ? undefined : error(400, "expected a websocket upgrade");
      }),
    },
  };
}
