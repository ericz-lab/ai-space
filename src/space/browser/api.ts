import type { Server } from "bun";
import { sameOrigin } from "../auth/caller.ts";
import { bodyFields, fieldsOrNull } from "../decode.ts";
import { error, json } from "../http.ts";
import type { PeerClient } from "../peers/client.ts";
import type { PeerHub } from "../peers/hub.ts";
import { bridgeTo } from "../terminal/api.ts";
import type { WsData } from "../terminal/service.ts";
import { BrowserError, type BrowserService } from "./service.ts";

/**
 * Agents' browser over HTTP (docs/browser.md#routes).
 *
 *   GET    /api/browser                     { enabled, tasks }
 *   GET    /api/browser/accounts            { accounts }: the profiles of the browser a task opens in, or of `?in=`
 *   POST   /api/browser/tasks               { name, account?, url, in?: "ego" | "client" } → the task
 *   POST   /api/browser/tasks/:id/act       { do, … } → what the page shows after it
 *   POST   /api/browser/tasks/:id/ask       { reason } → the person has the page
 *   GET    /api/browser/tasks/:id/wait      answers when the agent has the page again, or after 25 s
 *   DELETE /api/browser/tasks/:id           the task is done
 *   POST   /api/browser/tasks/:id/view      a person's client only → { ticket }
 *   GET    /api/browser/ws?ticket=          the person's socket
 *   GET    /api/browser/engine              the desktop client's socket: its browser, for tasks (a person's client only)
 *
 *   GET    /api/peers/:peer/browser                  ┐ the same on a peer machine, forwarded to its /api/peer/browser/…,
 *   POST   /api/peers/:peer/browser/tasks/:id/view   │ the socket bridged over the peer's connection. Here, before it
 *   GET    /api/peers/:peer/browser/ws               ┘ is forwarded, is where the client is checked to be a person's.
 */

type Req = Request & { params: Record<string, string> };
type Handler = (req: Req, server: Server<WsData>) => Response | undefined | Promise<Response | undefined>;
type Routes = Record<string, Partial<Record<"GET" | "POST" | "DELETE", Handler>>>;

const WAIT_MS = 25_000;
const PEER_TIMEOUT_MS = 8_000;

const text = (v: unknown): string => (typeof v === "string" ? v : "");

export function createBrowserRoutes(opts: { service: BrowserService; person: (req: Request) => boolean; hub?: PeerHub }): Routes {
  const { service, hub } = opts;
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

  const routes: Routes = {
    "/api/browser": { GET: async () => json({ ok: true, enabled: service.enabled, tasks: await service.list() }) },
    "/api/browser/accounts": { GET: guarded(async (req) => json({ ok: true, accounts: await service.accounts(new URL(req.url).searchParams.get("in") ?? "") })) },
    "/api/browser/tasks": {
      POST: guarded(async (req) => {
        const b = (await bodyFields(req)) ?? {};
        return json({ ok: true, task: await service.open({ name: text(b.name), account: text(b.account), url: text(b.url), in: text(b.in) }) }, 201);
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
    "/api/browser/engine": {
      GET: guarded((req, server) => {
        if (!opts.person(req)) return error(403, "only a person's client offers a browser");
        return server.upgrade(req, { data: { attachment: service.engine() } }) ? undefined : error(400, "expected a websocket upgrade");
      }),
    },
  };
  if (!hub) return routes;

  // Whether this machine has a browser of its own does not matter here.
  const onPeer = (h: (client: PeerClient, req: Req, server: Server<WsData>) => ReturnType<Handler>): Handler => async (req, server) => {
    if (!sameOrigin(req)) return error(403, "cross-origin request refused");
    const client = hub.get(req.params.peer ?? "");
    // Not a 404, which says that the task has ended: after a start, connected machines take a moment to be there.
    if (!client) return error(502, `no connected machine ${req.params.peer}`);
    try {
      return await h(client, req, server);
    } catch (e) {
      return error(502, `${client.name} unreachable: ${String((e as Error).message ?? e).slice(0, 200)}`);
    }
  };
  routes["/api/peers/:peer/browser"] = { GET: onPeer((client, req) => client.forward(req, "/api/peer/browser", { timeoutMs: PEER_TIMEOUT_MS })) };
  routes["/api/peers/:peer/browser/tasks/:id/view"] = {
    POST: onPeer((client, req) =>
      opts.person(req) ? client.forward(req, `/api/peer/browser/tasks/${encodeURIComponent(id(req))}/view`, { timeoutMs: PEER_TIMEOUT_MS }) : error(403, "only a person's client opens this page")),
  };
  routes["/api/peers/:peer/browser/ws"] = {
    GET: onPeer((client, req, server) => {
      const ticket = new URL(req.url).searchParams.get("ticket") ?? "";
      if (!ticket) return error(401, "ticket is required");
      const attachment = bridgeTo(() => client.socket(`/api/peer/browser/ws?ticket=${encodeURIComponent(ticket)}`), client.name);
      return server.upgrade(req, { data: { attachment } }) ? undefined : error(400, "expected a websocket upgrade");
    }),
  };
  return routes;
}

/**
 * What a hub may do here (peers/serve.ts mirrors the list, `view` and the socket, nothing an agent acts with).
 * The hub has checked that a person asks; its own credential says nothing about that.
 */
export const createPeerBrowserRoutes = (service: BrowserService): Routes => createBrowserRoutes({ service, person: () => true });

/** The peer's task, while it still waits for the person: its event may arrive long after it was sent. */
export async function waitingOn(client: Pick<PeerClient, "request">, id: string): Promise<{ name: string; reason: string } | undefined> {
  const r = await client.request("/api/peer/browser", { signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const tasks = fieldsOrNull(await r.json())?.tasks;
  const t = (Array.isArray(tasks) ? tasks : []).map(fieldsOrNull).find((x) => x?.id === id);
  return t?.control === "person" && text(t.reason) ? { name: text(t.name), reason: text(t.reason) } : undefined;
}
